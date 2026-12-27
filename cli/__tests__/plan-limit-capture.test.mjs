// Plan-limit capture end to end inside the CLI: recorded frames -> transcript hooks ->
// waker -> turn reporter -> the terminal turn-advance body (contract C2).
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { Waker } from "../waker.mjs";
import { createTranscriptUploadHooks, extractTurnRateLimits } from "../upload-hooks.mjs";
import { createTurnReporter } from "../turn-reporter.mjs";
import { CodexAppServerEvents } from "../codex-app-server-events.mjs";
import { createCodexRateLimitTracker } from "../plan-limit-adapters.mjs";
import { planLimitSnapshotSchema } from "../../src/services/plan-limit.service.ts";

const silent = { info() {}, warn() {}, error() {} };
const load = (path) => JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8"));
const CLAUDE = load("plan-limits/claude-rate-limit-events.json").frames;
const CODEX = load("plan-limits/codex-rate-limits-updated.json").notifications;
const NORMAL_TURN = load("claude-stream-json/normal-turn-2.1.283.json").transcript
  .filter((t) => t.direction === "stdout").map((t) => t.frame);
const NOW = new Date("2026-12-09T16:18:42.000Z");

const TASK_NOTIF = {
  uuid: "notif-1", projectUuid: "proj-1", entityType: "task", entityUuid: "task-1",
  entityTitle: "Build the thing", action: "task_assigned", message: "",
  actorType: "user", actorUuid: "user-1", actorName: "Alice",
};

/** A spawner that replays recorded stream frames through onMessage, like ClaudeSpawner does. */
function replaySpawner(frames, exitCode = 0) {
  return {
    wake: vi.fn(async ({ sessionId, onChild, onMessage }) => {
      onChild?.({ pid: 4242, on: () => {}, kill: () => {} });
      for (const frame of frames) onMessage?.(frame);
      return { sessionId, exitCode, isNew: true };
    }),
  };
}

function fakeFetch() {
  const bodies = [];
  const fetchImpl = vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url).includes("/turn-advance")) bodies.push(body);
    const turn = { uuid: body.turnUuid ?? "turn-1" };
    return new Response(JSON.stringify({ success: true, data: { turn } }), { status: 200 });
  });
  return { fetchImpl, bodies };
}

async function runWake(frames, { exitCode = 0 } = {}) {
  const { fetchImpl, bodies } = fakeFetch();
  const hooks = createTranscriptUploadHooks({ url: "https://c", apiKey: "cho_x", logger: silent, fetchImpl, now: () => NOW });
  const advanceTurn = createTurnReporter({
    url: "https://c", apiKey: "cho_x", logger: silent, fetchImpl, getConnectionUuid: () => "conn-1",
  });
  const waker = new Waker({
    creds: { url: "https://c", apiKey: "cho_x" },
    lineage: { resolve: vi.fn(async () => ({ rootIdeaUuid: null, directIdeaUuid: null })) },
    spawner: replaySpawner(frames, exitCode),
    cwd: "/work/dir", hooks, logger: silent,
    writeMcpConfigFn: vi.fn(() => ({ path: "/tmp/m.json", cleanup: vi.fn() })),
    isNewSessionFn: vi.fn(() => true),
    reportInterrupt: vi.fn(async () => ({ ok: true })),
    advanceTurn,
  });
  const resolved = await waker.keyFor(TASK_NOTIF);
  await waker.wake(TASK_NOTIF, resolved.key, resolved);
  return bodies;
}

describe("Claude daemon wake: rateLimits on the terminal turn-advance", () => {
  it("sends the turn's latest rate_limit_event as C1, alongside usage, on the ended edge only", async () => {
    const result = NORMAL_TURN.findIndex((f) => f.type === "result");
    // An earlier frame in the same turn is superseded by the later one.
    const frames = [...NORMAL_TURN.slice(0, result), CLAUDE.bobDaemon, CLAUDE.rikerDaemon, ...NORMAL_TURN.slice(result)];
    const bodies = await runWake(frames);

    const running = bodies.find((b) => b.status === "running");
    const ended = bodies.find((b) => b.status === "ended");
    expect(running).not.toHaveProperty("rateLimits");
    expect(ended.usage).toMatchObject({ source: "claude_code" });
    expect(ended.rateLimits).toEqual([{
      credentialKind: "daemon", source: "claude_code", observedAt: NOW.toISOString(),
      windows: [
        { window: "five_hour", usedPercent: 20, resetsAt: "2026-12-09T21:00:00.000Z", status: "allowed" },
        { window: "seven_day", usedPercent: 35, resetsAt: "2026-12-15T18:00:00.000Z", status: "allowed" },
      ],
    }]);
    expect(planLimitSnapshotSchema.array().safeParse(ended.rateLimits).success).toBe(true);
  });

  it("rides the interrupted edge too", async () => {
    const bodies = await runWake([CLAUDE.homerDaemon], { exitCode: 1 });
    const interrupted = bodies.find((b) => b.status === "interrupted");
    expect(interrupted.rateLimits[0].windows.map((w) => w.usedPercent)).toEqual([18, 34]);
  });

  it("sends no rateLimits when the wake saw no rate_limit_event, and still advances", async () => {
    const bodies = await runWake(NORMAL_TURN);
    const ended = bodies.find((b) => b.status === "ended");
    expect(ended).toBeDefined();
    expect(ended.usage).toBeDefined();
    expect(ended).not.toHaveProperty("rateLimits");
  });

  it("drops an unparseable rate_limit_event instead of sending a partial snapshot", async () => {
    const bad = JSON.parse(JSON.stringify(CLAUDE.bobDaemon));
    bad.rate_limit_info.unifiedWindows.five_hour.utilization = "high";
    const bodies = await runWake([bad, ...NORMAL_TURN]);
    expect(bodies.find((b) => b.status === "ended")).not.toHaveProperty("rateLimits");
  });

  it("does not carry one wake's limits into the next wake", async () => {
    const { fetchImpl } = fakeFetch();
    const hooks = createTranscriptUploadHooks({ url: "https://c", apiKey: "k", logger: silent, fetchImpl, batchDelayMs: 0 });
    await hooks.onSessionStart({ sessionId: "s" });
    await hooks.onTranscriptMessage({ sessionId: "s", message: CLAUDE.bobDaemon });
    expect((await hooks.onSessionEnd({ sessionId: "s" })).rateLimits).toHaveLength(1);
    await hooks.onSessionStart({ sessionId: "s" });
    expect((await hooks.onSessionEnd({ sessionId: "s" })).rateLimits).toBeNull();
  });
});

describe("Codex wake: rateLimits from merged account/rateLimits/updated", () => {
  const threadId = "thread", turnId = "turn";
  function codexTurn(notifications, { model = "gpt-6.2-sol" } = {}) {
    const frames = [];
    // As in CodexSpawner: every message goes to the tracker, then to the bridge.
    const rateLimits = createCodexRateLimitTracker({ now: () => NOW });
    const adapter = new CodexAppServerEvents({ threadId, isNew: true, model, onMessage: (m) => frames.push(m), rateLimits });
    adapter.confirmTurn(turnId);
    for (const n of notifications) { rateLimits.accept(n); adapter.accept(n); }
    adapter.accept({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 } } } });
    adapter.accept({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
    return frames;
  }

  it("sends a single seven_day window built from the recorded notifications", async () => {
    const bodies = await runWake(codexTurn([CODEX.mario, CODEX.bender]));
    const ended = bodies.find((b) => b.status === "ended");
    expect(ended.rateLimits).toEqual([{
      credentialKind: "codex", source: "codex", observedAt: NOW.toISOString(),
      windows: [{ window: "seven_day", usedPercent: 57, resetsAt: "2026-12-14T20:17:40.000Z", status: null }],
    }]);
    expect(ended.usage).toMatchObject({ model: "gpt-6.2-sol", source: "codex" });
  });

  it("sends no rateLimits when the turn saw no notification", async () => {
    const bodies = await runWake(codexTurn([]));
    expect(bodies.find((b) => b.status === "ended")).not.toHaveProperty("rateLimits");
  });

  it("ignores Codex-family forks (TRAE), whose limits are not the Codex account's", () => {
    const [completed] = codexTurn([CODEX.mario]).filter((f) => f.type === "turn.completed");
    expect(extractTurnRateLimits(completed, { codexUsageSource: "trae" })).toBeNull();
    expect(extractTurnRateLimits(completed, { codexUsageSource: "codex" })).not.toBeNull();
  });
});
