// cli/cli-session-sync/agy.mjs
// Google Antigravity CLI (`agy`) session-sync adapter (cli-agent-session-sync D3,
// openspec add-agy-plugin-daemon-backend). agy GENERATES its conversation id, so
// nothing is injected into argv. Instead the run is bound to THIS launch through a
// per-launch file (the "launch-file contract"):
//   1. prepareArgs creates `~/.chorus/run/agy-launch-<random>.ids` (dir 0700, file 0600,
//      empty) and sets CHORUS_AGY_LAUNCH_FILE in the CHILD env (ctx.env IS the object
//      the launcher spawns the child with).
//   2. The agy Chorus plugin's SessionStart hook (public/agy-plugin/scripts/
//      on-session-start.sh) appends the ROOT conversationId to that file — only when the
//      file already exists, never for subagents, even when Chorus is unreachable.
//   3. discover / transcriptSource / finalize read ONLY that file: every listed id that
//      is an existing root conversation in the brain dir and is not claimed in the
//      session map under another key (daemon wakes) is owned (`/new` in the TUI can add
//      several roots in one launch). Ownership is resolved BEFORE any transcript read:
//      at exit every owned conversation is uploaded in launch-file order (de-duplicated)
//      and the LAST one is bound in the session map (the one to continue).
//      No file / no valid id → nothing is uploaded and the run is released
//      `continuable:false, reason:"ownership_unconfirmed"` (the plugin is missing).
//      Each recheck is authoritative — a binding an earlier poll made is withdrawn (map
//      entry conditionally removed) when the exit-time check no longer confirms it.
//   4. finalize returns the FINAL owned id as `backendSessionId` (null when ownership
//      failed); the core sends it in the release body so the server's informational id
//      (copy-resume in the UI) follows `/new` instead of keeping the first poll's id.
//   The brain dir is never scanned by time window: a concurrent agy in another terminal
//   writes the same kind of root conversation and must never be uploaded as ours.
//   The map entry is written under the key AgySpawner looks up
//   (`backendSessionKey(sessionId, agentUuid)`, ~/.chorus/agy-sessions.json), so the next
//   daemon wake resumes it with `agy --conversation <id>`. finalize deletes the file.
//
// Store (verified on agy 1.5.25, Linux):
//   ~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/
//     transcript_full.jsonl (+ transcript.jsonl) — one JSON line per step
//     (schema: cli/agy-transcript.mjs). A ROOT conversation's first line is a
//     `source:"USER_EXPLICIT", type:"USER_INPUT"` step; a sub-agent's (invoke_subagent)
//     first line is a `SYSTEM_SDK` system message — sub-agents are never bound.
// Flags (agy --help): `--conversation/-r/--resume <id>` and `--continue/-c` reuse an
// EXISTING conversation (registered, not continuable); `--remote-agent` runs remotely
// (nothing local to resume); `-h/--help`, `--version` and the subcommands are not
// conversations. `-p/--print` runs persist a conversation like interactive ones.
// Transcript mode is "on_exit" (the log is read once after the child exits).

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { backendSessionKey } from "../backend-session-identity.mjs";
import { agyBrainDir, agyTranscriptPaths, parseAgyTranscriptJsonl, readAgyTranscriptRaw } from "../agy-transcript.mjs";
import { agySessionMap } from "../agy-session-map.mjs";
import { extractTranscriptText } from "../upload-hooks.mjs";
import { defaultInspection } from "./contract.mjs";
import { optionTokens, scanOptions } from "./argv.mjs";

export const AGY_SUBCOMMANDS = Object.freeze(new Set(["acp", "agent", "agents", "changelog", "conversations", "help", "install",
  "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "update", "usage"]));
const VALUE_FLAGS = new Set(["--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort", "--input-format", "--json-schema",
  "--log-file", "--mode", "--model", "--output-format", "-p", "--print", "--prompt", "--print-timeout", "--project",
  "-i", "--prompt-interactive", "--settings"]);
const IDENTITY_FLAGS = new Set(["--conversation", "-r", "--resume", "--continue", "-c"]);
const REMOTE_FLAGS = new Set(["--remote-agent"]);
const INFO_FLAGS = new Set(["-h", "--help", "--version", "-version"]);
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const AGY_LAUNCH_FILE_ENV = "CHORUS_AGY_LAUNCH_FILE";
const PLUGIN_HINT = "install the agy Chorus plugin (`chorus agents add --agents agy`) so its SessionStart hook can record the conversation";

/** Directory holding the per-launch files (private, 0700). */
export function agyLaunchDir() {
  return join(homedir(), ".chorus", "run");
}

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
 * Is `id` an existing ROOT agy conversation (first step USER_EXPLICIT/USER_INPUT)? Never throws.
 * @param {string} id
 * @param {{ dir: string, read?: (p: string) => string }} o
 */
export function isAgyRootConversation(id, o) {
  if (typeof id !== "string" || !UUID_RE.test(id)) return false;
  const read = o.read ?? ((p) => readFileSync(p, "utf8"));
  for (const path of agyTranscriptPaths(id, { dir: o.dir })) {
    let step = null;
    try {
      step = firstStep(read(path));
    } catch {
      continue;
    }
    if (step) return step.source === "USER_EXPLICIT" && step.type === "USER_INPUT";
  }
  return false;
}

/**
 * Conversation ids listed in a launch file, in order (blank / non-UUID lines dropped). Never throws.
 * @param {string|null|undefined} path
 * @param {(p: string) => string} [read]
 * @returns {string[]|null} null when the file cannot be read
 */
export function readAgyLaunchIds(path, read = (p) => readFileSync(p, "utf8")) {
  if (typeof path !== "string" || !path) return null;
  let raw;
  try {
    raw = read(path);
  } catch {
    return null;
  }
  return String(raw).split(/\r?\n/).map((l) => l.trim()).filter((l) => UUID_RE.test(l));
}

/**
 * @param {{ sessionMap?: { entries: Function, set: Function, remove: Function }, mapDeps?: object,
 *   read?: (p: string) => string, launchDir?: string,
 *   fs?: { mkdir?: Function, chmod?: Function, open?: Function, close?: Function, unlink?: Function } }} [deps]
 * @returns {import("./contract.mjs").SessionSyncAdapter}
 */
export function createAgyAdapter(deps = {}) {
  const sessionMap = deps.sessionMap ?? agySessionMap;
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  const fs = { mkdir: mkdirSync, chmod: chmodSync, open: openSync, close: closeSync, unlink: unlinkSync, ...(deps.fs ?? {}) };
  /** @type {WeakMap<object, { launchFile: string|null, bound: { id: string, key: string }|null, warned: boolean }>} */
  const runs = new WeakMap();
  const dirFor = (ctx) => agyBrainDir(ctx.env, ctx.platform);
  const mapDepsFor = (ctx) => ({ logger: ctx.logger, ...(deps.mapDeps ?? {}) });
  const keyFor = (ctx) =>
    typeof ctx.agentUuid === "string" && ctx.agentUuid && typeof ctx.sessionId === "string" && ctx.sessionId
      ? backendSessionKey(ctx.sessionId, ctx.agentUuid)
      : null;
  const runFor = (ctx) => {
    let run = runs.get(ctx);
    if (!run) {
      run = { launchFile: null, bound: null, warned: false };
      runs.set(ctx, run);
    }
    return run;
  };

  /** Create the private, empty per-launch file; null on failure (logged). */
  function createLaunchFile(ctx) {
    const dir = deps.launchDir ?? agyLaunchDir();
    const path = join(dir, `agy-launch-${randomBytes(12).toString("hex")}.ids`);
    try {
      fs.mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmod(dir, 0o700);
      } catch {
        /* best-effort (e.g. Windows) */
      }
      fs.close(fs.open(path, "wx", 0o600)); // exclusive: never reuse / follow an existing path
      return path;
    } catch (err) {
      ctx.logger.warn(`[sync] agy: could not create the launch file: ${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * Every launch-file id that is an existing root conversation not claimed under another
   * key, in launch-file order, de-duplicated (`/new` adds one per new root conversation).
   */
  function ownedConversations(ctx, key) {
    const run = runFor(ctx);
    const ids = readAgyLaunchIds(run.launchFile, read);
    if (!ids || ids.length === 0) return [];
    let claimed;
    try {
      claimed = new Set(Object.entries(sessionMap.entries(mapDepsFor(ctx)) ?? {}).filter(([k]) => k !== key).map(([, v]) => v));
    } catch {
      claimed = new Set();
    }
    const dir = dirFor(ctx);
    const out = [];
    for (const id of new Set(ids)) {
      if (claimed.has(id)) continue;
      if (isAgyRootConversation(id, { dir, read })) out.push(id);
    }
    return out;
  }

  /**
   * (Re)bind to the LATEST owned conversation (the one to resume); writes the map on
   * change. Returns every owned id in launch-file order (last = bound), or [] when none.
   * Every recheck is AUTHORITATIVE: when it yields no owned id (launch file removed /
   * emptied / invalidated after an earlier poll bound one) the cached binding is never
   * used — it is withdrawn, and this run's provisional map entry is removed iff the map
   * still points at it (conditional remove: a concurrent writer's value is kept).
   */
  function bindAll(ctx) {
    const run = runFor(ctx);
    const key = keyFor(ctx);
    if (!key) return [];
    const ids = ownedConversations(ctx, key);
    if (ids.length === 0) {
      if (run.bound) {
        try {
          sessionMap.remove(run.bound.key, run.bound.id, mapDepsFor(ctx));
        } catch (err) {
          ctx.logger.warn(`[sync] agy: could not withdraw the provisional session-map entry: ${err?.message ?? err}`);
        }
        ctx.logger.warn("[sync] agy: this launch's conversation is no longer confirmed by the launch file; binding withdrawn");
        run.bound = null;
      }
      return [];
    }
    const id = ids[ids.length - 1];
    if (run.bound?.id !== id) {
      run.bound = { id, key };
      sessionMap.set(key, id, mapDepsFor(ctx));
      ctx.logger.info("[sync] agy: bound this launch's conversation to the Chorus session map");
    }
    return ids;
  }
  /** The bound (latest owned) conversation id, or null. */
  const bind = (ctx) => bindAll(ctx).at(-1) ?? null;

  return {
    id: "agy",
    inspectArgs: inspectAgyArgs,

    prepareArgs(args, ctx) {
      if (ctx.inspection?.continuable === false || keyFor(ctx) === null) {
        return { args, backendSessionId: null, continuable: false };
      }
      const launchFile = createLaunchFile(ctx);
      runFor(ctx).launchFile = launchFile;
      if (!launchFile) return { args, backendSessionId: null, continuable: false };
      ctx.env[AGY_LAUNCH_FILE_ENV] = launchFile; // ctx.env is the child's spawn env
      return { args, backendSessionId: null, continuable: true };
    },

    async discoverSessionId(ctx) {
      if (ctx.inspection?.continuable === false) return null;
      return bind(ctx);
    },

    transcriptSource(ctx) {
      if (ctx.inspection?.continuable === false) return null;
      // Re-check at open time: only a conversation THIS launch recorded is ever read.
      if (!bind(ctx)) return null;
      let done = false;
      return {
        mode: "on_exit",
        async next() {
          if (done) return [];
          done = true;
          // Every conversation this launch owns at exit, in launch-file order (`/new`
          // may have added roots); the map already points at the last one.
          const ids = bindAll(ctx);
          const out = [];
          for (const id of ids) {
            const raw = readAgyTranscriptRaw(id, { dir: dirFor(ctx), read });
            if (raw == null) {
              ctx.logger.warn("[sync] agy: conversation transcript not found at exit");
              continue;
            }
            for (const entry of parseAgyTranscriptJsonl(raw, { includeUser: true, logger: ctx.logger })) {
              const msg = extractTranscriptText(entry);
              if (msg) out.push(msg);
            }
          }
          return out;
        },
      };
    },

    async finalize(ctx) {
      const run = runFor(ctx);
      try {
        if (ctx.inspection?.continuable === false) return { continuable: false, reason: ctx.inspection.reason ?? "user_session_flag" };
        const id = keyFor(ctx) ? bind(ctx) : null;
        if (!id) {
          ctx.logger.warn(`[sync] agy: this launch's conversation could not be confirmed; nothing uploaded, not continuable — ${PLUGIN_HINT}`);
          // Final ownership is authoritative: clear any id an earlier poll reported.
          return { continuable: false, reason: "ownership_unconfirmed", backendSessionId: null };
        }
        sessionMap.set(run.bound.key, id, mapDepsFor(ctx)); // idempotent re-assert
        // The LAST owned conversation (after `/new`) replaces whatever the first poll reported.
        return { continuable: true, reason: null, backendSessionId: id };
      } finally {
        if (run.launchFile) {
          try {
            fs.unlink(run.launchFile);
          } catch {
            /* best-effort */
          }
          run.launchFile = null;
        }
      }
    },
  };
}

export const agyAdapter = createAgyAdapter();
