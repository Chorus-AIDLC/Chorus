// add-swarm-run-single-agent §3.7 — the daemon swarm worker building blocks: capability,
// anchor, credential isolation, the readonly + budget ladders, the self-check, REST
// classification, the router hook (received / final attempts), restart reconciliation,
// spawner swarm options and the plugin-hook no-op.
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_READONLY_DENIED_TOOLS, SWARM_WORKER_CAPABILITY, classifyAttemptReport, classifySwarmExit,
  claudeReadonlyArgs, createBudgetProbe, createSwarmAttemptStore, createSwarmRestClient,
  createSwarmWorkerDispatcher, prepareSwarmAttempt, reconcileSwarmAttemptsOnStart, reportSwarmExit,
  readClaudeSettingsEnv, swarmCapabilities, SwarmPrepareError, SWARM_READONLY_ONLY_CAPABILITY,
  compareProcessIdentity, identifyPid, readBootId, readProcessStartTime, parseCLstart, isSwarmReadonlyOnlyMode,
  readGitHead,
} from "../swarm-worker.mjs";
import { classifySelfCheck, createClaudeReadonlyLadder, startSelfCheckMcpServer } from "../swarm-selfcheck.mjs";
import { parseScopedAnchor } from "../session-anchor.mjs";
import { ClaudeSpawner, applySwarmEnv } from "../claude-spawner.mjs";
import { CodexSpawner } from "../codex-spawner.mjs";
import { createTranscriptUploadHooks } from "../upload-hooks.mjs";
import { appServerChild } from "./fixtures/codex-app-server-child.mjs";
import { swarmPayload } from "./fixtures/swarm/payload.mjs";

const silent = { info() {}, warn() {}, error() {} };
const FRAMES = JSON.parse(readFileSync(new URL("./fixtures/swarm/claude-frames-2.1.323.json", import.meta.url), "utf8"));
const CREDS = { url: "https://chorus.test", apiKey: "cho_daemon", agentUuid: "agent-1" };
const TOKEN = "chw_attempt_token";


describe("capability + anchor", () => {
  it("only claude-code and codex declare swarmWorker; only a yolo daemon declares it without swarmReadonlyOnly", () => {
    expect(swarmCapabilities("claude-code", "yolo")).toEqual([SWARM_WORKER_CAPABILITY]);
    expect(swarmCapabilities("codex", "yolo")).toEqual(["swarmWorker"]);
    expect(SWARM_READONLY_ONLY_CAPABILITY).toBe("swarmReadonlyOnly");
    // chorus mode (the default, and anything that is not yolo): readonly attempts only
    for (const mode of ["chorus", undefined, "bogus"]) {
      expect(swarmCapabilities("claude-code", mode)).toEqual(["swarmWorker", "swarmReadonlyOnly"]);
      expect(swarmCapabilities("codex", mode)).toEqual(["swarmWorker", "swarmReadonlyOnly"]);
    }
    for (const other of ["agy", "trae", "kiro", "pi", "dsh", "offline"]) {
      expect(swarmCapabilities(other, "yolo")).toEqual([]);
      expect(swarmCapabilities(other, "chorus")).toEqual([]);
    }
  });

  it("parseScopedAnchor returns kind swarm with worker uuid and attempt", () => {
    expect(parseScopedAnchor("swarm:3f2a:2")).toEqual({ kind: "swarm", entityType: "swarm_worker", entityUuid: "3f2a", attempt: 2 });
    expect(parseScopedAnchor("swarm:3f2a:0")).toBeNull();
    expect(parseScopedAnchor("swarm:3f2a")).toBeNull();
    expect(parseScopedAnchor("swarm:a:b:1")).toBeNull();
  });
});

describe("read-only HEAD report (harden-swarm-dispatch-resilience D8)", () => {
  it("readGitHead returns the cwd's HEAD in a git repository and null outside one", () => {
    const repo = mkdtempSync(join(tmpdir(), "chorus-head-"));
    const plain = mkdtempSync(join(tmpdir(), "chorus-nohead-"));
    try {
      const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "init");
      const head = git("rev-parse", "HEAD").stdout.trim();
      expect(readGitHead(repo)).toBe(head);
      expect(readGitHead(plain)).toBeNull();
      expect(readGitHead(repo, { exec: () => { throw new Error("no git"); } })).toBeNull();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("a read-only attempt reports startHead from its runtime cwd (null outside git); the ack carries it", async () => {
    const seen = [];
    const prepared = await prepareSwarmAttempt({
      payload: swarmPayload(), creds: CREDS, cwd: "/repo", backend: "codex",
      readHead: (cwd) => { seen.push(cwd); return "def5678def5678def5678def5678def5678def56"; },
    });
    try {
      expect(seen).toEqual(["/repo"]);
      expect(prepared.startHead).toBe("def5678def5678def5678def5678def5678def56");
      expect(prepared.worktree).toBeNull();
    } finally {
      prepared.cleanup();
    }
    const none = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/tmp", backend: "codex", readHead: () => null });
    try {
      expect(none.startHead).toBeNull();
    } finally {
      none.cleanup();
    }
  });
});

describe("prepareSwarmAttempt — credential isolation and ladders", () => {
  it("Claude readonly: chw_ env, no profile, per-attempt strict MCP config with the chw_ bearer, full isolation", async () => {
    const prepared = await prepareSwarmAttempt({
      payload: swarmPayload(), creds: CREDS, cwd: "/repo", backend: "claude-code",
      resolveReadonlyLevel: async () => "harness_sandbox",
    });
    try {
      expect(prepared.env).toMatchObject({
        CHORUS_API_KEY: TOKEN, CHORUS_SWARM_TOKEN: TOKEN, CHORUS_SWARM_WORKER: "1",
        CHORUS_SWARM_RUN_UUID: "run-1", CHORUS_SWARM_WORKER_UUID: "w-1", CHORUS_SWARM_ATTEMPT: "1",
        CHORUS_SWARM_ATTEMPT_UUID: "att-1", CHORUS_DAEMON_HEADLESS: "1", CHORUS_URL: CREDS.url,
      });
      expect(prepared.env).not.toHaveProperty("CHORUS_AGENT_PROFILE");
      expect(prepared.unsetEnv).toContain("CHORUS_AGENT_PROFILE");
      const cfg = JSON.parse(readFileSync(prepared.mcpConfigPath, "utf8"));
      expect(cfg.mcpServers.chorus.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(JSON.stringify(cfg)).not.toContain("cho_daemon");
      expect(prepared.spawn.args).toEqual(claudeReadonlyArgs("harness_sandbox"));
      expect(prepared.spawn.args).toContain("--strict-mcp-config");
      expect(prepared.levels).toEqual({ readonlyEnforcement: "harness_sandbox", budgetEnforcement: null, credentialIsolation: "full" });
      expect(prepared.cwd).toBe("/repo");
    } finally {
      prepared.cleanup();
    }
    expect(existsSync(prepared.mcpConfigPath)).toBe(false);
  });

  it("Claude readonly below harness_sandbox records best_effort isolation", async () => {
    for (const level of ["tool_denylist", "credential_only"]) {
      const prepared = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "claude-code", resolveReadonlyLevel: async () => level });
      expect(prepared.levels).toMatchObject({ readonlyEnforcement: level, credentialIsolation: "best_effort" });
      prepared.cleanup();
    }
  });

  it("Codex: bearer_token_env_var override, forced read-only, best_effort, no MCP file", async () => {
    const prepared = await prepareSwarmAttempt({ payload: swarmPayload({ budget: { workerBudgetTokens: 5000, workerBudgetUsd: null } }), creds: CREDS, cwd: "/r", backend: "codex", permissionMode: "yolo" });
    expect(prepared.codexConfigOverrides).toEqual({ "mcp_servers.chorus.bearer_token_env_var": "CHORUS_SWARM_TOKEN", "mcp_servers.chorus.required": true });
    expect(prepared.spawn).toMatchObject({ forceReadOnly: true, config: prepared.codexConfigOverrides });
    expect(prepared.mcpConfigPath).toBeUndefined();
    expect(prepared.levels).toEqual({ readonlyEnforcement: "harness_sandbox", budgetEnforcement: "probe", credentialIsolation: "best_effort" });
  });

  it("budget ladder: USD → harness_native (+probe flag with tokens), tokens → probe, Codex USD-only → advisory", async () => {
    const claude = (budget) => prepareSwarmAttempt({ payload: swarmPayload({ budget }), creds: CREDS, cwd: "/r", backend: "claude-code", resolveReadonlyLevel: async () => "harness_sandbox" });
    const both = await claude({ workerBudgetTokens: 1000, workerBudgetUsd: 0.5 });
    expect(both.extraArgs).toEqual(["--max-budget-usd", "0.5", "--include-partial-messages"]);
    expect(both.levels.budgetEnforcement).toBe("harness_native");
    both.cleanup();
    const tokens = await claude({ workerBudgetTokens: 1000, workerBudgetUsd: null });
    expect(tokens.extraArgs).toEqual(["--include-partial-messages"]);
    expect(tokens.levels.budgetEnforcement).toBe("probe");
    tokens.cleanup();
    const codexUsd = await prepareSwarmAttempt({ payload: swarmPayload({ budget: { workerBudgetTokens: null, workerBudgetUsd: 1 } }), creds: CREDS, cwd: "/r", backend: "codex" });
    expect(codexUsd.levels.budgetEnforcement).toBe("advisory");
  });

  it("refuses without a chw_ token, on an unsupported backend, and for writable without a worktree provider", async () => {
    await expect(prepareSwarmAttempt({ payload: swarmPayload({ token: null }), creds: CREDS, cwd: "/r", backend: "claude-code" })).rejects.toMatchObject({ exitReason: "token_unavailable" });
    await expect(prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "agy" })).rejects.toBeInstanceOf(SwarmPrepareError);
    await expect(prepareSwarmAttempt({ payload: swarmPayload({ mode: "writable" }), creds: CREDS, cwd: "/r", backend: "claude-code", permissionMode: "yolo" })).rejects.toMatchObject({ exitReason: "worktree_unavailable" });
  });

  it("a chorus-mode daemon refuses a writable attempt (writable_requires_yolo) before touching git; readonly still runs", async () => {
    const prepareWorktree = vi.fn();
    // the same predicate as the capability: every mode but yolo (also unset / unknown)
    for (const mode of ["chorus", undefined, "bogus"]) expect(isSwarmReadonlyOnlyMode(mode)).toBe(true);
    expect(isSwarmReadonlyOnlyMode("yolo")).toBe(false);
    for (const backend of ["claude-code", "codex"]) {
      for (const permissionMode of ["chorus", undefined, "bogus"]) {
        await expect(prepareSwarmAttempt({ payload: swarmPayload({ mode: "writable" }), creds: CREDS, cwd: "/r", backend,
          permissionMode, prepareWorktree })).rejects.toMatchObject({ exitReason: "writable_requires_yolo" });
      }
    }
    expect(prepareWorktree).not.toHaveBeenCalled();
    const readonly = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "codex", permissionMode: "chorus" });
    expect(readonly.levels.readonlyEnforcement).toBe("harness_sandbox");
    readonly.cleanup();
    const yolo = await prepareSwarmAttempt({ payload: swarmPayload({ mode: "writable" }), creds: CREDS, cwd: "/r", backend: "codex",
      permissionMode: "yolo", prepareWorktree: async () => ({ cwd: "/r/wt", path: "/r/wt", branch: "chorus/swarm/x/w1", startHead: "a".repeat(40) }) });
    expect(yolo.cwd).toBe("/r/wt");
    yolo.cleanup();
  });
});

describe("readonly posture (verified flags)", () => {
  it("harness_sandbox is --restricted + denylist + dontAsk + MCP allowlist, never plan mode", () => {
    const args = claudeReadonlyArgs("harness_sandbox");
    expect(args).toEqual(["--restricted", "--strict-mcp-config", "--disallowedTools", "AskUserQuestion",
      ...CLAUDE_READONLY_DENIED_TOOLS, "--allowedTools", "mcp__chorus__*", "--permission-mode", "dontAsk"]);
    expect(CLAUDE_READONLY_DENIED_TOOLS).toEqual(["Edit", "Write", "NotebookEdit", "EnterWorktree"]);
    for (const level of ["harness_sandbox", "tool_denylist", "credential_only"]) {
      const posture = claudeReadonlyArgs(level);
      expect(posture).not.toContain("plan");
      // ends on a single-value flag so appended budget/operator args are never swallowed as tool names
      expect(posture.slice(-2)).toEqual(["--permission-mode", "dontAsk"]);
    }
    expect(claudeReadonlyArgs("tool_denylist")).toEqual(expect.arrayContaining(["--tools", "mcp__chorus__*,Read,Glob,Grep", "Bash"]));
  });
});

describe("budget probe (fixture frames)", () => {
  it("counts message_delta usage (not assistant frames) and kills past the token budget", () => {
    const onExceeded = vi.fn();
    const probe = createBudgetProbe({ budgetTokens: 20_000, onExceeded });
    probe.observeClaudeFrame(FRAMES.assistantZeroUsage);
    expect(probe.tokens).toBe(0);
    for (const f of [FRAMES.messageStart, FRAMES.messageDelta, FRAMES.messageStop]) probe.observeClaudeFrame(f);
    expect(probe.tokens).toBe(10 + 14360 + 52);
    expect(onExceeded).not.toHaveBeenCalled();
    probe.observeClaudeFrame(FRAMES.messageStart);
    probe.observeClaudeFrame(FRAMES.messageDelta);
    probe.observeClaudeFrame(FRAMES.messageDelta); // repeated delta of the same message is not double counted
    expect(probe.tokens).toBe(2 * (10 + 14360 + 52));
    expect(onExceeded).toHaveBeenCalledOnce();
    expect(probe.exceeded).toBe(true);
  });

  it("maps the native error_max_budget_usd result to budget_exceeded and keeps the reported cost", () => {
    const probe = createBudgetProbe();
    probe.observeClaudeFrame(FRAMES.maxBudgetResult);
    expect(probe.nativeBudgetHit).toBe(true);
    expect(probe.costUsd).toBe(0.0058);
    expect(classifySwarmExit({ nativeBudgetHit: probe.nativeBudgetHit, exitCode: 1 })).toBe("budget_exceeded");
    const ok = createBudgetProbe();
    ok.observeClaudeFrame(FRAMES.successResult);
    expect(ok.nativeBudgetHit).toBe(false);
  });

  it("Codex thread/tokenUsage/updated: cumulative non-cached input + output", () => {
    const onExceeded = vi.fn();
    const probe = createBudgetProbe({ budgetTokens: 1000, onExceeded });
    const usage = (inputTokens, cachedInputTokens, outputTokens) => ({ method: "thread/tokenUsage/updated",
      params: { threadId: "t", turnId: "u", tokenUsage: { total: { inputTokens, cachedInputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } } });
    probe.observeCodexMessage(usage(800, 400, 100));
    expect(probe.tokens).toBe(500);
    probe.observeCodexMessage({ method: "item/completed", params: {} });
    probe.observeCodexMessage(usage(1500, 600, 200));
    expect(probe.tokens).toBe(1100);
    expect(onExceeded).toHaveBeenCalledWith(1100);
  });

  it("exit classification precedence", () => {
    expect(classifySwarmExit({ killReason: "deadline_exceeded", nativeBudgetHit: true })).toBe("deadline_exceeded");
    expect(classifySwarmExit({ interrupted: true, exitCode: 130 })).toBe("interrupted");
    expect(classifySwarmExit({ shuttingDown: true })).toBe("daemon_shutdown");
    expect(classifySwarmExit({ childStarted: false })).toBe("spawn_failed");
    expect(classifySwarmExit({ exitCode: 0 })).toBe("exited");
    expect(classifySwarmExit({ exitCode: 1 })).toBe("crashed");
  });
});

describe("transcript hook ignores stream_event frames", () => {
  it("never uploads partial-message frames", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }));
    const hooks = createTranscriptUploadHooks({ url: "https://c", apiKey: "cho_x", fetchImpl, logger: silent, batchDelayMs: 0 });
    await hooks.onSessionStart({ sessionId: "swarm:w:1", turnUuid: "t" });
    await hooks.onTranscriptMessage({ sessionId: "swarm:w:1", message: FRAMES.messageDelta });
    await hooks.onTranscriptMessage({ sessionId: "swarm:w:1", message: FRAMES.messageStart });
    const end = await hooks.onSessionEnd({ sessionId: "swarm:w:1", turnUuid: "t" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(end.usage).toBeNull();
  });
});

describe("REST classification + client", () => {
  it("classifies received/ack reports", () => {
    expect(classifyAttemptReport({ ok: true, data: { current: true } })).toBe("current");
    expect(classifyAttemptReport({ ok: true, data: { current: false } })).toBe("final");
    for (const status of [400, 401, 403, 404, 409]) expect(classifyAttemptReport({ ok: false, status })).toBe("final");
    for (const status of [null, 408, 429, 500, 503]) expect(classifyAttemptReport({ ok: false, status })).toBe("retryable");
  });

  it("posts daemon reports with the agent key + connection, and the heartbeat with the chw_ token", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ success: true, data: { current: true } }) };
    });
    const rest = createSwarmRestClient({ url: "https://c/", apiKey: "cho_k", getConnectionUuid: () => "conn-1", fetchImpl, logger: silent });
    await rest.received("a 1");
    await rest.ack("a1", { readonlyEnforcement: "harness_sandbox", cliVersion: "2.1.323" });
    await rest.exit("a1", { exitReason: "exited", pidGone: true, detail: { costUsd: 0.01 } });
    await rest.exit("a1", { exitReason: "daemon_restart", connectionUuid: "old-conn" });
    await rest.heartbeat(TOKEN);
    expect(calls.map((c) => c.url)).toEqual([
      "https://c/api/daemon/swarm-attempts/a%201/received", "https://c/api/daemon/swarm-attempts/a1/ack",
      "https://c/api/daemon/swarm-attempts/a1/exit", "https://c/api/daemon/swarm-attempts/a1/exit", "https://c/api/swarm-worker/heartbeat",
    ]);
    expect(calls.slice(0, 4).every((c) => c.auth === "Bearer cho_k")).toBe(true);
    expect(calls[4].auth).toBe(`Bearer ${TOKEN}`);
    expect(calls[1].body).toEqual({ connectionUuid: "conn-1", readonlyEnforcement: "harness_sandbox", cliVersion: "2.1.323" });
    expect(calls[2].body).toEqual({ connectionUuid: "conn-1", exitReason: "exited", pidGone: true, detail: { costUsd: 0.01 } });
    expect(calls[3].body.connectionUuid).toBe("old-conn");
  });

  it("resolves (never throws) on network failure and non-2xx", async () => {
    const rest = createSwarmRestClient({ url: "https://c", apiKey: "k", getConnectionUuid: () => "c", logger: silent,
      fetchImpl: vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ success: false, error: "Unauthorized" }) }) });
    expect(await rest.received("a")).toMatchObject({ ok: false, status: null });
    expect(await rest.heartbeat("chw_x")).toMatchObject({ ok: false, status: 401 });
    const none = createSwarmRestClient({ url: "https://c", apiKey: "k", getConnectionUuid: () => null, fetchImpl: vi.fn() });
    expect(await none.received("a")).toMatchObject({ ok: false, status: null });
  });

  it("reportSwarmExit retries transient failures and stops on a final refusal", async () => {
    const exit = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true });
    expect(await reportSwarmExit({ exit }, "a", { exitReason: "x" }, { sleep: async () => {} })).toBe(true);
    expect(exit).toHaveBeenCalledTimes(2);
    const refused = vi.fn().mockResolvedValue({ ok: false, status: 404 });
    expect(await reportSwarmExit({ exit: refused }, "a", { exitReason: "x" }, { sleep: async () => {} })).toBe(true);
    expect(refused).toHaveBeenCalledOnce();
    const down = vi.fn().mockResolvedValue({ ok: false, status: null });
    expect(await reportSwarmExit({ exit: down }, "a", { exitReason: "x" }, { sleep: async () => {}, attempts: 3 })).toBe(false);
    expect(down).toHaveBeenCalledTimes(3);
  });

  it("reportSwarmExit is unsettled while the follow-up verify is still pending (onAccepted → false)", async () => {
    const exit = vi.fn(async () => ({ ok: true, data: { verify: { deliveryUuid: "d" } } }));
    expect(await reportSwarmExit({ exit }, "a", { exitReason: "x" }, { onAccepted: async () => false })).toBe(false);
    expect(await reportSwarmExit({ exit }, "a", { exitReason: "x" }, { onAccepted: async () => { throw new Error("boom"); } })).toBe(false);
    expect(await reportSwarmExit({ exit }, "a", { exitReason: "x" }, { onAccepted: async () => true })).toBe(true);
    expect(await reportSwarmExit({ exit }, "a", { exitReason: "x" }, { onAccepted: async () => null })).toBe(true);
    expect(exit).toHaveBeenCalledTimes(4); // the exit itself is never re-sent in-process
  });
});

describe("router hook: received at enqueue; a non-current attempt is final", () => {
  const pending = (over = {}) => ({ turnUuid: "turn-1", sessionId: "swarm:w-1:1", promptText: "P", key: "session:swarm:w-1:1", runtimeCwd: "/repo", swarm: swarmPayload(), ...over });

  it("posts received, then enqueues under session:<anchor> as an isolated item and marks it queued", async () => {
    const order = [];
    const rest = { received: vi.fn(async () => { order.push("received"); return { ok: true, data: { current: true } }; }), exit: vi.fn() };
    const enqueue = vi.fn(() => { order.push("enqueue"); return true; });
    const markQueued = vi.fn();
    const dispatch = createSwarmWorkerDispatcher({ rest, enqueue, markQueued, logger: silent });
    expect(await dispatch(pending())).toEqual({ status: "accepted" });
    expect(order).toEqual(["received", "enqueue"]);
    const [key, item] = enqueue.mock.calls[0];
    expect(key).toBe("session:swarm:w-1:1");
    expect(item.isolated).toBe(true);
    expect(item.notification).toMatchObject({ action: "swarm_worker", turnUuid: "turn-1", wakeRecoveryProtocol: 1, entityType: "swarm_worker", entityUuid: "w-1", runtimeCwd: "/repo", promptText: "P" });
    expect(item.notification.admissionUuid).toEqual(expect.any(String));
    expect(markQueued).toHaveBeenCalledWith(item.notification, key, item.attribution);
    expect(rest.exit).not.toHaveBeenCalled();
  });

  it("superseded / revoked at received: reports exit (pidGone) once, never enqueues, consumes the turn", async () => {
    const rest = { received: vi.fn(async () => ({ ok: true, data: { current: false } })), exit: vi.fn(async () => ({ ok: true })) };
    const enqueue = vi.fn();
    const dispatch = createSwarmWorkerDispatcher({ rest, enqueue, logger: silent });
    expect(await dispatch(pending())).toEqual({ status: "accepted" });
    expect(enqueue).not.toHaveBeenCalled();
    expect(rest.exit).toHaveBeenCalledExactlyOnceWith("att-1", { exitReason: "superseded", pidGone: true });
  });

  it("an unknown attempt (404) is final without an exit; a transient failure stays retryable", async () => {
    const enqueue = vi.fn();
    const rest404 = { received: vi.fn(async () => ({ ok: false, status: 404 })), exit: vi.fn() };
    expect(await createSwarmWorkerDispatcher({ rest: rest404, enqueue })(pending())).toEqual({ status: "accepted" });
    expect(rest404.exit).not.toHaveBeenCalled();
    const rest503 = { received: vi.fn(async () => ({ ok: false, status: 503 })), exit: vi.fn() };
    expect(await createSwarmWorkerDispatcher({ rest: rest503, enqueue })(pending())).toMatchObject({ status: "retryable" });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("restart reconciliation", () => {
  it("kills a live recorded attempt, reports daemon_restart with the recorded connection, and forgets it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-store-"));
    try {
      const store = createSwarmAttemptStore({ path: join(dir, "swarm-attempts.json") });
      store.record({ attemptUuid: "a1", agentUuid: "agent-1", connectionUuid: "conn-old", pid: 4242, command: "/bin/claude", startTime: "linux:100", bootId: "boot-1" });
      store.record({ attemptUuid: "a2", agentUuid: "agent-1", connectionUuid: "conn-old", pid: 4343, command: "/bin/claude", startTime: "linux:200", bootId: "boot-1" });
      store.record({ attemptUuid: "other", agentUuid: "agent-2", connectionUuid: "c", pid: 1, command: "x" });
      const alive = new Set([4242]);
      const killPid = vi.fn((pid) => alive.delete(pid));
      const exit = vi.fn(async () => ({ ok: true }));
      const outcomes = await reconcileSwarmAttemptsOnStart({
        store, agentUuid: "agent-1", rest: { exit }, logger: silent,
        isAlive: (pid) => alive.has(pid), inspectPid: () => true, killPid, sleep: async () => {},
        bootId: () => "boot-1", readIdentity: () => ({ startTime: "linux:100", bootId: "boot-1" }),
      });
      expect(killPid).toHaveBeenCalledExactlyOnceWith(4242);
      expect(exit.mock.calls).toEqual([
        ["a1", { exitReason: "daemon_restart", pidGone: true, connectionUuid: "conn-old" }],
        ["a2", { exitReason: "daemon_restart", pidGone: true, connectionUuid: "conn-old" }],
      ]);
      expect(outcomes.every((o) => o.settled && o.pidGone)).toBe(true);
      expect(store.list("agent-1")).toEqual([]);
      expect(store.list("agent-2")).toHaveLength(1); // another agent's record is untouched
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not kill an unverifiable pid and keeps an unreported record for the next start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-store-"));
    try {
      const store = createSwarmAttemptStore({ path: join(dir, "s.json") });
      store.record({ attemptUuid: "a1", agentUuid: "agent-1", connectionUuid: "c", pid: 99, command: "claude", startTime: "linux:9", bootId: "b" });
      const killPid = vi.fn();
      await reconcileSwarmAttemptsOnStart({ store, agentUuid: "agent-1", rest: { exit: async () => ({ ok: false, status: null }) },
        isAlive: () => true, inspectPid: () => false, killPid, sleep: async () => {}, reportOptions: { attempts: 1 },
        bootId: () => "b", readIdentity: () => ({ startTime: "linux:9", bootId: "b" }) });
      expect(killPid).not.toHaveBeenCalled();
      expect(store.list("agent-1")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an alive pid that is not provably ours (identity or worktree-lock owner) is never killed and never reported gone", async () => {
    const id = { startTime: "linux:1", bootId: "boot-1" };
    const store = { list: () => [
      { attemptUuid: "a1", agentUuid: "agent-1", connectionUuid: "c", pid: 11, command: "claude", ...id },
      { attemptUuid: "a2", agentUuid: "agent-1", connectionUuid: "c", pid: 12, command: "claude", worktree: "/wt/2", ...id },
      { attemptUuid: "a3", agentUuid: "agent-1", connectionUuid: "c", pid: 13, command: "claude", worktree: "/wt/3", ...id },
    ], remove: vi.fn() };
    const alive = new Set([11, 12, 13]);
    const killPid = vi.fn((pid) => alive.delete(pid));
    const exit = vi.fn(async () => ({ ok: true, data: { verify: { deliveryUuid: "d3", commitSha: "abcdef1" } } }));
    const verifyDelivery = vi.fn(async () => {});
    const outcomes = await reconcileSwarmAttemptsOnStart({
      store, agentUuid: "agent-1", rest: { exit }, logger: silent, isAlive: (pid) => alive.has(pid),
      inspectPid: (pid) => pid !== 11, // a1: identity ambiguous (e.g. a Windows shim / reused pid)
      confirmOwner: (entry) => entry.attemptUuid === "a3", // a2: its worktree lock names someone else
      killPid, sleep: async () => {}, killWaitMs: 0, verifyDelivery, bootId: () => "boot-1", readIdentity: () => id,
    });
    expect(killPid).toHaveBeenCalledExactlyOnceWith(13);
    expect(outcomes.map((o) => [o.attemptUuid, o.pidGone])).toEqual([["a1", false], ["a2", false], ["a3", true]]);
    expect(exit.mock.calls.map(([a, b]) => [a, b.pidGone])).toEqual([["a1", false], ["a2", false], ["a3", true]]);
    expect(store.remove).toHaveBeenCalledExactlyOnceWith("a3");
    // the dead leftover's delivery is verified on its own worktree
    expect(verifyDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attemptUuid: "a3", worktree: "/wt/3" }), { deliveryUuid: "d3", commitSha: "abcdef1" });
  });
});

describe("restart reconciliation: process identity (start time + boot id)", () => {
  const base = { agentUuid: "agent-1", connectionUuid: "c", command: "claude" };
  async function reconcile(entries, { live, boot = "boot-1", alive = new Set(entries.map((e) => e.pid)) } = {}) {
    const store = { list: () => entries, remove: vi.fn() };
    const killPid = vi.fn((pid) => alive.delete(pid));
    const exit = vi.fn(async () => ({ ok: true }));
    const outcomes = await reconcileSwarmAttemptsOnStart({
      store, agentUuid: "agent-1", rest: { exit }, logger: silent, isAlive: (pid) => alive.has(pid),
      inspectPid: () => true, killPid, sleep: async () => {}, killWaitMs: 0,
      bootId: () => boot, readIdentity: (pid) => live[pid] ?? { startTime: null, bootId: null },
    });
    return { killPid, exit, outcomes, store };
  }

  it("same boot + same start time: killed (readonly and writable alike) and reported gone", async () => {
    const { killPid, outcomes, store } = await reconcile([
      { ...base, attemptUuid: "ro", pid: 21, startTime: "linux:5", bootId: "boot-1" },
      { ...base, attemptUuid: "rw", pid: 22, startTime: "linux:6", bootId: "boot-1", worktree: "/wt/1" },
    ], { live: { 21: { startTime: "linux:5", bootId: "boot-1" }, 22: { startTime: "linux:6", bootId: "boot-1" } } });
    expect(killPid.mock.calls).toEqual([[21], [22]]);
    expect(outcomes.map((o) => o.pidGone)).toEqual([true, true]);
    expect(store.remove.mock.calls).toEqual([["ro"], ["rw"]]);
  });

  it("a pid reused by another process (start time differs) is never killed; the recorded worker is reported gone", async () => {
    const { killPid, exit, outcomes } = await reconcile([
      { ...base, attemptUuid: "ro", pid: 31, startTime: "linux:5", bootId: "boot-1" },
      { ...base, attemptUuid: "rw", pid: 32, startTime: "linux:6", bootId: "boot-1", worktree: "/wt/1" },
    ], { live: { 31: { startTime: "linux:999", bootId: "boot-1" }, 32: { startTime: "linux:777", bootId: "boot-1" } } });
    expect(killPid).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.pidGone)).toEqual([true, true]);
    expect(exit.mock.calls.map(([, b]) => b)).toEqual([
      { exitReason: "daemon_restart", pidGone: true, connectionUuid: "c" }, { exitReason: "daemon_restart", pidGone: true, connectionUuid: "c" }]);
  });

  it("an entry from a different boot is discarded without killing anything (daemon_restart, pidGone)", async () => {
    // e.g. after a reboot an interactive `claude` happens to hold the recorded pid and its start time is unknown
    const { killPid, exit, store } = await reconcile([
      { ...base, attemptUuid: "ro", pid: 41, startTime: "linux:5", bootId: "boot-OLD" },
      { ...base, attemptUuid: "rw", pid: 42, startTime: "linux:5", bootId: "boot-OLD", worktree: "/wt/1" },
    ], { live: { 41: { startTime: "linux:5", bootId: "boot-1" }, 42: { startTime: "linux:5", bootId: "boot-1" } } });
    expect(killPid).not.toHaveBeenCalled();
    expect(exit.mock.calls.map(([a, b]) => [a, b.exitReason, b.pidGone])).toEqual([["ro", "daemon_restart", true], ["rw", "daemon_restart", true]]);
    expect(store.remove).toHaveBeenCalledTimes(2);
  });

  it("an unreadable live identity or a legacy record without one is never killed and never reported gone", async () => {
    const { killPid, outcomes, store } = await reconcile([
      { ...base, attemptUuid: "legacy", pid: 51 },
      { ...base, attemptUuid: "probe-failed", pid: 52, startTime: "win32:2026-12-25T00:00:00.0000000Z", bootId: "b" },
    ], { boot: "b", live: { 52: { startTime: null, bootId: "b" } } });
    expect(killPid).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.pidGone)).toEqual([false, false]);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("compareProcessIdentity: same / different / unknown", () => {
    expect(compareProcessIdentity({ startTime: "linux:1", bootId: "b" }, { startTime: "linux:1", bootId: "b" })).toBe("same");
    expect(compareProcessIdentity({ startTime: "linux:1", bootId: "b" }, { startTime: "linux:2", bootId: "b" })).toBe("different");
    expect(compareProcessIdentity({ startTime: "linux:1", bootId: "b" }, { startTime: null, bootId: "c" })).toBe("different");
    expect(compareProcessIdentity({ startTime: "linux:1", bootId: "b" }, { startTime: null, bootId: "b" })).toBe("unknown");
    expect(compareProcessIdentity({}, { startTime: "linux:1", bootId: "b" })).toBe("unknown");
    expect(compareProcessIdentity(null, null)).toBe("unknown");
  });

  it("identifyPid with an expected identity: reused pid → gone, unproven → never match", () => {
    const exec = () => "  77 /usr/bin/claude -p\n";
    const opts = { platform: "linux", exec, isAlive: () => true };
    expect(identifyPid(77, "claude", opts)).toBe("match"); // no recorded identity: the command check alone
    expect(identifyPid(77, "claude", { ...opts, expected: { startTime: "linux:1", bootId: "b" }, readIdentity: () => ({ startTime: "linux:1", bootId: "b" }) })).toBe("match");
    expect(identifyPid(77, "claude", { ...opts, expected: { startTime: "linux:1", bootId: "b" }, readIdentity: () => ({ startTime: "linux:2", bootId: "b" }) })).toBe("gone");
    expect(identifyPid(77, "claude", { ...opts, expected: { startTime: "linux:1", bootId: "b" }, readIdentity: () => ({ startTime: "linux:1", bootId: "z" }) })).toBe("gone");
    expect(identifyPid(77, "claude", { ...opts, expected: { startTime: "linux:1", bootId: "b" }, readIdentity: () => ({ startTime: null, bootId: null }) })).toBe("unknown");
  });

  it("identity probes per platform: Linux /proc, macOS ps + sysctl, Windows CIM (best-effort), and null on failure", () => {
    // comm with spaces and parens; starttime is field 22
    const stat = "1234 (my (weird) cmd) S 1 1234 1234 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 987654 1000 10";
    const files = { "/proc/1234/stat": stat, "/proc/sys/kernel/random/boot_id": "6f1c-boot\n" };
    const readFile = (p) => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; };
    expect(readProcessStartTime(1234, { platform: "linux", readFile })).toBe("linux:987654");
    expect(readProcessStartTime(99, { platform: "linux", readFile })).toBeNull();
    expect(readBootId({ platform: "linux", readFile })).toBe("6f1c-boot");

    const macExec = (cmd, args) => {
      if (cmd === "ps") { expect(args).toEqual(["-o", "lstart=", "-p", "1234"]); return "Wed Dec 25  09:00:01 2026\n"; }
      if (cmd === "sysctl") return "{ sec = 1766650000, usec = 123456 } Wed Dec 25 08:00:00 2026\n";
      throw new Error(cmd);
    };
    expect(readProcessStartTime(1234, { platform: "darwin", exec: macExec })).toBe(`ps:${Date.UTC(2026, 11, 25, 9, 0, 1) / 1000}`);
    expect(readBootId({ platform: "darwin", exec: macExec })).toBe("1766650000.123456");

    const winCalls = [];
    const winExec = (cmd, args) => {
      winCalls.push([cmd, args.at(-1)]);
      return args.at(-1).includes("Win32_Process") ? "2026-12-25T09:00:01.1234560Z\r\n" : "2026-12-25T07:00:00.0000000Z\r\n";
    };
    expect(readProcessStartTime(1234, { platform: "win32", exec: winExec })).toBe("win32:2026-12-25T09:00:01.1234560Z");
    expect(readBootId({ platform: "win32", exec: winExec })).toBe("2026-12-25T07:00:00.0000000Z");
    expect(winCalls[0][0]).toBe("powershell.exe");
    expect(winCalls[0][1]).toContain("ProcessId=1234");
    // no PowerShell / a probe failure: unreadable (never a match, so never killed)
    const broken = () => { throw new Error("ENOENT"); };
    expect(readProcessStartTime(1234, { platform: "win32", exec: broken })).toBeNull();
    expect(readBootId({ platform: "win32", exec: broken })).toBeNull();
    expect(readProcessStartTime(1234, { platform: "win32", exec: () => "" })).toBeNull();
    expect(readProcessStartTime(-1)).toBeNull();
  });

  it("macOS ps: the same process has the same identity under any inherited TZ / locale (ps runs pinned to UTC + C)", () => {
    // A fake `ps` that renders one fixed instant the way the real one does: in opts.env's TZ
    // and locale. Without the pin, these environments would print three different strings.
    const instant = new Date(Date.UTC(2026, 2, 29, 1, 30, 5)); // a DST-switch night in Europe
    const seen = [];
    const ps = (cmd, args, opts) => {
      seen.push(opts.env);
      const locale = (opts.env.LC_ALL || opts.env.LANG || "en_US").startsWith("de") ? "de-DE" : "en-US";
      const parts = Object.fromEntries(new Intl.DateTimeFormat(locale, {
        timeZone: opts.env.TZ || "America/Los_Angeles", weekday: "short", month: "short", day: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", year: "numeric", hourCycle: "h23",
      }).formatToParts(instant).map((p) => [p.type, p.value]));
      return `${parts.weekday} ${parts.month} ${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${parts.year}\n`;
    };
    const ids = [
      { TZ: "America/New_York", LANG: "en_US.UTF-8" },
      { TZ: "Europe/Berlin", LC_ALL: "de_DE.UTF-8" },
      { TZ: "Asia/Tokyo", LANG: "ja_JP.UTF-8" },
      {},
    ].map((env) => readProcessStartTime(4321, { platform: "darwin", exec: ps, env }));
    expect(new Set(ids)).toEqual(new Set([`ps:${instant.getTime() / 1000}`]));
    for (const env of seen) expect(env).toMatchObject({ TZ: "UTC", LC_ALL: "C", LANG: "C" });
    // the same fake, unpinned, really does differ (the test is not vacuous)
    expect(ps("ps", [], { env: { TZ: "Asia/Tokyo" } })).not.toBe(ps("ps", [], { env: { TZ: "America/New_York" } }));
  });

  it("an unparseable start time is unreadable, and a non-canonical one is never 'different' (never gone)", () => {
    expect(readProcessStartTime(1, { platform: "darwin", exec: () => "Mi 25 Dez 09:00:01 2026\n" })).toBeNull();
    expect(readProcessStartTime(1, { platform: "darwin", exec: () => "\n" })).toBeNull();
    expect(parseCLstart("Thu Dec 25 09:00:01 2026")).toBe(Date.UTC(2026, 11, 25, 9, 0, 1) / 1000);
    expect(parseCLstart("Dec 25 09:00:01 2026")).toBe(Date.UTC(2026, 11, 25, 9, 0, 1) / 1000);
    expect(parseCLstart("garbage")).toBeNull();
    // a legacy raw-text record vs a live canonical value: unknown, not different
    expect(compareProcessIdentity({ startTime: "ps:Wed Dec 25 09:00:01 2026", bootId: "b" }, { startTime: "ps:1766653201", bootId: "b" })).toBe("unknown");
    expect(compareProcessIdentity({ startTime: "ps:1766653201", bootId: "b" }, { startTime: "garbled", bootId: "b" })).toBe("unknown");
    expect(compareProcessIdentity({ startTime: "ps:1766653201", bootId: "b" }, { startTime: "ps:1766653202", bootId: "b" })).toBe("different");
    expect(readBootId({ platform: "darwin", exec: () => "unexpected output" })).toBeNull();
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("reads this process's own identity on the host", () => {
    const a = readProcessStartTime(process.pid);
    expect(a).toEqual(expect.any(String));
    expect(readProcessStartTime(process.pid)).toBe(a);
    expect(readBootId()).toEqual(expect.any(String));
  });

  it("a restart with a pending verify keeps the record until the verify settles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-store-"));
    try {
      const store = createSwarmAttemptStore({ path: join(dir, "s.json") });
      store.record({ ...base, attemptUuid: "rw", pid: 61, startTime: "linux:1", bootId: "b", worktree: "/wt/1", startHead: "a".repeat(40), branch: "chorus/swarm/x/w1" });
      // the exit endpoint re-returns the pending verify on every (idempotent) exit
      const exit = vi.fn(async () => ({ ok: true, data: { verify: { deliveryUuid: "d1", commitSha: "abcdef1" } } }));
      const verifyDelivery = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const run = () => reconcileSwarmAttemptsOnStart({ store, agentUuid: "agent-1", rest: { exit }, logger: silent,
        isAlive: () => false, sleep: async () => {}, verifyDelivery, bootId: () => "b" });
      expect((await run())[0]).toMatchObject({ pidGone: true, settled: false });
      expect(store.list("agent-1")).toHaveLength(1); // pending: kept for the next start
      expect((await run())[0]).toMatchObject({ pidGone: true, settled: true });
      expect(store.list("agent-1")).toEqual([]);
      expect(verifyDelivery).toHaveBeenNthCalledWith(2, expect.objectContaining({ attemptUuid: "rw", startHead: "a".repeat(40), branch: "chorus/swarm/x/w1" }),
        { deliveryUuid: "d1", commitSha: "abcdef1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readonly self-check", () => {
  it("the stub MCP server counts real tools/call requests", async () => {
    const stub = await startSelfCheckMcpServer();
    try {
      const rpc = (body) => fetch(stub.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
      expect(init.result.capabilities).toEqual({ tools: {} });
      expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
      const list = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
      expect(list.result.tools.map((t) => t.name)).toEqual(["swarm_selfcheck_ping"]);
      expect(stub.calls()).toBe(0);
      await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "swarm_selfcheck_ping", arguments: {} } });
      expect(stub.calls()).toBe(1);
    } finally {
      await stub.close();
    }
  });

  it("classifies: a real call is ok; plan-mode style denial or a removed tool is mcp_blocked; no attempt is inconclusive", () => {
    const tool = "mcp__chorus__swarm_selfcheck_ping";
    expect(classifySelfCheck({ frames: [], calls: 1 })).toBe("ok");
    expect(classifySelfCheck({ calls: 0, frames: [{ type: "assistant", message: { content: [{ type: "tool_use", name: tool }] } }] })).toBe("mcp_blocked");
    expect(classifySelfCheck({ calls: 0, frames: [{ type: "system", subtype: "init", tools: ["Read"] }] })).toBe("mcp_blocked");
    expect(classifySelfCheck({ calls: 0, frames: [{ type: "system", subtype: "init", tools: [tool] }, FRAMES.successResult] })).toBe("inconclusive");
  });

  it("readClaudeSettingsEnv: string env from ~/.claude/settings.json, never CHORUS_*, {} on any error", () => {
    const file = JSON.stringify({ env: { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://x", CHORUS_API_KEY: "cho_x", chorus_url: "u", N: 1, "bad key": "v" } });
    expect(readClaudeSettingsEnv({ home: "/h", readFile: (p) => { expect(p).toBe(join("/h", ".claude", "settings.json")); return file; } }))
      .toEqual({ ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://x" });
    expect(readClaudeSettingsEnv({ home: "/h", readFile: () => { throw new Error("ENOENT"); } })).toEqual({});
    expect(readClaudeSettingsEnv({ home: "/h", readFile: () => "{\"env\":[1]}" })).toEqual({});
  });

  it("a --restricted (harness_sandbox) Claude worker gets the settings env; the worker keys win; tool_denylist does not", async () => {
    const settings = () => ({ ANTHROPIC_API_KEY: "k", CHORUS_API_KEY: "never-used" });
    const sandbox = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "claude-code", resolveReadonlyLevel: async () => "harness_sandbox", readClaudeSettingsEnvFn: settings, writeMcpConfigFn: () => ({ path: "/m.json", cleanup() {} }) });
    expect(sandbox.spawn.env).toMatchObject({ ANTHROPIC_API_KEY: "k", CHORUS_API_KEY: TOKEN });
    const denylist = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "claude-code", resolveReadonlyLevel: async () => "tool_denylist", readClaudeSettingsEnvFn: settings, writeMcpConfigFn: () => ({ path: "/m.json", cleanup() {} }) });
    expect(denylist.spawn.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("ladder: harness_sandbox when the check passes, demotes only on mcp_blocked, caches per CLI version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarm-selfcheck-"));
    try {
      const cachePath = join(dir, "cache.json");
      const runCheck = vi.fn(async () => "ok");
      const ladder = createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.1.323", runCheck, cachePath, logger: silent });
      expect(await ladder()).toBe("harness_sandbox");
      expect(await ladder()).toBe("harness_sandbox");
      expect(runCheck).toHaveBeenCalledExactlyOnceWith(claudeReadonlyArgs("harness_sandbox"));
      // a new process reads the per-version cache without re-checking
      const again = vi.fn();
      expect(await createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.1.323", runCheck: again, cachePath })()).toBe("harness_sandbox");
      expect(again).not.toHaveBeenCalled();
      // a CLI upgrade re-runs it; blocked → tool_denylist → blocked → credential_only
      const blocked = vi.fn(async () => "mcp_blocked");
      expect(await createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.2.0", runCheck: blocked, cachePath, logger: silent })()).toBe("credential_only");
      expect(blocked).toHaveBeenCalledTimes(2);
      const fallback = vi.fn().mockResolvedValueOnce("mcp_blocked").mockResolvedValueOnce("ok");
      expect(await createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.3.0", runCheck: fallback, cachePath, logger: silent })()).toBe("tool_denylist");
      // inconclusive: tool_denylist, cached per version for the TTL only (memory + disk),
      // then re-checked
      let clock = Date.parse("2026-12-22T00:00:00Z");
      const now = () => clock;
      const flaky = vi.fn().mockResolvedValueOnce("inconclusive").mockResolvedValueOnce("ok");
      const flakyLadder = createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.4.0", runCheck: flaky, cachePath, logger: silent, now, inconclusiveTtlMs: 60_000 });
      expect(await flakyLadder()).toBe("tool_denylist");
      expect(await flakyLadder()).toBe("tool_denylist");
      expect(flaky).toHaveBeenCalledTimes(1);
      expect(JSON.parse(readFileSync(cachePath, "utf8"))["claude@2.4.0"]).toMatchObject({ level: "tool_denylist", inconclusive: true });
      // a new process within the TTL reuses the inconclusive verdict without probing
      const idle = vi.fn();
      expect(await createClaudeReadonlyLadder({ getClaudePath: () => "/c", env: {}, getVersion: async () => "2.4.0", runCheck: idle, cachePath, now, inconclusiveTtlMs: 60_000 })()).toBe("tool_denylist");
      expect(idle).not.toHaveBeenCalled();
      clock += 61_000;
      expect(await flakyLadder()).toBe("harness_sandbox");
      expect(flaky).toHaveBeenCalledTimes(2);
      expect(JSON.parse(readFileSync(cachePath, "utf8"))["claude@2.4.0"]).toEqual({ level: "harness_sandbox", checkedAt: expect.any(String) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function fakeClaudeChild() {
  const child = new EventEmitter();
  child.pid = 777;
  child.stdin = new EventEmitter();
  child.stdin.writes = [];
  child.stdin.write = (c) => child.stdin.writes.push(String(c));
  child.stdin.end = vi.fn();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  return child;
}

describe("spawner swarm options", () => {
  it("applySwarmEnv drops the agent profile and the daemon key case-insensitively", () => {
    const env = applySwarmEnv({ chorus_agent_profile: "a", CHORUS_API_KEY: "cho_x", PATH: "/bin" }, { env: { CHORUS_API_KEY: TOKEN }, unsetEnv: ["CHORUS_AGENT_PROFILE"] });
    expect(env).toEqual({ CHORUS_API_KEY: TOKEN, PATH: "/bin" });
  });

  it("Claude: the readonly posture replaces the chorus allowlist, chw_ env, no profile, no enforcement kill", async () => {
    const prepared = await prepareSwarmAttempt({ payload: swarmPayload({ budget: { workerBudgetTokens: 100, workerBudgetUsd: 0.2 } }), creds: CREDS, cwd: "/r", backend: "claude-code", resolveReadonlyLevel: async () => "harness_sandbox" });
    try {
      const child = fakeClaudeChild();
      const spawnImpl = vi.fn(() => child);
      const killProcessTreeFn = vi.fn();
      const spawner = new ClaudeSpawner({ claudePath: "/usr/bin/claude", spawnImpl, logger: silent, creds: CREDS, env: { PATH: "/bin", CHORUS_AGENT_PROFILE: "stale" }, killProcessTreeFn, platform: "linux" });
      const done = spawner.wake({ prompt: "P", sessionId: "swarm:w-1:1", isNew: true, mcpConfigPath: prepared.mcpConfigPath, swarm: prepared.spawn });
      child.stdout.emit("data", `${JSON.stringify({ type: "system", subtype: "init", tools: ["Read", "Glob", "mcp__chorus__chorus_swarm_deliver"] })}\n`);
      child.stdout.emit("data", `${JSON.stringify(FRAMES.successResult)}\n`);
      child.emit("exit", 0);
      child.emit("close", 0);
      await done;
      const [, argv, opts] = spawnImpl.mock.calls[0];
      expect(argv).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config", "--mcp-config", prepared.mcpConfigPath, "--max-budget-usd", "0.2", "--include-partial-messages"]));
      expect(argv).not.toContain("plan");
      expect(argv).not.toContain("--tools");
      expect(argv.indexOf("--max-budget-usd")).toBeGreaterThan(argv.indexOf("--permission-mode"));
      expect(opts.env.CHORUS_API_KEY).toBe(TOKEN);
      expect(opts.env.CHORUS_SWARM_WORKER).toBe("1");
      expect(opts.env).not.toHaveProperty("CHORUS_AGENT_PROFILE");
      expect(killProcessTreeFn).not.toHaveBeenCalled();
    } finally {
      prepared.cleanup();
    }
  });

  it("Codex: read-only sandbox even in yolo, bearer override in the thread config, chw_ env, raw messages probed", async () => {
    const child = appServerChild({ handler(req, c) {
      if (req.method === "turn/start") {
        c.send({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } } });
        c.reply(req, { turn: { id: "turn-1" } });
        c.send({ method: "thread/tokenUsage/updated", params: { threadId: "thread-1", turnId: "turn-1", tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 } } } });
        c.terminal();
        return true;
      }
    } });
    const spawner = new CodexSpawner({
      codexPath: "/fake/codex", spawnImpl: vi.fn(() => child), logger: silent, env: { PATH: "/bin" }, platform: "linux",
      permissionMode: "yolo", creds: CREDS, getThreadIdFn: () => null, setThreadIdFn: vi.fn(), getUsageSnapshotFn: () => null,
      setUsageSnapshotFn: vi.fn(), hasChorusMcpServerFn: () => true, cleanupTimeoutMs: 40, stdioGraceMs: 5,
    });
    const prepared = await prepareSwarmAttempt({ payload: swarmPayload(), creds: CREDS, cwd: "/r", backend: "codex", permissionMode: "yolo" });
    const probe = createBudgetProbe({ budgetTokens: 1000 });
    const result = await spawner.wake({ prompt: "P", sessionId: "swarm:w-1:1", cwd: "/r", swarm: { ...prepared.spawn, onProtocolMessage: (m) => probe.observeCodexMessage(m) } });
    expect(result.exitCode).toBe(0);
    const [, , opts] = spawner.spawnImpl.mock.calls[0];
    expect(opts.env).toMatchObject({ CHORUS_API_KEY: TOKEN, CHORUS_SWARM_TOKEN: TOKEN, CHORUS_SWARM_WORKER: "1" });
    expect(opts.env).not.toHaveProperty("CHORUS_AGENT_PROFILE");
    const start = child.requests.find((r) => r.method === "thread/start");
    expect(start.params).toMatchObject({ sandbox: "read-only", config: {
      "mcp_servers.chorus.default_tools_approval_mode": "approve",
      "mcp_servers.chorus.bearer_token_env_var": "CHORUS_SWARM_TOKEN",
      "mcp_servers.chorus.required": true,
    } });
    expect(child.requests.find((r) => r.method === "turn/start").params.sandboxPolicy).toEqual({ type: "readOnly", networkAccess: false });
    expect(probe.tokens).toBe(15);
  });
});

describe("plugin hooks no-op for swarm workers (Bash)", () => {
  const scripts = [
    ...readdirSync(new URL("../../public/chorus-plugin/bin/", import.meta.url)).filter((f) => /^on-.*\.sh$/.test(f))
      .map((f) => new URL(`../../public/chorus-plugin/bin/${f}`, import.meta.url).pathname),
    ...readdirSync(new URL("../../plugins/chorus/hooks/", import.meta.url)).filter((f) => /^on-.*\.sh$/.test(f))
      .map((f) => new URL(`../../plugins/chorus/hooks/${f}`, import.meta.url).pathname),
  ];

  it.each(scripts)("%s exits 0 with no output when CHORUS_SWARM_WORKER=1", (script) => {
    const run = spawnSync("bash", [script], {
      input: '{"session_id":"s","tool_input":{}}',
      env: { PATH: process.env.PATH, HOME: tmpdir(), CHORUS_SWARM_WORKER: "1", CHORUS_URL: "http://127.0.0.1:1", CHORUS_API_KEY: TOKEN },
      encoding: "utf8", timeout: 10_000,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
  });
});
