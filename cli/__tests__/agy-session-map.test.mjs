// cli/__tests__/agy-session-map.test.mjs
// Covers daemon-agy-backend "Conversation anchoring and resume": the persisted
// anchor→conversation-id map round-trips, is best-effort (missing / corrupt / failed
// write never throw), and the `chorus agents run agy` session-sync adapter (self-id
// contract) discovers the run's ROOT conversation and writes the key AgySpawner reads.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import {
  agySessionMap,
  agySessionMapPath,
  getAllConversationIds,
  getConversationId,
  removeConversationId,
  setConversationId,
} from "../agy-session-map.mjs";
import { backendSessionKey } from "../backend-session-identity.mjs";
import { createAgyAdapter, inspectAgyArgs, scanAgyConversations } from "../cli-session-sync/agy.mjs";
import { getSessionSyncAdapter } from "../cli-session-sync/index.mjs";
import { AgySpawner, buildAgyArgs } from "../agy-spawner.mjs";
import { EventEmitter } from "node:events";

const ANCHOR = "11111111-1111-4111-8111-111111111111";
const ANCHOR2 = "22222222-2222-4222-8222-222222222222";
const CID = "a214136a-6cd2-442f-96e4-4e9364351f55";
const AGENT = "aaaaaaaa-1111-4111-8111-000000000001";
const QUIET = { info() {}, warn() {}, error() {} };
const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agy");

function makeFakeFs(initial = {}) {
  const files = { ...initial };
  return {
    files,
    read: (p) => {
      if (!(p in files)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      return files[p];
    },
    write: (p, c) => { files[p] = String(c); },
    mkdir: () => {},
    rename: (from, to) => { files[to] = files[from]; delete files[from]; },
  };
}

describe("agy session map", () => {
  const path = "/fake/.chorus/agy-sessions.json";

  it("lives at ~/.chorus/agy-sessions.json", () => {
    expect(agySessionMapPath()).toMatch(/[\\/]\.chorus[\\/]agy-sessions\.json$/);
  });

  it("round-trips and preserves other entries", () => {
    const fs = makeFakeFs();
    setConversationId(ANCHOR, CID, { path, ...fs });
    setConversationId(ANCHOR2, "other", { path, ...fs });
    expect(getConversationId(ANCHOR, { path, read: fs.read })).toBe(CID);
    expect(getAllConversationIds({ path, read: fs.read })).toEqual({ [ANCHOR]: CID, [ANCHOR2]: "other" });
    removeConversationId(ANCHOR, "not-it", { path, ...fs });
    expect(getConversationId(ANCHOR, { path, read: fs.read })).toBe(CID);
    removeConversationId(ANCHOR, CID, { path, ...fs });
    expect(getConversationId(ANCHOR, { path, read: fs.read })).toBeNull();
  });

  it("missing / corrupt file → null, never throws", () => {
    expect(getConversationId(ANCHOR, { path, read: makeFakeFs().read, logger: QUIET })).toBeNull();
    const corrupt = makeFakeFs({ [path]: "{nope" });
    expect(getConversationId(ANCHOR, { path, read: corrupt.read, logger: QUIET })).toBeNull();
  });

  it("a failed write is logged and swallowed", () => {
    const logger = { ...QUIET, warn: vi.fn() };
    const fs = makeFakeFs();
    expect(() => setConversationId(ANCHOR, CID, { path, ...fs, write: () => { throw new Error("EROFS"); }, logger })).not.toThrow();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("blank values are ignored", () => {
    const fs = makeFakeFs();
    setConversationId("", CID, { path, ...fs });
    setConversationId(ANCHOR, "", { path, ...fs });
    expect(fs.files[path]).toBeUndefined();
  });
});

describe("inspectAgyArgs", () => {
  it.each([
    [[], { sync: true, continuable: true }],
    [["--model", "m"], { sync: true, continuable: true }],
    [["-p", "hello"], { sync: true, continuable: true }],
    [["--conversation", CID], { sync: true, continuable: false, reason: "user_session_flag" }],
    [["-r", CID], { sync: true, continuable: false, reason: "user_session_flag" }],
    [["--resume=x"], { sync: true, continuable: false, reason: "user_session_flag" }],
    [["-c"], { sync: true, continuable: false, reason: "user_session_flag" }],
    [["--remote-agent"], { sync: true, continuable: false, reason: "remote_agent" }],
    [["--help"], { sync: false, reason: "info_flag" }],
    [["--version"], { sync: false, reason: "info_flag" }],
    [["mcp", "list"], { sync: false, reason: "subcommand" }],
    [["plugin", "install", "x"], { sync: false, reason: "subcommand" }],
    [["--model", "mcp"], { sync: true, continuable: true }],
  ])("%j", (args, expected) => {
    const r = inspectAgyArgs({ args });
    expect(r).toMatchObject(expected);
    expect(r.inject).toBe(false);
  });
});

describe("agy session-sync adapter", () => {
  let tmp;
  const home = () => join(tmp, "home");
  const brain = () => join(home(), ".gemini", "antigravity-cli", "brain");
  const mapPath = () => join(tmp, "chorus", "agy-sessions.json");
  const writeConversation = (id, lines) => {
    const dir = join(brain(), id, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript_full.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  const userStep = (at, text = "hi agy") => ({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at, content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>` });
  const modelStep = (at, text) => ({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at, model: "m", content: text });
  const subStep = (at) => ({ step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: at, content: "sub" });
  const ctx = (over = {}) => ({
    sessionId: ANCHOR, sessionUuid: "s-1", agentUuid: AGENT, cwd: "/repo", env: { HOME: home() }, platform: "linux",
    launchedAt: Date.parse("2026-12-05T15:20:30Z"), backendSessionId: null, logger: QUIET, inspection: inspectAgyArgs({ args: [] }), ...over,
  });
  const adapter = () => createAgyAdapter({ mapDeps: { path: mapPath() } });

  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "agy-sync-")); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it("registry resolves agy to this adapter", () => {
    expect(getSessionSyncAdapter("agy").id).toBe("agy");
  });

  it("scan keeps only root conversations created after launch", () => {
    writeConversation(CID, [userStep("2026-12-05T15:20:32Z"), modelStep("2026-12-05T15:20:32Z", "ok")]);
    writeConversation("40f1b7bb-2211-40de-a5d5-25ea1783fe7c", [subStep("2026-12-05T15:20:33Z")]);
    writeConversation("13ce09cb-0a26-4484-b14a-ec41e6317cf6", [userStep("2026-12-05T14:00:00Z")]);
    mkdirSync(join(brain(), "21f367bd-924e-4e4c-923e-8750d43965d4"), { recursive: true }); // no transcript yet
    mkdirSync(join(brain(), "not-a-uuid"), { recursive: true });
    expect(scanAgyConversations({ dir: brain(), launchedAt: Date.parse("2026-12-05T15:20:30Z") }).map((c) => c.id)).toEqual([CID]);
    expect(scanAgyConversations({ dir: join(tmp, "missing"), launchedAt: 0 })).toEqual([]);
  });

  it("binds the unique new conversation under the daemon's key, then the daemon resumes it", async () => {
    writeConversation(CID, [userStep("2026-12-05T15:20:32Z", "hi agy"), modelStep("2026-12-05T15:20:33Z", "hello")]);
    const a = adapter();
    const c = ctx();
    expect(a.prepareArgs(["--model", "m"], c)).toEqual({ args: ["--model", "m"], backendSessionId: null, continuable: true });
    expect(await a.discoverSessionId(c)).toBe(CID);
    const key = backendSessionKey(ANCHOR, AGENT);
    expect(JSON.parse(readFileSync(mapPath(), "utf8"))).toEqual({ [key]: CID });
    const src = a.transcriptSource(c);
    expect(src.mode).toBe("on_exit");
    expect(await src.next()).toEqual([{ role: "user", text: "hi agy" }, { role: "assistant", text: "hello" }]);
    expect(await src.next()).toEqual([]);
    expect(await a.finalize(c)).toEqual({ continuable: true, reason: null });

    // Daemon side: the same key resumes the conversation with --conversation.
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { write: () => {}, end: () => {} });
    child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    const spawnImpl = vi.fn(() => child);
    const spawner = new AgySpawner({
      agyPath: "/fake/agy", spawnImpl, logger: QUIET, platform: "linux", env: { HOME: home() },
      creds: { agentUuid: AGENT }, conversationExistsFn: () => true, readTranscriptFn: () => null,
      getConversationIdFn: (k) => agySessionMap.get(k, { path: mapPath() }),
      setConversationIdFn: (k, v) => agySessionMap.set(k, v, { path: mapPath() }),
    });
    const pending = spawner.wake({ prompt: "continue", sessionId: ANCHOR, cwd: "/repo" });
    await Promise.resolve();
    child.stdout.emit("data", readFileSync(join(FIX, "resumed-turn.ndjson"), "utf8"));
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    expect(await pending).toMatchObject({ isNew: false, backendSessionId: CID, exitCode: 0 });
    expect(spawnImpl.mock.calls[0][1]).toEqual(buildAgyArgs({ permissionMode: "chorus", conversationId: CID }));
  });

  it("skips ids already claimed under another key", async () => {
    writeConversation(CID, [userStep("2026-12-05T15:20:32Z")]);
    agySessionMap.set("some-other-key", CID, { path: mapPath() });
    const a = adapter();
    const c = ctx();
    expect(await a.discoverSessionId(c)).toBeNull();
    expect(await a.finalize(c)).toEqual({ continuable: false, reason: "no_session_discovered" });
  });

  it("two new root conversations → ambiguous, never a guess", async () => {
    writeConversation(CID, [userStep("2026-12-05T15:20:32Z")]);
    writeConversation("054712f2-a9f9-40ee-bbdd-8c37283181cc", [userStep("2026-12-05T15:20:34Z")]);
    const a = adapter();
    const c = ctx();
    expect(await a.discoverSessionId(c)).toBeNull();
    expect(await a.finalize(c)).toEqual({ continuable: false, reason: "ambiguous_session" });
  });

  it("a user-supplied conversation flag is registered but not continuable", async () => {
    const a = adapter();
    const c = ctx({ inspection: inspectAgyArgs({ args: ["--conversation", CID] }) });
    expect(a.prepareArgs(["--conversation", CID], c).continuable).toBe(false);
    expect(await a.discoverSessionId(c)).toBeNull();
    expect(await a.finalize(c)).toEqual({ continuable: false, reason: "user_session_flag" });
  });

  it("no agent uuid → cannot bind", () => {
    const a = adapter();
    expect(a.prepareArgs([], ctx({ agentUuid: undefined })).continuable).toBe(false);
  });
});
