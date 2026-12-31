// cli/agy-transcript.mjs
// Transcript + token-usage extraction for the Antigravity CLI (`agy`) backend.
//
// PRIMARY SOURCE — the live stream. `agy --input-format stream-json --output-format
// stream-json` prints NDJSON events (verified against agy 1.5.25, fixtures under
// cli/__tests__/fixtures/agy/):
//   {"event":"init","conversation_id":…,"init":{cwd,tools,permission_mode}}
//   {"event":"step_update","step_update":{conversation_id,step_index,state:"ACTIVE"|"DONE",
//       step_type:"user_input"|"agent_response"|"system_message"|"tool"|"subagent"|"checkpoint"|…,
//       text_delta?, duration_seconds?, usage?{input_tokens,output_tokens,thinking_tokens,
//       cache_read_tokens,total_tokens}, tool_name?, tool_info?, subagent_info?}}
//   {"event":"result","result":{conversation_id,status:"SUCCESS"|"ERROR"|…,response,error?,
//       duration_seconds,num_turns,usage{…},denied_actions?[{action,display_name}],finished_reason?}}
// An `agent_response` step streams its text as `text_delta` chunks under one
// `step_index`; several agent_response steps can occur in one turn (text before and after
// tool calls). Each finished step becomes one assistant transcript entry. The user prompt
// is NOT echoed (the daemon already stores it as the turn's promptText — same rule as the
// Codex / pi dialects), and tool / system / subagent steps are not conversation text.
//
// Entries are emitted in the CLAUDE stream-json envelope shape
//   { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }
// so upload-hooks' `extractTranscriptText` consumes them with no dialect change. Usage is
// emitted once per turn as a normalized `{ type: "agy.turn.completed", usage }` frame read
// by upload-hooks' `extractAgyTurnUsage` (source "agy").
//
// Usage semantics (verified on the fixtures): `result.usage` is the per-TURN sum of the
// step usages (input 15679+4952+402+181 = 21214), and `total_tokens = input_tokens +
// output_tokens` — so `thinking_tokens` is a subdivision INSIDE output_tokens (like Codex
// reasoning tokens) and is not added again. `cache_read_tokens` → cacheReadTokens; agy
// reports no cache-write bucket. The stream carries no model id; the on-disk transcript
// does (`model` on PLANNER_RESPONSE lines), so the spawner looks it up best-effort.
//
// FALLBACK SOURCE — the on-disk conversation log
//   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
// (also `transcript.jsonl`; both exist — prefer the full one, the path agy reports as a
// hook's `transcriptPath`). One JSON object per step (verified on 1.5.25):
//   { step_index, source:"USER_EXPLICIT"|"MODEL"|"SYSTEM_SDK"|"SYSTEM", type:"USER_INPUT"|
//     "PLANNER_RESPONSE"|"SYSTEM_MESSAGE"|"GENERIC", status:"DONE"|"ERROR", created_at (ISO,
//     second resolution), content?, thinking?, tool_calls?, model?, input_tokens?,
//     output_tokens?, cache_read_tokens?, error? }
// USER_INPUT content wraps the human text in <USER_REQUEST>…</USER_REQUEST> followed by
// harness metadata blocks; only the request text is conversation text. A ROOT
// conversation's first line is a USER_EXPLICIT USER_INPUT; a sub-agent's starts with a
// SYSTEM_SDK SYSTEM_MESSAGE (used by the session-sync discovery to skip sub-agents).
//
// CONTRACT: best-effort, MUST NEVER throw into the wake path.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentEnv } from "./agent-cli-config.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

/** The top-level frame type of the normalized per-turn usage event. */
export const AGY_USAGE_FRAME = "agy.turn.completed";

/** agy's per-user state dir (`~/.gemini/antigravity-cli`). */
export function agyStateDir(env = process.env, platform = process.platform) {
  const home = getAgentEnv(env, "HOME", platform) || getAgentEnv(env, "USERPROFILE", platform) || homedir();
  return join(home, ".gemini", "antigravity-cli");
}

/** Directory holding one sub-directory per conversation (`brain/<conversationId>`). */
export function agyBrainDir(env = process.env, platform = process.platform) {
  return join(agyStateDir(env, platform), "brain");
}

/**
 * Candidate transcript files for a conversation, most complete first.
 * @param {string} conversationId
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, dir?: string }} [o]
 * @returns {string[]}
 */
export function agyTranscriptPaths(conversationId, o = {}) {
  const logs = join(o.dir ?? agyBrainDir(o.env, o.platform), conversationId, ".system_generated", "logs");
  return [join(logs, "transcript_full.jsonl"), join(logs, "transcript.jsonl")];
}

const nonNegInt = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/**
 * Normalize an agy `usage` object to the shared TokenUsage field names (without
 * `source`, which upload-hooks stamps). Returns null for a non-object.
 * @param {any} usage @param {string|null} [model]
 */
export function normalizeAgyUsage(usage, model = null) {
  if (!usage || typeof usage !== "object") return null;
  return {
    inputTokens: nonNegInt(usage.input_tokens),
    // total_tokens = input + output: thinking is already inside output_tokens.
    outputTokens: nonNegInt(usage.output_tokens),
    cacheCreationTokens: null,
    cacheReadTokens: nonNegInt(usage.cache_read_tokens),
    model: typeof model === "string" && model.trim() ? model : null,
  };
}

const assistantEnvelope = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const userEnvelope = (text) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });

/**
 * Per-wake consumer of agy stream-json events. Feed every parsed object to `accept`;
 * call `finish` once after the child settled. Emits assistant transcript envelopes as
 * steps complete, then the usage frame at finish. Never throws (a throwing `onMessage`
 * is logged and ignored).
 *
 * @param {{ onMessage?: (obj: any) => void, logger?: any }} [o]
 */
export function createAgyStreamTranscript({ onMessage, logger = NOOP_LOGGER } = {}) {
  /** step_index → accumulated text of an unfinished agent_response step. */
  const pending = new Map();
  const state = {
    conversationId: null,
    init: null,
    result: null,
    emittedText: 0,
    events: 0,
    deniedActions: [],
  };
  let finished = false;

  const emit = (obj) => {
    if (!onMessage) return;
    try {
      onMessage(obj);
    } catch (err) {
      logger.warn(`[Chorus] agy transcript: onMessage threw (ignored): ${err}`);
    }
  };
  const flushStep = (index) => {
    const text = pending.get(index);
    pending.delete(index);
    if (typeof text === "string" && text.trim()) {
      state.emittedText++;
      emit(assistantEnvelope(text));
    }
  };
  const flushAll = () => {
    for (const index of [...pending.keys()].sort((a, b) => a - b)) flushStep(index);
  };
  const captureId = (id) => {
    if (typeof id === "string" && id.trim() && !state.conversationId) state.conversationId = id;
  };

  return {
    state,
    /** @param {any} obj one parsed NDJSON object */
    accept(obj) {
      if (finished || !obj || typeof obj !== "object") return;
      state.events++;
      if (obj.event === "init") {
        captureId(obj.conversation_id);
        state.init = obj.init && typeof obj.init === "object" ? obj.init : {};
        return;
      }
      if (obj.event === "step_update") {
        const step = obj.step_update;
        if (!step || typeof step !== "object") return;
        captureId(step.conversation_id);
        if (step.step_type !== "agent_response") return;
        const index = Number.isInteger(step.step_index) ? step.step_index : -1;
        if (typeof step.text_delta === "string") pending.set(index, (pending.get(index) ?? "") + step.text_delta);
        if (step.state === "DONE") flushStep(index);
        return;
      }
      if (obj.event === "result") {
        const result = obj.result && typeof obj.result === "object" ? obj.result : {};
        captureId(result.conversation_id);
        state.result = result;
        if (Array.isArray(result.denied_actions)) state.deniedActions = result.denied_actions.filter((a) => a && typeof a === "object");
        flushAll();
        // A turn whose text never streamed as deltas still has its final response.
        if (state.emittedText === 0 && typeof result.response === "string" && result.response.trim()) {
          state.emittedText++;
          emit(assistantEnvelope(result.response));
        }
      }
    },
    /**
     * Flush unfinished steps and emit the per-turn usage frame (if a result arrived).
     * @param {{ model?: string|null }} [o]
     */
    finish({ model = null } = {}) {
      if (finished) return;
      flushAll();
      finished = true;
      const usage = normalizeAgyUsage(state.result?.usage, model);
      if (usage) emit({ type: AGY_USAGE_FRAME, conversationId: state.conversationId, usage });
    },
  };
}

/** The human request inside a USER_INPUT step (`<USER_REQUEST>…</USER_REQUEST>`). */
export function extractUserRequest(content) {
  if (typeof content !== "string") return "";
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  return m ? m[1] : "";
}

/**
 * Parse an agy transcript JSONL into ordered Claude-dialect envelopes. Keeps MODEL
 * PLANNER_RESPONSE `content` (assistant) and — when `includeUser` — the USER_EXPLICIT
 * USER_INPUT request text. Skips blank/malformed lines, tool/system/GENERIC steps and
 * lines older than `sinceMs` (compared at agy's one-second `created_at` resolution).
 * Never throws.
 * @param {string} raw
 * @param {{ includeUser?: boolean, sinceMs?: number|null, logger?: any }} [o]
 */
export function parseAgyTranscriptJsonl(raw, { includeUser = false, sinceMs = null, logger = NOOP_LOGGER } = {}) {
  const out = [];
  if (typeof raw !== "string") return out;
  const floor = typeof sinceMs === "number" && Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) * 1000 : null;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      logger.warn("[Chorus] agy transcript: skipping a malformed transcript line");
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (floor !== null && !(Date.parse(obj.created_at ?? "") >= floor)) continue;
    if (obj.type === "PLANNER_RESPONSE" && obj.source === "MODEL") {
      if (typeof obj.content === "string" && obj.content.trim()) out.push(assistantEnvelope(obj.content));
    } else if (includeUser && obj.type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
      const text = extractUserRequest(obj.content);
      if (text.trim()) out.push(userEnvelope(text));
    }
  }
  return out;
}

/** Read the first readable transcript file for a conversation, or null. Never throws. */
export function readAgyTranscriptRaw(conversationId, { env, platform, dir, read } = {}) {
  if (typeof conversationId !== "string" || !conversationId) return null;
  const reader = read ?? ((p) => readFileSync(p, "utf8"));
  for (const path of agyTranscriptPaths(conversationId, { env, platform, dir })) {
    try {
      return reader(path);
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * The model id of the latest MODEL step in a transcript at/after `sinceMs`, or null.
 * Never throws.
 * @param {string|null} raw @param {{ sinceMs?: number|null }} [o]
 */
export function lastAgyModel(raw, { sinceMs = null } = {}) {
  if (typeof raw !== "string") return null;
  const floor = typeof sinceMs === "number" && Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) * 1000 : null;
  let model = null;
  for (const line of raw.split("\n")) {
    if (!line.includes("\"model\"")) continue;
    try {
      const obj = JSON.parse(line);
      if (floor !== null && !(Date.parse(obj?.created_at ?? "") >= floor)) continue;
      if (obj?.source === "MODEL" && typeof obj.model === "string" && obj.model.trim()) model = obj.model;
    } catch {
      /* skip */
    }
  }
  return model;
}

/**
 * Fallback used by AgySpawner when the stream produced no assistant text: replay this
 * wake's assistant steps from the on-disk transcript into `onMessage`. Returns the number
 * of entries emitted. Never throws.
 * @param {{ conversationId: string|null, sinceMs: number, onMessage?: Function, raw?: string|null,
 *           env?: object, platform?: string, dir?: string, read?: Function, logger?: any }} o
 */
export function replayAgyTranscript(o) {
  const logger = o.logger ?? NOOP_LOGGER;
  if (!o.onMessage || !o.conversationId) return 0;
  const raw = o.raw !== undefined ? o.raw : readAgyTranscriptRaw(o.conversationId, o);
  if (raw == null) {
    logger.warn("[Chorus] agy transcript: no assistant text on the stream and no on-disk transcript; transcript left empty for this turn");
    return 0;
  }
  let emitted = 0;
  for (const entry of parseAgyTranscriptJsonl(raw, { sinceMs: o.sinceMs, logger })) {
    try {
      o.onMessage(entry);
      emitted++;
    } catch (err) {
      logger.warn(`[Chorus] agy transcript: onMessage threw (ignored): ${err}`);
    }
  }
  if (emitted) logger.warn("[Chorus] agy transcript: stream carried no assistant text; replayed this turn from the on-disk transcript");
  return emitted;
}
