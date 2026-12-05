// cli/cli-session-sync/agy.mjs
// Google Antigravity CLI (`agy`) session-sync adapter (cli-agent-session-sync D3,
// openspec add-agy-plugin-daemon-backend). agy GENERATES its conversation id, so
// nothing is injected (self-id contract): the adapter discovers the conversation this
// interactive run created, writes the agy session map entry under the key AgySpawner
// looks up (`backendSessionKey(sessionId, agentUuid)`, ~/.chorus/agy-sessions.json), and
// the next daemon wake resumes it with `agy --conversation <id>`.
//
// Store (verified on agy 1.5.25, Linux):
//   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/
//     transcript_full.jsonl (+ transcript.jsonl) — one JSON line per step
//     (schema: cli/agy-transcript.mjs). A ROOT conversation's first line is a
//     `source:"USER_EXPLICIT", type:"USER_INPUT"` step; a sub-agent's (invoke_subagent)
//     first line is a `SYSTEM_SDK` system message — sub-agents are never candidates.
//   The log carries NO cwd, so discovery cannot scope by directory: it relies on the
//   created-after-launch cut-off plus the self-id ambiguity rule (two new root
//   conversations → wait / release not continuable) and skips ids already claimed in the
//   map (daemon wakes record theirs as soon as `init` arrives).
// Flags (agy --help): `--conversation/-r/--resume <id>` and `--continue/-c` reuse an
// EXISTING conversation (registered, not continuable); `--remote-agent` runs remotely
// (nothing local to resume); `-h/--help`, `--version` and the subcommands are not
// conversations. `-p/--print` runs persist a conversation like interactive ones.
// Transcript mode is "on_exit" (the log is read once after the child exits).

import { readdirSync, readFileSync } from "node:fs";
import { agyBrainDir, agyTranscriptPaths, parseAgyTranscriptJsonl, readAgyTranscriptRaw } from "../agy-transcript.mjs";
import { agySessionMap } from "../agy-session-map.mjs";
import { extractTranscriptText } from "../upload-hooks.mjs";
import { defaultInspection } from "./contract.mjs";
import { optionTokens, scanOptions } from "./argv.mjs";
import { createSelfIdBinding } from "./self-id.mjs";
import { DISCOVERY_SKEW_MS } from "./codex.mjs";

export const AGY_SUBCOMMANDS = Object.freeze(new Set(["acp", "agent", "agents", "changelog", "conversations", "help", "install",
  "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update", "usage"]));
const VALUE_FLAGS = new Set(["--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort", "--input-format", "--json-schema",
  "--log-file", "--mode", "--model", "--output-format", "-p", "--print", "--prompt", "--print-timeout", "--project",
  "-i", "--prompt-interactive", "--settings"]);
const IDENTITY_FLAGS = new Set(["--conversation", "-r", "--resume", "--continue", "-c"]);
const REMOTE_FLAGS = new Set(["--remote-agent"]);
const INFO_FLAGS = new Set(["-h", "--help", "--version", "-version"]);

/**
 * @param {{ args: string[], userArgs?: string[] }} input
 * @returns {import("./contract.mjs").ArgInspection}
 */
export function inspectAgyArgs({ args }) {
  const result = { ...defaultInspection(), inject: false };
  const { flags, positional } = scanOptions(optionTokens(args), VALUE_FLAGS);
  if (positional && AGY_SUBCOMMANDS.has(positional)) return { ...result, sync: false, continuable: false, reason: "subcommand" };
  for (const { name } of flags) {
    if (INFO_FLAGS.has(name)) return { ...result, sync: false, continuable: false, reason: "info_flag" };
    if (IDENTITY_FLAGS.has(name)) {
      result.continuable = false;
      result.reason = result.reason ?? "user_session_flag";
    }
    if (REMOTE_FLAGS.has(name)) {
      result.continuable = false;
      result.reason = result.reason ?? "remote_agent";
    }
  }
  return result;
}

/** First non-blank line of a transcript, parsed, or null. */
function firstStep(raw) {
  if (typeof raw !== "string") return null;
  const line = raw.split("\n").find((l) => l.trim());
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Root agy conversations whose first step was created at/after `launchedAt`. Never throws.
 * @param {{ dir: string, launchedAt: number, readdir?: (d: string) => string[], read?: (p: string) => string }} o
 * @returns {Array<{ id: string, createdAt: number }>}
 */
export function scanAgyConversations(o) {
  const readdir = o.readdir ?? ((d) => readdirSync(d));
  const read = o.read ?? ((p) => readFileSync(p, "utf8"));
  let names;
  try {
    names = readdir(o.dir);
  } catch {
    return [];
  }
  // agy timestamps have one-second resolution: floor the cut-off to the second too.
  const cutoff = Math.floor((o.launchedAt - DISCOVERY_SKEW_MS) / 1000) * 1000;
  const out = [];
  for (const id of names) {
    if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) continue;
    let step = null;
    for (const path of agyTranscriptPaths(id, { dir: o.dir })) {
      try {
        step = firstStep(read(path));
      } catch {
        continue;
      }
      if (step) break;
    }
    if (!step || step.source !== "USER_EXPLICIT" || step.type !== "USER_INPUT") continue; // no turn yet / sub-agent
    const createdAt = Date.parse(step.created_at ?? "");
    if (!(createdAt >= cutoff)) continue;
    out.push({ id, createdAt });
  }
  return out;
}

/**
 * @param {{ sessionMap?: { entries: Function, set: Function, remove: Function }, mapDeps?: object,
 *   readdir?: (d: string) => string[], read?: (p: string) => string }} [deps]
 * @returns {import("./contract.mjs").SessionSyncAdapter}
 */
export function createAgyAdapter(deps = {}) {
  const sessionMap = deps.sessionMap ?? agySessionMap;
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  const runs = new WeakMap();
  const dirFor = (ctx) => agyBrainDir(ctx.env, ctx.platform);

  const bindingFor = (ctx) => {
    let binding = runs.get(ctx);
    if (!binding) {
      const mapDeps = { logger: ctx.logger, ...(deps.mapDeps ?? {}) };
      binding = createSelfIdBinding({
        label: "agy",
        listCandidates: (c) => scanAgyConversations({ dir: dirFor(c), launchedAt: c.launchedAt, readdir: deps.readdir, read }),
        map: {
          entries: () => sessionMap.entries(mapDeps),
          set: (k, v) => sessionMap.set(k, v, mapDeps),
          remove: (k, v) => sessionMap.remove(k, v, mapDeps),
        },
      });
      runs.set(ctx, binding);
    }
    return binding;
  };

  return {
    id: "agy",
    inspectArgs: inspectAgyArgs,

    prepareArgs(args, ctx) {
      const canBind = ctx.inspection?.continuable !== false && bindingFor(ctx).keyFor(ctx) !== null;
      return { args, backendSessionId: null, continuable: canBind };
    },

    async discoverSessionId(ctx) {
      if (ctx.inspection?.continuable === false) return null;
      return bindingFor(ctx).discover(ctx);
    },

    transcriptSource(ctx) {
      const id = bindingFor(ctx).candidate()?.id;
      if (!id) return null;
      let done = false;
      return {
        mode: "on_exit",
        async next() {
          if (done) return [];
          done = true;
          const raw = readAgyTranscriptRaw(id, { dir: dirFor(ctx), read });
          if (raw == null) {
            ctx.logger.warn("[sync] agy: conversation transcript not found at exit");
            return [];
          }
          const out = [];
          for (const entry of parseAgyTranscriptJsonl(raw, { includeUser: true, logger: ctx.logger })) {
            const msg = extractTranscriptText(entry);
            if (msg) out.push(msg);
          }
          return out;
        },
      };
    },

    async finalize(ctx) {
      if (ctx.inspection?.continuable === false) return { continuable: false, reason: ctx.inspection.reason ?? "user_session_flag" };
      return bindingFor(ctx).finalize(ctx);
    },
  };
}

export const agyAdapter = createAgyAdapter();
