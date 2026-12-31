// src/components/swarm/swarm-health.ts
// One derived health answer per run and one state per worker (redesign-swarm-ui design §3).
// Pure and client-side: it reads the existing DTOs and the presence connection set, never
// the server. The drawer row, the run-view header and the worker rows all call these, so
// a stalled, offline, waiting-for-a-daemon or retrying worker reads the same everywhere.

import type { SwarmAttemptDTO, SwarmWorkerDTO } from "@/services/swarm-run.types";
import { SWARM_PILL } from "./swarm-status";

/** Heartbeat grace before a started attempt reads as stalled (server HEARTBEAT_GRACE). */
export const HEARTBEAT_STALL_MS = 90_000;

/**
 * A pending worker carries `dispatchWaitStartedAt` from creation until its first dispatch,
 * so it only reads as "waiting for a daemon" once that wait outlasts this grace.
 */
export const DISPATCH_WAIT_GRACE_MS = 60_000;

export const SWARM_HEALTH_STATES = [
  "waiting_agent", "needs_confirmation", "running", "attention", "finishing",
  "done", "done_with_failures", "failed", "cancelled",
] as const;
export type SwarmHealthState = (typeof SWARM_HEALTH_STATES)[number];

export const WORKER_STATES = ["queued", "running", "attention", "done", "failed", "cancelled"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

/**
 * Why a worker needs attention. Plain-language labels live under `swarm.attention.*` (and
 * `swarm.callout.attention.*`). `executor_offline` / `main_place_pending` / `exit_confirm` are
 * the counting wait reasons (harden-swarm-dispatch-resilience D1) once they outlast the grace.
 */
export type AttentionReason =
  | "stalled" | "offline" | "waiting_daemon" | "retrying"
  | "executor_offline" | "main_place_pending" | "exit_confirm";

/** Mirrors `SWARM_WAIT_REASONS` in swarm-run.types (a value import would pull zod into the client). */
export const WAIT_REASONS = ["queued", "executor_offline", "main_place_pending", "exit_confirm"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];
const COUNTING_WAITS = new Set<string>(["executor_offline", "main_place_pending", "exit_confirm"]);
export const isKnownWaitReason = (reason: string | null | undefined): reason is WaitReason =>
  !!reason && (WAIT_REASONS as readonly string[]).includes(reason);

/** The worker fields the wait derivation reads (a DTO, or the server's row with ISO times). */
export interface WaitLike {
  status: string;
  waitReason?: string | null;
  dispatchWaitStartedAt: string | null;
}

/**
 * The attention reason of an undispatched worker from its wait state alone, or null. Shared by
 * `deriveWorkerState` and the server's list aggregation (`attentionCount`), so the list and the
 * detail agree:
 * - `queued` and any unknown non-null reason never need attention;
 * - a counting reason needs attention once its wait outlasts {@link DISPATCH_WAIT_GRACE_MS};
 * - a null reason (a row from before the migration) keeps the old derivation: `retrying` is
 *   attention, a long `pending` wait reads as waiting for a daemon.
 */
export function waitAttention(worker: WaitLike, now: number): AttentionReason | null {
  if (worker.status !== "pending" && worker.status !== "retrying") return null;
  const reason = worker.waitReason ?? null;
  const waitedLong = !!worker.dispatchWaitStartedAt && now - Date.parse(worker.dispatchWaitStartedAt) > DISPATCH_WAIT_GRACE_MS;
  if (reason === null) {
    if (worker.status === "retrying") return "retrying";
    return waitedLong ? "waiting_daemon" : null;
  }
  if (!COUNTING_WAITS.has(reason)) return null;
  return waitedLong ? (reason as AttentionReason) : null;
}

export type Liveness = "awaiting_receipt" | "awaiting_ack" | "alive" | "stalled" | "ended";

/** The slice of a presence connection the derivation needs. */
export interface ConnectionLike {
  uuid: string;
  effectiveStatus: "online" | "offline" | string;
}

const ACTIVE_ATTEMPT = new Set(["dispatched", "received", "running"]);
const TERMINAL_RUN = new Set(["completed", "partially_failed", "failed", "cancelled"]);

export const isTerminalRunStatus = (status: string): boolean => TERMINAL_RUN.has(status);

/** Attempt liveness, independent of connection reachability and delivery. */
export function attemptLiveness(attempt: Pick<SwarmAttemptDTO, "status" | "ackAt" | "lastHeartbeatAt">, now: number): Liveness {
  if (!ACTIVE_ATTEMPT.has(attempt.status)) return "ended";
  if (attempt.status === "dispatched") return "awaiting_receipt";
  if (attempt.status === "received" || !attempt.ackAt) return "awaiting_ack";
  const beat = attempt.lastHeartbeatAt ?? attempt.ackAt;
  return now - Date.parse(beat) > HEARTBEAT_STALL_MS ? "stalled" : "alive";
}

/** The worker's current attempt (the highest number), or null before the first dispatch. */
export function currentAttemptOf(worker: Pick<SwarmWorkerDTO, "attempts" | "currentAttempt">): SwarmAttemptDTO | null {
  if (worker.attempts.length === 0) return null;
  return (
    worker.attempts.find((a) => a.attempt === worker.currentAttempt) ??
    [...worker.attempts].sort((a, b) => b.attempt - a.attempt)[0]
  );
}

export interface WorkerHealth {
  state: WorkerState;
  /** Set only when `state === "attention"`. */
  reason: AttentionReason | null;
  /** How many times the worker was retried (attempt number − 1). */
  retries: number;
  /**
   * The undispatched worker's recorded wait reason (harden-swarm-dispatch-resilience D1), or
   * null. An unknown non-null value is kept as-is and read as a neutral wait.
   */
  wait?: string | null;
}

/**
 * One state for a worker. Order matters: terminal statuses first, then the attention
 * reasons (retrying → waiting for a daemon → offline connection → stalled attempt),
 * then queued / running.
 */
export function deriveWorkerState(
  worker: Pick<SwarmWorkerDTO, "status" | "attempts" | "currentAttempt" | "dispatchWaitStartedAt"> & { waitReason?: string | null },
  connections: readonly ConnectionLike[] | null | undefined,
  now: number = Date.now(),
): WorkerHealth {
  const retries = Math.max(0, (worker.currentAttempt || 0) - 1);
  const waiting = worker.status === "pending" || worker.status === "retrying";
  const wait = waiting ? worker.waitReason ?? null : null;
  const withWait = wait !== null ? { wait } : {};
  const done = (state: WorkerState): WorkerHealth => ({ state, reason: null, retries, ...withWait });
  const attention = (reason: AttentionReason): WorkerHealth => ({ state: "attention", reason, retries, ...withWait });

  if (worker.status === "succeeded") return done("done");
  if (worker.status === "failed") return done("failed");
  if (worker.status === "cancelled") return done("cancelled");
  // A classified wait (D1): queued (and an unknown value) stays a neutral queued state; a
  // counting reason becomes attention only after the waiting threshold.
  if (waiting && wait !== null) {
    const reason = waitAttention(worker, now);
    return reason ? attention(reason) : done("queued");
  }
  // A row from before the migration (no wait reason): the old derivation.
  if (worker.status === "retrying") return attention("retrying");

  const attempt = currentAttemptOf(worker);
  const active = attempt && ACTIVE_ATTEMPT.has(attempt.status) ? attempt : null;

  // Waiting for a capable daemon: `dispatchWaitStartedAt` is set while no daemon has taken
  // the worker (cleared on dispatch). Short waits are the normal start-up and stay queued.
  if (
    worker.status === "pending" &&
    worker.dispatchWaitStartedAt &&
    now - Date.parse(worker.dispatchWaitStartedAt) > DISPATCH_WAIT_GRACE_MS
  ) {
    return attention("waiting_daemon");
  }

  if (active?.connectionUuid && connections) {
    const connection = connections.find((c) => c.uuid === active.connectionUuid);
    if (connection && connection.effectiveStatus !== "online") return attention("offline");
  }
  if (active && attemptLiveness(active, now) === "stalled") return attention("stalled");

  if (worker.status === "running" || active?.status === "running") return done("running");
  return done("queued");
}

export interface RunHealth {
  state: SwarmHealthState;
  /** For `attention`: the first worker that needs it, and why. */
  attention: { workerUuid: string | null; reason: AttentionReason } | null;
}

/** The fields a list row (no workers) or a full detail carries. */
export interface RunLike {
  status: string;
  workerCounts?: Record<string, number> | null;
  /** I-3 (list rows): attention workers counted by the server; queued workers never count. */
  attentionCount?: number | null;
  waitingCounts?: Partial<Record<WaitReason, number>> | null;
  workers?: ReadonlyArray<
    Pick<SwarmWorkerDTO, "uuid" | "status" | "attempts" | "currentAttempt" | "dispatchWaitStartedAt"> & { waitReason?: string | null }
  > | null;
}

const RUN_STATUS_HEALTH: Record<string, SwarmHealthState> = {
  requested: "waiting_agent",
  pending_confirmation: "needs_confirmation",
  aggregating: "finishing",
  completed: "done",
  partially_failed: "done_with_failures",
  failed: "failed",
  cancelled: "cancelled",
};

/**
 * One health state for a run. `running` is split into `running` / `attention` from the
 * workers when the detail is loaded; a list row without workers uses the server's
 * `attentionCount` (I-3: queued workers never count), and a row from an older server without
 * it falls back to its `workerCounts` (a `retrying` worker still raises attention).
 */
export function deriveSwarmHealth(
  run: RunLike,
  connections: readonly ConnectionLike[] | null | undefined = null,
  now: number = Date.now(),
): RunHealth {
  const fixed = RUN_STATUS_HEALTH[run.status];
  if (fixed) return { state: fixed, attention: null };
  if (run.status !== "running") return { state: "running", attention: null };

  if (run.workers) {
    for (const worker of run.workers) {
      const health = deriveWorkerState(worker, connections, now);
      if (health.state === "attention" && health.reason) {
        return { state: "attention", attention: { workerUuid: worker.uuid, reason: health.reason } };
      }
    }
    return { state: "running", attention: null };
  }
  if (typeof run.attentionCount === "number") {
    if (run.attentionCount <= 0) return { state: "running", attention: null };
    const counts = run.waitingCounts ?? {};
    const reason: AttentionReason = (counts.executor_offline ?? 0) > 0 ? "executor_offline"
      : (counts.main_place_pending ?? 0) > 0 ? "main_place_pending"
      : (counts.exit_confirm ?? 0) > 0 ? "exit_confirm"
      : "retrying";
    return { state: "attention", attention: { workerUuid: null, reason } };
  }
  if ((run.workerCounts?.retrying ?? 0) > 0) {
    return { state: "attention", attention: { workerUuid: null, reason: "retrying" } };
  }
  return { state: "running", attention: null };
}

/** Four calm colours plus amber when the user needs to act (design §2.6). */
export const HEALTH_PILL: Record<SwarmHealthState, string> = {
  waiting_agent: SWARM_PILL.GREY,
  needs_confirmation: SWARM_PILL.AMBER,
  running: SWARM_PILL.BLUE,
  attention: SWARM_PILL.AMBER,
  finishing: SWARM_PILL.BLUE,
  done: SWARM_PILL.GREEN,
  done_with_failures: SWARM_PILL.AMBER,
  failed: SWARM_PILL.RED,
  cancelled: SWARM_PILL.GREY,
};

export const WORKER_PILL: Record<WorkerState, string> = {
  queued: SWARM_PILL.GREY,
  running: SWARM_PILL.BLUE,
  attention: SWARM_PILL.AMBER,
  done: SWARM_PILL.GREEN,
  failed: SWARM_PILL.RED,
  cancelled: SWARM_PILL.GREY,
};

/** Solid segment colours for the drawer's worker bar (light + dark pairs). */
export const WORKER_SEGMENT: Record<WorkerState, string> = {
  queued: "bg-[#CFD8DC] dark:bg-[#3a4448]",
  running: "bg-[#64B5F6] dark:bg-[#3D7FC0]",
  attention: "bg-[#FFB74D] dark:bg-[#C68A2E]",
  done: "bg-[#66BB6A] dark:bg-[#3F9A5C]",
  failed: "bg-[#E57373] dark:bg-[#C0504A]",
  cancelled: "bg-[#B0BEC5] dark:bg-[#4A555A]",
};

/**
 * Worker-status counts (a list row's `workerCounts`) folded into the worker states. With the
 * server's `attentionCount` (I-3) undispatched workers are queued except that many attention
 * ones; without it (older server) a `retrying` worker counts as attention.
 */
export function workerStateCounts(
  workerCounts: Record<string, number> | null | undefined,
  attentionCount?: number | null,
): Record<WorkerState, number> {
  const out: Record<WorkerState, number> = { queued: 0, running: 0, attention: 0, done: 0, failed: 0, cancelled: 0 };
  const aggregated = typeof attentionCount === "number";
  for (const [status, n] of Object.entries(workerCounts ?? {})) {
    if (!n) continue;
    if (status === "succeeded") out.done += n;
    else if (status === "failed") out.failed += n;
    else if (status === "cancelled") out.cancelled += n;
    else if (status === "retrying" && !aggregated) out.attention += n;
    else if (status === "running") out.running += n;
    else out.queued += n;
  }
  if (aggregated) {
    const moved = Math.min(out.queued, Math.max(0, attentionCount));
    out.queued -= moved;
    out.attention += moved;
  }
  return out;
}

/** Solid status dot per health state (entry button, activity rows). */
export const HEALTH_DOT: Record<SwarmHealthState, string> = {
  waiting_agent: WORKER_SEGMENT.queued,
  needs_confirmation: WORKER_SEGMENT.attention,
  running: WORKER_SEGMENT.running,
  attention: WORKER_SEGMENT.attention,
  finishing: WORKER_SEGMENT.running,
  done: WORKER_SEGMENT.done,
  done_with_failures: WORKER_SEGMENT.attention,
  failed: WORKER_SEGMENT.failed,
  cancelled: WORKER_SEGMENT.cancelled,
};
