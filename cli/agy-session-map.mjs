// cli/agy-session-map.mjs
// Daemon-local persistence of the Antigravity CLI (`agy`) `anchor → conversation id`
// map. agy GENERATES its own conversation id (reported as `conversation_id` on the
// stream-json `init` / `result` events) and `agy --continue` resumes the MOST RECENT
// conversation — which would cross-contaminate ideas served from one repo cwd. So the
// daemon records the generated id keyed by the agent-scoped backend session key
// (`backendSessionKey(anchor, agentUuid)`) and resumes with `--conversation <id>`.
//
// Ownership: unlike Kiro (whose headless run never reports its session id, so a map
// entry needs a separate ownership record), the agy id is captured from the stdout of
// the very child this daemon spawned, under a key that already names the agent — the
// same proof the Codex-family thread maps rely on. The `chorus agents run agy` sync
// adapter writes the same key only for a conversation the agy plugin's SessionStart
// hook recorded in that launch's private launch file (CHORUS_AGY_LAUNCH_FILE).
//
// Thin wrapper over the generic `createSessionMap` factory; the store is
// ~/.chorus/agy-sessions.json. See session-map.mjs for the best-effort / never-throw
// contract and the injectable-IO deps.

import { createSessionMap } from "./session-map.mjs";

const map = createSessionMap({ filename: "agy-sessions.json", logPrefix: "agy-session-map" });

/** Absolute path to the agy conversation-id map, alongside ~/.chorus/daemon.json. */
export function agySessionMapPath() {
  return map.mapPath();
}

/**
 * The agy conversation id recorded for `anchor`, or null. Never throws.
 * @param {string} anchor
 * @param {{ path?: string, read?: (p: string) => string, logger?: any }} [deps]
 * @returns {string | null}
 */
export function getConversationId(anchor, deps = {}) {
  return map.get(anchor, deps);
}

/**
 * Record `anchor → conversationId`, preserving every other entry. Atomic (temp file
 * + rename); blank values are ignored; IO failures are logged, never thrown.
 * @param {string} anchor
 * @param {string} conversationId
 * @param {{ path?: string, read?: Function, write?: Function, mkdir?: Function, rename?: Function, logger?: any }} [deps]
 * @returns {void}
 */
export function setConversationId(anchor, conversationId, deps = {}) {
  map.set(anchor, conversationId, deps);
}

/** Every `anchor → conversationId` entry (string values only). Never throws. */
export function getAllConversationIds(deps = {}) {
  return map.entries(deps);
}

/** Delete `anchor` only while it still maps to `expectedConversationId`. Never throws. */
export function removeConversationId(anchor, expectedConversationId, deps = {}) {
  map.remove(anchor, expectedConversationId, deps);
}

/** The underlying generic map (the session-sync adapter takes it as a dependency). */
export const agySessionMap = map;
