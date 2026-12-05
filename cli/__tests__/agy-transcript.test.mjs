// cli/__tests__/agy-transcript.test.mjs
// Stream-json → transcript/usage conversion and the on-disk transcript fallback for the
// agy backend, driven by real agy 1.5.25 captures (cli/__tests__/fixtures/agy/).
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  AGY_USAGE_FRAME,
  agyBrainDir,
  agyTranscriptPaths,
  createAgyStreamTranscript,
  extractUserRequest,
  lastAgyModel,
  normalizeAgyUsage,
  parseAgyTranscriptJsonl,
  readAgyTranscriptRaw,
  replayAgyTranscript,
} from "../agy-transcript.mjs";
import { extractAgyTurnUsage, extractTranscriptText } from "../upload-hooks.mjs";
import { parseNdjsonChunk } from "../claude-spawner.mjs";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agy");
const fixture = (name) => readFileSync(join(FIX, name), "utf8");
const QUIET = { info() {}, warn() {}, error() {} };

function feed(name, { logger = QUIET } = {}) {
  const onMessage = vi.fn();
  const t = createAgyStreamTranscript({ onMessage, logger });
  const warn = vi.fn();
  const rest = parseNdjsonChunk("", fixture(name), (o) => t.accept(o), warn);
  return { t, onMessage, warn, rest };
}
const texts = (onMessage) => onMessage.mock.calls.map(([m]) => extractTranscriptText(m)).filter(Boolean);

describe("createAgyStreamTranscript (real fixtures)", () => {
  it("new turn: captures conversation id from init, one assistant entry, per-turn usage on finish", () => {
    const { t, onMessage } = feed("new-turn.ndjson");
    expect(t.state.conversationId).toBe("a214136a-6cd2-442f-96e4-4e9364351f55");
    expect(t.state.init).toMatchObject({ cwd: "/tmp/agy-t4/ws" });
    expect(t.state.result).toMatchObject({ status: "SUCCESS", num_turns: 1 });
    expect(texts(onMessage)).toEqual([{ role: "assistant", text: "daemon-ok\n" }]);
    t.finish({ model: "global.anthropic.claude-opus-5-5" });
    const frame = onMessage.mock.calls.at(-1)[0];
    expect(frame.type).toBe(AGY_USAGE_FRAME);
    expect(extractAgyTurnUsage(frame)).toEqual({
      inputTokens: 15362, outputTokens: 8, cacheCreationTokens: null, cacheReadTokens: 0,
      model: "global.anthropic.claude-opus-5-5", source: "agy",
    });
  });

  it("resumed turn keeps the same conversation id and reports num_turns 2", () => {
    const { t } = feed("resumed-turn.ndjson");
    expect(t.state.conversationId).toBe("a214136a-6cd2-442f-96e4-4e9364351f55");
    expect(t.state.result.num_turns).toBe(2);
  });

  it("multi-step turn: one entry per agent_response step, tool/subagent/system steps dropped, no prompt echo", () => {
    const { onMessage } = feed("multi-step-subagent.ndjson");
    const out = texts(onMessage).map((m) => m.text);
    expect(out).toEqual([
      "(1) My context has a secret probe word: **zanzibar**. It came from a SessionStart hook message.\n",
      "(2) Title: **Chorus plugin for Antigravity CLI (agy), developed and tested on the Bedrock gateway Opus model**\n",
      "Waiting for the subagent's reply.\n",
      expect.stringContaining("**Subagent answer:** **sub-ok**"),
    ]);
    expect(texts(onMessage).every((m) => m.role === "assistant")).toBe(true);
  });

  it("thinking tokens are not added on top of output tokens (total = input + output)", () => {
    const { t } = feed("multi-step-subagent.ndjson");
    const u = t.state.result.usage;
    expect(u.total_tokens).toBe(u.input_tokens + u.output_tokens);
    expect(normalizeAgyUsage(u)).toMatchObject({ inputTokens: 21214, outputTokens: 637, cacheReadTokens: 57325 });
  });

  it("denied actions are collected; a turn with no text emits nothing", () => {
    const { t, onMessage } = feed("chorus-denied-turn.ndjson");
    expect(t.state.deniedActions).toEqual([{ action: "command", display_name: "Bash" }]);
    expect(texts(onMessage)).toEqual([]);
    expect(t.state.emittedText).toBe(0);
  });

  it("error result without init: no id from a blank conversation_id", () => {
    const { t } = feed("auth-required.ndjson");
    expect(t.state.conversationId).toBeNull();
    expect(t.state.result).toMatchObject({ status: "ERROR", error: "authentication failed or timed out" });
  });

  it("tolerates malformed (truncated) lines and still uses the intact ones", () => {
    const { t, onMessage, warn } = feed("truncated-lines.ndjson");
    expect(warn).toHaveBeenCalled();
    expect(t.state.conversationId).toBe("13ce09cb-0a26-4484-b14a-ec41e6317cf6");
    expect(t.state.result).toMatchObject({ status: "SUCCESS" });
    // The DONE line of the agent_response step was truncated: the step flushes on result.
    expect(texts(onMessage)).toEqual([{ role: "assistant", text: "sj-ok" }]);
  });

  it("falls back to result.response when no text_delta streamed", () => {
    const onMessage = vi.fn();
    const t = createAgyStreamTranscript({ onMessage });
    t.accept({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "final", usage: { input_tokens: 1, output_tokens: 2 } } });
    expect(texts(onMessage)).toEqual([{ role: "assistant", text: "final" }]);
  });

  it("finish flushes an unfinished step, emits no usage without a result, is idempotent, and ignores input afterwards", () => {
    const onMessage = vi.fn();
    const t = createAgyStreamTranscript({ onMessage });
    t.accept({ event: "step_update", step_update: { conversation_id: "c1", step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "partial" } });
    t.finish();
    t.finish();
    t.accept({ event: "step_update", step_update: { step_index: 4, state: "DONE", step_type: "agent_response", text_delta: "late" } });
    expect(onMessage.mock.calls.map(([m]) => m.type)).toEqual(["assistant"]);
    expect(texts(onMessage)).toEqual([{ role: "assistant", text: "partial" }]);
  });

  it("a throwing onMessage is logged, never thrown", () => {
    const logger = { ...QUIET, warn: vi.fn() };
    const t = createAgyStreamTranscript({ onMessage: () => { throw new Error("x"); }, logger });
    expect(() => parseNdjsonChunk("", fixture("new-turn.ndjson"), (o) => t.accept(o))).not.toThrow();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("ignores non-objects and unknown events", () => {
    const onMessage = vi.fn();
    const t = createAgyStreamTranscript({ onMessage });
    t.accept(null);
    t.accept("x");
    t.accept({ event: "mystery" });
    t.accept({ event: "step_update" });
    t.finish();
    expect(onMessage).not.toHaveBeenCalled();
  });
});

describe("on-disk transcript (transcript_full.jsonl)", () => {
  const raw = fixture("transcript_full-resumed.jsonl");

  it("paths prefer transcript_full.jsonl under brain/<id>/.system_generated/logs", () => {
    const dir = agyBrainDir({ HOME: "/home/u" }, "linux");
    expect(dir).toBe("/home/u/.gemini/antigravity-cli/brain");
    expect(agyTranscriptPaths("c1", { dir })).toEqual([
      `${dir}/c1/.system_generated/logs/transcript_full.jsonl`,
      `${dir}/c1/.system_generated/logs/transcript.jsonl`,
    ]);
  });

  it("parses assistant PLANNER_RESPONSE content; user requests only on request", () => {
    expect(parseAgyTranscriptJsonl(raw).map((e) => extractTranscriptText(e))).toEqual([
      { role: "assistant", text: "daemon-ok" },
      { role: "assistant", text: "resumed-ok" },
    ]);
    const withUser = parseAgyTranscriptJsonl(raw, { includeUser: true }).map((e) => extractTranscriptText(e));
    expect(withUser[0]).toEqual({ role: "user", text: "Reply with exactly: daemon-ok" });
    expect(withUser).toHaveLength(4);
    expect(withUser.some((m) => /ADDITIONAL_METADATA|SYSTEM_MESSAGE/.test(m.text))).toBe(false);
  });

  it("sinceMs keeps only this wake's steps (second resolution)", () => {
    const since = Date.parse("2026-12-05T15:20:38.700Z");
    expect(parseAgyTranscriptJsonl(raw, { sinceMs: since }).map((e) => extractTranscriptText(e).text)).toEqual(["resumed-ok"]);
  });

  it("skips malformed lines", () => {
    const logger = { ...QUIET, warn: vi.fn() };
    expect(parseAgyTranscriptJsonl("not json\n\n{\"type\":\"PLANNER_RESPONSE\",\"source\":\"MODEL\",\"content\":\"ok\"}\n", { logger })).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalled();
    expect(parseAgyTranscriptJsonl(null)).toEqual([]);
  });

  it("extractUserRequest returns only the USER_REQUEST body", () => {
    expect(extractUserRequest("<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>")).toBe("hello");
    expect(extractUserRequest("no tags")).toBe("");
    expect(extractUserRequest(undefined)).toBe("");
  });

  it("lastAgyModel reads the latest MODEL step's model", () => {
    expect(lastAgyModel(raw)).toBe("global.anthropic.claude-opus-5-5");
    expect(lastAgyModel(raw, { sinceMs: Date.parse("2027-01-01T00:00:00Z") })).toBeNull();
    expect(lastAgyModel(null)).toBeNull();
  });

  it("readAgyTranscriptRaw tries transcript_full then transcript, never throws", () => {
    const read = vi.fn((p) => { if (p.endsWith("transcript.jsonl")) return "ok"; throw new Error("ENOENT"); });
    expect(readAgyTranscriptRaw("c1", { dir: "/b", read })).toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
    expect(readAgyTranscriptRaw("c1", { dir: "/b", read: () => { throw new Error("x"); } })).toBeNull();
    expect(readAgyTranscriptRaw("", { dir: "/b" })).toBeNull();
  });

  it("replayAgyTranscript emits this wake's assistant entries and logs the degrade", () => {
    const onMessage = vi.fn();
    const logger = { ...QUIET, warn: vi.fn() };
    const n = replayAgyTranscript({ conversationId: "c1", raw, sinceMs: Date.parse("2026-12-05T15:20:38Z"), onMessage, logger });
    expect(n).toBe(1);
    expect(texts(onMessage)).toEqual([{ role: "assistant", text: "resumed-ok" }]);
    expect(logger.warn).toHaveBeenCalled();
    expect(replayAgyTranscript({ conversationId: "c1", raw: null, sinceMs: 0, onMessage, logger })).toBe(0);
    expect(replayAgyTranscript({ conversationId: null, raw, sinceMs: 0, onMessage })).toBe(0);
  });
});
