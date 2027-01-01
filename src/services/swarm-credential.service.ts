// src/services/swarm-credential.service.ts
// add-swarm-run-single-agent §3.3 — per-attempt opaque worker credentials (`chw_`).
//
// - `issue` mints `chw_ + base64url(32 random bytes)`; only its SHA-256 hash, a short
//   display prefix and the bindings (company, project, run, worker, attempt, agent) are
//   stored. The raw value exists only in the return value (the dispatch payload).
// - `validateWorkerToken` is a DB read on every request, so a revocation on any server
//   instance takes effect on the next request everywhere.
// - `recordStaleRejection` writes the metadata-only `delivery_rejected_stale` audit event.
//
// This module stays light (no swarm-run.service import at evaluation time): it is
// imported by `src/lib/auth.ts` on every request, and swarm-run.service imports
// `revokeForRun` as its default credential-revoke hook.

import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { eventBus } from "@/lib/event-bus";
import logger from "@/lib/logger";
import { isAgentOwnerEligible } from "@/lib/api-key";
import { computeEffectivePermissions } from "@/lib/authz/permissions";
import { canActorAccessProject } from "@/services/project-access.service";
import { SWARM_WORKER_READ_PERMISSIONS, type SwarmWorkerAuthContext } from "@/lib/swarm-worker-guard";
import { SWARM_WORKER_TRIGGER, hasSwarmToken, redactSwarmTurnPayload } from "@/services/swarm-turn-payload";
import type { Prisma } from "@/generated/prisma/client";
import type { AgentAuthContext } from "@/types/auth";

const credentialLogger = logger.child({ module: "swarm-credential.service" });

export const WORKER_TOKEN_PREFIX = "chw_";
/** `expiresAt = attempt deadline + grace`. */
export const WORKER_TOKEN_GRACE_MS = 10 * 60 * 1000;
const MAX_TOKEN_LENGTH = 256;
const MAX_ENDPOINT_LENGTH = 200;
const STALE_DEDUPE_WINDOW_MS = 60_000;

type Tx = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;
export type SwarmWorkerCredentialRow = Awaited<ReturnType<typeof prisma.swarmWorkerCredential.findFirstOrThrow>>;

export function hashWorkerToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * `<executor> · worker <n>` — the audit label of every worker action — plus
 * ` (delegated by <main agent>)` when the worker runs on another agent than the run's
 * main agent (add-swarm-cross-agent-delegation §7). Pass `delegatedBy` only then.
 */
export function swarmWorkerLabel(
  agentName: string | null | undefined,
  workerIndex: number | null | undefined,
  delegatedBy?: string | null,
): string {
  const label = `${agentName || "agent"} · worker ${workerIndex ?? "?"}`;
  return delegatedBy ? `${label} (delegated by ${delegatedBy})` : label;
}

/** The run's main agent, plus its name when it is not the executor (a delegated worker). */
export interface SwarmDelegator {
  initiatorAgentUuid: string;
  /** The main agent's name, or null when the worker is not delegated. */
  initiatorName: string | null;
}

type AgentNameReader = { agent: { findFirst: Tx["agent"]["findFirst"] } };

/**
 * Who delegated a worker: the run's main agent and, when it differs from the executor,
 * its name for the `(delegated by …)` label. One read, only for a delegated worker.
 */
export async function resolveSwarmDelegator(
  db: AgentNameReader,
  run: { companyUuid: string; mainAgentUuid: string },
  executorAgentUuid: string,
): Promise<SwarmDelegator> {
  if (run.mainAgentUuid === executorAgentUuid) return { initiatorAgentUuid: run.mainAgentUuid, initiatorName: null };
  const agent = await db.agent.findFirst({ where: { uuid: run.mainAgentUuid, companyUuid: run.companyUuid }, select: { name: true } });
  return { initiatorAgentUuid: run.mainAgentUuid, initiatorName: agent?.name || "agent" };
}

/**
 * Audit identity of a worker request, derived only from the credential-bound context and
 * the run's main agent: the actor is the executor (the credential's agent); Activity
 * `sessionName` and event `actorLabel` are the same `<executor> · worker <n>` label, with
 * ` (delegated by <main agent>)` for a delegated worker.
 */
export function swarmWorkerAudit(auth: SwarmWorkerAuthContext, delegator?: SwarmDelegator | null): {
  actorType: "agent";
  actorUuid: string;
  sessionName: string;
  actorLabel: string;
  runUuid: string;
  workerUuid: string;
  attempt: number;
  initiatorAgentUuid: string;
  executorAgentUuid: string;
} {
  const label = swarmWorkerLabel(auth.agentName, auth.swarmWorker.workerIndex, delegator?.initiatorName);
  return {
    actorType: "agent",
    actorUuid: auth.actorUuid,
    sessionName: label,
    actorLabel: label,
    runUuid: auth.swarmWorker.runUuid,
    workerUuid: auth.swarmWorker.workerUuid,
    attempt: auth.swarmWorker.attempt,
    initiatorAgentUuid: delegator?.initiatorAgentUuid ?? auth.actorUuid,
    executorAgentUuid: auth.actorUuid,
  };
}

// ===== Issue / expiry / revoke =====

export interface IssueCredentialInput {
  run: { uuid: string; companyUuid: string; projectUuid: string; workerTimeoutSec: number; dispatchWaitSec: number; mainAgentUuid?: string };
  worker: { uuid: string };
  attempt: number;
  agentUuid: string;
  /** The attempt deadline when known; otherwise a provisional one (queue wait + timeout). */
  deadlineAt?: Date | null;
  now?: Date;
}

/**
 * Mint the credential of one attempt inside the dispatcher's transaction. Returns the raw
 * token exactly once; the stored row carries only its hash and a display prefix.
 */
export async function issue(
  tx: Tx,
  input: IssueCredentialInput,
): Promise<{ raw: string; row: SwarmWorkerCredentialRow }> {
  const random = randomBytes(32).toString("base64url");
  const raw = `${WORKER_TOKEN_PREFIX}${random}`;
  const now = input.now ?? new Date();
  const deadline = input.deadlineAt
    ?? new Date(now.getTime() + (input.run.dispatchWaitSec + input.run.workerTimeoutSec) * 1000);
  // Record both owners at issue: owner-scoped revocations match them even after a reassignment.
  const mainAgentUuid = input.run.mainAgentUuid
    ?? (await tx.swarmRun.findFirst({ where: { uuid: input.run.uuid, companyUuid: input.run.companyUuid }, select: { mainAgentUuid: true } }))?.mainAgentUuid;
  const owners = await tx.agent.findMany({
    where: { companyUuid: input.run.companyUuid, uuid: { in: [...new Set([input.agentUuid, ...(mainAgentUuid ? [mainAgentUuid] : [])])] } },
    select: { uuid: true, ownerUuid: true },
  });
  const ownerOf = (uuid: string | undefined) => owners.find((agent) => agent.uuid === uuid)?.ownerUuid ?? null;
  const row = await tx.swarmWorkerCredential.create({
    data: {
      agentOwnerUuid: ownerOf(input.agentUuid),
      mainAgentOwnerUuid: ownerOf(mainAgentUuid),
      companyUuid: input.run.companyUuid,
      projectUuid: input.run.projectUuid,
      runUuid: input.run.uuid,
      workerUuid: input.worker.uuid,
      attempt: input.attempt,
      agentUuid: input.agentUuid,
      tokenHash: hashWorkerToken(raw),
      tokenPrefix: `${WORKER_TOKEN_PREFIX}${random.slice(0, 4)}`,
      expiresAt: new Date(deadline.getTime() + WORKER_TOKEN_GRACE_MS),
    },
  });
  return { raw, row };
}

/** At ack the real deadline is known: re-align the live credential to `deadline + grace`. */
export async function alignExpiryToDeadline(
  tx: Tx,
  scope: { companyUuid: string; workerUuid: string; attempt: number; deadlineAt: Date },
): Promise<number> {
  const { count } = await tx.swarmWorkerCredential.updateMany({
    where: { companyUuid: scope.companyUuid, workerUuid: scope.workerUuid, attempt: scope.attempt, revokedAt: null },
    data: { expiresAt: new Date(scope.deadlineAt.getTime() + WORKER_TOKEN_GRACE_MS) },
  });
  return count;
}

/**
 * Null the raw token in the swarm turn payload of every attempt matching `where` (the
 * plaintext copy the daemon picks up). Called with every revocation, so a token never
 * stays at rest once its attempt can no longer use it — whether the attempt was acked,
 * superseded, lost, timed out, cancelled or its run expired. Idempotent.
 */
export async function scrubAttemptTokens(tx: Tx, where: Prisma.SwarmAttemptWhereInput): Promise<number> {
  const attempts = await tx.swarmAttempt.findMany({
    where: { ...where, daemonSessionUuid: { not: null } },
    select: { daemonSessionUuid: true },
  });
  const sessionUuids = [...new Set(attempts.map((a) => a.daemonSessionUuid as string))];
  if (sessionUuids.length === 0) return 0;
  const turns = await tx.daemonSessionTurn.findMany({
    where: { sessionUuid: { in: sessionUuids }, trigger: SWARM_WORKER_TRIGGER },
    select: { uuid: true, operationPayload: true },
  });
  let scrubbed = 0;
  for (const turn of turns) {
    if (!hasSwarmToken(turn.operationPayload)) continue;
    await tx.daemonSessionTurn.update({
      where: { uuid: turn.uuid },
      data: { operationPayload: redactSwarmTurnPayload(turn.operationPayload) as Prisma.InputJsonValue },
    });
    scrubbed++;
  }
  return scrubbed;
}

/** Revoke the credential(s) of one attempt (retry / timeout / lost) and scrub its token. Idempotent. */
export async function revokeForAttempt(
  tx: Tx,
  scope: { companyUuid: string; workerUuid: string; attempt: number },
  now: Date = new Date(),
): Promise<number> {
  const { count } = await tx.swarmWorkerCredential.updateMany({
    where: { companyUuid: scope.companyUuid, workerUuid: scope.workerUuid, attempt: scope.attempt, revokedAt: null },
    data: { revokedAt: now },
  });
  await scrubAttemptTokens(tx, { companyUuid: scope.companyUuid, workerUuid: scope.workerUuid, attempt: scope.attempt });
  return count;
}

/** Revoke every live credential of a run, or of one of its workers, and scrub their tokens. Idempotent. */
export async function revokeForRun(
  tx: Tx,
  scope: { companyUuid: string; runUuid: string; workerUuid?: string },
  now: Date = new Date(),
): Promise<number> {
  const { count } = await tx.swarmWorkerCredential.updateMany({
    where: {
      companyUuid: scope.companyUuid,
      runUuid: scope.runUuid,
      ...(scope.workerUuid ? { workerUuid: scope.workerUuid } : {}),
      revokedAt: null,
    },
    data: { revokedAt: now },
  });
  await scrubAttemptTokens(tx, {
    companyUuid: scope.companyUuid,
    runUuid: scope.runUuid,
    ...(scope.workerUuid ? { workerUuid: scope.workerUuid } : {}),
  });
  return count;
}

// ===== Validation =====

export type StaleReason =
  | "revoked" | "expired" | "superseded" | "worker_terminal" | "run_not_running" | "worker_missing" | "agent_ineligible"
  // add-swarm-cross-agent-delegation §6: the main agent's or the executor's owner no longer
  // has ≥ viewer access to the run's project, checked on every request;
  | "project_access_lost"
  // the attempt was revoked by `revokeForExecutor` (its worker failed `executor_revoked`).
  | "executor_revoked";

/** Worker failure reason written by `revokeForExecutor` (swarm-revocation.service). */
export const EXECUTOR_REVOKED_REASON = "executor_revoked";

export type WorkerTokenValidation =
  | { ok: SwarmWorkerAuthContext }
  | { stale: SwarmWorkerCredentialRow; reason: StaleReason }
  | null;

const TERMINAL_WORKER = new Set(["succeeded", "failed", "cancelled"]);

async function terminateLostAccess(credential: SwarmWorkerCredentialRow, lostAgentUuid: string) {
  const { companyUuid, runUuid, workerUuid, attempt } = credential;
  const swarm = await import("./swarm-run.service");
  const revocation = await import("./swarm-revocation.service");
  const effect = await prisma.$transaction(async tx => {
    const run = await swarm.lockRun(tx, companyUuid, runUuid);
    const worker = await tx.swarmWorker.findFirst({ where: { companyUuid, runUuid, uuid: workerUuid } });
    if (!worker || worker.currentAttempt !== attempt || TERMINAL_WORKER.has(worker.status) || run.status !== "running") return;
    if (await revocation.isRevokedForRun({ companyUuid, agentUuid: lostAgentUuid, runCreatedAt: run.createdAt, runUuid }, tx)) return;
    if (await canActorAccessProject(companyUuid, { type: "agent", uuid: lostAgentUuid }, run.projectUuid, "viewer", tx)) return;
    let processMainLoss: (() => Promise<void>) | undefined;
    if (lostAgentUuid === run.mainAgentUuid) {
      const agent = await tx.agent.findFirst({ where: { companyUuid, uuid: lostAgentUuid } });
      if (agent?.ownerUuid) {
        const queued = await revocation.revokeForExecutor(tx, { companyUuid, ownerUuid: agent.ownerUuid, projectUuid: run.projectUuid, source: "project_access" });
        processMainLoss = queued.afterCommit;
      }
    }
    const ended = await revocation.terminateWorkerForRevocation(tx, { run, worker, attempt, source: "project_access" });
    const completed = await swarm.maybeComplete(tx, run);
    return async () => {
      await swarm.afterCommit(run, { completed, interrupt: ended ? [ended] : [] });
      await processMainLoss?.();
    };
  });
  await effect?.();
}

/**
 * Resolve a `chw_` bearer token. `null` for an unknown hash (write nothing); `stale` for a
 * known credential that no longer authenticates (revoked, expired, superseded attempt,
 * terminal worker, ended run, removed or ineligible agent, lost project access of either
 * owner, revoked executor); `ok` otherwise, with an agent context whose permissions are the
 * agent's own ∩ the five `:read` bits.
 */
export async function validateWorkerToken(raw: string, now: Date = new Date()): Promise<WorkerTokenValidation> {
  if (!raw.startsWith(WORKER_TOKEN_PREFIX) || raw.length > MAX_TOKEN_LENGTH) return null;
  const credential = await prisma.swarmWorkerCredential.findUnique({ where: { tokenHash: hashWorkerToken(raw) } });
  if (!credential) return null;
  const stale = (reason: StaleReason) => ({ stale: credential, reason });
  const { companyUuid } = credential;
  if (credential.revokedAt) {
    // The revocation marker of `revokeForExecutor`: the worker failed `executor_revoked`
    // for this very attempt — or its termination is still pending (phase one revoked the
    // credential first) and a ledger row matches the executor or the main agent.
    const [revokedWorker, revokedRun] = await Promise.all([
      prisma.swarmWorker.findFirst({
        where: { uuid: credential.workerUuid, companyUuid },
        select: { failureReason: true, currentAttempt: true },
      }),
      prisma.swarmRun.findFirst({ where: { uuid: credential.runUuid, companyUuid }, select: { mainAgentUuid: true, createdAt: true } }),
    ]);
    if (revokedWorker?.failureReason === EXECUTOR_REVOKED_REASON && revokedWorker.currentAttempt === credential.attempt) return stale("executor_revoked");
    if (revokedRun) {
      const { isRevokedForRun } = await import("./swarm-revocation.service");
      for (const agentUuid of new Set([credential.agentUuid, revokedRun.mainAgentUuid])) {
        if (await isRevokedForRun({ companyUuid, agentUuid, runCreatedAt: revokedRun.createdAt, runUuid: credential.runUuid })) return stale("executor_revoked");
      }
    }
    return stale("revoked");
  }
  if (credential.expiresAt.getTime() <= now.getTime()) return stale("expired");

  const [worker, run, agent] = await Promise.all([
    prisma.swarmWorker.findFirst({
      where: { uuid: credential.workerUuid, runUuid: credential.runUuid, companyUuid },
      select: { index: true, status: true, currentAttempt: true },
    }),
    prisma.swarmRun.findFirst({
      where: { uuid: credential.runUuid, companyUuid },
      select: { status: true, rootIdeaUuid: true, projectUuid: true, mainAgentUuid: true, createdAt: true },
    }),
    prisma.agent.findFirst({
      where: { uuid: credential.agentUuid, companyUuid },
      select: { uuid: true, companyUuid: true, name: true, roles: true, permissions: true, ownerUuid: true },
    }),
  ]);
  if (!worker || !run) return stale("worker_missing");
  if (worker.currentAttempt !== credential.attempt) return stale("superseded");
  if (TERMINAL_WORKER.has(worker.status)) return stale("worker_terminal");
  if (run.status !== "running") return stale("run_not_running");
  const { isRevokedForRun } = await import("./swarm-revocation.service");
  for (const agentUuid of new Set([credential.agentUuid, run.mainAgentUuid])) {
    if (await isRevokedForRun({ companyUuid, agentUuid, runCreatedAt: run.createdAt, runUuid: credential.runUuid })) return stale("executor_revoked");
  }
  if (!agent || !(await isAgentOwnerEligible(agent))) return stale("agent_ineligible");
  // Both owners — the main agent's (A) and the executor's (B) — must still see the
  // project. Agents resolve to their owner's membership, so this is the owner check.
  const subjects = [...new Set([run.mainAgentUuid, agent.uuid])];
  for (const agentUuid of subjects) {
    if (!(await canActorAccessProject(companyUuid, { type: "agent", uuid: agentUuid }, run.projectUuid, "viewer"))) {
      // Permanent: the attempt's credential is revoked (and its token scrubbed) at the first
      // rejection, in its own small write BEFORE the heavier termination — so a failing
      // termination followed by a re-grant of access never revives it.
      try {
        await revokeForAttempt(prisma, { companyUuid, workerUuid: credential.workerUuid, attempt: credential.attempt }, now);
      } catch (err) {
        credentialLogger.error({ err, credentialUuid: credential.uuid }, "Failed to revoke a worker credential after confirmed project access loss");
      }
      try {
        await terminateLostAccess(credential, agentUuid);
      } catch (err) {
        credentialLogger.error({ err, credentialUuid: credential.uuid }, "Failed to terminate a worker after confirmed project access loss");
      }
      return stale("project_access_lost");
    }
  }

  const effective = computeEffectivePermissions(agent.roles, agent.permissions);
  const context: AgentAuthContext = {
    type: "agent",
    companyUuid,
    actorUuid: agent.uuid,
    // No role presets: a worker's capability is exactly the read bits below plus its
    // own attempt's worker tools.
    roles: [],
    permissions: SWARM_WORKER_READ_PERMISSIONS.filter((permission) => effective.has(permission)),
    ownerUuid: agent.ownerUuid ?? undefined,
    agentName: agent.name,
    swarmWorker: {
      runUuid: credential.runUuid,
      workerUuid: credential.workerUuid,
      attempt: credential.attempt,
      workerIndex: worker.index,
      credentialUuid: credential.uuid,
      rootIdeaUuid: run.rootIdeaUuid,
      projectUuid: credential.projectUuid,
    },
  };
  return { ok: context as SwarmWorkerAuthContext };
}

// ===== Stale-token audit =====

/**
 * Write one metadata-only `delivery_rejected_stale` event for a stale credential hitting a
 * worker entry point: run / worker / attempt come from the credential row, the payload
 * holds only the endpoint, body size and reason (never the body, token or hash).
 * Deduplicated per credential + endpoint per minute. Written under the run lock, and a
 * concurrent duplicate (P2002 on `dedupeKey`) is an idempotent success. Never throws —
 * the caller returns 401 regardless.
 */
export async function recordStaleRejection(
  credential: Pick<SwarmWorkerCredentialRow, "uuid" | "companyUuid" | "runUuid" | "workerUuid" | "attempt" | "agentUuid">,
  input: { endpoint: string; bodyBytes?: number | null; reason?: StaleReason; now?: Date },
): Promise<{ recorded: boolean }> {
  const now = input.now ?? new Date();
  const endpoint = input.endpoint.slice(0, MAX_ENDPOINT_LENGTH);
  const bucket = Math.floor(now.getTime() / STALE_DEDUPE_WINDOW_MS);
  const dedupeKey = `stale:${credential.uuid}:${endpoint}:${bucket}`;
  try {
    const { appendEvent, lockRun } = await import("@/services/swarm-run.service");
    const result = await prisma.$transaction(async (tx) => {
      const run = await lockRun(tx, credential.companyUuid, credential.runUuid);
      const [worker, agent, delegator] = await Promise.all([
        tx.swarmWorker.findFirst({ where: { uuid: credential.workerUuid, companyUuid: credential.companyUuid }, select: { index: true } }),
        tx.agent.findFirst({ where: { uuid: credential.agentUuid, companyUuid: credential.companyUuid }, select: { name: true } }),
        resolveSwarmDelegator(tx, run, credential.agentUuid),
      ]);
      const { duplicate } = await appendEvent(tx, run, {
        type: "delivery_rejected_stale",
        dedupeKey,
        actor: {
          actorType: "worker",
          actorUuid: credential.agentUuid,
          actorLabel: swarmWorkerLabel(agent?.name, worker?.index, delegator.initiatorName),
        },
        workerUuid: credential.workerUuid,
        attempt: credential.attempt,
        payload: {
          endpoint,
          bodyBytes: typeof input.bodyBytes === "number" && Number.isFinite(input.bodyBytes) ? input.bodyBytes : null,
          reason: input.reason ?? null,
          credentialUuid: credential.uuid,
        },
      });
      return { duplicate, run };
    }, { timeout: 20_000 });
    if (!result.duplicate) {
      eventBus.emitChange({
        companyUuid: result.run.companyUuid,
        projectUuid: result.run.projectUuid,
        entityType: "swarm_run",
        entityUuid: result.run.uuid,
        action: "updated",
      });
    }
    return { recorded: !result.duplicate };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : null;
    if (code !== "P2002") {
      credentialLogger.warn({ err: error, credentialUuid: credential.uuid }, "Failed to record stale swarm credential use");
    }
    return { recorded: false };
  }
}
