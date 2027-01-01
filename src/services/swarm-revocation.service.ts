import logger from "@/lib/logger";
import { computeProjectAccess, levelAtLeast, type ProjectAccessClient } from "@/services/project-access.service";
import { EXECUTOR_REVOKED_REASON, revokeForRun, scrubAttemptTokens } from "@/services/swarm-credential.service";
import { prisma } from "@/lib/prisma";
import { controlEventName, eventBus, type ControlEvent } from "@/lib/event-bus";
import { ApiError } from "@/lib/api-handler";

const revocationLogger = logger.child({ module: "swarm-revocation.service" });

type Tx = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;

export type ExecutorRevocationSource = "project_access" | "agent_deleted" | "owner_ineligible" | "api_key_revoked";

export interface ExecutorRevocationScope {
  companyUuid: string;
  /** The executor agent (agent deletion, API key revocation). */
  agentUuid?: string;
  /** Every agent of this owner (owner deletion / deactivation; with `projectUuid`: access loss). */
  ownerUuid?: string;
  /**
   * Project access loss of `ownerUuid` on these projects. Matches runs whose main agent OR
   * whose worker's executor belongs to the owner, and only when the owner — re-read inside
   * the transaction — no longer has ≥ viewer access (a public project, another membership
   * or a group role may still grant it).
   *
   * With neither `agentUuid` nor `ownerUuid` (source `project_access`): a project-wide
   * recompute for an ACL change that may affect owners other than the edited user — a
   * visibility change, a group move / deletion, the first explicit Admin ending the implicit
   * one. Every owner behind a live run of these projects (main agent or executor) is re-checked.
   */
  projectUuid?: string | readonly string[];
  source: ExecutorRevocationSource;
}

export interface ExecutorRevocationResult {
  /** Workers failed `executor_revoked`. */
  workerUuids: string[];
  /** Call after the transaction committed (never inside it). Never throws. */
  afterCommit(): Promise<void>;
}

const LIVE_WORKER_STATUSES = ["pending", "dispatched", "running", "retrying"];
const LIVE_RUN_STATUSES = ["requested", "pending_confirmation", "running", "aggregating"];
const NOOP: ExecutorRevocationResult = { workerUuids: [], afterCommit: async () => {} };

type StopRequest = Awaited<ReturnType<Tx["swarmStopRequest"]["findFirstOrThrow"]>>;

export async function enqueueStopRequests(tx: Tx, input: { companyUuid: string; projectUuids: string[]; reason: "project_deleted" | "group_deleted" }) {
  const { companyUuid, projectUuids, reason } = input;
  const runs = await tx.swarmRun.findMany({ where: { companyUuid, projectUuid: { in: projectUuids } }, select: { uuid: true }, orderBy: { uuid: "asc" } });
  if (!runs.length) return [];
  const { lockRun } = await import("./swarm-run.service");
  for (const run of runs) await lockRun(tx, companyUuid, run.uuid);
  const attempts = await tx.swarmAttempt.findMany({ where: { companyUuid, runUuid: { in: runs.map(run => run.uuid) }, connectionUuid: { not: null }, exitConfirmedAt: null } });
  const expiresAt = new Date(Date.now() + 86400_000);
  return tx.swarmStopRequest.createManyAndReturn({ data: attempts.map(row => ({
    companyUuid, executorAgentUuid: row.executorAgentUuid, connectionUuid: row.connectionUuid!,
    workerUuid: row.workerUuid, attempt: row.attempt, sessionId: row.sessionId, daemonSessionUuid: row.daemonSessionUuid, reason, expiresAt,
  })), skipDuplicates: true });
}

export async function sendStopRequests(rows: StopRequest[], now = new Date()) {
  for (const row of rows) {
    try {
      const claimed = await prisma.swarmStopRequest.updateMany({ where: { uuid: row.uuid, companyUuid: row.companyUuid, ackedAt: null, expiresAt: { gt: now }, sendCount: row.sendCount }, data: { sendCount: { increment: 1 }, lastSentAt: now } });
      if (!claimed.count) continue;
      const event: ControlEvent = { type: "control", command: "interrupt", entityType: "swarm_worker", entityUuid: row.workerUuid, targetConnectionUuid: row.connectionUuid, sessionId: row.sessionId, stopRequestUuid: row.uuid };
      eventBus.emit(controlEventName(row.connectionUuid), event);
    } catch (err) {
      revocationLogger.warn({ err, stopRequestUuid: row.uuid }, "Swarm stop send failed; request remains queued");
    }
  }
}

export async function resendPendingStops(connectionUuid?: string, now = new Date()) {
  const rows = await prisma.swarmStopRequest.findMany({ where: { connectionUuid, ackedAt: null, expiresAt: { gt: now } } });
  await sendStopRequests(rows.filter(row => connectionUuid || !row.lastSentAt || now.getTime() - row.lastSentAt.getTime() >= Math.min(2 ** row.sendCount, 30) * 60_000), now);
  if (!connectionUuid) {
    const lt = new Date(now.getTime() - 7 * 86400_000);
    await prisma.swarmStopRequest.deleteMany({ where: { OR: [{ ackedAt: { lt } }, { ackedAt: null, expiresAt: { lt } }] } });
  }
}

export async function acknowledgeStop(companyUuid: string, executorAgentUuid: string, uuid: string, outcome: unknown) {
  if (outcome !== "interrupted" && outcome !== "not_running") throw new ApiError("invalid_outcome", "Unknown stop outcome", 400);
  const where = { companyUuid, executorAgentUuid, uuid };
  const result = await prisma.swarmStopRequest.updateMany({ where: { ...where, ackedAt: null }, data: { ackedAt: new Date() } });
  if (!result.count && !await prisma.swarmStopRequest.findFirst({ where, select: { uuid: true } })) throw new ApiError("not_found", "Stop request not found", 404);
  return { accepted: true };
}

function projectList(value: ExecutorRevocationScope["projectUuid"]): string[] | null {
  if (value === undefined) return null;
  return [...new Set(typeof value === "string" ? [value] : value)];
}

async function ownerLostAccess(tx: Tx, companyUuid: string, ownerUuid: string, projectUuid: string): Promise<boolean> {
  const { level } = await computeProjectAccess(
    { type: "user", companyUuid, actorUuid: ownerUuid } as Parameters<typeof computeProjectAccess>[0],
    projectUuid,
    tx as unknown as ProjectAccessClient,
  );
  return !levelAtLeast(level, "viewer");
}

/**
 * A writable worker that STARTED, so its branch may hold a commit that was never merged. Kept
 * conservatively, even with no delivery: the worker reported a commit (any delivery with a
 * `commitSha`, accepted or late), a worktree was prepared for it, or an attempt was acked /
 * recorded a start HEAD. The server cannot see the branch's final HEAD: the executor daemon
 * reports it once the writer exited (`revoked_branch_head`, swarm-revoked-merge
 * `reportRetainedHead`). Until then the branch is retained pending verification and the owner
 * cannot authorise it. A worker that never started (no attempt reached the daemon) is not kept.
 */
export async function startedWritableBranch(
  tx: Tx,
  run: { uuid: string; companyUuid: string; mode: string },
  worker: { uuid: string; worktreeState: string | null; worktreePath: string | null },
): Promise<boolean> {
  if (run.mode !== "writable" || worker.worktreeState === "merged" || worker.worktreeState === "removed") return false;
  if (worker.worktreePath) return true;
  const delivered = await tx.swarmDelivery.findFirst({
    where: { companyUuid: run.companyUuid, runUuid: run.uuid, workerUuid: worker.uuid, commitSha: { not: null } },
    select: { uuid: true },
  });
  if (delivered) return true;
  const started = await tx.swarmAttempt.findFirst({
    where: { companyUuid: run.companyUuid, workerUuid: worker.uuid, OR: [{ startHead: { not: null } }, { ackAt: { not: null } }] },
    select: { uuid: true },
  });
  return !!started;
}

/**
 * The owners behind the live runs of `projects`: the main agents' and the live workers'
 * executors' owners, sorted for a stable lock order. Ownerless agents have no membership to
 * lose (and their worker tokens are already `agent_ineligible`).
 */
async function liveRunOwners(tx: Tx, companyUuid: string, projects: string[], cutoffAt: Date): Promise<string[]> {
  const runs = await tx.swarmRun.findMany({
    where: { companyUuid, status: { in: LIVE_RUN_STATUSES }, projectUuid: { in: projects }, createdAt: { lte: cutoffAt } },
    select: { uuid: true, mainAgentUuid: true, candidateAgentUuids: true },
  });
  if (runs.length === 0) return [];
  const live = await tx.swarmWorker.findMany({
    where: { companyUuid, runUuid: { in: runs.map((run) => run.uuid) } },
    select: { executorAgentUuid: true },
  });
  const agentUuids = [...new Set([...runs.flatMap((run) => [run.mainAgentUuid, ...run.candidateAgentUuids]), ...live.map((worker) => worker.executorAgentUuid)])];
  const agents = await tx.agent.findMany({ where: { companyUuid, uuid: { in: agentUuids } }, select: { ownerUuid: true } });
  return [...new Set(agents.map((agent) => agent.ownerUuid).filter((uuid): uuid is string => !!uuid))].sort();
}

function combine(results: ExecutorRevocationResult[]): ExecutorRevocationResult {
  const effective = results.filter((result) => result !== NOOP);
  if (effective.length === 0) return NOOP;
  return {
    workerUuids: effective.flatMap((result) => result.workerUuids),
    afterCommit: async () => {
      for (const result of effective) await result.afterCommit();
    },
  };
}

/**
 * Clock skew: `cutoffAt` is stamped by the DB clock while a run's `createdAt` is stamped by
 * the app clock (Prisma fills `@default(now())` client-side), so comparing the two directly
 * fails open when the app clock runs ahead. Every cutoff comparison therefore maps the app
 * timestamp onto the DB clock (or the cutoff onto the app clock) with the offset measured in
 * the same statement (`db now − app now`). No extra margin is added: it would fail closed on
 * a run legitimately created right after a revocation (e.g. a fresh run after an API key
 * rotation). The residual error is the statement latency (milliseconds), plus the skew
 * between app instances when the run was created on another instance.
 */
/**
 * `appNow − dbNow` in ms, measured in one statement. Add it to a DB-clock timestamp to place
 * it on this instance's app clock.
 */
export async function appClockOffsetMs(tx: Tx, appNow: Date = new Date()): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ ms: number | string }>>`
    SELECT (EXTRACT(EPOCH FROM (${appNow.toISOString()}::timestamp - timezone('UTC'::text, clock_timestamp()))) * 1000)::float8 AS "ms"`;
  return Number(row?.ms ?? 0);
}

/** `cutoffAt` (DB clock) mapped onto the app clock. */
export async function appCutoff(tx: Tx, cutoffAt: Date): Promise<Date> {
  return new Date(cutoffAt.getTime() + await appClockOffsetMs(tx));
}

/**
 * The latest revocation matching `agentUuid` in a run created at `runCreatedAt` (app clock):
 * an agent-scoped row for the agent, or an owner-scoped row for the agent's owner — its
 * current owner and, with `runUuid`, the owner recorded at issue on that run's credentials
 * (the executor's for its own credentials, the main agent's for every credential of the
 * run), so reassigning the agent to another owner never escapes an owner revocation.
 *
 * Project-scoped rows (`owner_projects` / `project_recompute`) are re-check markers, not
 * confirmed losses (the owner may keep access through a public project, another membership
 * or a group role), so they never match here. A confirmed project-access loss is made
 * permanent by revoking the affected credentials in a separate small write before the
 * heavier termination (`revokeScopeCredentials`, and `validateWorkerToken`'s lost-access path),
 * so a failed termination followed by a re-grant never revives an old `chw_` token.
 */
export async function revocationForRun(input: { companyUuid: string; agentUuid: string; runCreatedAt: Date; runUuid?: string | null }, tx: Tx = prisma) {
  const { companyUuid, agentUuid, runCreatedAt } = input;
  const runUuid = input.runUuid ?? null;
  const appNow = new Date();
  const [record] = await tx.$queryRaw<Array<{ source: ExecutorRevocationSource }>>`
    SELECT "source" FROM "SwarmExecutorRevocation"
    WHERE "companyUuid" = ${companyUuid}
      AND "cutoffAt" >= ${runCreatedAt.toISOString()}::timestamp
        + (timezone('UTC'::text, clock_timestamp()) - ${appNow.toISOString()}::timestamp)
      AND (("scopeKind" = 'agent' AND "agentUuid" = ${agentUuid})
        OR ("scopeKind" = 'owner' AND "ownerUuid" IN (
          SELECT "ownerUuid" FROM "Agent" WHERE "companyUuid" = ${companyUuid} AND "uuid" = ${agentUuid}
          UNION ALL
          SELECT c."agentOwnerUuid" FROM "SwarmWorkerCredential" c
          WHERE c."companyUuid" = ${companyUuid} AND c."runUuid" = ${runUuid}::text AND c."agentUuid" = ${agentUuid}
          UNION ALL
          SELECT c."mainAgentOwnerUuid" FROM "SwarmWorkerCredential" c
          JOIN "SwarmRun" r ON r."uuid" = c."runUuid" AND r."companyUuid" = c."companyUuid"
          WHERE c."companyUuid" = ${companyUuid} AND c."runUuid" = ${runUuid}::text AND r."mainAgentUuid" = ${agentUuid})))
    ORDER BY "cutoffAt" DESC LIMIT 1`;
  return record ?? null;
}

export async function isRevokedForRun(input: Parameters<typeof revocationForRun>[0], tx: Tx = prisma) {
  return !!await revocationForRun(input, tx);
}

export async function revokeForExecutor(tx: Tx, scope: ExecutorRevocationScope): Promise<ExecutorRevocationResult> {
  const projects = projectList(scope.projectUuid);
  if ((!scope.agentUuid && !scope.ownerUuid && !projects?.length) || (projects && (scope.agentUuid || !projects.length || scope.source !== "project_access"))) return NOOP;
  const deleted = scope.source === "agent_deleted" && scope.agentUuid ? await tx.agent.findFirst({ where: { companyUuid: scope.companyUuid, uuid: scope.agentUuid }, select: { name: true } }) : null;
  const row = await tx.swarmExecutorRevocation.create({ data: {
    agentName: deleted?.name,
    companyUuid: scope.companyUuid, agentUuid: scope.agentUuid, ownerUuid: scope.ownerUuid,
    projectUuids: projects ?? [], source: scope.source,
    scopeKind: scope.agentUuid ? "agent" : projects ? scope.ownerUuid ? "owner_projects" : "project_recompute" : "owner",
  } });
  const workerUuids: string[] = [];
  return { workerUuids, afterCommit: async () => {
    try {
      const result = await processExecutorRevocation(row.uuid);
      workerUuids.push(...result.workerUuids);
      await result.afterCommit();
    } catch (error) {
      revocationLogger.error({ err: error, recordUuid: row.uuid }, "Swarm revocation post-commit processing failed");
    }
  } };
}

/**
 * Retry backoff of a failed ledger row: 30 s × 2^(attempts − 1), the exponent clamped to
 * [0, 6], capped at 30 minutes. `sweepRevocations` selects due rows with the same formula
 * in SQL through `REVOCATION_BACKOFF_TABLE_MS`, so both agree.
 */
export function revocationBackoffMs(processAttempts: number): number {
  return Math.min(1_800_000, 30_000 * 2 ** Math.min(6, Math.max(0, processAttempts - 1)));
}

export async function processExecutorRevocation(uuid: string, now = new Date()): Promise<ExecutorRevocationResult> {
  const row = await prisma.swarmExecutorRevocation.findUnique({ where: { uuid } });
  if (!row || row.processedAt || (row.lastAttemptAt && now.getTime() - row.lastAttemptAt.getTime() < revocationBackoffMs(row.processAttempts))) return NOOP;
  const where = { uuid, companyUuid: row.companyUuid, processedAt: null, processAttempts: row.processAttempts };
  const scope: ExecutorRevocationScope = {
    companyUuid: row.companyUuid, agentUuid: row.agentUuid ?? undefined, ownerUuid: row.ownerUuid ?? undefined,
    projectUuid: ["owner_projects", "project_recompute"].includes(row.scopeKind) ? row.projectUuids : undefined,
    source: row.source as ExecutorRevocationSource,
  };
  try {
    // Phase one, its own small write: revoke the matched credentials before the heavier
    // termination, so a failing termination never leaves a usable token (and a later
    // re-grant of project access cannot revive it).
    const cutoffAt = await appCutoff(prisma, row.cutoffAt);
    await revokeScopeCredentials(prisma, scope, cutoffAt, now);
    return await prisma.$transaction(async (tx) => {
      if (!(await tx.swarmExecutorRevocation.updateMany({ where, data: { processAttempts: { increment: 1 }, lastAttemptAt: now } })).count) return NOOP;
      const result = await applyRevocation(tx, scope, cutoffAt, uuid, row.agentName);
      await tx.swarmExecutorRevocation.update({ where: { uuid }, data: { processedAt: now, lastError: null } });
      return result;
    }, { timeout: 30_000 });
  } catch (error) {
    const { redactSecrets } = await import("./swarm-run.service");
    const lastError = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 2000);
    revocationLogger.error({ uuid, scopeKind: row.scopeKind, lastError }, row.processAttempts >= 9 ? "swarm.revocation.stuck" : "swarm.revocation.failed");
    await prisma.swarmExecutorRevocation.updateMany({ where, data: { processAttempts: { increment: 1 }, lastAttemptAt: now, lastError } });
    return NOOP;
  }
}

/**
 * `revocationBackoffMs` for 0…7 attempts (the formula is constant from 7 on). The sweep's SQL
 * indexes this very table, so JS and SQL share one formula by construction.
 */
export const REVOCATION_BACKOFF_TABLE_MS: readonly number[] = Array.from({ length: 8 }, (_, attempts) => revocationBackoffMs(attempts));

export async function sweepRevocations(now: Date) {
  const pending = await prisma.$queryRaw<Array<{ uuid: string }>>`
    SELECT "uuid" FROM "SwarmExecutorRevocation"
    WHERE "processedAt" IS NULL AND ("lastAttemptAt" IS NULL OR
      "lastAttemptAt" + (${[...REVOCATION_BACKOFF_TABLE_MS]}::int[])[LEAST(7, GREATEST(0, "processAttempts")) + 1] * interval '1 millisecond'
        <= ${now.toISOString()}::timestamp)
    ORDER BY "lastAttemptAt" NULLS FIRST, "cutoffAt", "uuid" LIMIT 200`;
  // One failing row never aborts the batch: each row is processed (and its effects run) in isolation.
  for (const row of pending) {
    try {
      await (await processExecutorRevocation(row.uuid, now)).afterCommit();
    } catch (error) {
      revocationLogger.error({ err: error, recordUuid: row.uuid }, "swarm.revocation.sweep_row_failed");
    }
  }
  const count = await prisma.swarmExecutorRevocation.count({ where: { processedAt: null, processAttempts: { gte: 10 } } });
  if (count) revocationLogger.error({ count }, "swarm.revocation.stuck_count");
  await prisma.$executeRaw`
    DELETE FROM "SwarmExecutorRevocation" ledger
    WHERE ledger."processedAt" < ${now.toISOString()}::timestamp - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM "SwarmRun" run WHERE run."companyUuid" = ledger."companyUuid"
        AND run."createdAt" <= ledger."cutoffAt" + interval '1 hour' AND run."status" IN ('requested', 'pending_confirmation', 'running', 'aggregating'))`;
}

/**
 * The agents and live runs a non-recompute scope matches: the executor itself or every agent
 * of the owner, restricted (project scope) to the projects the owner — re-read now — has lost
 * ≥ viewer access to. `cutoffAt` is on the app clock (`appCutoff`). Null when nothing matches.
 */
async function resolveScopeTargets(tx: Tx, scope: ExecutorRevocationScope, cutoffAt: Date) {
  const { companyUuid } = scope;
  const projects = projectList(scope.projectUuid);
  if (projects && (!scope.ownerUuid || projects.length === 0)) return null;
  const agentUuids = new Set<string>(scope.agentUuid ? [scope.agentUuid] : []);
  if (scope.ownerUuid) {
    for (const agent of await tx.agent.findMany({ where: { companyUuid, ownerUuid: scope.ownerUuid }, select: { uuid: true } })) {
      agentUuids.add(agent.uuid);
    }
  }
  if (agentUuids.size === 0) return null;
  const agents = [...agentUuids];

  let lostProjects: string[] | null = null;
  if (projects) {
    lostProjects = [];
    for (const projectUuid of projects) {
      if (await ownerLostAccess(tx, companyUuid, scope.ownerUuid!, projectUuid)) lostProjects.push(projectUuid);
    }
    if (lostProjects.length === 0) return null;
  }

  const candidates = await tx.swarmRun.findMany({ where: {
    companyUuid, status: { in: LIVE_RUN_STATUSES }, createdAt: { lte: cutoffAt },
    ...(lostProjects ? { projectUuid: { in: lostProjects } } : {}),
    OR: [{ mainAgentUuid: { in: agents } }, { candidateAgentUuids: { hasSome: agents } }, { workers: { some: { executorAgentUuid: { in: agents } } } }],
  }, select: { uuid: true, mainAgentUuid: true }, orderBy: { uuid: "asc" } });
  return { agentUuids, agents, candidates };
}

/**
 * Phase one of a ledger row: revoke (and scrub) the live credentials the scope matches — every
 * credential of a run whose main agent matched, otherwise the matched executors' — in small
 * writes outside the termination transaction. Idempotent; returns the revoked count.
 */
export async function revokeScopeCredentials(db: Tx, scope: ExecutorRevocationScope, cutoffAt: Date, now: Date = new Date()): Promise<number> {
  const { companyUuid, source } = scope;
  const projects = projectList(scope.projectUuid);
  if (!scope.agentUuid && !scope.ownerUuid) {
    if (!projects || projects.length === 0 || source !== "project_access") return 0;
    let total = 0;
    for (const ownerUuid of await liveRunOwners(db, companyUuid, projects, cutoffAt)) {
      total += await revokeScopeCredentials(db, { companyUuid, ownerUuid, projectUuid: projects, source }, cutoffAt, now);
    }
    return total;
  }
  const targets = await resolveScopeTargets(db, scope, cutoffAt);
  if (!targets) return 0;
  let total = 0;
  for (const run of targets.candidates) {
    const agentFilter = targets.agentUuids.has(run.mainAgentUuid) ? {} : { agentUuid: { in: targets.agents } };
    const { count } = await db.swarmWorkerCredential.updateMany({
      where: { companyUuid, runUuid: run.uuid, revokedAt: null, ...agentFilter },
      data: { revokedAt: now },
    });
    if (count) {
      await scrubAttemptTokens(db, { companyUuid, runUuid: run.uuid,
        ...(targets.agentUuids.has(run.mainAgentUuid) ? {} : { executorAgentUuid: { in: targets.agents } }) });
    }
    total += count;
  }
  return total;
}

async function applyRevocation(tx: Tx, scope: ExecutorRevocationScope, cutoffAt: Date, recordUuid: string, deletedName: string | null = null): Promise<ExecutorRevocationResult> {
  const { companyUuid, source } = scope;
  const projects = projectList(scope.projectUuid);
  if (!scope.agentUuid && !scope.ownerUuid) {
    // Project-wide recompute: re-check every owner behind a live run of these projects.
    if (!projects || projects.length === 0 || source !== "project_access") return NOOP;
    const results: ExecutorRevocationResult[] = [];
    for (const ownerUuid of await liveRunOwners(tx, companyUuid, projects, cutoffAt)) {
      results.push(await applyRevocation(tx, { companyUuid, ownerUuid, projectUuid: projects, source }, cutoffAt, recordUuid));
    }
    return combine(results);
  }
  const targets = await resolveScopeTargets(tx, scope, cutoffAt);
  if (!targets) return NOOP;
  const { agentUuids, agents, candidates } = targets;
  const swarm = await import("@/services/swarm-run.service");
  const workerUuids: string[] = [];
  const effects: Array<() => Promise<void>> = [];
  for (const { uuid } of candidates) {
    const run = await swarm.lockRun(tx, companyUuid, uuid);
    if (!LIVE_RUN_STATUSES.includes(run.status)) continue;
    const main = agentUuids.has(run.mainAgentUuid);
    const workers = await tx.swarmWorker.findMany({ where: { companyUuid, runUuid: uuid, ...(main ? {} : { executorAgentUuid: { in: agents } }) }, orderBy: { index: "asc" } });
    const interrupt: import("./swarm-run.service").SwarmAttemptRef[] = [];
    if (["requested", "pending_confirmation"].includes(run.status)) {
      if (main) {
        interrupt.push(...await swarm.cancelInTx(tx, run, swarm.SYSTEM_ACTOR, "main_agent_revoked"));
        if (run.status === "requested") effects.push(() => swarm.notifyRequestCancelled(run, "main_agent_revoked", swarm.SYSTEM_ACTOR));
      } else {
        await tx.swarmRun.update({ where: { uuid }, data: { candidateAgentUuids: run.candidateAgentUuids.filter(id => !agentUuids.has(id)) } });
        for (const agentUuid of agents) {
          const workerIndexes = workers.filter(worker => worker.executorAgentUuid === agentUuid).map(worker => worker.index);
          if (!run.candidateAgentUuids.includes(agentUuid) && !workerIndexes.length) continue;
          const agent = await tx.agent.findFirst({ where: { companyUuid, uuid: agentUuid }, select: { name: true } });
          await swarm.appendEvent(tx, run, { type: run.status === "requested" ? "candidate_revoked" : "executor_revoked", actor: swarm.SYSTEM_ACTOR,
            dedupeKey: `revoke:${recordUuid}:${uuid}:${agentUuid}`, payload: { executorAgentUuid: agentUuid, executorAgentName: agent?.name ?? deletedName ?? agentUuid, workerIndexes, source } });
        }
      }
    } else {
      for (const worker of workers) {
        if (LIVE_WORKER_STATUSES.includes(worker.status)) {
          const ended = await terminateWorkerForRevocation(tx, { run, worker, attempt: worker.currentAttempt, source, deletedName: scope.agentUuid === worker.executorAgentUuid ? deletedName : null });
          if (ended) interrupt.push(ended);
          workerUuids.push(worker.uuid);
        } else if (!worker.revokedBranch && await startedWritableBranch(tx, run, worker)) {
          await tx.swarmWorker.update({ where: { uuid: worker.uuid }, data: { revokedBranch: true, worktreeState: "retained" } });
        }
      }
      if (run.status === "aggregating") interrupt.push(...await tx.swarmAttempt.findMany({ where: { companyUuid, runUuid: uuid, exitConfirmedAt: null, ...(main ? {} : { executorAgentUuid: { in: agents } }) } }));
    }
    const completed = run.status === "running" && await swarm.maybeComplete(tx, run);
    effects.push(() => swarm.afterCommit(run, { interrupt, completed }));
    if (main && (completed || run.status === "aggregating")) effects.push(async () => { await swarm.autoFinalizeStaleRuns({ revokedRun: { companyUuid, runUuid: uuid } }); });
  }
  return { workerUuids, afterCommit: async () => { for (const effect of effects) await effect(); } };
}

export async function terminateWorkerForRevocation(tx: Tx, input: {
  run: Awaited<ReturnType<Tx["swarmRun"]["findFirstOrThrow"]>>;
  worker: Awaited<ReturnType<Tx["swarmWorker"]["findFirstOrThrow"]>>;
  attempt: number; source: ExecutorRevocationSource; deletedName?: string | null;
}) {
  const { run, worker, source, attempt } = input;
  if (worker.currentAttempt !== attempt || !LIVE_WORKER_STATUSES.includes(worker.status)) return null;
  const swarm = await import("@/services/swarm-run.service");
  const revokedBranch = await startedWritableBranch(tx, run, worker);
  const agent = await tx.agent.findFirst({ where: { uuid: worker.executorAgentUuid, companyUuid: run.companyUuid }, select: { name: true } });
  const payload = { source, executorAgentUuid: worker.executorAgentUuid, executorAgentName: agent?.name ?? input.deletedName ?? worker.executorAgentUuid, workerIndexes: [worker.index], revokedBranch,
    ...(revokedBranch ? { branch: worker.branch, path: worker.worktreePath, pendingVerification: true } : {}) };
  await swarm.transitionWorker(tx, run, worker, "failed", { actor: swarm.SYSTEM_ACTOR, reason: EXECUTOR_REVOKED_REASON, payload, data: revokedBranch ? { revokedBranch, worktreeState: "retained" } : undefined });
  const ended = await swarm.endActiveAttempts(tx, run, "failed", worker.uuid, EXECUTOR_REVOKED_REASON);
  await revokeForRun(tx, { companyUuid: run.companyUuid, runUuid: run.uuid, workerUuid: worker.uuid });
  await swarm.appendEvent(tx, run, { type: "executor_revoked", dedupeKey: `executor-revoked:${worker.uuid}:${attempt}`, actor: swarm.SYSTEM_ACTOR,
    workerUuid: worker.uuid, attempt: attempt || null, payload });
  return ended.find(row => row.attempt === attempt) ?? null;
}
