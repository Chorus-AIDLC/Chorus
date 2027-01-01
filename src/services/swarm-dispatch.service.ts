// src/services/swarm-dispatch.service.ts
// add-swarm-run-single-agent design §3.2 — swarm dispatch, daemon attempt lifecycle and
// the server-side sweeper.
//
// - `dispatchPending` starts attempts of `pending` / `retrying` workers on the run's FIXED
//   execution connection (the main agent's online `swarmWorker` connection on the run's
//   host + cwd). Each attempt is ONE transaction: bump the attempt, create SwarmAttempt
//   (`dispatched`, no deadline), revoke the previous attempt's credential, issue the new
//   one, and create the `swarm_worker` DaemonSessionTurn in session
//   `swarm:<workerUuid>:<attempt>` (directIdeaUuid = the run's root Idea) carrying
//   `operationPayload.swarm` (the only place the raw token ever lives).
// - `receivedAttempt` / `ackAttempt` / `reportAttemptExit` are the daemon's reports. The
//   caller must be the agent AND the connection that owns the attempt.
// - `sweepSwarm` (every 15 s, advisory-locked, `startSwarmSweeper` in instrumentation)
//   applies the lost / timeout / retry / dispatch-wait / budget / completion-outbox rules.
//
// Every event writer here holds the run lock (`lockRun`), so `appendEvent`'s dedupe check
// is race-free; the stale-token audit (swarm-credential.service) does the same.

import { isRevokedForRun, revocationForRun, sweepRevocations, resendPendingStops, terminateWorkerForRevocation } from "./swarm-revocation.service";
import { prisma } from "@/lib/prisma";
import { controlEventName, eventBus, type ControlEvent } from "@/lib/event-bus";
import logger from "@/lib/logger";
import { formatSwarmAnchor } from "@/lib/session-anchor";
import type { AuthContext } from "@/types/auth";
import { gitCommonDirOf, isEffectivelyOnline } from "@/services/daemon-connection.service";
import {
  createPendingTurn,
  publishTranscriptEvent,
  resolveOrCreateSession,
  type TurnView,
} from "@/services/daemon-session.service";
import { deliverTurnPing } from "@/services/daemon-instruction.service";
import { SWARM_READONLY_ONLY_CAPABILITY, resolveSwarmCapableConnection } from "@/services/notification-turn";
import { resolveSwarmCapableConnectionWith, resolveSwarmInstancePin } from "@/services/notification-turn";
import { alignExpiryToDeadline, issue, revokeForAttempt, scrubAttemptTokens } from "@/services/swarm-credential.service";
import { SWARM_WORKER_TRIGGER, type SwarmTurnPayload } from "@/services/swarm-turn-payload";
import {
  ACTIVE_ATTEMPT_STATUSES,
  SYSTEM_ACTOR,
  SwarmError,
  appendEvent,
  beginAttempt,
  computeUsage,
  emitRunChanged,
  failUndispatchedWorkers,
  failWorker,
  isTerminalWorker,
  lockRun,
  maybeComplete,
  deliverCompletion,
  autoFinalizeStaleRuns,
  expirePendingPlans,
  expireRequestedRuns,
  redriveCompletions,
  redriveRequestWakes,
  toAttemptDTO,
  transitionWorker,
  type EventActor,
  type SwarmAttemptDTO,
  type SwarmAttemptRef,
  type Tx,
} from "@/services/swarm-run.service";
import {
  DELEGATED_RETRY_GRACE_MS,
  isCountingWaitReason,
  type SwarmWaitReason,
} from "@/services/swarm-run.types";
import { buildSwarmDiagnostic, normalizeExitReason, type DaemonExitWakeError, type SwarmExitDiagnostic } from "@/lib/swarm-diagnostic";
import { composeSwarmWorkerPrompt } from "../../cli/swarm-prompt.mjs";

const dispatchLogger = logger.child({ module: "swarm-dispatch.service" });

// ===== Constants (design §3.2) =====

/** A `dispatched` attempt not `received` within this is lost. */
export const RECEIPT_GRACE_MS = 60_000;
/** A dispatched / received attempt whose connection was not seen for this long is lost. */
export const CONNECTION_GRACE_MS = 120_000;
/** A running attempt whose heartbeat (else ack) is older than this has stalled. */
export const HEARTBEAT_GRACE_MS = 90_000;
/**
 * Slack on top of the longest worker timeout before a connection whose queue made no
 * progress at all is judged wedged (`queue_stalled`).
 */
export const QUEUE_STALL_GRACE_MS = 5 * 60_000;
/** Completion events still undelivered after this are re-driven. */
export const COMPLETION_REDRIVE_AFTER_MS = 5_000;
export const SWARM_SWEEP_INTERVAL_MS = 15_000;
/** Arbitrary constant key for pg_try_advisory_xact_lock ("chorus-swarm-sweeper"). */
export const SWARM_SWEEPER_LOCK_KEY = 7_265_340_202;
export const SWARM_WORKER_CAPABILITY = "swarmWorker";
export { SWARM_READONLY_ONLY_CAPABILITY };
/** Control entity type of a swarm attempt (interrupt addressing). */
export const SWARM_CONTROL_ENTITY = "swarm_worker";
/** Control entity type of a whole swarm run (`swarm_cleanup` addressing, D9). */
export const SWARM_RUN_CONTROL_ENTITY = "swarm_run";

const READONLY_LEVELS = ["harness_sandbox", "tool_denylist", "credential_only"] as const;
const BUDGET_LEVELS = ["harness_native", "probe", "advisory"] as const;
const ISOLATION_LEVELS = ["full", "best_effort"] as const;
/** Exit reasons that end the worker instead of retrying it (a retry would hit the same wall). */
// Deterministic start failures: a retry would fail the same way.
// `worktree_dirty` / `start_head_diverged`: the reused worktree has uncommitted changes or a
// HEAD that no longer descends from baseSha; every retry would find the same tree.
// `writable_requires_yolo`: a chorus-mode daemon refused a writable attempt (it never
// escalates its permissions); a retry on the same daemon is refused the same way.
// add-swarm-cross-agent-delegation: `no_capable_daemon` (a delegated executor is offline at
// its FIRST dispatch; a retry waits up to the 240 s grace instead — harden-swarm-dispatch-
// resilience D2), `executor_repo_mismatch` (a writable executor outside A's repository) and
// `executor_revoked` (the executor lost its authority) end the worker; a retry never
// switches to another executor.
export const NON_RETRYABLE_EXIT_REASONS = new Set([
  "budget_exceeded", "not_a_git_repo", "worktree_conflict", "base_sha_unavailable", "worktree_dirty", "start_head_diverged",
  "writable_requires_yolo", "no_capable_daemon", "executor_repo_mismatch", "executor_revoked",
]);

type RunRow = Awaited<ReturnType<typeof prisma.swarmRun.findFirstOrThrow>>;
type WorkerRow = Awaited<ReturnType<typeof prisma.swarmWorker.findFirstOrThrow>>;
type AttemptRow = Awaited<ReturnType<typeof prisma.swarmAttempt.findFirstOrThrow>>;

interface ExecutionConnection {
  uuid: string;
  host: string;
  cwd: string | null;
  /** True when the worker had no fixed place yet and this dispatch fixes it on the worker. */
  fixes: boolean;
  /**
   * A writable delegation resolved the main agent's place as its repository reference while
   * the run had none: the dispatch fixes the run's place there too (A's workers follow it).
   */
  fixesRun?: { host: string; cwd: string | null };
  /**
   * harden-swarm-dispatch-resilience D3: a read-only retry moves off the worker's recorded
   * place (`from`). The dispatch overwrites the worker's place and logs `worker_place_changed`.
   */
  relocates?: { host: string | null; cwd: string | null };
}

function runTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(fn, { timeout: 20_000 });
}

function connectionActor(connectionUuid: string, label = "daemon"): EventActor {
  return { actorType: "connection", actorUuid: connectionUuid, actorLabel: label };
}

const isActive = (status: string) => (ACTIVE_ATTEMPT_STATUSES as readonly string[]).includes(status);

// ===== Interrupts =====

/** After commit: ask each live attempt's daemon to kill its process tree (fire-and-forget). */
export function interruptAttempts(_scope: { companyUuid: string; runUuid: string }, attempts: SwarmAttemptRef[]): void {
  for (const attempt of attempts) {
    if (!attempt.connectionUuid) continue;
    const event: ControlEvent = {
      type: "control",
      command: "interrupt",
      targetConnectionUuid: attempt.connectionUuid,
      entityType: SWARM_CONTROL_ENTITY,
      entityUuid: attempt.workerUuid,
      sessionId: attempt.sessionId,
    };
    try {
      eventBus.emit(controlEventName(attempt.connectionUuid), event);
    } catch (error) {
      dispatchLogger.warn({ err: error, attempt: attempt.uuid }, "Swarm interrupt control failed");
    }
  }
}

// ===== Executor worktree cleanup (harden-swarm-dispatch-resilience D9) =====

/**
 * The executors REVOKED for a run: never sent `swarm_cleanup` (their unmerged branches are
 * retained revoked branches awaiting the owner, and their daemon usually cannot authenticate;
 * they clean merged trees on their next startup pass). Backed by the
 * revocation predicate of harden-swarm-revocation-identity (its D1, "revoked for the run");
 * tests can override it through {@link setRevokedExecutorsForRun}.
 */
export type RevokedExecutorsForRun = (scope: { companyUuid: string; runUuid: string }) => Promise<ReadonlySet<string>> | ReadonlySet<string>;

/** Default: harden-swarm-revocation-identity D1 — an executor whose agent/owner revocation covers this run. */
const REVOKED_FOR_RUN: RevokedExecutorsForRun = async ({ companyUuid, runUuid }) => {
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid }, select: { createdAt: true } });
  if (!run) return new Set<string>();
  const executors = await prisma.swarmWorker.findMany({ where: { runUuid, companyUuid }, select: { executorAgentUuid: true }, distinct: ["executorAgentUuid"] });
  const revoked = new Set<string>();
  for (const { executorAgentUuid } of executors) {
    if (await isRevokedForRun({ companyUuid, agentUuid: executorAgentUuid, runCreatedAt: run.createdAt, runUuid })) revoked.add(executorAgentUuid);
  }
  return revoked;
};
let revokedExecutorsForRun: RevokedExecutorsForRun = REVOKED_FOR_RUN;

/** Test seam: override the predicate; `null` restores the real revocation predicate. */
export function setRevokedExecutorsForRun(predicate: RevokedExecutorsForRun | null): void {
  revokedExecutorsForRun = predicate ?? REVOKED_FOR_RUN;
}

/**
 * After a writable run's finalize (main agent or automatic) committed: send `swarm_cleanup`
 * for the run to the ONLINE `swarmWorker` connections, on the worker's execution host, of every
 * executor that ran a worker with a branch — the main agent included — except executors revoked
 * for the run. Best-effort and idempotent: offline connections are skipped (restart cleanup is
 * the fallback) and nothing is thrown. Returns the connections signalled.
 */
export async function notifyExecutorCleanup(scope: { companyUuid: string; runUuid: string }, now: Date = new Date()): Promise<string[]> {
  const sent: string[] = [];
  try {
    const run = await prisma.swarmRun.findFirst({ where: { uuid: scope.runUuid, companyUuid: scope.companyUuid } });
    if (!run || run.mode !== "writable") return sent;
    const workers = await prisma.swarmWorker.findMany({
      where: { runUuid: run.uuid, companyUuid: run.companyUuid, branch: { not: null } },
      select: { executorAgentUuid: true, executionHost: true },
    });
    const revoked = await revokedExecutorsForRun({ companyUuid: run.companyUuid, runUuid: run.uuid });
    const hostsOf = new Map<string, Set<string | null>>();
    for (const worker of workers) {
      if (revoked.has(worker.executorAgentUuid)) continue;
      const hosts = hostsOf.get(worker.executorAgentUuid) ?? new Set<string | null>();
      hosts.add(worker.executionHost ?? run.executionHost);
      hostsOf.set(worker.executorAgentUuid, hosts);
    }
    for (const [agentUuid, hosts] of hostsOf) {
      const rows = (await capableConnections(run, agentUuid)).filter(isOnline(now));
      for (const row of rows) {
        if (!hosts.has(row.host)) continue;
        const event: ControlEvent = {
          type: "control", command: "swarm_cleanup", targetConnectionUuid: row.uuid, entityType: SWARM_RUN_CONTROL_ENTITY, entityUuid: run.uuid,
        };
        try {
          eventBus.emit(controlEventName(row.uuid), event);
          sent.push(row.uuid);
        } catch (error) {
          dispatchLogger.warn({ err: error, runUuid: run.uuid, connectionUuid: row.uuid }, "Swarm cleanup control failed");
        }
      }
    }
  } catch (error) {
    dispatchLogger.warn({ err: error, runUuid: scope.runUuid }, "Swarm executor cleanup notification failed");
  }
  return sent;
}

function attemptRef(attempt: AttemptRow): SwarmAttemptRef {
  return {
    uuid: attempt.uuid,
    workerUuid: attempt.workerUuid,
    attempt: attempt.attempt,
    sessionId: attempt.sessionId,
    connectionUuid: attempt.connectionUuid,
  };
}

// ===== Connection selection =====

/** A worker's execution place for this dispatch pass. */
export type WorkerPlace =
  | { kind: "ready"; connection: ExecutionConnection }
  /**
   * The worker waits (counting toward its dispatch wait): `executor_offline` — no capable
   * connection of its executor (the main agent, or a delegate in retry grace);
   * `main_place_pending` — a writable delegate waits for the main agent's online place.
   */
  | { kind: "wait"; reason: Extract<SwarmWaitReason, "executor_offline" | "main_place_pending"> }
  /** End the worker now with a non-retryable reason (never waits, never dispatches). */
  | { kind: "fail"; reason: WorkerPlaceFailure; detail?: Record<string, unknown> };

export type WorkerPlaceFailure = "no_capable_daemon" | "executor_repo_mismatch" | "writable_requires_yolo";

type PlaceWorker = Pick<WorkerRow, "executorAgentUuid" | "executionHost" | "executionCwd"> &
  Partial<Pick<WorkerRow, "status" | "currentAttempt">>;

const offlineWait: WorkerPlace = { kind: "wait", reason: "executor_offline" };

interface ConnectionRow {
  uuid: string;
  host: string;
  cwd: string | null;
  status: string;
  lastSeenAt: Date;
  capabilities: string[];
}

const CONNECTION_SELECT = { uuid: true, host: true, cwd: true, status: true, lastSeenAt: true, capabilities: true } as const;

/** Every connection of `agentUuid` that declares `swarmWorker`, newest first. */
function capableConnections(run: RunRow, agentUuid: string, where: { host?: string; cwd?: string | null } = {}): Promise<ConnectionRow[]> {
  return prisma.daemonConnection.findMany({
    where: { companyUuid: run.companyUuid, agentUuid, capabilities: { has: SWARM_WORKER_CAPABILITY }, ...where },
    select: CONNECTION_SELECT,
    orderBy: { lastSeenAt: "desc" },
  });
}

const readyOn = (row: Pick<ConnectionRow, "uuid" | "host" | "cwd">, fixes: boolean, fixesRun?: { host: string; cwd: string | null }): WorkerPlace =>
  ({ kind: "ready", connection: { uuid: row.uuid, host: row.host, cwd: row.cwd, fixes, ...(fixesRun ? { fixesRun } : {}) } });

/**
 * The main agent's repository identity for a writable delegation: the host of the run's
 * place and the `gitCommonDir` its connection reports there. When the run has no fixed
 * place yet, A's capable writable connection (owner precedence) is the reference, and the
 * delegated dispatch fixes the run's place on it so A's own workers land in the same repo.
 * Null when A has no place at all (the delegated worker waits for it).
 */
async function mainRepoReference(
  run: RunRow,
  now: Date = new Date(),
): Promise<{ host: string; cwd: string | null; gitCommonDir: string | null; fixesRun: boolean } | null> {
  if (run.executionHost !== null) {
    // harden-swarm-dispatch-resilience D5: the main agent's ONLINE capable row at the run's
    // place, newest `lastSeenAt` first — never an offline row's possibly stale gitCommonDir.
    // With none online the delegate waits (`main_place_pending`) instead of comparing.
    const rows = await capableConnections(run, run.mainAgentUuid, { host: run.executionHost, cwd: run.executionCwd });
    const row = rows.find(isOnline(now));
    if (!row) {
      dispatchLogger.info(
        { runUuid: run.uuid, offlineRows: rows.length, newestOffline: rows[0]?.uuid ?? null },
        "Swarm writable delegation waits: the main agent has no online connection at the run's place",
      );
      return null;
    }
    return { host: run.executionHost, cwd: run.executionCwd, gitCommonDir: gitCommonDirOf(row.capabilities), fixesRun: false };
  }
  const found = await resolveSwarmCapableConnection({ ...mainLookup(run), agentUuid: run.mainAgentUuid, mode: "writable" });
  if (!found) return null;
  const row = await prisma.daemonConnection.findFirst({ where: { uuid: found.uuid, companyUuid: run.companyUuid }, select: { capabilities: true } });
  return { host: found.host, cwd: found.cwd, gitCommonDir: gitCommonDirOf(row?.capabilities), fixesRun: true };
}

function mainLookup(run: RunRow) {
  return {
    companyUuid: run.companyUuid,
    projectUuid: run.projectUuid,
    entityType: run.targetType as "task" | "idea" | "proposal",
    entityUuid: run.targetUuid,
    directIdeaUuid: run.rootIdeaUuid,
  };
}

/**
 * add-swarm-cross-agent-delegation §5 — the execution place of ONE worker, resolved from
 * its executor (`worker.executorAgentUuid`):
 *
 * - **Main agent (A)** — phase-1 rules: the online `swarmWorker` connection on the worker's
 *   fixed host + cwd (else the run's), or, when nothing is fixed yet, the first capable
 *   connection through the owner precedence (pin → Idea session → project cwd). No
 *   connection → `wait` (the dispatch-wait clock runs). A writable run never selects a
 *   `swarmReadonlyOnly` connection; when only such a connection is online in its place
 *   the worker fails `writable_requires_yolo`.
 * - **Delegated executor (B ≠ A)** — at FIRST dispatch never waits: no online capable
 *   connection fails the worker `no_capable_daemon` in the same pass; a delegated RETRY waits
 *   as `executor_offline` within the D1 grace (two deadlines). Readonly runs have no host / cwd
 *   constraint (B's own owner precedence picks). A writable run requires a non-readonly-only
 *   connection of B on the run's host whose reported `gitCommonDir` equals A's; a missing
 *   value on either side is a mismatch (`executor_repo_mismatch`), never silent.
 *
 * Once fixed (first dispatch) a worker only ever uses a connection in that place, and a
 * retry stays on the same executor. `cache` memoises the place per executor + fixed place
 * within one dispatch pass.
 */
export async function findWorkerPlace(
  run: RunRow,
  worker: PlaceWorker,
  now: Date = new Date(),
  cache?: Map<string, Promise<WorkerPlace>>,
): Promise<WorkerPlace> {
  const executor = worker.executorAgentUuid || run.mainAgentUuid;
  const delegated = executor !== run.mainAgentUuid;
  // D2 / D3: a retry (the worker already ran an attempt) waits instead of failing when its
  // delegated executor is offline, and a read-only retry may relocate.
  const retry = worker.status === "retrying" && (worker.currentAttempt ?? 0) >= 1;
  const fixedHost = worker.executionHost ?? (delegated ? null : run.executionHost);
  const fixedCwd = worker.executionHost !== null ? worker.executionCwd : delegated ? null : run.executionCwd;
  const key = JSON.stringify([executor, fixedHost, fixedHost === null ? null : fixedCwd, worker.executionHost === null, retry]);
  const cached = cache?.get(key);
  if (cached) return cached;
  const place = retry && run.mode === "readonly"
    ? resolveReadonlyRetryConnection({ run, worker, executorAgentUuid: executor }, now)
    : (delegated ? delegatedPlace : mainPlace)(run, { executor, fixedHost, fixedCwd, workerFixed: worker.executionHost !== null, retry }, now);
  cache?.set(key, place);
  return place;
}

interface PlaceInput {
  executor: string;
  fixedHost: string | null;
  fixedCwd: string | null;
  /** The worker itself already has a place (not just the run). */
  workerFixed: boolean;
  /** The worker is `retrying` after at least one attempt (D2: a delegate then waits). */
  retry: boolean;
}

/**
 * harden-swarm-dispatch-resilience D3 — the place of a READ-ONLY RETRY (a read-only worker has
 * no worktree, so its last place is a preference, not a constraint):
 *  1. an explicit instance pin that applies to the executor always wins: the pinned online
 *     capable connection (exactly like {@link resolveSwarmCapableConnection}), else wait;
 *  2. otherwise the executor's online capable connection at the worker's recorded place;
 *  3. otherwise its online capable connection by the remaining precedence (idea-session
 *     origin → owner project cwd → online-first), the pin step skipped.
 * Nothing → wait `executor_offline` (a delegate's retry grace runs). A move is marked
 * `relocates` so the dispatch records it (`worker_place_changed`). The shared wake selector is
 * not changed.
 */
export async function resolveReadonlyRetryConnection(
  input: { run: RunRow; worker: PlaceWorker; executorAgentUuid: string },
  now: Date = new Date(),
): Promise<WorkerPlace> {
  const { run, worker, executorAgentUuid } = input;
  const lookup = { ...mainLookup(run), agentUuid: executorAgentUuid, mode: "readonly" as const };
  const recorded = { host: worker.executionHost, cwd: worker.executionCwd };
  const at = (row: { uuid: string; host: string; cwd: string | null }): WorkerPlace => {
    const moved = recorded.host !== null && (row.host !== recorded.host || row.cwd !== recorded.cwd);
    return { kind: "ready", connection: { uuid: row.uuid, host: row.host, cwd: row.cwd, fixes: recorded.host === null, ...(moved ? { relocates: recorded } : {}) } };
  };
  // The shared selector judges presence by the wall clock; the dispatcher's `now` decides.
  const onlineNow = async (row: { uuid: string } | null) => {
    if (!row) return false;
    const [fresh] = await prisma.daemonConnection.findMany({ where: { uuid: row.uuid, companyUuid: run.companyUuid }, select: CONNECTION_SELECT });
    return !!fresh && isOnline(now)(fresh);
  };
  if (await resolveSwarmInstancePin(lookup)) {
    const pinned = await resolveSwarmCapableConnection(lookup);
    return pinned && (await onlineNow(pinned)) ? at(pinned) : offlineWait;
  }
  if (recorded.host !== null) {
    const [here] = (await capableConnections(run, executorAgentUuid, { host: recorded.host, cwd: recorded.cwd })).filter(isOnline(now));
    if (here) return at(here);
  }
  const other = await resolveSwarmCapableConnectionWith(lookup, { skipPin: true });
  return other && (await onlineNow(other)) ? at(other) : offlineWait;
}

const isOnline = (now: Date) => (row: ConnectionRow) => isEffectivelyOnline(row.status, row.lastSeenAt, now.getTime());
const writableUsable = (row: Pick<ConnectionRow, "capabilities">) => !row.capabilities.includes(SWARM_READONLY_ONLY_CAPABILITY);

async function mainPlace(run: RunRow, input: PlaceInput, now: Date): Promise<WorkerPlace> {
  const writable = run.mode === "writable";
  if (input.fixedHost === null) {
    const lookup = { ...mainLookup(run), agentUuid: input.executor };
    const found = await resolveSwarmCapableConnection({ ...lookup, mode: writable ? "writable" : "readonly" });
    if (found) return readyOn(found, true);
    const blocked = writable && !!(await resolveSwarmCapableConnection(lookup))?.readonlyOnly;
    return blocked ? { kind: "fail", reason: "writable_requires_yolo" } : offlineWait;
  }
  const online = (await capableConnections(run, input.executor, { host: input.fixedHost, cwd: input.fixedCwd })).filter(isOnline(now));
  const usable = writable ? online.filter(writableUsable) : online;
  if (usable[0]) return readyOn(usable[0], !input.workerFixed);
  return writable && online.length > 0 ? { kind: "fail", reason: "writable_requires_yolo" } : offlineWait;
}

async function delegatedPlace(run: RunRow, input: PlaceInput, now: Date): Promise<WorkerPlace> {
  const writable = run.mode === "writable";
  const detail = { executorAgentUuid: input.executor };
  // First dispatch: an offline delegate fails at once (`no_capable_daemon`). A retry waits
  // `executor_offline` instead, bounded by the 240 s grace from `offlineSince` (D2).
  const offline = (): WorkerPlace => (input.retry ? offlineWait : { kind: "fail", reason: "no_capable_daemon", detail });
  if (!writable && input.fixedHost === null) {
    const found = await resolveSwarmCapableConnection({ ...mainLookup(run), agentUuid: input.executor, mode: "readonly" });
    return found ? readyOn(found, true) : offline();
  }
  const online = (await capableConnections(run, input.executor)).filter(isOnline(now));
  const inPlace = input.fixedHost === null
    ? online
    : online.filter((row) => row.host === input.fixedHost && row.cwd === input.fixedCwd);
  if (inPlace.length === 0) return offline();
  if (!writable) return readyOn(inPlace[0], false);
  const usable = inPlace.filter(writableUsable);
  if (usable.length === 0) return { kind: "fail", reason: "writable_requires_yolo", detail };
  const reference = await mainRepoReference(run, now);
  // A has no (online) place: nothing fresh to compare the repository with. The worker waits
  // for the main agent's place (its dispatch wait bounds it); it never dispatches unchecked.
  if (!reference) return { kind: "wait", reason: "main_place_pending" };
  const onHost = usable.filter((row) => row.host === reference.host);
  const match = reference.gitCommonDir === null
    ? undefined
    : onHost.find((row) => gitCommonDirOf(row.capabilities) === reference.gitCommonDir);
  if (!match) {
    return {
      kind: "fail",
      reason: "executor_repo_mismatch",
      detail: {
        ...detail,
        executionHost: reference.host,
        mismatch: onHost.length === 0 ? "host"
          : reference.gitCommonDir === null ? "main_git_common_dir_missing"
          : onHost.every((row) => gitCommonDirOf(row.capabilities) === null) ? "executor_git_common_dir_missing"
          : "git_common_dir",
      },
    };
  }
  return readyOn(match, !input.workerFixed, reference.fixesRun ? { host: reference.host, cwd: reference.cwd } : undefined);
}

/**
 * The main agent's execution connection (phase-1 compatibility): A's online connection that
 * declares `swarmWorker` on the run's `executionHost` + `executionCwd`, or — with no fixed
 * place — the first capable one through the owner precedence. A writable run never selects
 * a `swarmReadonlyOnly` (chorus-mode) connection.
 */
export async function findExecutionConnection(run: RunRow, now: Date = new Date()): Promise<ExecutionConnection | null> {
  const place = await findWorkerPlace(run, { executorAgentUuid: run.mainAgentUuid, executionHost: null, executionCwd: null }, now);
  return place.kind === "ready" ? place.connection : null;
}

// ===== Dispatch =====

export interface DispatchedAttempt {
  attempt: SwarmAttemptDTO;
  turnUuid: string;
  sessionUuid: string;
  connectionUuid: string;
}

export interface DispatchResult {
  dispatched: DispatchedAttempt[];
}

/** True when the run's known usage passed its advisory token budget. */
async function budgetExceeded(run: RunRow): Promise<{ exceeded: boolean; known: number }> {
  if (run.budgetTokens === null) return { exceeded: false, known: 0 };
  const usage = await computeUsage(run.companyUuid, run);
  // The same count as the daemon's per-worker probe: input + output + cache creation.
  // Cache reads are billed (shown in knownTotalTokens) but never count against the budget.
  return { exceeded: usage.budgetCountedTokens > run.budgetTokens, known: usage.budgetCountedTokens };
}

/**
 * Advisory budget stop: one `budget_warning` event, then every `pending` / `retrying`
 * worker fails with `budget_exhausted` (no new attempt); running attempts continue.
 */
async function stopForBudget(run: RunRow, known: number): Promise<void> {
  const warned = await runTx(async (tx) => {
    const locked = await lockRun(tx, run.companyUuid, run.uuid);
    if (locked.status !== "running") return false;
    const { duplicate } = await appendEvent(tx, locked, {
      type: "budget_warning",
      dedupeKey: `budget:${run.uuid}`,
      actor: SYSTEM_ACTOR,
      payload: { budgetCountedTokens: known, budgetTokens: run.budgetTokens },
    });
    return !duplicate;
  });
  if (warned) emitRunChanged(run, "updated");
  await failUndispatchedWorkers(run.companyUuid, run.uuid, "budget_exhausted");
}

// ===== Wait reasons (harden-swarm-dispatch-resilience D1 / D4) =====

type WaitState = Pick<WorkerRow, "waitReason" | "dispatchWaitStartedAt" | "offlineSince">;

/**
 * The clocks of a worker entering (or staying in) `reason` at `now`:
 * - `dispatchWaitStartedAt` — null while `queued`; set to `now` when the worker moves from
 *   `queued` / null into a counting reason (a legacy timestamp is never inherited), kept across
 *   changes between counting reasons;
 * - `offlineSince` — set to `now` on entering `executor_offline`, kept while it stays there,
 *   cleared on any other reason.
 */
export function nextWaitState(current: WaitState, reason: SwarmWaitReason, now: Date): WaitState {
  const counting = isCountingWaitReason(reason);
  const wasCounting = isCountingWaitReason(current.waitReason);
  return {
    waitReason: reason,
    dispatchWaitStartedAt: !counting ? null : wasCounting ? current.dispatchWaitStartedAt ?? now : now,
    offlineSince: reason !== "executor_offline" ? null : current.waitReason === "executor_offline" ? current.offlineSince ?? now : now,
  };
}

const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
const sameWaitState = (a: WaitState, b: WaitState) =>
  a.waitReason === b.waitReason && sameTime(a.dispatchWaitStartedAt, b.dispatchWaitStartedAt) && sameTime(a.offlineSince, b.offlineSince);

/**
 * Record the wait reason of each still-undispatched worker of this pass, under the run lock
 * (D4 `recordWorkerWait`). A reason TRANSITION bumps the worker's `waitSeq` and writes one
 * `worker_waiting` event `{ workerUuid, executorAgentUuid, attempt, waitReason, seq }` (dedupe
 * `wait:<worker>:<attempt>:<seq>`); a pass that finds the stored reason writes nothing. The
 * legacy run-level `no_capable_daemon` event (now with `executorAgentUuid`) is written only when
 * a MAIN-AGENT worker newly waits `executor_offline`. Workers dispatched or ended since the
 * snapshot, or re-classified by a concurrent pass (their `waitSeq` moved past the snapshot's),
 * are left alone. Exported for the concurrency tests.
 */
export async function recordWorkerWaits(run: RunRow, waits: ReadonlyArray<{ worker: WorkerRow; reason: SwarmWaitReason }>, now: Date): Promise<void> {
  const changed = waits.filter(({ worker, reason }) => !sameWaitState(worker, nextWaitState(worker, reason, now)));
  if (changed.length === 0) return;
  const written = await runTx(async (tx) => {
    const locked = await lockRun(tx, run.companyUuid, run.uuid);
    if (locked.status !== "running") return false;
    const rows = await tx.swarmWorker.findMany({
      where: { companyUuid: run.companyUuid, runUuid: run.uuid, uuid: { in: changed.map((entry) => entry.worker.uuid) } },
    });
    const byUuid = new Map(rows.map((row) => [row.uuid, row]));
    let events = 0;
    let mainOffline: string | null = null;
    for (const { worker: snapshot, reason } of changed) {
      const current = byUuid.get(snapshot.uuid);
      if (!current || (current.status !== "pending" && current.status !== "retrying") || current.currentAttempt !== snapshot.currentAttempt) continue;
      // waitSeq CAS: a pass that classified a NEWER reason since this pass's snapshot bumped the
      // sequence — this pass's reason is stale and must not overwrite it (the next pass re-reads).
      if (current.waitSeq !== snapshot.waitSeq) continue;
      const next = nextWaitState(current, reason, now);
      if (sameWaitState(current, next)) continue;
      const transition = current.waitReason !== reason;
      const seq = transition ? current.waitSeq + 1 : current.waitSeq;
      const { count } = await tx.swarmWorker.updateMany({
        where: { uuid: current.uuid, companyUuid: run.companyUuid, status: current.status, currentAttempt: current.currentAttempt, waitSeq: current.waitSeq },
        data: { ...next, waitSeq: seq },
      });
      if (count === 0 || !transition) continue;
      const { duplicate } = await appendEvent(tx, locked, {
        type: "worker_waiting",
        dedupeKey: `wait:${current.uuid}:${current.currentAttempt}:${seq}`,
        actor: SYSTEM_ACTOR,
        workerUuid: current.uuid,
        attempt: current.currentAttempt || null,
        payload: { workerUuid: current.uuid, executorAgentUuid: current.executorAgentUuid, attempt: current.currentAttempt, waitReason: reason, seq },
      });
      if (!duplicate) events++;
      if (reason === "executor_offline" && current.executorAgentUuid === run.mainAgentUuid) mainOffline = current.executorAgentUuid;
    }
    if (mainOffline) {
      const attempts = await tx.swarmAttempt.count({ where: { runUuid: run.uuid, companyUuid: run.companyUuid } });
      const { duplicate } = await appendEvent(tx, locked, {
        type: "no_capable_daemon",
        // At most one per run until an attempt is dispatched again (legacy consumers).
        dedupeKey: attempts === 0 ? `no-daemon:${run.uuid}:start` : `no-daemon:${run.uuid}:${attempts}`,
        actor: SYSTEM_ACTOR,
        payload: { executionHost: locked.executionHost, executionCwd: locked.executionCwd, executorAgentUuid: mainOffline },
      });
      if (!duplicate) events++;
    }
    return events > 0;
  });
  if (written) emitRunChanged(run, "updated");
}

/**
 * Why a worker whose place was READY is still undispatched after the pass: a writable retry
 * whose previous writer's exit is unconfirmed waits `exit_confirm`; a worker another pass fixed
 * on a different place waits `executor_offline`; every other one waits for a free slot
 * (`maxWorkers`) — `queued`, which never counts toward the dispatch wait.
 */
async function readyWaitReason(run: RunRow, worker: WorkerRow, blocked: ReadonlyMap<string, SwarmWaitReason>): Promise<SwarmWaitReason> {
  if (worker.status === "retrying" && run.mode === "writable" && worker.currentAttempt > 0) {
    const previous = await prisma.swarmAttempt.findFirst({
      where: { workerUuid: worker.uuid, attempt: worker.currentAttempt, companyUuid: run.companyUuid },
      select: { exitConfirmedAt: true },
    });
    if (previous && !previous.exitConfirmedAt) return "exit_confirm";
  }
  return blocked.get(worker.uuid) ?? "queued";
}

/**
 * Start attempts for the run's `pending` / `retrying` workers while fewer than
 * `maxWorkers` attempts are active. Each worker dispatches to ITS executor's place
 * ({@link findWorkerPlace}, memoised per executor for this pass): a delegated executor
 * without a capable connection at FIRST dispatch (or, writable, outside A's repository)
 * fails its worker now; a delegated retry and the main agent's workers wait. Gates: the
 * advisory budget stop, and — for a writable `retrying` worker — the previous attempt's
 * confirmed exit (single writer per worktree). Every worker still undispatched at the end of
 * the pass records its wait reason (D1). Safe to call concurrently: each attempt is created
 * under the run lock.
 */
export async function dispatchPending(companyUuid: string, runUuid: string, options: { now?: Date } = {}): Promise<DispatchResult> {
  try { return await dispatchLiveRun(companyUuid, runUuid, options); }
  catch (error) {
    if (error instanceof SwarmError && error.swarmCode === "not_found") return { dispatched: [] };
    throw error;
  }
}

async function dispatchLiveRun(companyUuid: string, runUuid: string, options: { now?: Date }): Promise<DispatchResult> {
  const now = options.now ?? new Date();
  const result: DispatchResult = { dispatched: [] };
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid } });
  if (!run || run.status !== "running") return result;
  if (await isRevokedForRun({ companyUuid, agentUuid: run.mainAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid })) return result;
  const budget = await budgetExceeded(run);
  if (budget.exceeded) {
    await stopForBudget(run, budget.known);
    return result;
  }
  const undispatched = await prisma.swarmWorker.findMany({
    where: { runUuid, companyUuid, status: { in: ["pending", "retrying"] } },
    orderBy: { index: "asc" },
  });
  if (undispatched.length === 0) return result;
  const cache = new Map<string, Promise<WorkerPlace>>();
  const places = new Map<string, ExecutionConnection>();
  const waits: Array<{ worker: WorkerRow; reason: SwarmWaitReason }> = [];
  for (const worker of undispatched) {
    const place = await findWorkerPlace(run, worker, now, cache);
    if (place.kind === "ready") {
      places.set(worker.uuid, place.connection);
      continue;
    }
    if (place.kind === "wait") {
      waits.push({ worker, reason: place.reason });
      continue;
    }
    // A writable worker whose daemon (re)connected in chorus mode would refuse every
    // attempt, and a delegated executor offline at first dispatch never waits: end the
    // worker with a clear reason instead of dispatching it to fail (or letting it wait out
    // the dispatch window). `executor_repo_mismatch` keeps its own reason (never folded into
    // no_capable_daemon). The place was read outside the run lock: failWorker re-checks under
    // the lock that the worker is still undispatched on the same attempt (a concurrent pass
    // may have just dispatched it on a reconnected daemon — that live attempt must not be killed).
    await failWorker(companyUuid, worker.uuid, place.reason, SYSTEM_ACTOR, {
      undispatchedAttempt: worker.currentAttempt,
      ...(place.detail ? { payload: place.detail } : {}),
    });
  }
  const blocked = new Map<string, SwarmWaitReason>();
  while (places.size > 0) {
    const started = await runTx((tx) => dispatchOneInTx(tx, run, places, blocked));
    if (!started) break;
    places.delete(started.attempt.workerUuid);
    afterDispatchCommit(run, started);
    result.dispatched.push({
      attempt: toAttemptDTO(started.attempt),
      turnUuid: started.turn.uuid,
      sessionUuid: started.session.uuid,
      connectionUuid: started.connection.uuid,
    });
  }
  for (const worker of undispatched) {
    if (places.has(worker.uuid)) waits.push({ worker, reason: await readyWaitReason(run, worker, blocked) });
  }
  if (waits.length > 0) await recordWorkerWaits(run, waits, now);
  return result;
}

interface StartedAttempt {
  attempt: AttemptRow;
  session: { uuid: string; runtimeCwd: string | null };
  turn: TurnView;
  connection: ExecutionConnection;
}

async function dispatchOneInTx(
  tx: Tx,
  pre: RunRow,
  places: ReadonlyMap<string, ExecutionConnection>,
  blocked: Map<string, SwarmWaitReason>,
): Promise<StartedAttempt | null> {
  const run = await lockRun(tx, pre.companyUuid, pre.uuid);
  if (run.status !== "running") return null;
  if (await isRevokedForRun({ companyUuid: run.companyUuid, agentUuid: run.mainAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid }, tx)) return null;
  const active = await tx.swarmAttempt.count({
    where: { runUuid: run.uuid, companyUuid: run.companyUuid, status: { in: [...ACTIVE_ATTEMPT_STATUSES] } },
  });
  if (active >= run.maxWorkers) return null;
  const workers = await tx.swarmWorker.findMany({
    where: { runUuid: run.uuid, companyUuid: run.companyUuid, status: { in: ["pending", "retrying"] } },
    orderBy: { index: "asc" },
  });
  for (const worker of workers) {
    const revoked = await revocationForRun({ companyUuid: run.companyUuid, agentUuid: worker.executorAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid }, tx);
    if (revoked) {
      await terminateWorkerForRevocation(tx, { run, worker, attempt: worker.currentAttempt, source: revoked.source });
      await maybeComplete(tx, run);
      continue;
    }
    const connection = places.get(worker.uuid);
    if (!connection) continue;
    if (worker.currentAttempt >= run.maxAttemptsPerWorker) continue;
    if (!(await fixPlaceInTx(tx, run, worker, connection))) {
      // Another pass fixed a different place: only that place's connection may run it.
      blocked.set(worker.uuid, "executor_offline");
      continue;
    }
    if (worker.status === "retrying" && run.mode === "writable" && worker.currentAttempt > 0) {
      const previous = await tx.swarmAttempt.findFirst({
        where: { workerUuid: worker.uuid, attempt: worker.currentAttempt, companyUuid: run.companyUuid },
        select: { exitConfirmedAt: true },
      });
      // Single writer per worktree: wait until the old writer is confirmed gone.
      if (previous && !previous.exitConfirmedAt) continue;
    }
    return startAttemptInTx(tx, run, worker, connection);
  }
  return null;
}

/**
 * Under the run lock: fix the worker's place on its first dispatch (and, for the main agent
 * or a writable delegation's reference, the run-level place for compatibility). False when
 * another dispatcher fixed a different place first — only that place may be used.
 */
async function fixPlaceInTx(tx: Tx, run: RunRow, worker: WorkerRow, connection: ExecutionConnection): Promise<boolean> {
  const delegated = worker.executorAgentUuid !== run.mainAgentUuid;
  if (connection.relocates) return relocatePlaceInTx(tx, run, worker, connection, connection.relocates);
  const runPlace = connection.fixesRun ?? (!delegated && connection.fixes ? { host: connection.host, cwd: connection.cwd } : null);
  if (runPlace) {
    if (run.executionHost !== null) {
      if (run.executionHost !== runPlace.host || run.executionCwd !== runPlace.cwd) return false;
    } else {
      await tx.swarmRun.updateMany({
        where: { uuid: run.uuid, companyUuid: run.companyUuid, executionHost: null },
        data: { executionHost: runPlace.host, executionCwd: runPlace.cwd },
      });
      run.executionHost = runPlace.host;
      run.executionCwd = runPlace.cwd;
    }
  }
  if (worker.executionHost !== null) {
    return worker.executionHost === connection.host && worker.executionCwd === connection.cwd;
  }
  // Main-agent workers share the run's place once it is fixed.
  if (!delegated && run.executionHost !== null && (run.executionHost !== connection.host || run.executionCwd !== connection.cwd)) return false;
  await tx.swarmWorker.updateMany({
    where: { uuid: worker.uuid, companyUuid: run.companyUuid, executionHost: null },
    data: { executionHost: connection.host, executionCwd: connection.cwd },
  });
  worker.executionHost = connection.host;
  worker.executionCwd = connection.cwd;
  return true;
}

/**
 * D3: a read-only retry moves to another place of its executor. Under the lock the worker must
 * still be at the recorded place the selector saw (else another pass moved it first). The
 * worker's place is overwritten and `worker_place_changed` records the move; the run's place is
 * set only when it has none yet.
 */
async function relocatePlaceInTx(
  tx: Tx,
  run: RunRow,
  worker: WorkerRow,
  connection: ExecutionConnection,
  from: { host: string | null; cwd: string | null },
): Promise<boolean> {
  if (run.mode !== "readonly") return false;
  if (worker.executionHost !== from.host || worker.executionCwd !== from.cwd) {
    return worker.executionHost === connection.host && worker.executionCwd === connection.cwd;
  }
  const { count } = await tx.swarmWorker.updateMany({
    where: { uuid: worker.uuid, companyUuid: run.companyUuid, executionHost: from.host, executionCwd: from.cwd },
    data: { executionHost: connection.host, executionCwd: connection.cwd },
  });
  if (count === 0) return false;
  worker.executionHost = connection.host;
  worker.executionCwd = connection.cwd;
  if (run.executionHost === null && worker.executorAgentUuid === run.mainAgentUuid) {
    await tx.swarmRun.updateMany({
      where: { uuid: run.uuid, companyUuid: run.companyUuid, executionHost: null },
      data: { executionHost: connection.host, executionCwd: connection.cwd },
    });
    run.executionHost = connection.host;
    run.executionCwd = connection.cwd;
  }
  await appendEvent(tx, run, {
    type: "worker_place_changed",
    dedupeKey: `place:${worker.uuid}:${worker.currentAttempt + 1}`,
    actor: SYSTEM_ACTOR,
    workerUuid: worker.uuid,
    attempt: worker.currentAttempt + 1,
    payload: {
      workerUuid: worker.uuid,
      attempt: worker.currentAttempt + 1,
      executorAgentUuid: worker.executorAgentUuid,
      from: { host: from.host, cwd: from.cwd },
      to: { host: connection.host, cwd: connection.cwd },
    },
  });
  return true;
}

function workerBranch(run: RunRow, worker: WorkerRow): string | null {
  if (run.mode !== "writable") return null;
  return worker.branch ?? `chorus/swarm/${run.uuid.slice(0, 8)}/w${worker.index}`;
}

async function startAttemptInTx(tx: Tx, run: RunRow, worker: WorkerRow, connection: ExecutionConnection): Promise<StartedAttempt> {
  const attempt = await beginAttempt(tx, run, worker, { connectionUuid: connection.uuid });
  if (attempt.attempt > 1) {
    await revokeForAttempt(tx, { companyUuid: run.companyUuid, workerUuid: worker.uuid, attempt: attempt.attempt - 1 });
  }
  // The executor owns the credential, the session and the worktree report (design §5).
  const executor = worker.executorAgentUuid;
  const { raw } = await issue(tx, { run, worker, attempt: attempt.attempt, agentUuid: executor });
  const branch = workerBranch(run, worker);
  if (branch && worker.branch !== branch) {
    await tx.swarmWorker.updateMany({ where: { uuid: worker.uuid, companyUuid: run.companyUuid }, data: { branch } });
  }
  const sessionId = formatSwarmAnchor(worker.uuid, attempt.attempt);
  const runtimeCwd = worker.executionCwd ?? connection.cwd ?? null;
  const swarm: SwarmTurnPayload["swarm"] = {
    version: 1,
    runUuid: run.uuid,
    workerUuid: worker.uuid,
    workerIndex: worker.index,
    attempt: attempt.attempt,
    attemptUuid: attempt.uuid,
    sessionId,
    rootIdeaUuid: run.rootIdeaUuid,
    projectUuid: run.projectUuid,
    mode: run.mode as "readonly" | "writable",
    baseSha: run.baseSha,
    branch,
    writeScope: worker.writeScope,
    reportExecutionCapability: true,
    timeoutSec: run.workerTimeoutSec,
    budget: {
      workerBudgetTokens: run.workerBudgetTokens,
      workerBudgetUsd: run.workerBudgetUsd === null ? null : Number(run.workerBudgetUsd),
    },
    token: raw,
  };
  const session = await resolveOrCreateSession({
    companyUuid: run.companyUuid,
    agentUuid: executor,
    sessionId,
    directIdeaUuid: run.rootIdeaUuid,
    originConnectionUuid: connection.uuid,
    runtimeCwd,
    title: `Swarm worker ${worker.index} · attempt ${attempt.attempt}`,
  }, tx);
  const promptText = composeSwarmWorkerPrompt({
    swarm,
    runGoal: run.goal,
    workerGoal: worker.goal,
    expectedOutput: worker.expectedOutput,
    input: worker.input,
    targetType: run.targetType,
    targetUuid: run.targetUuid,
  });
  const turn = await createPendingTurn({
    sessionUuid: session.uuid,
    trigger: SWARM_WORKER_TRIGGER,
    promptText,
    operationPayload: { swarm },
    wakeTargetConnectionUuid: connection.uuid,
    wakeRuntimeCwd: runtimeCwd,
  }, tx);
  const updated = await tx.swarmAttempt.update({
    where: { uuid: attempt.uuid },
    data: { daemonSessionUuid: session.uuid },
  });
  if (executor !== run.mainAgentUuid) {
    await appendEvent(tx, run, {
      type: "swarm_delegation_dispatched",
      dedupeKey: `delegation:${attempt.uuid}`,
      actor: SYSTEM_ACTOR,
      workerUuid: worker.uuid,
      attempt: attempt.attempt,
      payload: {
        initiatorAgentUuid: run.mainAgentUuid,
        executorAgentUuid: executor,
        connectionUuid: connection.uuid,
        executionHost: connection.host,
        executionCwd: worker.executionCwd ?? connection.cwd ?? null,
      },
    });
  }
  return { attempt: updated, session: { uuid: session.uuid, runtimeCwd: session.runtimeCwd ?? null }, turn, connection };
}

function afterDispatchCommit(run: RunRow, started: StartedAttempt): void {
  publishTranscriptEvent({
    companyUuid: run.companyUuid,
    sessionUuid: started.session.uuid,
    trigger: "turn_created",
    turn: started.turn,
    messages: [],
  });
  deliverTurnPing({
    companyUuid: run.companyUuid,
    originConnectionUuid: started.connection.uuid,
    turnUuid: started.turn.uuid,
    runtimeCwd: started.session.runtimeCwd,
  });
  emitRunChanged(run, "updated");
}

// ===== Retry / fail of one ended attempt =====

export interface EndAttemptOptions {
  attemptStatus: "lost" | "timed_out" | "failed";
  reason: string;
  eventType: string;
  actor: EventActor;
  retryable?: boolean;
  data?: { exitConfirmedAt?: Date };
  /** Extra metadata for the end event (e.g. the daemon's reported cost / tokens). */
  payload?: Record<string, unknown>;
  /**
   * The redacted exit diagnostic (§7). Every end event carries one: a server-side end
   * (lost / timed out / revoked) without a daemon report gets `{ exitCode: null,
   * signal: null, reason, summary: null }`.
   */
  diagnostic?: SwarmExitDiagnostic | null;
}

export type EndAttemptOutcome = "retrying" | "failed" | "ended" | "noop";

/**
 * End one attempt and, when it is the worker's live current attempt, decide in the SAME
 * transaction: retry (`retrying`, new dispatch-wait clock) while attempts remain, else
 * `failed` / `attempts_exhausted`. The attempt's credential is revoked here, so a worker
 * in `retrying` never holds a valid token for its current attempt.
 */
export async function retryOrFailInTx(
  tx: Tx,
  run: RunRow,
  attempt: AttemptRow,
  options: EndAttemptOptions,
): Promise<{ outcome: EndAttemptOutcome; completed: boolean }> {
  const now = new Date();
  const { count } = await tx.swarmAttempt.updateMany({
    where: { uuid: attempt.uuid, companyUuid: run.companyUuid, status: { in: [...ACTIVE_ATTEMPT_STATUSES] } },
    data: { status: options.attemptStatus, endedAt: now, failureReason: options.reason, ...options.data },
  });
  if (count === 0) return { outcome: "noop", completed: false };
  await revokeForAttempt(tx, { companyUuid: run.companyUuid, workerUuid: attempt.workerUuid, attempt: attempt.attempt }, now);
  await appendEvent(tx, run, {
    type: options.eventType,
    dedupeKey: `attempt-end:${attempt.uuid}`,
    actor: options.actor,
    workerUuid: attempt.workerUuid,
    attempt: attempt.attempt,
    payload: {
      ...options.payload,
      from: attempt.status,
      to: options.attemptStatus,
      reason: options.reason,
      diagnostic: options.diagnostic ?? buildSwarmDiagnostic({ reason: options.reason }),
    },
  });
  const worker = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: attempt.workerUuid, companyUuid: run.companyUuid } });
  const live = worker.status === "dispatched" || worker.status === "running";
  if (run.status !== "running" || worker.currentAttempt !== attempt.attempt || !live) {
    return { outcome: "ended", completed: false };
  }
  const retryable = options.retryable !== false;
  if (retryable && worker.currentAttempt < run.maxAttemptsPerWorker) {
    await transitionWorker(tx, run, worker, "retrying", {
      actor: options.actor,
      reason: options.reason,
      payload: { reason: options.reason, attemptStatus: options.attemptStatus },
    });
    return { outcome: "retrying", completed: false };
  }
  await transitionWorker(tx, run, worker, "failed", {
    actor: options.actor,
    reason: retryable ? "attempts_exhausted" : options.reason,
    payload: { attemptReason: options.reason },
  });
  return { outcome: "failed", completed: await maybeComplete(tx, run) };
}

async function afterAttemptEnded(run: RunRow, attempt: AttemptRow, result: { outcome: EndAttemptOutcome; completed: boolean }): Promise<void> {
  if (result.outcome === "noop") return;
  emitRunChanged(run, "updated");
  interruptAttempts({ companyUuid: run.companyUuid, runUuid: run.uuid }, [attemptRef(attempt)]);
  if (result.completed) {
    try {
      await deliverCompletion(run.companyUuid, run.uuid);
    } catch (error) {
      dispatchLogger.error({ err: error, runUuid: run.uuid }, "Swarm completion delivery failed; sweeper will retry");
    }
  }
}

// ===== Daemon reports (agent key + owning connection) =====

interface OwnedAttempt {
  attempt: AttemptRow;
  connection: { uuid: string; host: string };
}

/** The attempt, provided the caller is its run's agent AND its owning connection; else 404. */
async function loadOwnedAttempt(auth: AuthContext, attemptUuid: string, connectionUuid: string): Promise<OwnedAttempt> {
  if (auth.type !== "agent") throw new SwarmError("forbidden", "Only the daemon's agent key can report a swarm attempt");
  const attempt = await prisma.swarmAttempt.findFirst({ where: { uuid: attemptUuid, companyUuid: auth.companyUuid } });
  const connection = attempt && attempt.connectionUuid === connectionUuid
    ? await prisma.daemonConnection.findFirst({
        where: { uuid: connectionUuid, companyUuid: auth.companyUuid, agentUuid: auth.actorUuid },
        select: { uuid: true, host: true },
      })
    : null;
  if (!attempt || !connection) throw new SwarmError("attempt_not_found", "Swarm attempt not found");
  return { attempt, connection };
}

export interface AttemptReportResult {
  attempt: SwarmAttemptDTO;
  /** False once the attempt is no longer the worker's live current attempt: stop it. */
  current: boolean;
}

function isCurrent(run: RunRow, worker: WorkerRow, attempt: AttemptRow): boolean {
  return run.status === "running" && worker.currentAttempt === attempt.attempt &&
    !isTerminalWorker(worker.status) && isActive(attempt.status);
}

async function reloadInTx(tx: Tx, auth: AuthContext, owned: OwnedAttempt) {
  const run = await lockRun(tx, auth.companyUuid, owned.attempt.runUuid);
  const attempt = await tx.swarmAttempt.findFirstOrThrow({ where: { uuid: owned.attempt.uuid, companyUuid: auth.companyUuid } });
  const worker = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: attempt.workerUuid, companyUuid: auth.companyUuid } });
  return { run, attempt, worker };
}

/** The daemon accepted the turn into its queue: `dispatched → received`. Idempotent. */
export async function receivedAttempt(
  auth: AuthContext,
  attemptUuid: string,
  input: { connectionUuid: string },
): Promise<AttemptReportResult> {
  const owned = await loadOwnedAttempt(auth, attemptUuid, input.connectionUuid);
  const result = await runTx(async (tx) => {
    const { run, attempt, worker } = await reloadInTx(tx, auth, owned);
    if (attempt.status !== "dispatched") return { run, attempt, worker, changed: false };
    const updated = await tx.swarmAttempt.update({
      where: { uuid: attempt.uuid },
      data: { status: "received", receivedAt: new Date() },
    });
    await appendEvent(tx, run, {
      type: "received",
      dedupeKey: `received:${attempt.uuid}`,
      actor: connectionActor(owned.connection.uuid, owned.connection.host || "daemon"),
      workerUuid: attempt.workerUuid,
      attempt: attempt.attempt,
      payload: { connectionUuid: owned.connection.uuid },
    });
    return { run, attempt: updated, worker, changed: true };
  });
  if (result.changed) emitRunChanged(result.run, "updated");
  return { attempt: toAttemptDTO(result.attempt), current: isCurrent(result.run, result.worker, result.attempt) };
}

export interface AckInput {
  connectionUuid: string;
  readonlyEnforcement?: string | null;
  executionCapability?: string | null;
  budgetEnforcement?: string | null;
  credentialIsolation?: string | null;
  startHead?: string | null;
  /** Writable: the worktree the attempt runs in (the worker, base SHA, branch and path). */
  worktree?: { workerUuid?: string | null; baseSha?: string | null; branch?: string | null; path?: string | null } | null;
  /** The worker backend CLI version (`claude --version` / `codex --version`), recorded on the attempt. */
  cliVersion?: string | null;
}

/** A commit SHA a daemon may report (short or full; SHA-1 or SHA-256). */
const HEAD_RE = /^[0-9a-f]{7,64}$/;

/** Prefix comparison: `baseSha` may be 7-40 hex characters. */
const sameCommit = (a: string, b: string) => (a.length <= b.length ? b.startsWith(a) : a.startsWith(b));

/**
 * harden-swarm-dispatch-resilience D8 — warn, never fail. Under the run lock, in the ack:
 * - with `baseSha`: one `readonly_head_mismatch` per attempt whose HEAD differs (prefix compare);
 * - without: no HEAD is the reference. When this attempt's HEAD is new to the run and the run has
 *   now seen two or more distinct HEADs, one `readonly_head_divergence` lists every distinct HEAD
 *   with its workers (deduped per run + head), whichever order the acks arrive in.
 */
async function recordReadonlyHead(tx: Tx, run: RunRow, attempt: AttemptRow, head: string): Promise<void> {
  if (run.baseSha) {
    const expected = run.baseSha.toLowerCase();
    if (sameCommit(expected, head)) return;
    await appendEvent(tx, run, {
      type: "readonly_head_mismatch",
      dedupeKey: `head-mismatch:${attempt.uuid}`,
      actor: SYSTEM_ACTOR,
      workerUuid: attempt.workerUuid,
      attempt: attempt.attempt,
      payload: { workerUuid: attempt.workerUuid, attempt: attempt.attempt, executorAgentUuid: attempt.executorAgentUuid, expected, actual: head, source: "baseSha" },
    });
    return;
  }
  const reported = await tx.swarmAttempt.findMany({
    where: { runUuid: run.uuid, companyUuid: run.companyUuid, startHead: { not: null } },
    select: { uuid: true, workerUuid: true, startHead: true },
  });
  const groups = new Map<string, Set<string>>();
  for (const row of reported) {
    const value = row.uuid === attempt.uuid ? head : row.startHead!;
    groups.set(value, (groups.get(value) ?? new Set()).add(row.workerUuid));
  }
  if (!reported.some((row) => row.uuid === attempt.uuid)) groups.set(head, (groups.get(head) ?? new Set()).add(attempt.workerUuid));
  const seenBefore = reported.some((row) => row.uuid !== attempt.uuid && row.startHead === head);
  if (groups.size < 2 || seenBefore) return;
  await appendEvent(tx, run, {
    type: "readonly_head_divergence",
    dedupeKey: `head-divergence:${run.uuid}:${head}`,
    actor: SYSTEM_ACTOR,
    payload: { heads: [...groups].map(([value, workers]) => ({ head: value, workerUuids: [...workers] })) },
  });
}

function level<T extends string>(value: string | null | undefined, allowed: readonly T[], name: string): T | null {
  if (value === null || value === undefined) return null;
  if (!(allowed as readonly string[]).includes(value)) throw new SwarmError("invalid_plan", `Unknown ${name}: ${value}`);
  return value as T;
}

/**
 * The worker process started: attempt `running`, `ackAt = now`, `deadlineAt = ackAt +
 * workerTimeoutSec`, worker `dispatched → running`; the credential's expiry is re-aligned
 * to the real deadline and the raw token is scrubbed from the turn's operationPayload.
 * Idempotent; `current: false` tells the daemon to stop a superseded / cancelled attempt.
 */
export async function ackAttempt(auth: AuthContext, attemptUuid: string, input: AckInput): Promise<AttemptReportResult> {
  const levels = {
    executionCapability: level(input.executionCapability, ["none", "restricted", "unrestricted"], "executionCapability"),
    readonlyEnforcement: level(input.readonlyEnforcement, READONLY_LEVELS, "readonlyEnforcement"),
    budgetEnforcement: level(input.budgetEnforcement, BUDGET_LEVELS, "budgetEnforcement"),
    credentialIsolation: level(input.credentialIsolation, ISOLATION_LEVELS, "credentialIsolation"),
  };
  // Each ack field is parsed independently (I-2): an unknown / malformed HEAD is dropped, never
  // rejecting the ack.
  const startHead = typeof input.startHead === "string" && HEAD_RE.test(input.startHead.trim().toLowerCase())
    ? input.startHead.trim().toLowerCase()
    : null;
  const owned = await loadOwnedAttempt(auth, attemptUuid, input.connectionUuid);
  const result = await runTx(async (tx) => {
    const { run, attempt, worker } = await reloadInTx(tx, auth, owned);
    if (!isCurrent(run, worker, attempt) || attempt.status === "running") {
      return { run, attempt, worker, changed: false };
    }
    const now = new Date();
    const deadlineAt = new Date(now.getTime() + run.workerTimeoutSec * 1000);
    const updated = await tx.swarmAttempt.update({
      where: { uuid: attempt.uuid },
      data: {
        status: "running",
        receivedAt: attempt.receivedAt ?? now,
        ackAt: now,
        deadlineAt,
        lastHeartbeatAt: now,
        startHead,
        cliVersion: input.cliVersion ? input.cliVersion.slice(0, 100) : null,
        ...levels,
      },
    });
    if (worker.status === "dispatched") {
      await transitionWorker(tx, run, worker, "running", {
        actor: connectionActor(owned.connection.uuid, owned.connection.host || "daemon"),
        attempt: attempt.attempt,
        payload: {
          ...levels, deadlineAt: deadlineAt.toISOString(),
          ...(input.worktree ? { worktree: {
            workerUuid: input.worktree.workerUuid ?? worker.uuid, baseSha: input.worktree.baseSha ?? run.baseSha ?? null,
            branch: input.worktree.branch ?? null, path: input.worktree.path ?? null, startHead,
          } } : {}),
        },
        ...(input.worktree?.path || input.worktree?.branch ? {
          data: {
            ...(input.worktree.branch ? { branch: input.worktree.branch } : {}),
            ...(input.worktree.path ? { worktreePath: input.worktree.path, worktreeState: "active" } : {}),
          },
        } : {}),
      });
    }
    await alignExpiryToDeadline(tx, { companyUuid: run.companyUuid, workerUuid: worker.uuid, attempt: attempt.attempt, deadlineAt });
    await scrubAttemptTokens(tx, { uuid: attempt.uuid, companyUuid: run.companyUuid });
    if (run.mode === "readonly" && startHead) await recordReadonlyHead(tx, run, attempt, startHead);
    return { run, attempt: updated, worker, changed: true };
  });
  if (result.changed) emitRunChanged(result.run, "updated");
  return {
    attempt: toAttemptDTO(result.attempt),
    current: result.run.status === "running" && result.worker.currentAttempt === result.attempt.attempt &&
      !isTerminalWorker(result.worker.status) && isActive(result.attempt.status),
  };
}

export interface ExitInput {
  connectionUuid: string;
  exitReason: string;
  /** The daemon verified the process tree is gone (default true). Sets `exitConfirmedAt`. */
  pidGone?: boolean;
  /** Daemon-observed metadata (reported cost / tokens), logged on the exit event. */
  detail?: { costUsd?: number | null; usageTokens?: number | null } | null;
  /**
   * The daemon's exit diagnostic of a failed process (exit code, signal, error message and
   * the stderr tail, already redacted daemon-side). Redacted again by `buildSwarmDiagnostic`.
   */
  wakeError?: DaemonExitWakeError | null;
}

/** Paths inside these stay readable in a diagnostic: the attempt's worktree / working dir. */
function diagnosticRoots(worker: Pick<WorkerRow, "worktreePath" | "executionCwd">, run: Pick<RunRow, "mode">): string[] {
  const root = run.mode === "writable" ? worker.worktreePath : worker.worktreePath ?? worker.executionCwd;
  return root ? [root] : [];
}

/** Only finite, non-negative numbers survive into the event payload. */
function exitDetail(raw: ExitInput["detail"]): Record<string, number> | null {
  if (!raw) return null;
  const out: Record<string, number> = {};
  if (typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) && raw.costUsd >= 0) out.costUsd = raw.costUsd;
  if (typeof raw.usageTokens === "number" && Number.isSafeInteger(raw.usageTokens) && raw.usageTokens >= 0) out.usageTokens = raw.usageTokens;
  return Object.keys(out).length ? out : null;
}

export type ExitOutcome = EndAttemptOutcome | "late_exit" | "exited";

/**
 * The daemon reports the attempt's process exited. `pidGone` confirms the exit (the
 * writable-retry gate). The live current attempt exiting without a delivery is retried
 * (or fails); the exit of an attempt that already ended is a `late_exit` event (or a
 * plain `attempt_exited` for one that delivered). Idempotent.
 */
/** What the daemon must check in the worktree once the writer is gone (writable, delivered commit). */
export interface PendingShaVerification {
  deliveryUuid: string;
  commitSha: string;
  startHead: string | null;
  branch: string | null;
}

async function pendingVerification(companyUuid: string, attempt: AttemptRow): Promise<PendingShaVerification | null> {
  const delivery = await prisma.swarmDelivery.findFirst({
    where: { companyUuid, workerUuid: attempt.workerUuid, attempt: attempt.attempt, accepted: true, shaVerification: "pending" },
  });
  if (!delivery?.commitSha) return null;
  const worker = await prisma.swarmWorker.findFirst({ where: { uuid: attempt.workerUuid, companyUuid }, select: { branch: true } });
  return { deliveryUuid: delivery.uuid, commitSha: delivery.commitSha, startHead: attempt.startHead, branch: worker?.branch ?? null };
}

export async function reportAttemptExit(
  auth: AuthContext,
  attemptUuid: string,
  input: ExitInput,
): Promise<AttemptReportResult & { outcome: ExitOutcome; verify: PendingShaVerification | null }> {
  // Daemon input: only a known code (or `other`) is ever stored or published in an event.
  const exitReason = normalizeExitReason(input.exitReason);
  const owned = await loadOwnedAttempt(auth, attemptUuid, input.connectionUuid);
  const actor = connectionActor(owned.connection.uuid, owned.connection.host || "daemon");
  const confirmed = input.pidGone !== false;
  const detail = exitDetail(input.detail);
  const result = await runTx(async (tx) => {
    const { run, attempt, worker } = await reloadInTx(tx, auth, owned);
    const now = new Date();
    if (isActive(attempt.status)) {
      if (confirmed) {
        await tx.swarmAttempt.updateMany({ where: { uuid: attempt.uuid }, data: { exitConfirmedAt: now } });
      }
      const ended = await retryOrFailInTx(tx, run, attempt, {
        attemptStatus: "failed",
        reason: exitReason,
        diagnostic: buildSwarmDiagnostic({ reason: exitReason, wakeError: input.wakeError, allowedRoots: diagnosticRoots(worker, run) }),
        // A start refused because an earlier writer still holds the worktree lock.
        eventType: exitReason === "worktree_busy" ? "worktree_busy" : "attempt_exited",
        actor,
        retryable: !NON_RETRYABLE_EXIT_REASONS.has(exitReason),
        ...(detail ? { payload: detail } : {}),
      });
      return { run, worker, outcome: ended.outcome as ExitOutcome, completed: ended.completed, ended: true };
    }
    const firstConfirmation = confirmed && !attempt.exitConfirmedAt;
    if (firstConfirmation) {
      await tx.swarmAttempt.updateMany({ where: { uuid: attempt.uuid }, data: { exitConfirmedAt: now } });
    }
    // Delivered = ended by its own delivery (a delivered failure carries no failureReason;
    // every server-side end — lost, timed out, exit — records one).
    const delivered = attempt.status === "succeeded" || (attempt.status === "failed" && !attempt.failureReason);
    const { duplicate } = await appendEvent(tx, run, {
      type: delivered ? "attempt_exited" : "late_exit",
      dedupeKey: `exit:${attempt.uuid}`,
      actor,
      workerUuid: attempt.workerUuid,
      attempt: attempt.attempt,
      payload: {
        ...detail, exitReason, attemptStatus: attempt.status, exitConfirmed: confirmed,
        // A process that outlived its (lost / timed out / revoked) attempt: its exit report
        // is the only place the daemon's error ever surfaces.
        ...(!delivered && input.wakeError
          ? { diagnostic: buildSwarmDiagnostic({ reason: exitReason, wakeError: input.wakeError, allowedRoots: diagnosticRoots(worker, run) }) }
          : {}),
      },
    });
    return {
      run,
      worker,
      outcome: (delivered ? "exited" : "late_exit") as ExitOutcome,
      completed: false,
      ended: false,
      changed: firstConfirmation || !duplicate,
    };
  });
  const attempt = await prisma.swarmAttempt.findFirstOrThrow({ where: { uuid: attemptUuid, companyUuid: auth.companyUuid } });
  if (result.ended) {
    await afterAttemptEnded(result.run, attempt, { outcome: result.outcome as EndAttemptOutcome, completed: result.completed });
  } else if (result.changed) {
    emitRunChanged(result.run, "updated");
  }
  // A confirmed exit can unblock a writable retry waiting on it.
  if (result.outcome === "retrying" || result.outcome === "late_exit") {
    try {
      await dispatchPending(auth.companyUuid, result.run.uuid);
    } catch (error) {
      dispatchLogger.error({ err: error, runUuid: result.run.uuid }, "Swarm dispatch after exit failed; sweeper will retry");
    }
  }
  const worker = await prisma.swarmWorker.findFirstOrThrow({ where: { uuid: attempt.workerUuid, companyUuid: auth.companyUuid } });
  const run = await prisma.swarmRun.findFirstOrThrow({ where: { uuid: attempt.runUuid, companyUuid: auth.companyUuid } });
  return {
    attempt: toAttemptDTO(attempt), current: isCurrent(run, worker, attempt), outcome: result.outcome,
    // Writable: the delivered commit the daemon must now verify in the worktree (verifyDeliverySha).
    // Idempotent: EVERY exit report (also a repeat for an attempt that already ended, e.g. the
    // daemon's restart reconcile after its verify POST was lost) re-returns it while the
    // delivery is still `pending`; null once it was decided.
    verify: run.mode === "writable" ? await pendingVerification(auth.companyUuid, attempt) : null,
  };
}

// ===== Delivered-SHA verification (daemon, after the writer exited) =====

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export interface ShaVerificationInput {
  connectionUuid: string;
  deliveryUuid: string;
  /** The full SHA `git rev-parse --verify <commitSha>^{commit}` resolved to; null = not in the repository. */
  resolvedSha?: string | null;
  /** `git merge-base --is-ancestor <startHead> <resolvedSha>`. */
  descendsFromStartHead?: boolean | null;
  /** `git merge-base --is-ancestor <resolvedSha> refs/heads/<branch>`. */
  onBranch?: boolean | null;
  reason?: string | null;
}

/**
 * The daemon's verdict on a writable delivery's commit: it must exist in the worktree, be
 * reachable from the worker's branch and descend from the attempt's recorded startHead. The
 * worker's own `descendsFromStartHead` flag is never trusted on its own.
 *
 * Choice (documented in design §3.7 / MCP_TOOLS): a failed check marks the delivery
 * `unverified` and writes a `delivery_unverified` event; the worker's state is unchanged
 * (its shard result text is still readable), but finalize refuses to cite the SHA or to mark
 * the worker merged. A passing check marks it `verified` (`delivery_verified`). Decided once;
 * a repeat report is a no-op.
 */
export async function verifyDeliverySha(
  auth: AuthContext,
  attemptUuid: string,
  input: ShaVerificationInput,
): Promise<{ deliveryUuid: string; shaVerification: string; changed: boolean }> {
  const owned = await loadOwnedAttempt(auth, attemptUuid, input.connectionUuid);
  const actor = connectionActor(owned.connection.uuid, owned.connection.host || "daemon");
  const result = await runTx(async (tx) => {
    const { run, attempt } = await reloadInTx(tx, auth, owned);
    const delivery = await tx.swarmDelivery.findFirst({
      where: { uuid: input.deliveryUuid, companyUuid: auth.companyUuid, workerUuid: attempt.workerUuid, attempt: attempt.attempt, accepted: true },
    });
    if (!delivery || !delivery.commitSha || run.mode !== "writable") throw new SwarmError("not_found", "Delivery not found");
    if (delivery.shaVerification !== "pending") {
      return { run, shaVerification: delivery.shaVerification ?? "unverified", changed: false };
    }
    const resolved = typeof input.resolvedSha === "string" ? input.resolvedSha.trim().toLowerCase() : null;
    const reasons: string[] = [];
    if (!resolved || !FULL_SHA_RE.test(resolved) || !resolved.startsWith(delivery.commitSha.toLowerCase())) reasons.push("sha_not_found");
    if (!attempt.startHead) reasons.push("no_start_head");
    if (input.descendsFromStartHead !== true) reasons.push("not_descendant_of_start_head");
    if (input.onBranch !== true) reasons.push("not_on_worker_branch");
    const verified = reasons.length === 0;
    const state = verified ? "verified" : "unverified";
    await tx.swarmDelivery.update({
      where: { uuid: delivery.uuid },
      data: { shaVerification: state, verifiedSha: verified ? resolved : null },
    });
    await appendEvent(tx, run, {
      type: verified ? "delivery_verified" : "delivery_unverified",
      dedupeKey: `sha-verify:${delivery.uuid}`,
      actor,
      workerUuid: attempt.workerUuid,
      attempt: attempt.attempt,
      payload: {
        deliveryUuid: delivery.uuid, commitSha: delivery.commitSha, resolvedSha: resolved, startHead: attempt.startHead,
        ...(verified ? {} : { reasons, ...(input.reason ? { daemonReason: input.reason.slice(0, 100) } : {}) }),
      },
    });
    return { run, shaVerification: state, changed: true };
  });
  if (result.changed) emitRunChanged(result.run, "updated");
  return { deliveryUuid: input.deliveryUuid, shaVerification: result.shaVerification, changed: result.changed };
}

// ===== Worktree cleanup report (daemon, executor key) =====

export const WORKTREE_REPORT_STATES = ["removed", "retained"] as const;
export type WorktreeReportState = (typeof WORKTREE_REPORT_STATES)[number];

export interface WorktreeReportInput {
  state: string;
  /** Why a worktree was kept: unmerged | dirty | remove_failed | … (free text, truncated). */
  reason?: string | null;
}

/**
 * The daemon removed (`removed`) or kept (`retained`) a writable worker's worktree. Only the
 * worker's executor (the daemon's own key) may report, and `removed` is accepted only for a
 * worktree the server marked `merged` — the daemon never removes anything else. `retained`
 * writes a `worktree_retained` event (once per worker). Idempotent.
 */
export async function reportWorktreeState(
  auth: AuthContext,
  workerUuid: string,
  input: WorktreeReportInput,
): Promise<{ workerUuid: string; worktreeState: string | null; changed: boolean }> {
  if (auth.type !== "agent") throw new SwarmError("forbidden", "Only the daemon's agent key can report a swarm worktree");
  if (!(WORKTREE_REPORT_STATES as readonly string[]).includes(input.state)) {
    throw new SwarmError("invalid_plan", `Unknown worktree state: ${input.state}`);
  }
  const state = input.state as WorktreeReportState;
  const reason = (input.reason ?? "").trim().slice(0, 100) || null;
  const pre = await prisma.swarmWorker.findFirst({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
  const preRun = pre ? await prisma.swarmRun.findFirst({ where: { uuid: pre.runUuid, companyUuid: auth.companyUuid } }) : null;
  // The worker's executor runs the worktree (its daemon's own key), not necessarily A.
  if (!pre || !preRun || pre.executorAgentUuid !== auth.actorUuid) throw new SwarmError("not_found", "Swarm worker not found");
  const actor: EventActor = { actorType: "agent", actorUuid: auth.actorUuid, actorLabel: "daemon" };
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, pre.runUuid);
    const worker = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
    if (worker.worktreeState === state) return { run, worker, changed: false };
    if (state === "removed" && worker.worktreeState !== "merged") {
      throw new SwarmError("invalid_transition", "Only a worktree marked merged can be removed");
    }
    if (state === "retained" && worker.worktreeState === "removed") {
      throw new SwarmError("invalid_transition", "The worktree was already removed");
    }
    await tx.swarmWorker.updateMany({ where: { uuid: worker.uuid, companyUuid: auth.companyUuid }, data: { worktreeState: state } });
    if (state === "retained") {
      await appendEvent(tx, run, {
        type: "worktree_retained",
        dedupeKey: `worktree-retained:${worker.uuid}`,
        actor,
        workerUuid: worker.uuid,
        payload: { reason, branch: worker.branch, path: worker.worktreePath, from: worker.worktreeState },
      });
    }
    return { run, worker: { ...worker, worktreeState: state }, changed: true };
  });
  if (result.changed) emitRunChanged(result.run, "updated");
  return { workerUuid, worktreeState: result.worker.worktreeState, changed: result.changed };
}

// ===== Sweeper =====

export interface SweepResult {
  lost: number;
  timedOut: number;
  waitTimeouts: number;
  dispatched: number;
  completions: number;
  /** Goal requests cancelled `request_expired` (simplify-swarm-goal-entry). */
  expiredRequests: number;
  /** `swarm_requested` wakes re-driven for requests still lacking their turn. */
  requestWakes: number;
  /** Plans cancelled `plan_expired` after 7 days in `pending_confirmation`. */
  expiredPlans: number;
  /** `aggregating` runs the system finalized `partially_failed` after 24 h. */
  autoFinalized: number;
}

/** Rows one sweeper pass handles per tick. Each pass selects ONLY actionable rows. */
export const SWEEP_BATCH_LIMIT = 500;

type Verdict = { attemptStatus: "lost" | "timed_out"; reason: string; eventType: string };

/**
 * Queue progress of one daemon connection: the newest ack / heartbeat / confirmed exit of
 * ANY swarm attempt on it, and the longest `workerTimeoutSec` among its active attempts.
 */
export interface ConnectionQueueProgress {
  lastProgressAt: Date | null;
  maxWorkerTimeoutSec: number;
}

/**
 * Design §3.2 rules 1–2. Reachability is used only for undelivered / queued attempts. A
 * `received` attempt on a reachable connection never times out because of its queue
 * position (spec "Queued attempt waits behind a long worker"): while anything on that
 * connection acks, heartbeats or exits, the queue is moving. Only a connection whose queue
 * made NO progress — measured from the newer of this attempt's receipt and the connection's
 * last progress — for longer than its longest active worker timeout plus grace is wedged,
 * and the attempt is lost `queue_stalled` (and retried). No healthy worker can outlast that
 * window without heartbeating, so a legitimately queued attempt is never penalised.
 */
export function classifyAttempt(
  attempt: Pick<AttemptRow, "status" | "createdAt" | "receivedAt" | "ackAt" | "lastHeartbeatAt" | "deadlineAt">,
  connection: { lastSeenAt: Date } | null,
  now: Date,
  queue?: ConnectionQueueProgress,
): Verdict | null {
  const t = now.getTime();
  if (attempt.status === "dispatched" || attempt.status === "received") {
    if (!connection || t - connection.lastSeenAt.getTime() > CONNECTION_GRACE_MS) {
      return { attemptStatus: "lost", reason: "connection_unreachable", eventType: "attempt_lost" };
    }
    if (attempt.status === "dispatched" && !attempt.receivedAt && t - attempt.createdAt.getTime() > RECEIPT_GRACE_MS) {
      return { attemptStatus: "lost", reason: "not_received", eventType: "attempt_lost" };
    }
    if (attempt.status === "received" && queue && attempt.receivedAt) {
      const since = Math.max(attempt.receivedAt.getTime(), queue.lastProgressAt?.getTime() ?? 0);
      if (t - since > queue.maxWorkerTimeoutSec * 1000 + QUEUE_STALL_GRACE_MS) {
        return { attemptStatus: "lost", reason: "queue_stalled", eventType: "attempt_lost" };
      }
    }
    return null;
  }
  if (attempt.status === "running") {
    if (attempt.deadlineAt && t > attempt.deadlineAt.getTime()) {
      return { attemptStatus: "timed_out", reason: "deadline_exceeded", eventType: "attempt_timed_out" };
    }
    const lastSign = attempt.lastHeartbeatAt ?? attempt.ackAt;
    if (lastSign && t - lastSign.getTime() > HEARTBEAT_GRACE_MS) {
      return { attemptStatus: "timed_out", reason: "heartbeat_stalled", eventType: "heartbeat_stalled" };
    }
  }
  return null;
}

/** The queue progress of a connection (read inside the sweeper's run lock). */
async function connectionQueueProgress(tx: Tx, connectionUuid: string, fallbackTimeoutSec: number): Promise<ConnectionQueueProgress> {
  const [progress, active] = await Promise.all([
    tx.swarmAttempt.aggregate({
      where: { connectionUuid },
      _max: { ackAt: true, lastHeartbeatAt: true, exitConfirmedAt: true },
    }),
    tx.swarmAttempt.findMany({
      where: { connectionUuid, status: { in: [...ACTIVE_ATTEMPT_STATUSES] } },
      select: { run: { select: { workerTimeoutSec: true } } },
    }),
  ]);
  const times = [progress._max.ackAt, progress._max.lastHeartbeatAt, progress._max.exitConfirmedAt]
    .filter((d): d is Date => d instanceof Date).map((d) => d.getTime());
  return {
    lastProgressAt: times.length ? new Date(Math.max(...times)) : null,
    maxWorkerTimeoutSec: Math.max(fallbackTimeoutSec, ...active.map((a) => a.run.workerTimeoutSec)),
  };
}

/** A Date as a `timestamp(3)` SQL literal operand (Prisma stores UTC wall time without zone). */
const sqlTime = (date: Date): string => date.toISOString();

/**
 * Attempts that `classifyAttempt` would end NOW, selected in SQL (oldest first, stable) so a
 * backlog of healthy long-running or queued attempts never hides an actionable one.
 */
async function actionableAttempts(now: Date, limit: number): Promise<AttemptRow[]> {
  const at = sqlTime(now);
  const connectionCutoff = sqlTime(new Date(now.getTime() - CONNECTION_GRACE_MS));
  const receiptCutoff = sqlTime(new Date(now.getTime() - RECEIPT_GRACE_MS));
  const heartbeatCutoff = sqlTime(new Date(now.getTime() - HEARTBEAT_GRACE_MS));
  const rows = await prisma.$queryRaw<Array<{ uuid: string }>>`
    SELECT a."uuid" FROM "SwarmAttempt" a
    JOIN "SwarmRun" r ON r."uuid" = a."runUuid" AND r."companyUuid" = a."companyUuid"
    LEFT JOIN "DaemonConnection" c ON c."uuid" = a."connectionUuid"
    WHERE r."status" = 'running' AND a."status" IN ('dispatched', 'received', 'running') AND (
      (a."status" IN ('dispatched', 'received') AND (c."uuid" IS NULL OR c."lastSeenAt" < ${connectionCutoff}::timestamp))
      OR (a."status" = 'dispatched' AND a."receivedAt" IS NULL AND a."createdAt" < ${receiptCutoff}::timestamp)
      OR (a."status" = 'received' AND a."receivedAt" IS NOT NULL AND GREATEST(
            a."receivedAt",
            (SELECT MAX(GREATEST(p."ackAt", p."lastHeartbeatAt", p."exitConfirmedAt")) FROM "SwarmAttempt" p
              WHERE p."connectionUuid" = a."connectionUuid")
          ) + make_interval(secs => (
            SELECT MAX(qr."workerTimeoutSec") FROM "SwarmAttempt" q JOIN "SwarmRun" qr ON qr."uuid" = q."runUuid"
              WHERE q."connectionUuid" = a."connectionUuid" AND q."status" IN ('dispatched', 'received', 'running')
          )::double precision + ${QUEUE_STALL_GRACE_MS / 1000}::double precision) < ${at}::timestamp)
      OR (a."status" = 'running' AND a."deadlineAt" < ${at}::timestamp)
      OR (a."status" = 'running' AND COALESCE(a."lastHeartbeatAt", a."ackAt") < ${heartbeatCutoff}::timestamp)
    )
    ORDER BY a."createdAt" ASC, a."uuid" ASC
    LIMIT ${limit}`;
  if (rows.length === 0) return [];
  const attempts = await prisma.swarmAttempt.findMany({ where: { uuid: { in: rows.map((row) => row.uuid) } } });
  return attempts.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.uuid.localeCompare(b.uuid));
}

async function sweepAttempts(now: Date, result: SweepResult): Promise<void> {
  for (const snapshot of await actionableAttempts(now, SWEEP_BATCH_LIMIT)) {
    try {
      const ended = await runTx(async (tx) => {
        const run = await lockRun(tx, snapshot.companyUuid, snapshot.runUuid);
        const attempt = await tx.swarmAttempt.findFirstOrThrow({ where: { uuid: snapshot.uuid, companyUuid: snapshot.companyUuid } });
        // Re-check under the lock against FRESH rows: an ack / heartbeat / delivery may have
        // landed, or the daemon reconnected (lastSeenAt) since the selection.
        const connection = attempt.connectionUuid
          ? await tx.daemonConnection.findFirst({ where: { uuid: attempt.connectionUuid }, select: { lastSeenAt: true } })
          : null;
        const queue = attempt.status === "received" && attempt.connectionUuid
          ? await connectionQueueProgress(tx, attempt.connectionUuid, run.workerTimeoutSec)
          : undefined;
        const fresh = classifyAttempt(attempt, connection, now, queue);
        if (!fresh || attempt.status !== snapshot.status) return { run, outcome: "noop" as const, completed: false, verdict: null };
        return { run, verdict: fresh, ...await retryOrFailInTx(tx, run, attempt, { ...fresh, actor: SYSTEM_ACTOR }) };
      });
      if (ended.outcome === "noop" || !ended.verdict) continue;
      if (ended.verdict.attemptStatus === "lost") result.lost++;
      else result.timedOut++;
      await afterAttemptEnded(ended.run, snapshot, ended);
    } catch (error) {
      if (error instanceof SwarmError && error.swarmCode === "not_found") continue;
      dispatchLogger.error({ err: error, attemptUuid: snapshot.uuid }, "Swarm sweep of an attempt failed");
    }
  }
}

/**
 * Waiting workers whose dispatch wait has EXPIRED, selected in SQL (longest wait first) with the
 * same predicate as `dispatchWaitExpiry` (D1): only the classified counting reasons, at the
 * earlier of the total bound and — for a delegated retry offline — the 240 s grace from
 * `offlineSince`. A worker with no wait reason (legacy row, not classified yet) or `queued`
 * is never selected.
 *
 * Every candidate's run is dispatched (and so re-classified) THIS tick before the candidate can
 * be failed: the fairness window of {@link sweepDispatch} does not cover every live run, and an
 * executor that reconnected before the deadline must get its worker dispatched, not timed out.
 * `failWorker` then re-checks the expiry on the locked, freshly classified row. A run whose
 * dispatch (and so classification) THREW this tick gets no timeout decision: its stored reason
 * may be a stale `executor_offline` of an executor that has since reconnected, and the locked
 * guard re-reads only the persisted clock and reason, not connectivity. It is retried next tick.
 */
async function sweepDispatchWaits(now: Date, result: SweepResult, classifiedRuns: Map<string, boolean>): Promise<void> {
  const at = sqlTime(now);
  const graceSec = DELEGATED_RETRY_GRACE_MS / 1000;
  const workers = await prisma.$queryRaw<Array<{ uuid: string; companyUuid: string; runUuid: string }>>`
    SELECT w."uuid", w."companyUuid", w."runUuid" FROM "SwarmWorker" w
    JOIN "SwarmRun" r ON r."uuid" = w."runUuid" AND r."companyUuid" = w."companyUuid"
    WHERE w."status" IN ('pending', 'retrying') AND r."status" = 'running'
      AND w."waitReason" IN ('executor_offline', 'main_place_pending', 'exit_confirm')
      AND w."dispatchWaitStartedAt" IS NOT NULL
      AND ( w."dispatchWaitStartedAt" + make_interval(secs => r."dispatchWaitSec") <= ${at}::timestamp
         OR ( w."executorAgentUuid" <> r."mainAgentUuid" AND w."status" = 'retrying'
              AND w."waitReason" = 'executor_offline' AND w."offlineSince" IS NOT NULL
              AND w."offlineSince" + make_interval(secs => ${graceSec}::double precision) <= ${at}::timestamp ) )
    ORDER BY w."dispatchWaitStartedAt" ASC, w."uuid" ASC
    LIMIT ${SWEEP_BATCH_LIMIT}`;
  for (const worker of workers) {
    try {
      if (!classifiedRuns.has(worker.runUuid)) {
        const dispatched = await dispatchSweptRun(worker.companyUuid, worker.runUuid, now);
        classifiedRuns.set(worker.runUuid, dispatched !== null);
        result.dispatched += dispatched ?? 0;
      }
      // Classification failed this tick: no timeout decision on a possibly stale reason.
      if (!classifiedRuns.get(worker.runUuid)) continue;
      if ((await failWorker(worker.companyUuid, worker.uuid, "no_capable_daemon_timeout", SYSTEM_ACTOR, { dispatchWaitExpiredAt: now })).changed) result.waitTimeouts++;
    } catch (error) {
      if (error instanceof SwarmError && error.swarmCode === "not_found") continue;
      dispatchLogger.error({ err: error, workerUuid: worker.uuid }, "Swarm dispatch-wait timeout failed");
    }
  }
}

/** Runs the sweep dispatches per tick (a rotating window over every live run). */
export const SWEEP_DISPATCH_RUN_LIMIT = 200;

/**
 * Rotating keyset cursor (run uuid) of {@link sweepDispatch}. A run whose workers stay offline
 * writes nothing (no lock, no `updatedAt` bump), so an `updatedAt` order would hand the same
 * stable-offline runs the whole window forever; the cursor walks every live run in turn instead.
 * Per process — the sweeper lock serialises ticks, and any instance's cursor is fair on its own.
 */
let sweepDispatchCursor: string | null = null;

/** Test hook: restart the rotating dispatch window from the first run. */
export function resetSweepDispatchCursor(): void {
  sweepDispatchCursor = null;
}

/**
 * Dispatches one run for the sweeper. Returns the attempts started (0 = classified, nothing to
 * dispatch), or `null` when the pass THREW — its workers' wait reasons were not refreshed.
 */
async function dispatchSweptRun(companyUuid: string, runUuid: string, now: Date): Promise<number | null> {
  try {
    return (await dispatchPending(companyUuid, runUuid, { now })).dispatched.length;
  } catch (error) {
    dispatchLogger.error({ err: error, runUuid }, "Swarm sweep dispatch failed");
    return null;
  }
}

/**
 * Running runs with undispatched (`pending` / `retrying`) workers, a window of
 * {@link SWEEP_DISPATCH_RUN_LIMIT} per tick that rotates over every such run by uuid (wrapping
 * around), so no set of runs can starve the others. The advisory budget stop runs inside
 * `dispatchPending`; a run with nothing left to dispatch has nothing to stop. Returns the runs
 * dispatched this tick, each mapped to whether its pass classified it (`false` = the pass threw);
 * the dispatch-wait pass dispatches any expiring run not among them.
 */
async function sweepDispatch(now: Date, result: SweepResult): Promise<Map<string, boolean>> {
  const where = { status: "running" as const, workers: { some: { status: { in: ["pending" as const, "retrying" as const] } } } };
  const select = { uuid: true, companyUuid: true } as const;
  const cursor = sweepDispatchCursor;
  const runs = await prisma.swarmRun.findMany({
    where: cursor ? { ...where, uuid: { gt: cursor } } : where,
    select,
    orderBy: { uuid: "asc" },
    take: SWEEP_DISPATCH_RUN_LIMIT,
  });
  if (cursor && runs.length < SWEEP_DISPATCH_RUN_LIMIT) {
    // Wrap around to the start of the ring.
    runs.push(...await prisma.swarmRun.findMany({
      where: { ...where, uuid: { lte: cursor } },
      select,
      orderBy: { uuid: "asc" },
      take: SWEEP_DISPATCH_RUN_LIMIT - runs.length,
    }));
  }
  sweepDispatchCursor = runs.length > 0 ? runs[runs.length - 1].uuid : null;
  const visited = new Map<string, boolean>();
  for (const run of runs) {
    if (visited.has(run.uuid)) continue;
    const dispatched = await dispatchSweptRun(run.companyUuid, run.uuid, now);
    visited.set(run.uuid, dispatched !== null);
    result.dispatched += dispatched ?? 0;
  }
  return visited;
}

/**
 * One sweeper tick (design §3.2): lost and timed-out attempts are ended, interrupted,
 * token-revoked and retried (or failed `attempts_exhausted`); workers past their
 * dispatch wait fail `no_capable_daemon_timeout`; dispatch (and the budget stop) runs for
 * every run with undispatched workers; undelivered completions and request wakes are
 * re-driven; goal requests older than 24 h, plans unconfirmed for 7 days and runs left
 * `aggregating` for 24 h are ended. Every pass selects only actionable rows. No client
 * needs to be open.
 */
export async function sweepSwarm(options: { now?: Date } = {}): Promise<SweepResult> {
  const now = options.now ?? new Date();
  const result: SweepResult = {
    lost: 0, timedOut: 0, waitTimeouts: 0, dispatched: 0, completions: 0, expiredRequests: 0, requestWakes: 0,
    expiredPlans: 0, autoFinalized: 0,
  };
  await sweepRevocations(now);
  await resendPendingStops(undefined, now);
  await sweepAttempts(now, result);
  // D1: dispatch (which classifies every undispatched worker's wait reason, resetting a queued
  // worker's clock) BEFORE the dispatch-wait timeouts, so a legacy unclassified row or a worker
  // whose executor reappeared this tick is never failed.
  const classifiedRuns = await sweepDispatch(now, result);
  await sweepDispatchWaits(now, result, classifiedRuns);
  result.completions = await redriveCompletions({ now, olderThanMs: COMPLETION_REDRIVE_AFTER_MS });
  // A `requested` run has no workers or attempts: it is only expired, or its wake re-driven.
  result.expiredRequests = await expireRequestedRuns({ now });
  result.requestWakes = await redriveRequestWakes({ now, olderThanMs: COMPLETION_REDRIVE_AFTER_MS });
  result.expiredPlans = await expirePendingPlans({ now });
  result.autoFinalized = await autoFinalizeStaleRuns({ now });
  return result;
}

// ===== Scheduler (copy of the pending-digest pattern) =====

export type SweepLockOutcome<T> = { acquired: true; value: T } | { acquired: false };

class LockUnavailableError extends Error {}

/**
 * Run `fn` while holding the swarm-sweeper advisory lock; `{ acquired: false }` when
 * another instance holds it this tick. Transaction-scoped (`pg_try_advisory_xact_lock`)
 * so the lock lives on one pinned connection and is released on commit / rollback, even
 * on a crash. `fn` uses the regular client. Embedded PGlite is single-instance (and its
 * pool has one connection), so the lock is a no-op there; a backend without advisory
 * locks also runs unlocked (every sweep step is idempotent under the run lock).
 */
export async function withSwarmSweeperLock<T>(fn: () => Promise<T>): Promise<SweepLockOutcome<T>> {
  if (process.env.CHORUS_USE_PGLITE === "1") {
    return { acquired: true, value: await fn() };
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        let locked: boolean;
        try {
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${SWARM_SWEEPER_LOCK_KEY}::bigint) AS locked`;
          locked = rows[0]?.locked === true;
        } catch (err) {
          throw new LockUnavailableError(err instanceof Error ? err.message : String(err));
        }
        if (!locked) return { acquired: false } as const;
        return { acquired: true, value: await fn() } as const;
      },
      { maxWait: 10_000, timeout: 5 * 60 * 1000 },
    );
  } catch (err) {
    if (!(err instanceof LockUnavailableError)) throw err;
    dispatchLogger.warn({ err: err.message }, "Advisory lock unavailable; running swarm sweep unlocked");
    return { acquired: true, value: await fn() };
  }
}

const schedulerState = globalThis as unknown as {
  __chorusSwarmSweeperTimer?: ReturnType<typeof setInterval>;
  __chorusSwarmSweeping?: boolean;
};

/** One scheduled tick: skipped while this process is still sweeping; advisory-locked across instances. */
export async function runSwarmSweepTick(
  lock: <T>(fn: () => Promise<T>) => Promise<SweepLockOutcome<T>> = withSwarmSweeperLock,
): Promise<SweepLockOutcome<SweepResult> | { acquired: false; reason: "busy" }> {
  if (schedulerState.__chorusSwarmSweeping) return { acquired: false, reason: "busy" };
  schedulerState.__chorusSwarmSweeping = true;
  try {
    return await lock(() => sweepSwarm());
  } finally {
    schedulerState.__chorusSwarmSweeping = false;
  }
}

/**
 * Register the 15 s in-process swarm sweeper (Node runtime only; called from
 * src/instrumentation.ts). Idempotent across dev hot reloads; the timer is unref'd.
 */
export function startSwarmSweeper(): void {
  if (schedulerState.__chorusSwarmSweeperTimer) return;
  eventBus.on("newListener", replayStopsOnSubscribe);
  const tick = () => {
    runSwarmSweepTick().catch((err) => dispatchLogger.error({ err }, "Swarm sweeper tick failed"));
  };
  const timer = setInterval(tick, SWARM_SWEEP_INTERVAL_MS);
  timer.unref?.();
  schedulerState.__chorusSwarmSweeperTimer = timer;
}

/** Test helper: clear the scheduler registration. */
function replayStopsOnSubscribe(channel: string | symbol) {
  if (typeof channel === "string" && channel.startsWith("control:")) {
    void resendPendingStops(channel.slice("control:".length)).catch(err => dispatchLogger.warn({ err }, "Stop request replay failed"));
  }
}

export function stopSwarmSweeper(): void {
  eventBus.off("newListener", replayStopsOnSubscribe);
  if (schedulerState.__chorusSwarmSweeperTimer) {
    clearInterval(schedulerState.__chorusSwarmSweeperTimer);
    schedulerState.__chorusSwarmSweeperTimer = undefined;
  }
  schedulerState.__chorusSwarmSweeping = false;
}
