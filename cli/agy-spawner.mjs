// cli/agy-spawner.mjs
// Cross-platform headless Google Antigravity CLI (`agy`) spawner — the `agy`
// counterpart to ClaudeSpawner / CodexSpawner / KiroSpawner, satisfying the SAME
// backend-agnostic Spawner.wake(...) contract so the daemon's wake pipeline (queue,
// waker, directed delivery, headless guard, reporters) stays backend-neutral.
//
// Contract (verified live against agy 1.5.25 — openspec change
// add-agy-plugin-daemon-backend, design "T1 findings", contract deltas 2 + 5):
//   • Headless turn WITHOUT `-p`: `agy --input-format stream-json --output-format
//     stream-json [--conversation <id>] [--dangerously-skip-permissions]`, cwd = the
//     wake cwd. `-p` takes its VALUE as the prompt, so the prompt never goes on argv:
//     exactly ONE line `{"event":"user","message":{"content":<prompt>}}` is written to
//     stdin, then stdin is closed (agy runs one turn per stdin line and exits on EOF).
//   • stdout is NDJSON (`init` → many `step_update` → `result`); `conversation_id` is
//     captured from the first event carrying it and persisted (agy-session-map.mjs).
//   • Resume: `--conversation <id>` (never `-c`/`--continue`, which picks the most
//     recent conversation and would cross-contaminate ideas sharing a cwd). An unknown
//     id fails the run (`status:"ERROR"`, `conversation "<id>" not found`), so a mapped
//     id whose conversation store entry vanished starts fresh instead.
//   • Permissions: yolo → `--dangerously-skip-permissions`. The restricted `chorus`
//     posture passes no skip flag and exports CHORUS_PERMISSION_MODE=chorus: the agy
//     plugin's PreToolUse hook then auto-approves Chorus MCP + read_file + subagent→root send_message and denies the
//     rest; anything still needing approval is auto-denied headless and reported in
//     `result.denied_actions` (surfaced here as a log line, not a wake failure).
//   • MCP: registered globally by the installer (`agy mcp add … chorus`), never by the
//     daemon. The key reaches plugin hooks via CHORUS_API_KEY in the child env only.
//   • Failure: a non-SUCCESS `result.status`, a missing `result`, a non-zero exit, or an
//     auth-required stderr become a structured wake error with source `agy`.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, win32 as pathWin32, posix as pathPosix } from "node:path";
import { backendSessionKey } from "./backend-session-identity.mjs";
import { safeSpawnError } from "./launch-diagnostics.mjs";
import { validateAgentCliConfig, overlayAgentEnv, getAgentEnv, assertConfiguredShimArgs } from "./agent-cli-config.mjs";
import { parseNdjsonChunk } from "./claude-spawner.mjs";
import { awaitChildSettled } from "./child-exit.mjs";
import { createWakeErrorCollector } from "./wake-error.mjs";
import {
  getConversationId as defaultGetConversationId,
  setConversationId as defaultSetConversationId,
  removeConversationId as defaultRemoveConversationId,
} from "./agy-session-map.mjs";
import {
  agyStateDir,
  createAgyStreamTranscript,
  lastAgyModel,
  readAgyTranscriptRaw,
  replayAgyTranscript,
} from "./agy-transcript.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

/** Transcript notice when a mapped conversation could not be resumed. */
export const AGY_CONTINUITY_NOTICE =
  "Previous agy conversation could not be found; continuing in a new agy conversation with Chorus context.";

/**
 * Transcript notice for a turn that produced no reply because headless agy auto-denied
 * tool actions (restricted posture without a matching plugin-hook approval).
 * @param {Array<{ action?: string, display_name?: string }>} denied
 */
export function agyDeniedNotice(denied) {
  const names = [...new Set(denied.map((a) => a.display_name || a.action).filter((v) => typeof v === "string" && v))];
  return `agy auto-denied ${denied.length} tool action(s)${names.length ? ` (${names.join(", ")})` : ""} in the restricted Chorus permission mode; the turn ended without a reply.`;
}

const assistantNotice = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

/** stderr shapes agy prints when no usable sign-in / gateway credential exists. */
const AUTH_REQUIRED = /authenticat(?:e|ion)\s+(?:is\s+)?(?:required|failed)|not\s+(?:signed|logged)\s+in|sign[\s-]?in\s+required|login\s+required|unauthenticated/i;

/**
 * Map the daemon's backend-agnostic permission mode to agy flags. A headless turn can
 * never answer an approval prompt: yolo skips every check; anything else runs without
 * the skip flag (restricted posture — the plugin hook decides, unapproved tools are
 * auto-denied headless).
 * @param {"yolo"|"chorus"|undefined} permissionMode
 * @returns {string[]}
 */
export function permissionFlags(permissionMode) {
  return permissionMode === "yolo" ? ["--dangerously-skip-permissions"] : [];
}

/**
 * Build the argv for a headless agy turn. The prompt is NEVER here — it goes over
 * stdin as one stream-json `user` event.
 * @param {{ permissionMode?: "yolo"|"chorus", conversationId?: string|null }} [o]
 * @returns {string[]}
 */
export function buildAgyArgs({ permissionMode, conversationId } = {}) {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (typeof conversationId === "string" && conversationId) args.push("--conversation", conversationId);
  return [...args, ...permissionFlags(permissionMode)];
}

/** The single stdin line that carries the prompt (JSON-escaped, so always one line). */
export function agyPromptLine(prompt) {
  return `${JSON.stringify({ event: "user", message: { content: String(prompt ?? "") } })}\n`;
}

/**
 * Resolve the real `agy` executable WITHOUT a shell (same approach as resolveKiroPath).
 * On Windows the bin may be an `agy.cmd` shim; we walk PATH for the platform candidates.
 * `CHORUS_AGY_PATH` overrides.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, isFile?: (p: string) => boolean }} [deps]
 * @returns {string | null}
 */
export function resolveAgyPath(deps = {}) {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const isFile =
    deps.isFile ??
    ((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });

  const override = getAgentEnv(env, "CHORUS_AGY_PATH", platform);
  if (override && isFile(override)) return override;

  const isWin = platform === "win32";
  const p = isWin ? pathWin32 : pathPosix;
  const names = isWin ? ["agy.cmd", "agy.exe", "agy"] : ["agy"];
  const pathVar = getAgentEnv(env, "PATH", platform) || env.Path || "";
  for (const dir of pathVar.split(p.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = p.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve the actual command + argv to spawn. A Windows `.cmd`/`.bat` shim runs via
 * `cmd.exe /d /s /c <path> …args`; shell stays false and argv stays an array.
 * @param {string} agyPath @param {string[]} args
 * @param {NodeJS.Platform} [platform] @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, argv: string[] }}
 */
export function resolveSpawnCommand(agyPath, args, platform = process.platform, env = process.env) {
  const lower = agyPath.toLowerCase();
  if (platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    const comspec = getAgentEnv(env, "COMSPEC", platform) || "cmd.exe";
    return { command: comspec, argv: ["/d", "/s", "/c", agyPath, ...args] };
  }
  return { command: agyPath, argv: args };
}

/**
 * Whether agy still has a saved conversation `id` (`<state>/conversations/<id>.db`).
 * When the conversations dir itself is absent (unknown/newer layout) we cannot tell, so
 * we answer true and let agy decide. Never throws.
 * @param {string} id
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, exists?: (p: string) => boolean }} [deps]
 */
export function agyConversationExists(id, deps = {}) {
  const exists = deps.exists ?? existsSync;
  try {
    const dir = join(agyStateDir(deps.env, deps.platform), "conversations");
    if (!exists(dir)) return true;
    return exists(join(dir, `${id}.db`));
  } catch {
    return true;
  }
}

/**
 * @typedef {Object} AgySpawnerOptions
 * @property {string} [agyPath]  Resolved agy path (resolved lazily if omitted).
 * @property {(cmd: string, argv: string[], o: object) => any} [spawnImpl]  Injectable spawn (tests).
 * @property {{info(m:string):void,warn(m:string):void,error(m:string):void}} [logger]
 * @property {"chorus"|"yolo"} [permissionMode]
 * @property {{ url?: string, apiKey?: string, agentUuid?: string, agentName?: string }} [creds]
 * @property {NodeJS.Platform} [platform]
 * @property {(key: string) => string|null} [getConversationIdFn]
 * @property {(key: string, id: string) => void} [setConversationIdFn]
 * @property {(key: string, id: string) => void} [removeConversationIdFn]  Drops a mapping agy reported as not found.
 * @property {(id: string, deps: object) => boolean} [conversationExistsFn]
 * @property {(id: string, deps: object) => string|null} [readTranscriptFn]  Raw on-disk transcript reader.
 * @property {() => number} [now]
 */

export class AgySpawner {
  /** @param {AgySpawnerOptions} [opts] */
  constructor(opts = {}) {
    /** Backend source for generic reporting of exceptions before child launch. */
    this.wakeErrorSource = "agy";
    this.sessionDecision = { probeIsAuthoritative: false };
    this.agyPath = opts.agyPath ?? null;
    this.spawnImpl = opts.spawnImpl ?? spawn;
    this.logger = opts.logger ?? NOOP_LOGGER;
    // The daemon always passes its resolved posture (default yolo, see
    // daemon-permission-mode.mjs); a bare construction stays restricted.
    this.permissionMode = opts.permissionMode ?? "chorus";
    this.creds = opts.creds ?? null;
    this.platform = opts.platform ?? process.platform;
    this.cliConfig = validateAgentCliConfig(opts.cliConfig, "agy", opts.label);
    this.env = overlayAgentEnv(opts.env ?? process.env, this.cliConfig.env, this.platform);
    this.getConversationIdFn = opts.getConversationIdFn ?? ((key) => defaultGetConversationId(key, { logger: this.logger }));
    this.setConversationIdFn = opts.setConversationIdFn ?? ((key, id) => defaultSetConversationId(key, id, { logger: this.logger }));
    this.removeConversationIdFn = opts.removeConversationIdFn ?? ((key, id) => defaultRemoveConversationId(key, id, { logger: this.logger }));
    this.conversationExistsFn = opts.conversationExistsFn ?? agyConversationExists;
    this.readTranscriptFn = opts.readTranscriptFn === undefined ? readAgyTranscriptRaw : opts.readTranscriptFn;
    this.resolveAgyPathFn = opts.resolveAgyPathFn ?? resolveAgyPath;
    this.now = opts.now ?? Date.now;
  }

  /**
   * @param {{ prompt: string, sessionId: string|null, isNew?: boolean, cwd?: string,
   *           onMessage?: (obj: any) => void,
   *           onChild?: (child: import("node:child_process").ChildProcess) => void }} params
   * @returns {Promise<{ sessionId: string, backendSessionId: string|null, exitCode: number|null, isNew: boolean, wakeError?: object }>}
   */
  async wake(params) {
    const diagnostics = createWakeErrorCollector({ source: this.wakeErrorSource, env: this.env, creds: this.creds });
    const startupResult = { sessionId: typeof params.sessionId === "string" ? params.sessionId : "", backendSessionId: null, exitCode: null, isNew: true };
    try {
      return await this.#wake(params, diagnostics, startupResult);
    } catch (error) {
      diagnostics.fail(error, "startup");
      return { ...startupResult, wakeError: diagnostics.build() };
    }
  }

  async #wake({ prompt, sessionId, cwd, onMessage, onChild }, diagnostics, startupResult) {
    const anchor = typeof sessionId === "string" ? sessionId : "";
    const sessionKey = backendSessionKey(anchor, this.creds?.agentUuid);
    const runCwd = cwd ?? process.cwd();
    const pathDeps = { env: this.env, platform: this.platform };
    const emit = (obj) => {
      if (!onMessage) return;
      try {
        onMessage(obj);
      } catch (err) {
        this.logger.warn(`[Chorus] agy onMessage callback threw (ignored): ${err}`);
      }
    };

    let knownId = null;
    let continuityLost = false;
    try {
      const mapped = sessionKey ? this.getConversationIdFn(sessionKey) : null;
      if (typeof mapped === "string" && mapped) {
        if (this.conversationExistsFn(mapped, pathDeps) === false) {
          continuityLost = true;
          this.logger.warn(`[Chorus] agy conversation ${JSON.stringify(mapped)} mapped for this session no longer exists; starting a new conversation.`);
        } else knownId = mapped;
      } else if (sessionKey !== anchor) {
        const legacy = this.getConversationIdFn(anchor);
        if (legacy) {
          this.logger.warn(`[Chorus] agy legacy (agent-unscoped) conversation mapping has unknown ownership; starting a new isolated conversation. Legacy entry preserved; native manual resume handle: ${JSON.stringify(legacy)} (agy --conversation).`);
        }
      }
    } catch (err) {
      knownId = null;
      this.logger.warn(`[Chorus] agy conversation mapping could not be read (${err}); starting a new conversation.`);
    }
    const isNew = !knownId;
    startupResult.isNew = isNew;

    const agyPath = this.agyPath ?? this.resolveAgyPathFn(pathDeps);
    if (!agyPath) {
      this.logger.error("[Chorus] cannot locate the `agy` executable on PATH (set CHORUS_AGY_PATH to override); skipping wake");
      return { sessionId: anchor, backendSessionId: null, exitCode: null, isNew,
        wakeError: diagnostics.build({ kind: "startup", message: "Cannot locate agy executable; check installation, PATH or CHORUS_AGY_PATH" }) };
    }

    assertConfiguredShimArgs(agyPath, this.cliConfig.args, this.platform);
    const args = [...buildAgyArgs({ permissionMode: this.permissionMode, conversationId: knownId }), ...this.cliConfig.args];
    const { command, argv } = resolveSpawnCommand(agyPath, args, this.platform, this.env);

    // Credentials go to the child env only (plugin hooks + `chorus` CLI), never argv.
    const childEnv = {
      ...this.env,
      CHORUS_DAEMON_HEADLESS: "1",
      CHORUS_PERMISSION_MODE: this.permissionMode === "yolo" ? "yolo" : "chorus",
    };
    if (this.creds) {
      if (this.creds.url) childEnv.CHORUS_URL = this.creds.url;
      if (this.creds.apiKey) childEnv.CHORUS_API_KEY = this.creds.apiKey;
      if (this.creds.agentUuid || this.creds.agentName)
        childEnv.CHORUS_AGENT_PROFILE = this.creds.agentUuid || this.creds.agentName;
    }

    const wakeStartedAt = this.now();
    const stream = createAgyStreamTranscript({ onMessage, logger: this.logger });
    let recordedId = null;
    const recordId = () => {
      const id = stream.state.conversationId;
      if (!id || recordedId === id) return;
      recordedId = id;
      if (knownId && id !== knownId) {
        this.logger.warn(`[Chorus] agy resumed under a different conversation id than requested; recording ${JSON.stringify(id)}.`);
      }
      if (!sessionKey || id === knownId) return;
      try {
        this.setConversationIdFn(sessionKey, id);
      } catch (err) {
        this.logger.warn(`[Chorus] agy conversation mapping could not be saved (${err}); future wakes may start fresh.`);
      }
    };

    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(command, argv, {
          cwd: runCwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: childEnv,
          shell: false,
          // POSIX process group so the interrupt path can group-kill agy's tool shells.
          detached: this.platform !== "win32",
          windowsHide: true,
        });
      } catch (error) {
        this.logger.error(`[Chorus] failed to spawn agy: ${safeSpawnError(error)}`);
        resolve({ sessionId: anchor, backendSessionId: null, exitCode: null, isNew,
          wakeError: diagnostics.build({ kind: "startup", message: `Cannot spawn agy: ${safeSpawnError(error)}` }) });
        return;
      }

      diagnostics.observeChild(child);
      if (onChild) {
        try {
          onChild(child);
        } catch (err) {
          this.logger.warn(`[Chorus] onChild handler threw: ${err}`);
        }
      }
      if (continuityLost) emit(assistantNotice(AGY_CONTINUITY_NOTICE));

      let buffer = "";
      const accept = (obj) => {
        stream.accept(obj);
        recordId();
      };
      const warnParse = () => this.logger.warn("[Chorus] agy stream-json: skipped a malformed line");
      child.stdout?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk) => {
        buffer = parseNdjsonChunk(buffer, String(chunk), accept, warnParse);
      });

      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk) => {
        diagnostics.appendStderr(chunk);
        const text = String(chunk).trim();
        if (text) this.logger.warn(`[Chorus] agy stderr: ${text}`);
      });

      let errored = false;
      child.on("error", (error) => {
        errored = true;
        this.logger.error(`[Chorus] agy process error: ${safeSpawnError(error)}`);
        resolve({ sessionId: anchor, backendSessionId: stream.state.conversationId ?? knownId, exitCode: null, isNew,
          wakeError: diagnostics.build({ kind: "startup", message: `agy process error: ${safeSpawnError(error)}` }) });
      });

      awaitChildSettled(child, { logger: this.logger, label: "agy" }).then((rawCode) => {
        if (errored) return;
        // A trailing line without its newline is still a complete event.
        if (buffer.trim()) buffer = parseNdjsonChunk(buffer, "\n", accept, warnParse);
        const conversationId = stream.state.conversationId ?? null;
        const result = stream.state.result;

        // Fallback transcript + model lookup from the on-disk conversation log.
        let raw = null;
        if (conversationId && this.readTranscriptFn) {
          try {
            raw = this.readTranscriptFn(conversationId, pathDeps);
          } catch (err) {
            this.logger.warn(`[Chorus] agy transcript read failed (ignored): ${err}`);
          }
        }
        let replayed = 0;
        if (stream.state.emittedText === 0 && conversationId) {
          replayed = replayAgyTranscript({ conversationId, sinceMs: wakeStartedAt, onMessage: emit, raw, logger: this.logger });
        }
        const denied = stream.state.deniedActions;
        if (denied.length) {
          const names = denied.map((a) => [a.action, a.display_name].filter((v) => typeof v === "string" && v).join(":")).join(", ");
          this.logger.warn(`[Chorus] agy auto-denied ${denied.length} tool action(s) in ${this.permissionMode === "yolo" ? "yolo" : "restricted chorus"} posture: ${names}`);
          // A turn that ended on a denial has no reply text; say why instead of nothing.
          if (stream.state.emittedText === 0 && replayed === 0) emit(assistantNotice(agyDeniedNotice(denied)));
        }

        let model = null;
        try {
          model = lastAgyModel(raw, { sinceMs: wakeStartedAt });
        } catch {
          model = null;
        }
        stream.finish({ model });

        let code = rawCode === 0 && diagnostics.hasFailure ? 1 : rawCode;
        const stderrTail = diagnostics.stderrTail;
        if (result && result.status !== "SUCCESS") {
          const status = typeof result.status === "string" && result.status ? result.status : "unknown";
          const reason = typeof result.error === "string" && result.error.trim() ? result.error.trim()
            : `agy turn ended with status ${status}${typeof result.finished_reason === "string" ? ` (${result.finished_reason})` : ""}`;
          diagnostics.fail(reason, AUTH_REQUIRED.test(reason) ? "startup" : "execution");
          if (code === 0) code = 1;
          // A mapped conversation agy cannot find would fail every later wake too.
          if (knownId && sessionKey && /conversation\b[\s\S]*\bnot found/i.test(reason)) {
            try {
              this.removeConversationIdFn(sessionKey, knownId);
              this.logger.warn("[Chorus] agy could not find the mapped conversation; dropped the mapping so the next wake starts fresh.");
            } catch (err) {
              this.logger.warn(`[Chorus] agy conversation mapping could not be removed (${err}).`);
            }
          }
        } else if (!result && code === 0) {
          diagnostics.fail("agy stream ended without a result event", "protocol");
          code = 1;
        } else if (!result && AUTH_REQUIRED.test(stderrTail)) {
          diagnostics.fail("agy authentication required; sign in with `agy` interactively or configure its gateway", "startup");
        }
        if (code !== 0) this.logger.warn(`[Chorus] agy exited with code ${code}`);

        const out = { sessionId: anchor, backendSessionId: conversationId ?? knownId, exitCode: code, isNew };
        if (code !== 0) out.wakeError = diagnostics.build({ exitCode: rawCode });
        resolve(out);
      });

      // Guard an ASYNC stdin error (EPIPE) so it never becomes an uncaughtException.
      child.stdin?.on?.("error", (err) => {
        this.logger.warn(`[Chorus] agy stdin error (ignored): ${err}`);
        diagnostics.failFallback("agy prompt delivery failed: stdin closed", "protocol");
      });

      // One stream-json user event, then EOF so agy runs exactly this turn and exits.
      try {
        if (typeof child.stdin?.write !== "function") throw new Error("agy prompt stdin is unavailable");
        child.stdin.write(agyPromptLine(prompt));
        child.stdin.end();
      } catch (err) {
        this.logger.warn(`[Chorus] failed writing prompt to agy stdin: ${err}`);
        diagnostics.failFallback("agy prompt could not be delivered over stdin", "protocol");
        try { child.stdin?.end?.(); } catch {}
      }
    });
  }
}
