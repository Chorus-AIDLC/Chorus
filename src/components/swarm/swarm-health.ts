// src/components/swarm/swarm-health.ts
// One derived health answer per run and one state per worker (redesign-swarm-ui design §3).
// Pure and client-side: it reads the existing DTOs and the presence connection set, never
// the server. The drawer row, the run-view header and the worker rows all call these, so
// a stalled, offline, waiting-for-a-daemon or retrying worker reads the same everywhere.

import type { SwarmAttemptDTO, SwarmWorkerDTO } from "@/services/swarm-run.types";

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

/** Why a worker needs attention. Plain-language labels live under `swarm.attention.*`. */
export type AttentionReason = "stalled" | "offline" | "waiting_daemon" | "retrying";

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
}

/**
 * One state for a worker. Order matters: terminal statuses first, then the attention
 * reasons (retrying → waiting for a daemon → offline connection → stalled attempt),
 * then queued / running.
 */
export function deriveWorkerState(
  worker: Pick<SwarmWorkerDTO, "status" | "attempts" | "currentAttempt" | "dispatchWaitStartedAt">,
  connections: readonly ConnectionLike[] | null | undefined,
  now: number = Date.now(),
): WorkerHealth {
  const retries = Math.max(0, (worker.currentAttempt || 0) - 1);
  const done = (state: WorkerState): WorkerHealth => ({ state, reason: null, retries });
  const attention = (reason: AttentionReason): WorkerHealth => ({ state: "attention", reason, retries });

  if (worker.status === "succeeded") return done("done");
  if (worker.status === "failed") return done("failed");
  if (worker.status === "cancelled") return done("cancelled");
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
  attentionCount?: number | null;
  waitingCounts?: { queued?: number; executor_offline?: number; main_place_pending?: number; exit_confirm?: number } | null;
  status: string;
  workerCounts?: Record<string, number> | null;
  workers?: ReadonlyArray<Pick<SwarmWorkerDTO, "uuid" | "status" | "attempts" | "currentAttempt" | "dispatchWaitStartedAt">> | null;
}

export function hasListHealth(run: RunLike) {
  return typeof run.attentionCount === "number";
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
 * workers when the detail is loaded; a list row without workers falls back to its
 * attention aggregate when available; raw status counts alone cannot identify attention.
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
  if ((run.attentionCount ?? 0) > 0) {
    return { state: "attention", attention: null };
  }
  return { state: "running", attention: null };
}

/** Worker-status counts (a list row's `workerCounts`) folded into the worker states. */
export function workerStateCounts(
  workerCounts: Record<string, number> | null | undefined,
  attentionCount?: number | null,
  waitingCounts?: RunLike["waitingCounts"],
): Record<WorkerState, number> {
  const out: Record<WorkerState, number> = { queued: 0, running: 0, attention: 0, done: 0, failed: 0, cancelled: 0 };
  for (const [status, n] of Object.entries(workerCounts ?? {})) {
    if (!n) continue;
    if (status === "succeeded") out.done += n;
    else if (status === "failed") out.failed += n;
    else if (status === "cancelled") out.cancelled += n;
    else if (status === "running") out.running += n;
    else out.queued += n;
  }
  if (attentionCount && attentionCount > 0) {
    const queued = waitingCounts?.queued ?? 0;
    const waitingAttention = Math.min(attentionCount, Math.max(0, out.queued - queued));
    const runningAttention = Math.min(attentionCount - waitingAttention, out.running);
    out.queued -= waitingAttention;
    out.running -= runningAttention;
    out.attention = waitingAttention + runningAttention;
  }
  return out;
}
