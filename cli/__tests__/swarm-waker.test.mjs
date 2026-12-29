// add-swarm-run-single-agent §3.7 — the swarm branch of the Waker end to end with a mocked
// spawner: received at enqueue, ack only at the real process start, heartbeats while alive,
// exit with pidGone, MCP file cleanup, the kill paths (superseded / revoked / budget /
// deadline / interrupt), queue concurrency, and the daemon's capability self-report.
import { describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { Waker } from "../waker.mjs";
import { WakeQueue } from "../wake-queue.mjs";
import { createControlHandler } from "../control-handler.mjs";
import { createSwarmWorkerDispatcher } from "../swarm-worker.mjs";
import { buildDaemon } from "../daemon.mjs";
import { swarmPayload } from "./fixtures/swarm/payload.mjs";

const silent = { info() {}, warn() {}, error() {} };
const FRAMES = JSON.parse(readFileSync(new URL("./fixtures/swarm/claude-frames-2.1.323.json", import.meta.url), "utf8"));
const CREDS = { url: "https://chorus.test", apiKey: "cho_daemon", agentUuid: "agent-1" };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 3000) {
  await vi.waitFor(() => expect(fn()).toBeTruthy(), { timeout, interval: 2 });
}

/** A spawner whose child lives until killed or `release(code)`. */
function heldSpawner({ frames = [], autoExit = null } = {}) {
  const spawner = { wakes: [], children: [] };
  spawner.wake = vi.fn((params) => new Promise((resolve) => {
    const child = { pid: 1000 + spawner.children.length, release: (code) => resolve({ sessionId: params.sessionId, backendSessionId: "b", exitCode: code, isNew: true }) };
    child.kill = () => child.release(130);
    spawner.children.push(child);
    spawner.wakes.push(params);
    params.onChild(child);
    for (const f of frames) params.onMessage(f);
    if (autoExit !== null) setTimeout(() => child.release(autoExit), 0);
  }));
  return spawner;
}

function harness({ spawner = heldSpawner(), rest: restOver = {}, payload = {}, swarm: swarmOver = {}, advance } = {}) {
  const calls = [];
  const rest = {
    received: vi.fn(async (a) => { calls.push(["received", a]); return { ok: true, data: { current: true } }; }),
    ack: vi.fn(async (a, body) => { calls.push(["ack", a, body]); return { ok: true, data: { current: true } }; }),
    heartbeat: vi.fn(async () => { calls.push(["heartbeat"]); return { ok: true, data: { accepted: true } }; }),
    exit: vi.fn(async (a, body) => { calls.push(["exit", a, body]); return { ok: true }; }),
    ...restOver,
  };
  const store = { record: vi.fn(), remove: vi.fn() };
  const advanceTurn = advance ?? vi.fn(async (r) => ({ ok: true, data: { turnUuid: r.turnUuid } }));
  const hooks = { onSessionStart: vi.fn(async () => {}), onTranscriptMessage: vi.fn(async () => {}), onSessionEnd: vi.fn(async () => ({ relayError: null, usage: { inputTokens: 5, outputTokens: 7 } })), onExecutionChange: vi.fn() };
  const killer = vi.fn(async (child) => child.kill());
  const waker = new Waker({
    creds: CREDS, lineage: { resolve: async () => ({ rootIdeaUuid: null, directIdeaUuid: null }) },
    spawner, cwd: "/repo", hooks, logger: silent, advanceTurn, killer, getConnectionUuid: () => "conn-1",
    isNewSessionFn: () => true, validateRuntimeCwd: async (cwd) => ({ normalizedPath: cwd }),
    swarm: { rest, store, backend: "claude-code", resolveReadonlyLevel: async () => "harness_sandbox",
      getCliVersion: async () => "2.1.323", command: "/usr/bin/claude", heartbeatIntervalMs: 15, sleep: async () => {}, ...swarmOver },
  });
  const p = swarmPayload(payload);
  const notification = {
    action: "swarm_worker", turnUuid: `turn-${p.attemptUuid}`, admissionUuid: "11111111-1111-4111-8111-111111111111",
    wakeRecoveryProtocol: 1, sessionId: p.sessionId, entityType: "swarm_worker", entityUuid: p.workerUuid,
    directIdeaUuid: p.rootIdeaUuid, promptText: "WORKER PROMPT", swarm: p,
  };
  return { waker, rest, store, advanceTurn, hooks, killer, spawner, calls, notification, key: `session:${p.sessionId}` };
}

describe("Waker swarm branch — lifecycle", () => {
  it("spawn → ack (levels + cliVersion) → heartbeats → exit(pidGone) → cleanup", async () => {
    const readProcessIdentity = vi.fn(() => ({ startTime: "linux:4242", bootId: "boot-1" }));
    const h = harness({ swarm: { readProcessIdentity } });
    const done = h.waker.wakeBatch([h.notification], h.key, {});
    await until(() => h.spawner.children.length === 1);
    const params = h.spawner.wakes[0];
    expect(params).toMatchObject({ prompt: "WORKER PROMPT", sessionId: "swarm:w-1:1", cwd: "/repo", isNew: true });
    expect(params.swarm.env.CHORUS_API_KEY).toMatch(/^chw_/);
    expect(params.swarm.args).toContain("--restricted");
    expect(existsSync(params.mcpConfigPath)).toBe(true);
    await until(() => h.rest.ack.mock.calls.length === 1);
    expect(h.rest.ack).toHaveBeenCalledWith("att-1", { readonlyEnforcement: "harness_sandbox", budgetEnforcement: null, credentialIsolation: "full", cliVersion: "2.1.323" });
    // registered for interrupt control, but never in the DaemonExecution snapshot
    const entry = h.waker.executions.get("swarm_worker:w-1|session:swarm:w-1:1");
    expect(entry.child).toBe(h.spawner.children[0]);
    expect(h.waker.buildExecutionSnapshot()).toEqual([]);
    // the pid is recorded with its start time + boot id (the restart reconcile's kill proof)
    expect(h.store.record).toHaveBeenCalledWith(expect.objectContaining({ attemptUuid: "att-1", pid: 1000, connectionUuid: "conn-1", agentUuid: "agent-1",
      startTime: "linux:4242", bootId: "boot-1" }));
    expect(readProcessIdentity).toHaveBeenCalledWith(1000);
    await until(() => h.rest.heartbeat.mock.calls.length >= 2);
    expect(h.rest.heartbeat).toHaveBeenCalledWith(params.swarm.env.CHORUS_SWARM_TOKEN);
    expect(h.rest.exit).not.toHaveBeenCalled();
    h.spawner.children[0].release(0);
    await done;
    const beats = h.rest.heartbeat.mock.calls.length;
    await tick(40);
    expect(h.rest.heartbeat.mock.calls.length).toBe(beats); // stopped with the process
    expect(h.rest.exit).toHaveBeenCalledExactlyOnceWith("att-1", { exitReason: "exited", pidGone: true });
    expect(existsSync(params.mcpConfigPath)).toBe(false);
    expect(h.store.remove).toHaveBeenCalledWith("att-1");
    expect(h.waker.executions.size).toBe(0);
    // turn: exact admission before the spawn, then ended with the flushed usage
    const statuses = h.advanceTurn.mock.calls.map(([r]) => r.status);
    expect(statuses).toEqual(["running", "ended"]);
    expect(h.advanceTurn.mock.calls[0][0]).toMatchObject({ turnUuid: "turn-att-1", turnUuids: ["turn-att-1"], wakeRecoveryProtocol: 1, connectionUuid: "conn-1" });
    expect(h.advanceTurn.mock.calls[1][0]).toMatchObject({ turnUuid: "turn-att-1", usage: { inputTokens: 5, outputTokens: 7 } });
    expect(h.advanceTurn.mock.calls[1][0].entityType ?? null).toBeNull();
    // order: ack strictly after the spawn, exit last
    expect(h.calls[0][0]).toBe("ack");
  });

  it("a crashed process reports its redacted exit diagnostic (exit code, signal, message, stderr tail)", async () => {
    const spawner = { wakes: [], children: [] };
    spawner.wake = vi.fn(async (params) => {
      params.onChild({ pid: 2000, kill: () => {} });
      return {
        sessionId: params.sessionId, backendSessionId: "b", exitCode: 1, isNew: true,
        wakeError: {
          kind: "execution", source: "claude", exitCode: 1, signal: null, message: "boom with chw_TOPSECRET123456",
          details: "TOKEN_X=abc\nat /home/u/.ssh/id (fail)\nat /repo/src/a.ts:1:1",
        },
      };
    });
    const h = harness({ spawner });
    await h.waker.wakeBatch([h.notification], h.key, {});
    const [, body] = h.rest.exit.mock.calls[0];
    expect(body).toMatchObject({ exitReason: "crashed", pidGone: true, wakeError: { exitCode: 1, signal: null } });
    expect(body.wakeError.message).toBe("boom with [redacted]");
    expect(body.wakeError.details).toBe("TOKEN_X=[redacted]\nat [path] (fail)\nat /repo/src/a.ts:1:1");
  });

  it("ack says the attempt is no longer current → kill, exit superseded", async () => {
    const h = harness({ rest: { ack: vi.fn(async () => ({ ok: true, data: { current: false } })) } });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.killer).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledExactlyOnceWith("att-1", { exitReason: "superseded", pidGone: true, wakeError: { exitCode: 130, signal: null } });
    expect(h.advanceTurn.mock.calls.at(-1)[0]).toMatchObject({ status: "interrupted", interruptedReason: "crash" });
  });

  it("heartbeat 401 (revoked token) → kill, exit token_revoked", async () => {
    const h = harness({ rest: { heartbeat: vi.fn(async () => ({ ok: false, status: 401 })) } });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.killer).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "token_revoked", pidGone: true, wakeError: { exitCode: 130, signal: null } });
  });

  it("heartbeat accepted:false (attempt ended server-side) → kill, exit superseded", async () => {
    const h = harness({ rest: { heartbeat: vi.fn(async () => ({ ok: true, data: { accepted: false } })) } });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "superseded", pidGone: true, wakeError: { exitCode: 130, signal: null } });
  });

  it("token probe over budget (message_delta fixture) → kill process tree, budget_exceeded with usage", async () => {
    const h = harness({
      spawner: heldSpawner({ frames: [FRAMES.messageStart, FRAMES.messageDelta, FRAMES.messageStop] }),
      payload: { budget: { workerBudgetTokens: 1000, workerBudgetUsd: null } },
    });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wakes[0].swarm.extraArgs).toEqual(["--include-partial-messages"]);
    expect(h.killer).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "budget_exceeded", pidGone: true, detail: { usageTokens: 14422 }, wakeError: { exitCode: 130, signal: null } });
    expect(h.rest.ack.mock.calls[0][1].budgetEnforcement).toBe("probe");
    // stream_event frames never reach the transcript hook
    expect(h.hooks.onTranscriptMessage).not.toHaveBeenCalled();
  });

  it("native USD cap (error_max_budget_usd fixture) → budget_exceeded with the reported cost", async () => {
    const h = harness({
      spawner: heldSpawner({ frames: [FRAMES.assistantZeroUsage, FRAMES.maxBudgetResult], autoExit: 1 }),
      payload: { budget: { workerBudgetTokens: null, workerBudgetUsd: 0.004 } },
    });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.killer).not.toHaveBeenCalled();
    expect(h.spawner.wakes[0].swarm.extraArgs).toEqual(["--max-budget-usd", "0.004"]);
    expect(h.rest.ack.mock.calls[0][1].budgetEnforcement).toBe("harness_native");
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "budget_exceeded", pidGone: true, detail: { costUsd: 0.0058 }, wakeError: { exitCode: 1, signal: null } });
    expect(h.hooks.onTranscriptMessage).toHaveBeenCalledTimes(2);
  });

  it("the deadline always kills", async () => {
    const h = harness({ payload: { timeoutSec: 1 }, swarm: { heartbeatIntervalMs: 60_000 } });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.killer).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "deadline_exceeded", pidGone: true, wakeError: { exitCode: 130, signal: null } });
  }, 5000);

  it("a refused turn admission never spawns and reports the attempt final", async () => {
    const h = harness({ advance: vi.fn(async () => ({ ok: false, status: 409 })) });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wake).not.toHaveBeenCalled();
    expect(h.rest.ack).not.toHaveBeenCalled();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "superseded", pidGone: true });
  });

  it("writable without a worktree provider is not started (worktree_unavailable)", async () => {
    const h = harness({ payload: { mode: "writable" }, swarm: { permissionMode: "yolo" } });
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wake).not.toHaveBeenCalled();
    expect(h.advanceTurn).not.toHaveBeenCalled();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "worktree_unavailable", pidGone: true });
  });

  it("a writable attempt on a chorus-mode (or mode-less) Waker is refused writable_requires_yolo, never spawned", async () => {
    for (const permissionMode of ["chorus", undefined]) {
      const h = harness({ payload: { mode: "writable" }, swarm: { permissionMode, prepareWorktree: vi.fn() } });
      await h.waker.wakeBatch([h.notification], h.key, {});
      expect(h.spawner.wake).not.toHaveBeenCalled();
      expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "writable_requires_yolo", pidGone: true });
    }
  });
});

describe("interrupt control reaches swarm executions", () => {
  const control = (h) => createControlHandler({ waker: h.waker, getConnectionUuid: () => "conn-1", killer: h.killer, logger: silent, advanceTurn: vi.fn() });
  const interrupt = { type: "control", command: "interrupt", targetConnectionUuid: "conn-1", entityType: "swarm_worker", entityUuid: "w-1", sessionId: "swarm:w-1:1" };

  it("kills a running attempt and reports exit interrupted", async () => {
    const h = harness({ swarm: { heartbeatIntervalMs: 60_000 } });
    const done = h.waker.wakeBatch([h.notification], h.key, {});
    await until(() => h.spawner.children.length === 1);
    control(h)(interrupt);
    await done;
    expect(h.killer).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "interrupted", pidGone: true, wakeError: { exitCode: 130, signal: null } });
    expect(h.advanceTurn.mock.calls.at(-1)[0]).toMatchObject({ status: "interrupted", interruptedReason: "user" });
  });

  it("a queued attempt interrupted before its slot never spawns", async () => {
    const h = harness();
    h.waker.markQueued(h.notification, h.key, { rootIdeaUuid: "idea-1", directIdeaUuid: "idea-1" });
    control(h)(interrupt);
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wake).not.toHaveBeenCalled();
    expect(h.rest.exit).toHaveBeenCalledWith("att-1", { exitReason: "interrupted", pidGone: true });
    expect(h.killer).not.toHaveBeenCalled();
  });

  it("an interrupt for an unknown attempt sends no turn report and kills nothing", () => {
    const h = harness();
    const advanceTurn = vi.fn();
    createControlHandler({ waker: h.waker, getConnectionUuid: () => "conn-1", killer: h.killer, logger: silent, advanceTurn })(interrupt);
    expect(advanceTurn).not.toHaveBeenCalled();
    expect(h.killer).not.toHaveBeenCalled();
  });

  it("an interrupt that beats received / markQueued is recorded: the attempt never spawns and is reported interrupted", async () => {
    const h = harness();
    // Nothing is known about the attempt yet (still in the dispatcher's `received` await).
    expect(h.waker.executions.size).toBe(0);
    control(h)(interrupt);
    expect(h.waker.pendingSwarmCancels.size).toBe(1);
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wake).not.toHaveBeenCalled();
    expect(h.advanceTurn).not.toHaveBeenCalled(); // no turn admission either
    expect(h.rest.exit).toHaveBeenCalledExactlyOnceWith("att-1", { exitReason: "interrupted", pidGone: true });
    expect(h.waker.pendingSwarmCancels.size).toBe(0); // consumed
  });

  it("a recorded early interrupt is attempt-exact: the next attempt of the same worker still runs", async () => {
    const h = harness({ spawner: heldSpawner({ autoExit: 0 }), payload: { attempt: 2, attemptUuid: "att-2", sessionId: "swarm:w-1:2" } });
    control(h)(interrupt); // for swarm:w-1:1
    control(h)({ ...interrupt, sessionId: "" }); // no anchor: never a worker-wide flag
    expect(h.waker.pendingSwarmCancels.size).toBe(1);
    await h.waker.wakeBatch([h.notification], h.key, {});
    expect(h.spawner.wake).toHaveBeenCalledOnce();
    expect(h.rest.exit).toHaveBeenCalledWith("att-2", { exitReason: "exited", pidGone: true });
  });

  it("pending early interrupts expire and are bounded", () => {
    const h = harness();
    for (let i = 0; i < 600; i++) h.waker.markSwarmCancelPending("swarm_worker", `w-${i}`, `swarm:w-${i}:1`);
    expect(h.waker.pendingSwarmCancels.size).toBe(500);
    for (const k of h.waker.pendingSwarmCancels.keys()) h.waker.pendingSwarmCancels.set(k, Date.now() - 1);
    h.waker.markSwarmCancelPending("swarm_worker", "w-x", "swarm:w-x:1");
    expect(h.waker.pendingSwarmCancels.size).toBe(1);
  });
});

describe("queue: received at enqueue, ack at the real start", () => {
  function wire(maxConcurrency) {
    const h = harness({ swarm: { heartbeatIntervalMs: 60_000 } });
    const queue = new WakeQueue({ maxConcurrency, logger: silent, runBatch: (key, items) => h.waker.wakeBatch(items.map((i) => i.notification), key, items[0].attribution) });
    const dispatch = createSwarmWorkerDispatcher({ rest: h.rest, enqueue: (k, i) => queue.enqueue(k, i), markQueued: (n, k, a) => h.waker.markQueued(n, k, a), logger: silent });
    const turn = (w) => {
      const swarm = swarmPayload({ workerUuid: w, attemptUuid: `att-${w}`, sessionId: `swarm:${w}:1`, workerIndex: w === "W1" ? 1 : 2 });
      return { turnUuid: `turn-${w}`, sessionId: swarm.sessionId, promptText: "P", key: `session:${swarm.sessionId}`, swarm };
    };
    return { h, queue, dispatch, turn };
  }

  it("two workers run concurrently under separate session keys", async () => {
    const { h, queue, dispatch, turn } = wire(4);
    await dispatch(turn("W1"));
    await dispatch(turn("W2"));
    await until(() => h.rest.ack.mock.calls.length === 2);
    expect(h.spawner.children).toHaveLength(2);
    expect(h.spawner.wakes.map((w) => w.sessionId).sort()).toEqual(["swarm:W1:1", "swarm:W2:1"]);
    for (const c of h.spawner.children) c.release(0);
    await queue.drain(2000);
    expect(h.rest.exit.mock.calls.map((c) => c[0]).sort()).toEqual(["att-W1", "att-W2"]);
  });

  it("maxConcurrency 1: the second waits as received (no ack) and runs after the first", async () => {
    const { h, queue, dispatch, turn } = wire(1);
    await dispatch(turn("W1"));
    await dispatch(turn("W2"));
    expect(h.rest.received.mock.calls.map((c) => c[0])).toEqual(["att-W1", "att-W2"]);
    await until(() => h.rest.ack.mock.calls.length === 1);
    await tick(30);
    expect(h.rest.ack.mock.calls.map((c) => c[0])).toEqual(["att-W1"]);
    expect(h.spawner.children).toHaveLength(1);
    // the waiting attempt is visible as queued (for interrupt), the first as running
    expect(h.waker.executions.get("swarm_worker:W2|session:swarm:W2:1")?.status).toBe("queued");
    h.spawner.children[0].release(0);
    await until(() => h.rest.ack.mock.calls.length === 2);
    expect(h.rest.ack.mock.calls[1][0]).toBe("att-W2");
    h.spawner.children[1].release(0);
    await queue.drain(2000);
    expect(h.rest.exit.mock.calls.map((c) => c[0])).toEqual(["att-W1", "att-W2"]);
  });
});

describe("daemon wiring", () => {
  function capture(agentType, permissionMode, extra = {}) {
    const seen = [];
    const daemon = buildDaemon({ url: "https://c", apiKey: "cho_x", agentUuid: "agent-1" }, {
      ...extra,
      agentType, logger: silent, ...(permissionMode ? { permissionMode } : {}), spawner: { wake: vi.fn(), env: {}, platform: "linux" },
      mcpClient: { callTool: vi.fn(), disconnect: vi.fn() }, lineage: { resolve: vi.fn() },
      hooks: { onConnect: vi.fn(), onExecutionChange() {} },
      makeSseListener: (opts) => { seen.push(opts); return { connect: vi.fn(), disconnect: vi.fn() }; },
      swarmAttemptStore: { list: () => [], record: vi.fn(), remove: vi.fn() },
      resolveSwarmReadonlyLevel: async () => "harness_sandbox", getSwarmCliVersion: async () => null,
    });
    return { daemon, opts: seen[0] };
  }

  it("self-reports swarmWorker only for claude-code and codex (+ swarmReadonlyOnly unless yolo), and wires the router hook", () => {
    // chorus mode (the daemon default): readonly attempts only
    expect(capture("claude-code").opts.capabilities).toEqual(["swarmWorker", "swarmReadonlyOnly"]);
    expect(capture("codex", "chorus").opts.capabilities).toEqual(["swarmWorker", "swarmReadonlyOnly"]);
    expect(capture("claude-code", "yolo").opts.capabilities).toEqual(["swarmWorker"]);
    expect(capture("codex", "yolo").opts.capabilities).toEqual(["swarmWorker"]);
    expect(capture("agy", "yolo").opts.capabilities).toEqual([]);
    const agy = capture("agy");
    expect(agy.opts.capabilities).toEqual([]);
    expect(agy.daemon.router.dispatchSwarmWorker).toBeNull();
    expect(capture("claude-code").daemon.router.dispatchSwarmWorker).toEqual(expect.any(Function));
  });

  it("self-reports each served path's gitCommonDir (swarm backends only)", () => {
    const resolveGitCommonDir = vi.fn((dir) => (dir === "/repo-wt" ? "/repo/.git" : null));
    expect(capture("claude-code", "yolo", { cwd: "/repo-wt", resolveGitCommonDir }).opts.gitCommonDir).toBe("/repo/.git");
    expect(resolveGitCommonDir).toHaveBeenCalledWith("/repo-wt");
    expect(capture("codex", "yolo", { cwd: "/elsewhere", resolveGitCommonDir }).opts.gitCommonDir).toBeNull();
    // No cwd: the process cwd is the served path.
    capture("codex", undefined, { resolveGitCommonDir });
    expect(resolveGitCommonDir).toHaveBeenLastCalledWith(process.cwd());
    resolveGitCommonDir.mockClear();
    expect(capture("agy", "yolo", { cwd: "/repo-wt", resolveGitCommonDir }).opts.gitCommonDir).toBeNull();
    expect(resolveGitCommonDir).not.toHaveBeenCalled();
    // The default resolver reads the real repository of the served path.
    expect(capture("codex", "yolo", { cwd: process.cwd() }).opts.gitCommonDir).toEqual(expect.stringMatching(/\.git$/));
  });

  it("start() reconciles recorded attempts before connecting", async () => {
    const order = [];
    const exit = vi.fn(async () => { order.push("exit"); return { ok: true }; });
    const daemon = buildDaemon({ url: "https://c", apiKey: "cho_x", agentUuid: "agent-1" }, {
      agentType: "claude-code", logger: silent, spawner: { wake: vi.fn(), env: {}, platform: "linux" },
      mcpClient: { callTool: vi.fn(), disconnect: vi.fn() }, lineage: { resolve: vi.fn() },
      hooks: { onConnect: vi.fn(), onExecutionChange() {} },
      makeSseListener: () => ({ connect: vi.fn(() => order.push("connect")), disconnect: vi.fn() }),
      swarmAttemptStore: { list: () => [{ attemptUuid: "a1", agentUuid: "agent-1", connectionUuid: "c-old", pid: -1 }], record: vi.fn(), remove: vi.fn() },
      swarmRest: { exit, received: vi.fn(), ack: vi.fn(), heartbeat: vi.fn() },
      resolveSwarmReadonlyLevel: async () => "harness_sandbox", getSwarmCliVersion: async () => null,
    });
    await daemon.start();
    expect(exit).toHaveBeenCalledWith("a1", { exitReason: "daemon_restart", pidGone: true, connectionUuid: "c-old" });
    expect(order).toEqual(["exit", "connect"]);
  });
});
