// cli/__tests__/agy-spawner.test.mjs
// Covers daemon-agy-backend spec: headless `agy --input-format stream-json
// --output-format stream-json` wake (prompt as ONE stdin `user` event, never argv),
// conversation capture + resume via `--conversation`, permission posture mapping,
// child env, shell-free path resolution, wake-error classification (source `agy`) and
// never-throw-into-the-wake-path. Stream fixtures are real agy 1.5.25 captures
// (cli/__tests__/fixtures/agy/).
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { backendSessionKey } from "../backend-session-identity.mjs";
import {
  AgySpawner,
  AGY_CONTINUITY_NOTICE,
  agyConversationExists,
  agyPromptLine,
  buildAgyArgs,
  permissionFlags,
  resolveAgyPath,
  resolveSpawnCommand,
} from "../agy-spawner.mjs";
import { extractAgyTurnUsage, extractTranscriptText } from "../upload-hooks.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agy");
const fixture = (name) => readFileSync(join(FIX, name), "utf8");

const ANCHOR = "11111111-1111-4111-8111-111111111111";
const AGENT = "aaaaaaaa-1111-4111-8111-000000000001";
const KEY = backendSessionKey(ANCHOR, AGENT);
const NEW_ID = "a214136a-6cd2-442f-96e4-4e9364351f55";
const QUIET = { info() {}, warn() {}, error() {} };

function makeFakeChild() {
  const child = new EventEmitter();
  const stdin = new EventEmitter();
  stdin.writes = [];
  stdin.write = (c) => stdin.writes.push(String(c));
  stdin.end = vi.fn();
  child.stdin = stdin;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.pid = 4242;
  return child;
}

/** Run one wake that replays `stdout` (and optional stderr) then exits with `code`. */
async function runWake({ stdout = "", stderr = "", code = 0, chunk = 0, ...opts } = {}, wake = {}) {
  const child = makeFakeChild();
  const spawnImpl = vi.fn(() => child);
  const map = opts.map ?? new Map();
  const logger = opts.logger ?? { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const spawner = new AgySpawner({
    agyPath: "/fake/agy",
    spawnImpl,
    logger,
    platform: "linux",
    env: { PATH: "/usr/bin", HOME: "/home/u" },
    creds: { url: "https://chorus.test", apiKey: "cho_secretkey123456", agentUuid: AGENT, agentName: "Bot" },
    getConversationIdFn: (k) => map.get(k) ?? null,
    setConversationIdFn: (k, v) => map.set(k, v),
    removeConversationIdFn: (k, v) => { if (map.get(k) === v) map.delete(k); },
    conversationExistsFn: () => true,
    readTranscriptFn: () => null,
    ...opts,
  });
  const onMessage = vi.fn();
  const pending = spawner.wake({ prompt: "Reply with exactly: daemon-ok", sessionId: ANCHOR, cwd: "/repo", onMessage, ...wake });
  await Promise.resolve();
  if (spawnImpl.mock.calls.length) {
    if (chunk > 0) for (let i = 0; i < stdout.length; i += chunk) child.stdout.emit("data", stdout.slice(i, i + chunk));
    else if (stdout) child.stdout.emit("data", stdout);
    if (stderr) child.stderr.emit("data", stderr);
    child.emit("exit", code, null);
    child.emit("close", code, null);
  }
  const result = await pending;
  return { result, child, spawnImpl, onMessage, map, logger, spawner };
}

describe("buildAgyArgs / permission posture", () => {
  it("new yolo turn: stream-json in/out + skip-permissions, no -p, no conversation", () => {
    expect(buildAgyArgs({ permissionMode: "yolo" })).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions",
    ]);
  });
  it("resume passes --conversation <id> and never -c/--continue", () => {
    const args = buildAgyArgs({ permissionMode: "chorus", conversationId: NEW_ID });
    expect(args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--conversation", NEW_ID]);
    expect(args).not.toContain("-c");
    expect(args).not.toContain("--continue");
    expect(args).not.toContain("-p");
  });
  it("only yolo skips permissions", () => {
    expect(permissionFlags("yolo")).toEqual(["--dangerously-skip-permissions"]);
    expect(permissionFlags("chorus")).toEqual([]);
    expect(permissionFlags(undefined)).toEqual([]);
  });
  it("prompt line is one JSON user event even with newlines in the prompt", () => {
    const line = agyPromptLine("a\nb \"q\"");
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({ event: "user", message: { content: "a\nb \"q\"" } });
  });
});

describe("resolveAgyPath / resolveSpawnCommand", () => {
  it("honors CHORUS_AGY_PATH when it is a file", () => {
    expect(resolveAgyPath({ env: { CHORUS_AGY_PATH: "/opt/agy", PATH: "/usr/bin" }, platform: "linux", isFile: (p) => p === "/opt/agy" })).toBe("/opt/agy");
  });
  it("ignores an invalid override and walks PATH", () => {
    expect(resolveAgyPath({ env: { CHORUS_AGY_PATH: "/nope", PATH: "/a:/b" }, platform: "linux", isFile: (p) => p === "/b/agy" })).toBe("/b/agy");
  });
  it("finds the Windows .cmd shim and runs it through cmd.exe without a shell", () => {
    const p = resolveAgyPath({ env: { Path: "C:\\tools" }, platform: "win32", isFile: (x) => x === "C:\\tools\\agy.cmd" });
    expect(p).toBe("C:\\tools\\agy.cmd");
    expect(resolveSpawnCommand(p, ["--x"], "win32", { COMSPEC: "C:\\cmd.exe" })).toEqual({ command: "C:\\cmd.exe", argv: ["/d", "/s", "/c", p, "--x"] });
    expect(resolveSpawnCommand("/usr/bin/agy", ["--x"], "linux", {})).toEqual({ command: "/usr/bin/agy", argv: ["--x"] });
  });
  it("returns null when agy is missing", () => {
    expect(resolveAgyPath({ env: { PATH: "/a" }, platform: "linux", isFile: () => false })).toBeNull();
  });
});

describe("agyConversationExists", () => {
  it("requires conversations/<id>.db when the conversations dir exists", () => {
    const base = join("/home/u", ".gemini", "antigravity-cli", "conversations");
    const has = new Set([base, join(base, `${NEW_ID}.db`)]);
    const deps = { env: { HOME: "/home/u" }, platform: "linux", exists: (p) => has.has(p) };
    expect(agyConversationExists(NEW_ID, deps)).toBe(true);
    expect(agyConversationExists("other", deps)).toBe(false);
  });
  it("answers true for an unknown layout (no conversations dir)", () => {
    expect(agyConversationExists(NEW_ID, { env: { HOME: "/x" }, platform: "linux", exists: () => false })).toBe(true);
  });
});

describe("AgySpawner.wake", () => {
  it("new wake: prompt only on stdin, env carries headless + creds, captures + persists the conversation id", async () => {
    const { result, child, spawnImpl, onMessage, map } = await runWake({ stdout: fixture("new-turn.ndjson"), permissionMode: "yolo" });
    const [command, argv, options] = spawnImpl.mock.calls[0];
    expect(command).toBe("/fake/agy");
    expect(argv).toEqual(buildAgyArgs({ permissionMode: "yolo" }));
    expect(argv.join(" ")).not.toContain("daemon-ok");
    expect(options).toMatchObject({ cwd: "/repo", shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    expect(options.env).toMatchObject({
      CHORUS_DAEMON_HEADLESS: "1", CHORUS_URL: "https://chorus.test", CHORUS_API_KEY: "cho_secretkey123456",
      CHORUS_AGENT_PROFILE: AGENT, CHORUS_PERMISSION_MODE: "yolo",
    });
    expect(child.stdin.writes).toEqual([agyPromptLine("Reply with exactly: daemon-ok")]);
    expect(child.stdin.end).toHaveBeenCalled();
    expect(result).toEqual({ sessionId: ANCHOR, backendSessionId: NEW_ID, exitCode: 0, isNew: true });
    expect(map.get(KEY)).toBe(NEW_ID);
    const texts = onMessage.mock.calls.map(([m]) => extractTranscriptText(m)).filter(Boolean);
    expect(texts).toEqual([{ role: "assistant", text: "daemon-ok\n" }]);
    const usage = onMessage.mock.calls.map(([m]) => extractAgyTurnUsage(m)).filter(Boolean);
    expect(usage).toEqual([{ inputTokens: 15362, outputTokens: 8, cacheCreationTokens: null, cacheReadTokens: 0, model: null, source: "agy" }]);
  });

  it("resumes a mapped conversation with --conversation and keeps the id (num_turns 2 fixture)", async () => {
    const map = new Map([[KEY, NEW_ID]]);
    const { result, spawnImpl } = await runWake({ stdout: fixture("resumed-turn.ndjson"), map, permissionMode: "yolo" });
    expect(spawnImpl.mock.calls[0][1]).toEqual(buildAgyArgs({ permissionMode: "yolo", conversationId: NEW_ID }));
    expect(result).toMatchObject({ backendSessionId: NEW_ID, isNew: false, exitCode: 0 });
    expect(map.get(KEY)).toBe(NEW_ID);
  });

  it("parses events split across arbitrary chunk boundaries", async () => {
    const { result, onMessage } = await runWake({ stdout: fixture("multi-step-subagent.ndjson"), chunk: 37 });
    expect(result).toMatchObject({ backendSessionId: "02092f1f-13e3-4b17-8916-b4657e682ae6", exitCode: 0 });
    const texts = onMessage.mock.calls.map(([m]) => extractTranscriptText(m)).filter(Boolean).map((m) => m.text);
    expect(texts).toHaveLength(4);
    expect(texts[0]).toBe("(1) My context has a secret probe word: **zanzibar**. It came from a SessionStart hook message.\n");
  });

  it("never resumes an agent-unscoped legacy entry and preserves it", async () => {
    const map = new Map([[ANCHOR, NEW_ID]]);
    const { result, spawnImpl, logger } = await runWake({ stdout: fixture("new-turn.ndjson"), map });
    expect(spawnImpl.mock.calls[0][1]).not.toContain("--conversation");
    expect(result.isNew).toBe(true);
    expect(map.get(ANCHOR)).toBe(NEW_ID);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("legacy"));
  });

  it("starts fresh with a continuity notice when the mapped conversation vanished", async () => {
    const map = new Map([[KEY, "dead0000-0000-4000-8000-000000000000"]]);
    const { result, spawnImpl, onMessage } = await runWake({ stdout: fixture("new-turn.ndjson"), map, conversationExistsFn: () => false });
    expect(spawnImpl.mock.calls[0][1]).not.toContain("--conversation");
    expect(result.isNew).toBe(true);
    expect(map.get(KEY)).toBe(NEW_ID);
    expect(extractTranscriptText(onMessage.mock.calls[0][0])).toEqual({ role: "assistant", text: AGY_CONTINUITY_NOTICE });
  });

  it("restricted chorus posture: no skip flag, CHORUS_PERMISSION_MODE=chorus, denied actions logged + noticed, not a failure", async () => {
    const { result, spawnImpl, logger, onMessage } = await runWake({ stdout: fixture("chorus-denied-turn.ndjson"), permissionMode: "chorus" });
    expect(spawnImpl.mock.calls[0][1]).not.toContain("--dangerously-skip-permissions");
    expect(spawnImpl.mock.calls[0][2].env.CHORUS_PERMISSION_MODE).toBe("chorus");
    expect(result).toMatchObject({ exitCode: 0, backendSessionId: "054712f2-a9f9-40ee-bbdd-8c37283181cc" });
    expect(result.wakeError).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("auto-denied 1 tool action(s)"));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("command:Bash"));
    const texts = onMessage.mock.calls.map(([m]) => extractTranscriptText(m)).filter(Boolean);
    expect(texts).toHaveLength(1);
    expect(texts[0].text).toContain("auto-denied");
  });

  it("a non-SUCCESS result is an execution wake error with source agy, and drops a not-found mapping", async () => {
    const id = "11111111-2222-4333-8444-555555555555";
    const map = new Map([[KEY, id]]);
    const { result } = await runWake({ stdout: fixture("conversation-not-found.ndjson"), code: 1, map,
      stderr: `error: conversation "${id}" not found\n` });
    expect(result.exitCode).toBe(1);
    expect(result.wakeError).toMatchObject({ source: "agy", kind: "execution", exitCode: 1 });
    expect(result.wakeError.message).toContain("not found");
    expect(map.has(KEY)).toBe(false);
  });

  it("an ERROR result with a zero exit still fails the wake", async () => {
    const stdout = JSON.stringify({ event: "result", result: { conversation_id: NEW_ID, status: "ERROR", error: "model gateway 502", finished_reason: "error" } }) + "\n";
    const { result } = await runWake({ stdout, code: 0 });
    expect(result.exitCode).toBe(1);
    expect(result.wakeError).toMatchObject({ source: "agy", kind: "execution", message: "model gateway 502" });
  });

  it("authentication failure surfaces as a startup wake error", async () => {
    const { result } = await runWake({ stdout: fixture("auth-required.ndjson"), code: 1,
      stderr: "Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out\n" });
    expect(result.wakeError).toMatchObject({ source: "agy", kind: "startup", exitCode: 1 });
    expect(result.wakeError.message).toContain("authentication");
    expect(result.backendSessionId).toBeNull();
  });

  it("auth stderr without any result event is still classified as startup", async () => {
    const { result } = await runWake({ stdout: "", code: 1, stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n" });
    expect(result.wakeError).toMatchObject({ source: "agy", kind: "startup" });
  });

  it("a clean exit without a result event is a protocol failure", async () => {
    const { result } = await runWake({ stdout: fixture("new-turn.ndjson").split("\n").slice(0, 2).join("\n") + "\n", code: 0 });
    expect(result.exitCode).toBe(1);
    expect(result.wakeError).toMatchObject({ source: "agy", kind: "protocol" });
  });

  it("redacts the API key from wake errors", async () => {
    const { result } = await runWake({ stdout: "", code: 2, stderr: "boom cho_secretkey123456 leaked\n" });
    expect(JSON.stringify(result.wakeError)).not.toContain("cho_secretkey123456");
  });

  it("missing binary fails visibly without spawning", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { result, spawnImpl } = await runWake({ agyPath: null, resolveAgyPathFn: () => null, logger });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ exitCode: null, wakeError: { source: "agy", kind: "startup" } });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("agy"));
  });

  it("a throwing spawn resolves with a startup wake error", async () => {
    const { result } = await runWake({ spawnImpl: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); } });
    expect(result).toMatchObject({ exitCode: null, wakeError: { source: "agy", kind: "startup" } });
  });

  it("a throwing session-map read degrades to a fresh conversation", async () => {
    const { result, spawnImpl } = await runWake({ stdout: fixture("new-turn.ndjson"), getConversationIdFn: () => { throw new Error("EIO"); } });
    expect(spawnImpl.mock.calls[0][1]).not.toContain("--conversation");
    expect(result).toMatchObject({ exitCode: 0, isNew: true });
  });

  it("a throwing session-map write never breaks the wake", async () => {
    const { result } = await runWake({ stdout: fixture("new-turn.ndjson"), setConversationIdFn: () => { throw new Error("EROFS"); } });
    expect(result).toMatchObject({ exitCode: 0, backendSessionId: NEW_ID });
  });

  it("stdin write failure is a protocol fallback failure", async () => {
    const child = makeFakeChild();
    child.stdin.write = () => { throw new Error("EPIPE"); };
    const spawner = new AgySpawner({ agyPath: "/fake/agy", spawnImpl: () => child, logger: QUIET, platform: "linux", env: {},
      getConversationIdFn: () => null, setConversationIdFn: () => {}, readTranscriptFn: () => null });
    const pending = spawner.wake({ prompt: "p", sessionId: ANCHOR, cwd: "/repo" });
    await Promise.resolve();
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    const r = await pending;
    expect(r.exitCode).toBe(1);
    expect(r.wakeError).toMatchObject({ source: "agy" });
  });

  it("falls back to the on-disk transcript (this wake only) when the stream had no assistant text, and reads the model", async () => {
    const lines = fixture("resumed-turn.ndjson").split("\n").filter((l) => l && !l.includes("agent_response"));
    // Drop the final response text so only the disk transcript can supply it.
    const last = JSON.parse(lines.pop());
    last.result.response = "";
    lines.push(JSON.stringify(last));
    const raw = fixture("transcript_full-resumed.jsonl");
    const { onMessage } = await runWake({
      stdout: lines.join("\n") + "\n", map: new Map([[KEY, NEW_ID]]),
      readTranscriptFn: (id) => (id === NEW_ID ? raw : null),
      now: () => Date.parse("2026-12-05T15:20:38.400Z"),
    });
    const texts = onMessage.mock.calls.map(([m]) => extractTranscriptText(m)).filter(Boolean);
    expect(texts).toEqual([{ role: "assistant", text: "resumed-ok" }]);
    const usage = onMessage.mock.calls.map(([m]) => extractAgyTurnUsage(m)).find(Boolean);
    expect(usage).toMatchObject({ model: "global.anthropic.claude-opus-5-5", source: "agy", inputTokens: 15677, cacheReadTokens: 15358 });
  });

  it("hands the live child to onChild and survives a throwing onChild / onMessage", async () => {
    const onChild = vi.fn(() => { throw new Error("cb"); });
    const { result } = await runWake({ stdout: fixture("new-turn.ndjson") }, { onChild, onMessage: () => { throw new Error("cb"); } });
    expect(onChild).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(0);
  });

  it("rejects configured args that collide with daemon-owned controls", () => {
    for (const args of [["-p", "x"], ["--conversation=x"], ["--dangerously-skip-permissions"], ["--output-format=json"], ["-c"]]) {
      expect(() => new AgySpawner({ cliConfig: { args } })).toThrow(/managed backend controls/);
    }
    expect(new AgySpawner({ cliConfig: { args: ["--model=global.anthropic.claude-opus-5-5", "--effort=high"] } }).cliConfig.args).toHaveLength(2);
  });

  it("appends configured args after the managed argv", async () => {
    const { spawnImpl } = await runWake({ stdout: fixture("new-turn.ndjson"), cliConfig: { args: ["--model=m1"] }, permissionMode: "yolo" });
    expect(spawnImpl.mock.calls[0][1]).toEqual([...buildAgyArgs({ permissionMode: "yolo" }), "--model=m1"]);
  });

  it("does not detach on Windows", async () => {
    const { spawnImpl } = await runWake({ stdout: fixture("new-turn.ndjson"), platform: "win32" });
    expect(spawnImpl.mock.calls[0][2].detached).toBe(false);
  });

  it("defaults to the restricted posture when constructed without a mode", () => {
    expect(new AgySpawner().permissionMode).toBe("chorus");
    expect(new AgySpawner().wakeErrorSource).toBe("agy");
  });
});
