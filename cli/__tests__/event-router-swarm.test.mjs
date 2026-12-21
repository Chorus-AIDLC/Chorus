// add-swarm-run-single-agent — the server→daemon wire contract on the daemon side: the
// swarm_run_completed completion wake maps to its trigger (a WAKE_ACTION with a prompt),
// and a swarm_worker pending turn is validated and handed to the swarm worker path
// (never a normal wake), or left pending when this daemon has no such path.
import { describe, it, expect, vi } from "vitest";
import { EventRouter, parseSwarmWorkerTurn } from "../event-router.mjs";
import { WAKE_ACTIONS, buildPrompt } from "../prompts.mjs";

const silent = { info() {}, warn() {}, error() {} };
const IDEA = "idea-1";

function swarmTurn(overrides = {}, swarm = {}) {
  return {
    turnUuid: "turn-1",
    sessionId: "swarm:W:2",
    directIdeaUuid: IDEA,
    trigger: "swarm_worker",
    operationPayload: { swarm: {
      version: 1, runUuid: "R", workerUuid: "W", workerIndex: 1, attempt: 2, attemptUuid: "A",
      sessionId: "swarm:W:2", rootIdeaUuid: IDEA, mode: "readonly", token: "chw_x", ...swarm,
    } },
    ...overrides,
  };
}

function wire(opts = {}) {
  const enqueued = [];
  const waker = { keyFor: vi.fn(async () => ({ key: `idea:${IDEA}` })), markQueued: vi.fn() };
  const router = new EventRouter({
    mcpClient: { callTool: vi.fn() }, waker, queue: { enqueue: (key, task) => enqueued.push({ key, task }) },
    wakeActions: WAKE_ACTIONS, logger: silent, getConnectionUuid: () => "conn-1", ...opts,
  });
  return { router, enqueued, waker };
}

describe("swarm wire contract (daemon router)", () => {
  it("swarm_run_completed is a wake action with a finalize prompt", () => {
    expect(WAKE_ACTIONS.has("swarm_run_completed")).toBe(true);
    const prompt = buildPrompt({ action: "swarm_run_completed", entityType: "task", entityUuid: "T", entityTitle: "Fix", projectUuid: "P", message: "2 succeeded", sessionId: "task:T" });
    expect(prompt).toContain("chorus_swarm_get_deliveries");
    expect(prompt).toContain("chorus_swarm_finalize");
  });

  it("routes an exact swarm_run_completed wake-context turn to its session (trigger mapping)", async () => {
    const { router, enqueued } = wire();
    const notification = { uuid: "n-1", action: "swarm_run_completed", entityType: "task", entityUuid: "T", recipientUuid: "agent" };
    const result = await router.dispatchPendingTurn({
      turnUuid: "t-c", sessionId: "task:T", trigger: "swarm_run_completed", wakeRecoveryProtocol: 1,
      wakeContext: { version: 1, notificationUuid: "n-1", notification },
    });
    expect(result).toEqual({ status: "accepted" });
    expect(enqueued).toHaveLength(1);
  });

  it("hands a valid swarm_worker turn to the swarm path keyed session:<anchor>", async () => {
    const dispatchSwarmWorker = vi.fn(() => ({ status: "accepted" }));
    const { router, enqueued } = wire({ dispatchSwarmWorker });
    expect(await router.dispatchPendingTurn(swarmTurn())).toEqual({ status: "accepted" });
    expect(dispatchSwarmWorker).toHaveBeenCalledWith(expect.objectContaining({ key: "session:swarm:W:2", swarm: expect.objectContaining({ attemptUuid: "A" }) }));
    expect(enqueued).toHaveLength(0);
  });

  it("leaves a swarm_worker turn pending without a swarm path, and blocks an invalid payload", async () => {
    const { router, enqueued } = wire();
    expect(await router.dispatchPendingTurn(swarmTurn())).toEqual({ status: "blocked", reason: "swarm_worker_unsupported" });
    expect(await router.dispatchPendingTurn(swarmTurn({ turnUuid: "t-2" }, { attempt: 3 }))).toEqual({ status: "blocked", reason: "invalid_swarm_payload" });
    expect(enqueued).toHaveLength(0);
  });

  it("parseSwarmWorkerTurn validates anchor, payload and root Idea", () => {
    expect(parseSwarmWorkerTurn(swarmTurn())).toMatchObject({ workerUuid: "W", attempt: 2 });
    expect(parseSwarmWorkerTurn(swarmTurn({ sessionId: "task:T" }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({ operationPayload: null }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({}, { version: 2 }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({}, { workerUuid: "X" }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({}, { mode: "root" }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({}, { runUuid: "" }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({ directIdeaUuid: "other" }))).toBeNull();
    expect(parseSwarmWorkerTurn(swarmTurn({ directIdeaUuid: null }))).toMatchObject({ attempt: 2 });
    expect(parseSwarmWorkerTurn(undefined)).toBeNull();
  });
});
