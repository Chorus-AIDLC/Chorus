// redesign-swarm-ui §3 — the single derived health state (run) and worker state.
import { describe, expect, it } from "vitest";
import {
  DISPATCH_WAIT_GRACE_MS,
  HEALTH_PILL,
  HEARTBEAT_STALL_MS,
  SWARM_HEALTH_STATES,
  WORKER_PILL,
  WORKER_STATES,
  attemptLiveness,
  deriveSwarmHealth,
  deriveWorkerState,
  workerStateCounts,
} from "../swarm-health";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function attempt(over: Record<string, unknown> = {}) {
  return {
    uuid: "a1", workerUuid: "w1", attempt: 1, sessionId: "swarm:w1:1", daemonSessionUuid: "ds1", connectionUuid: "c1",
    status: "running", receivedAt: ago(60_000), ackAt: ago(50_000), lastHeartbeatAt: ago(10_000), deadlineAt: null,
    exitConfirmedAt: null, endedAt: null, startHead: null, readonlyEnforcement: null, budgetEnforcement: null,
    credentialIsolation: null, cliVersion: null, failureReason: null, createdAt: ago(70_000),
    ...over,
  };
}

function worker(over: Record<string, unknown> = {}) {
  return {
    uuid: "w1", status: "running", currentAttempt: 1, dispatchWaitStartedAt: null,
    attempts: [attempt()],
    ...over,
  } as Parameters<typeof deriveWorkerState>[0] & { uuid: string };
}

const online = [{ uuid: "c1", effectiveStatus: "online" }];
const offline = [{ uuid: "c1", effectiveStatus: "offline" }];

describe("deriveWorkerState", () => {
  it("maps terminal statuses to done / failed / cancelled", () => {
    expect(deriveWorkerState(worker({ status: "succeeded" }), online, NOW).state).toBe("done");
    expect(deriveWorkerState(worker({ status: "failed" }), online, NOW).state).toBe("failed");
    expect(deriveWorkerState(worker({ status: "cancelled" }), online, NOW).state).toBe("cancelled");
  });

  it("running with a fresh heartbeat on an online connection is running", () => {
    expect(deriveWorkerState(worker(), online, NOW)).toEqual({ state: "running", reason: null, retries: 0 });
  });

  it("a pending worker is queued, and needs attention only after the dispatch-wait grace", () => {
    const fresh = worker({ status: "pending", currentAttempt: 0, attempts: [], dispatchWaitStartedAt: ago(5_000) });
    expect(deriveWorkerState(fresh, online, NOW).state).toBe("queued");
    const waiting = worker({ status: "pending", currentAttempt: 0, attempts: [], dispatchWaitStartedAt: ago(DISPATCH_WAIT_GRACE_MS + 1_000) });
    expect(deriveWorkerState(waiting, online, NOW)).toMatchObject({ state: "attention", reason: "waiting_daemon" });
  });

  it("a dispatched, not yet received worker is queued", () => {
    expect(deriveWorkerState(worker({ status: "dispatched", attempts: [attempt({ status: "dispatched", ackAt: null })] }), online, NOW).state).toBe("queued");
  });

  it("an offline connection raises attention even with a recent heartbeat", () => {
    expect(deriveWorkerState(worker(), offline, NOW)).toMatchObject({ state: "attention", reason: "offline" });
  });

  it("a stalled heartbeat on an online connection raises attention (stalled)", () => {
    const stalled = worker({ attempts: [attempt({ lastHeartbeatAt: ago(HEARTBEAT_STALL_MS + 30_000) })] });
    expect(deriveWorkerState(stalled, online, NOW)).toMatchObject({ state: "attention", reason: "stalled" });
  });

  it("retrying raises attention and counts retries", () => {
    const retrying = worker({ status: "retrying", currentAttempt: 2, attempts: [attempt(), attempt({ uuid: "a2", attempt: 2, status: "dispatched" })] });
    expect(deriveWorkerState(retrying, online, NOW)).toEqual({ state: "attention", reason: "retrying", retries: 1 });
  });

  it("an unknown connection is not reported offline", () => {
    expect(deriveWorkerState(worker(), [], NOW).state).toBe("running");
    expect(deriveWorkerState(worker(), null, NOW).state).toBe("running");
  });
});

describe("deriveSwarmHealth", () => {
  it.each([
    ["requested", "waiting_agent"],
    ["pending_confirmation", "needs_confirmation"],
    ["aggregating", "finishing"],
    ["completed", "done"],
    ["partially_failed", "done_with_failures"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
  ])("%s → %s", (status, state) => {
    expect(deriveSwarmHealth({ status, workers: [] }).state).toBe(state);
  });

  it("running with healthy workers is running", () => {
    expect(deriveSwarmHealth({ status: "running", workers: [worker()] }, online, NOW)).toEqual({ state: "running", attention: null });
  });

  it("one stalled worker raises attention and names it", () => {
    const health = deriveSwarmHealth({
      status: "running",
      workers: [worker({ uuid: "w0" }), worker({ uuid: "w2", attempts: [attempt({ lastHeartbeatAt: ago(HEARTBEAT_STALL_MS * 2) })] })],
    }, online, NOW);
    expect(health).toEqual({ state: "attention", attention: { workerUuid: "w2", reason: "stalled" } });
  });

  it.each(["offline", "waiting_daemon", "retrying"] as const)("a %s worker raises attention", (reason) => {
    const w = reason === "offline" ? worker()
      : reason === "waiting_daemon" ? worker({ status: "pending", attempts: [], currentAttempt: 0, dispatchWaitStartedAt: ago(10 * 60_000) })
      : worker({ status: "retrying" });
    const health = deriveSwarmHealth({ status: "running", workers: [w] }, reason === "offline" ? offline : online, NOW);
    expect(health.state).toBe("attention");
    expect(health.attention?.reason).toBe(reason);
  });

  it("a list row without workers falls back to its counts (retrying → attention)", () => {
    expect(deriveSwarmHealth({ status: "running", workerCounts: { running: 2 } }).state).toBe("running");
    expect(deriveSwarmHealth({ status: "running", workerCounts: { running: 1, retrying: 1 } })).toEqual({
      state: "attention", attention: { workerUuid: null, reason: "retrying" },
    });
  });

  it("every state has a pill colour", () => {
    for (const state of SWARM_HEALTH_STATES) expect(HEALTH_PILL[state]).toMatch(/dark:/);
    for (const state of WORKER_STATES) expect(WORKER_PILL[state]).toMatch(/dark:/);
  });
});

describe("helpers", () => {
  it("attemptLiveness keeps queued, alive and stalled apart", () => {
    expect(attemptLiveness(attempt({ status: "received", ackAt: null }), NOW)).toBe("awaiting_ack");
    expect(attemptLiveness(attempt({ status: "dispatched", ackAt: null }), NOW)).toBe("awaiting_receipt");
    expect(attemptLiveness(attempt({ lastHeartbeatAt: ago(120_000) }), NOW)).toBe("stalled");
    expect(attemptLiveness(attempt(), NOW)).toBe("alive");
    expect(attemptLiveness(attempt({ status: "succeeded" }), NOW)).toBe("ended");
  });

  it("workerStateCounts folds statuses into the five states", () => {
    expect(workerStateCounts({ pending: 1, dispatched: 1, running: 2, retrying: 1, succeeded: 3, failed: 1, cancelled: 1 })).toEqual({
      queued: 2, running: 2, attention: 1, done: 3, failed: 1, cancelled: 1,
    });
    expect(workerStateCounts(null).done).toBe(0);
  });
});
