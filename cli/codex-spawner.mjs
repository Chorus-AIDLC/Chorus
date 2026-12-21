// One isolated Codex App Server stdio connection per daemon wake. The same
// implementation serves every Codex-family backend (Codex, TRAE CLI) through a
// frozen profile from codex-family.mjs; the default profile is Codex.
import { spawn } from "node:child_process";
import { safeSpawnError } from "./launch-diagnostics.mjs";
import { validateAgentCliConfig, codexAppServerArgs, overlayAgentEnv, getAgentEnv, assertConfiguredShimArgs } from "./agent-cli-config.mjs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_FAMILY, CHORUS_MCP_APPROVAL_CONFIG, resolveFamilyPath } from "./codex-family.mjs";
import { CodexAppServerClient, CodexAppServerError, isHistoryUnavailableError, isThreadWriterConflictError } from "./codex-app-server-client.mjs";
import { CodexAppServerEvents } from "./codex-app-server-events.mjs";
import { applySwarmEnv } from "./claude-spawner.mjs";
import { createCodexRateLimitTracker } from "./plan-limit-adapters.mjs";
import { registerProcessStopHook } from "./process-stop-hooks.mjs";
import { killProcessTree } from "./process-killer.mjs";
import { awaitChildSettled } from "./child-exit.mjs";
import { createWakeErrorCollector } from "./wake-error.mjs";
import { familySessionMap } from "./codex-session-map.mjs";
import { backendSessionKey } from "./backend-session-identity.mjs";
import {
  getCodexUsageSnapshot as defaultGetUsageSnapshot,
  setCodexUsageSnapshot as defaultSetUsageSnapshot,
} from "./codex-usage-map.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };
const CLIENT_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * Check whether the user's Codex-family config declares the Chorus MCP server
 * (Codex: $CODEX_HOME|~/.codex/config.toml; TRAE: $TRAE_HOME|~/.trae/traecli.toml).
 * A missing or unreadable config must never block a wake. In yolo posture the
 * result is diagnostic only; in chorus posture it also gates the per-thread
 * Chorus MCP pre-approval (D8), because overriding a key under an undeclared
 * `[mcp_servers.chorus]` makes thread/start fail with "invalid transport".
 * @param {{ env?: NodeJS.ProcessEnv, readFile?: typeof readFileSync, home?: string,
 *           profile?: typeof CODEX_FAMILY.codex }} [deps]
 * @returns {boolean}
 */
export function hasChorusMcpServer(deps = {}) {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? readFileSync;
  const platform = deps.platform ?? process.platform;
  const profile = deps.profile ?? CODEX_FAMILY.codex;
  const home = deps.home ?? getAgentEnv(env, "HOME", platform) ?? getAgentEnv(env, "USERPROFILE", platform) ?? homedir();
  const configPath = join(getAgentEnv(env, profile.homeEnv, platform) || join(home, profile.homeDir), profile.configFile);
  try {
    const config = readFile(configPath, "utf8");
    return /^\s*\[mcp_servers\.chorus\]\s*(?:#.*)?$/m.test(config);
  } catch {
    return false;
  }
}

/**
 * @typedef {Object} Spawner
 * @property {(params: {
 *   prompt: string, sessionId: string|null, isNew: boolean,
 *   mcpConfigPath?: string, cwd?: string,
 *   onMessage?: (obj: any) => void,
 *   onChild?: (child: import("node:child_process").ChildProcess) => void
 * }) => Promise<{ sessionId: string, exitCode: number|null, isNew: boolean }>} wake
 *   The backend-agnostic wake contract. ClaudeSpawner and CodexSpawner both
 *   implement it; the daemon injects one based on the resolved agent type.
 */

/**
 * App Server transport is daemon-owned; policy is applied by RPC. Identical argv
 * shape for every Codex-family CLI (`traecli app-server --listen stdio://` was
 * verified on 0.209.1); only `-c`/model translation is permitted.
 */
export function buildFamilyArgs(profile, { args = [] } = {}) {
  return ["app-server", "--listen", "stdio://", ...codexAppServerArgs(args, "agent", profile.agentType)];
}

/** Codex-profile wrapper kept for existing imports. */
export function buildCodexArgs({ args = [] } = {}) {
  return buildFamilyArgs(CODEX_FAMILY.codex, { args });
}

/**
 * Resolve the real `codex` executable WITHOUT a shell — same approach as
 * resolveClaudePath. On Windows the bin may be `codex.cmd` (npm shim), which
 * `spawn` can't exec directly without shell:true; we walk PATH for the platform
 * candidates. `CHORUS_CODEX_PATH` overrides. Codex-profile wrapper over
 * resolveFamilyPath (codex-family.mjs), kept for existing imports.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, isFile?: (p: string) => boolean }} [deps]
 * @returns {string | null}
 */
export function resolveCodexPath(deps = {}) {
  return resolveFamilyPath(CODEX_FAMILY.codex, deps);
}

/**
 * Resolve the actual command + argv to spawn. On Windows a `.cmd`/`.bat` shim is
 * not a PE executable, so it must run via `cmd.exe /d /s /c <path> ...args`; we
 * keep shell:false and pass argv as an array (no shell word-splitting/injection).
 * @param {string} codexPath @param {string[]} args
 * @param {NodeJS.Platform} [platform] @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, argv: string[] }}
 */
export function resolveSpawnCommand(codexPath, args, platform = process.platform, env = process.env) {
  const isWin = platform === "win32";
  const lower = codexPath.toLowerCase();
  if (isWin && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
    const comspec = getAgentEnv(env, "COMSPEC", platform) || "cmd.exe";
    return { command: comspec, argv: ["/d", "/s", "/c", codexPath, ...args] };
  }
  return { command: codexPath, argv: args };
}

/**
 * @typedef {Object} CodexSpawnerOptions
 * @property {string} [codexPath]   Resolved codex path (resolved lazily if omitted).
 * @property {(o: object) => any} [spawnImpl]   Injectable spawn (tests).
 * @property {{info(m:string):void,warn(m:string):void,error(m:string):void}} [logger]
 * @property {typeof CODEX_FAMILY.codex} [profile]  Codex-family backend profile
 *   (codex-family.mjs). Defaults to CODEX_FAMILY.codex; TRAE uses CODEX_FAMILY.trae.
 * @property {"chorus"|"yolo"} [permissionMode]  Maps to a Codex sandbox posture.
 * @property {{ url: string, apiKey: string }} [creds] Daemon creds exported into
 *   the child env for SessionStart hooks and the user-configured MCP bearer token.
 * @property {NodeJS.Platform} [platform]  Injectable for tests; gates POSIX `detached`.
 * @property {(anchor: string) => string|null} [getThreadIdFn]  Injectable session-map read.
 * @property {(anchor: string, threadId: string) => void} [setThreadIdFn]  Injectable session-map write.
 * @property {(anchor: string, threadId: string) => object|null} [getUsageSnapshotFn]
 * @property {(anchor: string, threadId: string, usage: object) => void} [setUsageSnapshotFn]
 * @property {() => boolean} [hasChorusMcpServerFn] Injectable config probe.
 */

export class CodexSpawner {
  /** @param {CodexSpawnerOptions} [opts] */
  constructor(opts = {}) {
    /** Codex-family profile: the only source of backend names/paths/labels. */
    this.profile = opts.profile ?? CODEX_FAMILY.codex;
    /** Backend source for generic reporting of exceptions before child launch. */
    this.wakeErrorSource = this.profile.wakeErrorSource;
    this.sessionDecision = { probeIsAuthoritative: false };
    this.codexPath = opts.codexPath ?? null;
    this.spawnImpl = opts.spawnImpl ?? spawn;
    this.logger = opts.logger ?? NOOP_LOGGER;
    this.permissionMode = opts.permissionMode ?? "chorus";
    this.creds = opts.creds ?? null;
    this.platform = opts.platform ?? process.platform;
    this.cliConfig = validateAgentCliConfig(opts.cliConfig, this.profile.agentType, opts.label);
    this.env = overlayAgentEnv(opts.env ?? process.env, this.cliConfig.env, this.platform);
    const storeLogger = { warn: () => { throw new CodexAppServerError("STORE_IO_ERROR", `${this.profile.displayName} local storage failed`); } };
    // Per-profile stores: a thread id or usage baseline is never shared across backends.
    const sessions = familySessionMap(this.profile);
    const fileName = this.profile.usageMapFile;
    this.getThreadIdFn = opts.getThreadIdFn ?? ((anchor) => sessions.get(anchor, { logger: storeLogger }));
    this.setThreadIdFn = opts.setThreadIdFn ?? ((anchor, id) => sessions.set(anchor, id, { logger: storeLogger }));
    this.getUsageSnapshotFn = opts.getUsageSnapshotFn ?? ((anchor, id) => defaultGetUsageSnapshot(anchor, id, { logger: storeLogger, fileName }));
    this.setUsageSnapshotFn = opts.setUsageSnapshotFn ?? ((anchor, id, usage) => defaultSetUsageSnapshot(anchor, id, usage, { logger: storeLogger, fileName }));
    this.resolveCodexPathFn = opts.resolveCodexPathFn ?? ((deps) => resolveFamilyPath(this.profile, deps));
    this.hasChorusMcpServerFn = opts.hasChorusMcpServerFn ?? ((deps) => hasChorusMcpServer({ ...deps, profile: this.profile }));
    this.mcpConfigChecked = false;
    this.rpcLimits = opts.rpcLimits;
    this.cleanupTimeoutMs = opts.cleanupTimeoutMs ?? 10_000;
    this.stdioGraceMs = opts.stdioGraceMs ?? 2_000;
    this.now = opts.now ?? (() => new Date());
    this.maxBufferedBytes = opts.maxBufferedBytes;
    this.killProcessTreeFn = opts.killProcessTreeFn ?? killProcessTree;
    this.killOptions = opts.killOptions ?? {};
    // Resume retry window for a transient thread writer conflict (see
    // isThreadWriterConflictError): Codex's managed App Server keeps a just-exited TUI's
    // thread locked for ~60 s, so wait it out instead of failing the queued turn.
    this.writerConflictRetryMs = opts.writerConflictRetryMs ?? 120_000;
    this.writerConflictIntervalMs = opts.writerConflictIntervalMs ?? 2_000;
  }

  /** One real stdio child and one authoritative turn per wake. */
  async wake({ prompt, sessionId, cwd = process.cwd(), onMessage, onChild, swarm = null }) {
    const diagnostics = createWakeErrorCollector({ source: this.wakeErrorSource, env: this.env, creds: this.creds });
    const name = this.profile.displayName;
    const appServer = `${name} App Server`;
    const anchor = typeof sessionId === "string" ? sessionId : "";
    const sessionKey = backendSessionKey(anchor, this.creds?.agentUuid);
    let threadId = null;
    let isNew = true;
    let child, client, adapter, unsubscribe, unregister, onProcessError;
    let cancelled = false;
    let stopWork;
    let stopDeadline;
    let rawSettled;
    let rawDone = false;
    let rawCode = null;
    let wakeFault = null;
    let processFault = null;
    let unobserve;
    let cancelPause = null;
    const fault = (code) => new CodexAppServerError(code, `${appServer}: ${code}`);
    // Diagnostic text is fixed, never provider errors, callbacks, paths or values.
    const log = (level, text) => { try { this.logger[level]?.(text); } catch {} };
    const result = (exitCode, failure = false) => ({
      sessionId: anchor, backendSessionId: threadId, exitCode, isNew,
      ...(failure ? { wakeError: diagnostics.build({ exitCode: rawCode }) } : {}),
    });
    const ensureRunning = () => {
      if (cancelled) throw fault("CANCELLED");
      if (client?.closed) throw client.error;
    };
    try {
      try {
        threadId = sessionKey ? this.getThreadIdFn(sessionKey) : null;
        if (!threadId && sessionKey !== anchor) {
          const legacyThreadId = this.getThreadIdFn(anchor);
          if (legacyThreadId) {
            log("warn", `[Chorus] ${name} legacy session mapping has unknown ownership; starting a new isolated session without copying old context. Legacy entry preserved; native manual resume handle: ${JSON.stringify(legacyThreadId)}.`);
          }
        }
      }
      catch {
        threadId = null;
        log("warn", `[Chorus] ${name} session mapping could not be read; starting a fresh thread with Chorus context.`);
      }
      isNew = !threadId;
      const previousThreadId = threadId;
      const previousUsage = threadId ? this.getUsageSnapshotFn(sessionKey, threadId) : null;
      let activeSetup = null;
      let threadModel = null;
      // Created before setup: limit updates can arrive before the event adapter exists.
      const rateLimits = createCodexRateLimitTracker({ now: this.now });
      const captureThread = (id) => {
        activeSetup.observedId = id;
        isNew = activeSetup.method === "thread/start";
        // Latch before best-effort IO so duplicate notifications/responses never
        // retry a failed write or lose the in-memory identity on interruption.
        if (threadId === id) return;
        threadId = id;
        if (sessionKey) {
          try { this.setThreadIdFn(sessionKey, id); }
          catch {
            log("warn", `[Chorus] ${name} session mapping could not be saved; continuing this thread, but future wake continuity may be reduced.`);
          }
        }
      };
      const establishThread = async (method, params) => {
        activeSetup = { method, expectedId: params.threadId, observedId: null };
        try {
          const established = await client.request(method, params);
          const id = established?.thread?.id;
          if (typeof id !== "string" || !id.trim()) throw fault("INVALID_THREAD_ID");
          if (activeSetup.expectedId && id !== activeSetup.expectedId) throw fault("MISMATCHED_THREAD_ID");
          if (activeSetup.observedId && activeSetup.observedId !== id) throw fault("MISMATCHED_THREAD_ID");
          // Keep a response already received even if cancellation won this await.
          captureThread(id);
          if (typeof established?.model === "string" && established.model.trim()) threadModel = established.model;
        } finally { activeSetup = null; }
      };
      const codexPath = this.codexPath ?? this.resolveCodexPathFn({ env: this.env, platform: this.platform });
      if (!codexPath) throw fault("EXECUTABLE_MISSING");
      // add-swarm-run-single-agent: a readonly swarm worker is forced to the read-only
      // sandbox even when the daemon runs in yolo mode.
      const fullAccess = this.permissionMode === "yolo" && !swarm?.forceReadOnly;
      // Yolo probes once (diagnostic only). Chorus posture re-probes every wake,
      // because the result decides whether the Chorus MCP server is pre-approved.
      let chorusMcpConfigured = false;
      if (!fullAccess || !this.mcpConfigChecked || swarm) {
        chorusMcpConfigured = this.hasChorusMcpServerFn({ env: this.env, platform: this.platform }) === true;
        if (!this.mcpConfigChecked) {
          this.mcpConfigChecked = true;
          if (!chorusMcpConfigured)
            log("warn", `[Chorus] ${name} config has no [mcp_servers.chorus] entry; wake will continue without Chorus MCP tools`);
        }
      }
      try { assertConfiguredShimArgs(codexPath, this.cliConfig.args, this.platform); }
      catch {
        log("error", `[Chorus] ${name} Windows shim cannot safely carry configured arguments; configure a native executable.`);
        throw fault("UNSAFE_WINDOWS_SHIM_ARGS");
      }
      let args;
      try { args = buildFamilyArgs(this.profile, { args: this.cliConfig.args }); }
      catch { throw fault("UNSUPPORTED_DAEMON_ARGS"); }
      const { command, argv } = resolveSpawnCommand(codexPath, args, this.platform, this.env);
      const childEnv = { ...this.env, CHORUS_DAEMON_HEADLESS: "1" };
      if (this.creds) {
        if (this.creds.url) childEnv.CHORUS_URL = this.creds.url;
        if (this.creds.apiKey) childEnv.CHORUS_API_KEY = this.creds.apiKey;
        if (this.creds.agentUuid || this.creds.agentName)
          childEnv.CHORUS_AGENT_PROFILE = this.creds.agentUuid || this.creds.agentName;
      }
      // A swarm worker gets only its chw_ attempt credential (and no agent profile).
      if (swarm) applySwarmEnv(childEnv, swarm);
      try {
        child = this.spawnImpl(command, argv, {
          cwd, stdio: ["pipe", "pipe", "pipe"], env: childEnv,
          shell: false, detached: this.platform !== "win32", windowsHide: true,
        });
      } catch (error) {
        log("error", `[Chorus] ${name} startup: ${safeSpawnError(error)}`);
        diagnostics.fail(`Cannot spawn ${this.profile.binaries.posix[0]}: ${safeSpawnError(error)}`, "startup");
        throw fault("SPAWN_FAILED");
      }
      unobserve = diagnostics.observeChild(child);
      child.stderr?.on("data", (chunk) => diagnostics.appendStderr(chunk));
      onProcessError = (error) => {
        processFault = safeSpawnError(error);
        log("error", `[Chorus] ${name} process: ${processFault}`);
      };
      child.on("error", onProcessError);
      rawSettled = awaitChildSettled(child, { logger: this.logger, label: this.profile.agentType, stdioGraceMs: this.stdioGraceMs })
        .then((code) => { rawDone = true; rawCode = code; return code; });
      client = new CodexAppServerClient(child, {
        limits: this.rpcLimits,
        displayName: name,
        // CLOSED is emitted only by our explicit close(), including normal
        // completion. Keep real transport faults visible at warning severity.
        onDiagnostic: (text) => log(text === `${appServer}: CLOSED` ? "info" : "warn", `[Chorus] ${text}`),
      });
      // Subscribe before setup, but don't feed setup/history snapshots to T3.
      unsubscribe = client.subscribe((message) => {
        if (activeSetup && !cancelled && message.method === "thread/started" && !Object.hasOwn(message, "id")) {
          const id = message.params?.thread?.id;
          // This process has only one setup request at a time. A fresh start's
          // first ID is authoritative; resume must match its requested ID, and
          // fallback must not accept a late notification for the old thread.
          if (typeof id === "string" && id.trim()
            && (!activeSetup.expectedId || id === activeSetup.expectedId)
            && (activeSetup.method !== "thread/start" || id !== previousThreadId)
            && (!activeSetup.observedId || id === activeSetup.observedId)) captureThread(id);
        }
        rateLimits.accept(message);
        if (swarm?.onProtocolMessage) {
          try { swarm.onProtocolMessage(message); } catch { log("warn", `[Chorus] ${name} swarm probe callback failed`); }
        }
        adapter?.accept(message);
      });
      unregister = registerProcessStopHook(child, ({ deadline, protocolDeadline = deadline, reason, beforeClose }) => {
        stopDeadline = Math.min(stopDeadline ?? Infinity, deadline);
        if (reason !== "cleanup") { cancelled = true; cancelPause?.(); }
        if (reason === "cleanup") {
          return (async () => { try { await beforeClose?.(); } finally { client.close(); } })();
        }
        if (stopWork) return stopWork;
        stopWork = (async () => {
          try {
            const turnId = adapter?.turnId ?? adapter?.observedTurnId;
            if (turnId && !adapter.outcome && !client.closed) {
              await client.request("turn/interrupt", { threadId, turnId }, {
                timeoutMs: Math.max(1, protocolDeadline - Date.now()),
              });
              let timer;
              try {
                await Promise.race([
                  adapter.completion, client.failure,
                  new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, protocolDeadline - Date.now())); }),
                ]);
              } finally { clearTimeout(timer); }
            }
          } finally {
            try { await beforeClose?.(); } finally { client.close(); }
          }
        })();
        return stopWork;
      });
      try { onChild?.(child); } catch { log("warn", `[Chorus] ${name} onChild callback failed`); }
      ensureRunning();
      await client.request("initialize", {
        clientInfo: { name: "chorus", version: CLIENT_VERSION }, capabilities: { experimentalApi: false },
      });
      ensureRunning();
      await client.notify("initialized");
      ensureRunning();
      const setup = { cwd, approvalPolicy: "never", sandbox: fullAccess ? "danger-full-access" : "read-only" };
      // Chorus posture: the read-only sandbox gates every MCP tool on approval and
      // approvalPolicy "never" turns that into a refusal. Pre-approve ONLY the
      // user-declared Chorus MCP server, for this thread only (never written to the
      // user's config). Other MCP servers, shell and file approvals stay refused,
      // and the sandbox stays read-only. Yolo posture is unchanged.
      if (!fullAccess && chorusMcpConfigured) setup.config = { ...CHORUS_MCP_APPROVAL_CONFIG };
      // Per-thread overrides (same dotted-key mechanism): the swarm worker's MCP bearer
      // source becomes CHORUS_SWARM_TOKEN, so even a hand-edited literal bearer is unused.
      if (swarm?.config && chorusMcpConfigured) setup.config = { ...setup.config, ...swarm.config };
      let fallback = false;
      if (threadId) {
        // TRAE CLI 0.209.1 rejects excludeTurns without experimentalApi (see profile).
        const resumeParams = this.profile.resumeExcludeTurns
          ? { ...setup, threadId, excludeTurns: true } : { ...setup, threadId };
        const writerDeadline = Date.now() + this.writerConflictRetryMs;
        let waitingLogged = false;
        for (;;) {
          try {
            await establishThread("thread/resume", resumeParams);
            break;
          } catch (error) {
            ensureRunning();
            if (isThreadWriterConflictError(error, threadId) && Date.now() < writerDeadline) {
              if (!waitingLogged) {
                waitingLogged = true;
                log("info", `[Chorus] ${name} thread is still held by another ${name} process (e.g. a just-exited interactive session); retrying resume for up to ${Math.round(this.writerConflictRetryMs / 1000)}s.`);
              }
              await Promise.race([
                new Promise((resolve) => {
                  const timer = setTimeout(resolve, Math.max(1, Math.min(this.writerConflictIntervalMs, writerDeadline - Date.now())));
                  cancelPause = () => { clearTimeout(timer); resolve(); };
                }),
                client.failure.catch(() => {}),
              ]);
              cancelPause = null;
              ensureRunning();
              continue;
            }
            if (!isHistoryUnavailableError(error, threadId)) throw error;
            fallback = true;
            await establishThread("thread/start", setup);
            break;
          }
        }
      } else await establishThread("thread/start", setup);
      ensureRunning();
      adapter = new CodexAppServerEvents({
        threadId, isNew, previousUsage: threadId === previousThreadId ? previousUsage : null,
        maxBufferedBytes: this.maxBufferedBytes,
        model: threadModel, rateLimits,
        onMessage: (message) => {
          try { onMessage?.(message); } catch { log("warn", `[Chorus] ${name} onMessage callback failed`); }
        },
        onUsageSnapshot: (snapshot) => {
          if (sessionKey) this.setUsageSnapshotFn(sessionKey, threadId, snapshot);
        },
      });
      if (fallback) {
        const notice = `Previous ${name} history could not be restored; continuing in a new thread with Chorus context.`;
        // Native IDs are UUIDs. Do not echo arbitrary provider-controlled strings.
        const displayId = (id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
          ? id : "(unavailable)";
        log("warn", `[Chorus] ${notice} Old thread: ${displayId(previousThreadId)}; new thread: ${displayId(threadId)}.`);
        adapter.notice(notice);
      }
      ensureRunning();
      const started = await client.request("turn/start", {
        threadId, cwd, approvalPolicy: "never",
        sandboxPolicy: fullAccess ? { type: "dangerFullAccess" } : { type: "readOnly", networkAccess: false },
        input: [{ type: "text", text: prompt, text_elements: [] }],
      });
      adapter.confirmTurn(started?.turn?.id);
      await Promise.race([
        adapter.completion,
        client.failure.then((error) => {
          if (adapter.outcome && ["CLOSED", "EOF"].includes(error.code)) return;
          throw error;
        }),
        rawSettled.then(() => { if (!adapter.outcome) throw fault("MISSING_TERMINAL"); }),
      ]);
    } catch (error) {
      wakeFault = error;
      const code = error instanceof CodexAppServerError ? error.code : "SETUP_OR_STORE_ERROR";
      log("error", `[Chorus] ${appServer} wake failed (${code}); check ${name} ${this.profile.minVersion}+ installation, login, model/config and local session storage. Unsupported args must use model or permitted -c settings.`);
    } finally {
      if (adapter?.outcome?.status === "failed") {
        diagnostics.fail(adapter.outcome.message || `${name} turn failed`, "execution");
      }
      try { adapter?.finish(); } catch {
        wakeFault ??= fault("USAGE_STORE_ERROR");
        log("error", `[Chorus] ${name} usage persistence failed; check local session storage.`);
      }
      if (child) {
        // Normal close never marks a user interrupt. Concurrent authorized stops
        // still invoke the registered hook and latch cancellation synchronously.
        const deadline = stopDeadline ?? Date.now() + this.cleanupTimeoutMs;
        try {
          const cleanup = await this.killProcessTreeFn(child, {
            ...this.killOptions, platform: this.platform, logger: this.logger,
            sigintTimeoutMs: Math.max(0, deadline - Date.now()), reason: "cleanup",
          });
          if (cleanup?.cleanupFailed) throw fault("CLEANUP_ERROR");
          if (!rawDone && rawSettled) {
            let timer;
            try {
              await Promise.race([rawSettled, new Promise((resolve) => {
                timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
              })]);
            } finally { clearTimeout(timer); }
          }
        } catch {
          wakeFault ??= fault("CLEANUP_ERROR");
          log("error", `[Chorus] ${name} process-tree cleanup failed; check process termination permissions.`);
        }
        client?.close();
        // Release descendant-held pipes after the bounded shared drain/cleanup.
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy?.();
      }
      unsubscribe?.();
      unregister?.();
      unobserve?.();
      if (onProcessError) child?.removeListener("error", onProcessError);
    }
    // CLOSED/EOF is expected only after a confirmed valid terminal. All other
    // protocol faults stay failures even if completion arrived in the same chunk.
    const transportFault = client?.error && !["CLOSED", "EOF"].includes(client.error.code);
    if (cancelled) return result(130);
    if (wakeFault || transportFault || !adapter?.outcome) {
      const error = wakeFault ?? client?.error;
      const code = error instanceof CodexAppServerError ? error.code : "SETUP_OR_STORE_ERROR";
      const kind = !child || processFault ? "startup" : "protocol";
      const hint = code === "EXECUTABLE_MISSING"
        ? `Cannot locate ${this.profile.binaries.posix[0]} executable; check installation and PATH`
        : code === "UNSAFE_WINDOWS_SHIM_ARGS"
          ? `${name} Windows shim cannot safely carry configured arguments; use a native executable`
          : `${appServer}: ${code}; check installation, login, model/config and local session storage`;
      diagnostics.fail(processFault ? `${name} process error: ${processFault}`
        : error?.rpcMessage || hint, kind);
      return result(null, true);
    }
    if (adapter.outcome.status !== "completed") {
      diagnostics.fail(adapter.outcome.message || `${name} turn ${adapter.outcome.status}`, "execution");
      return result(1, true);
    }
    return result(rawDone && rawCode === 0 ? 0 : null, !(rawDone && rawCode === 0));
  }
}
