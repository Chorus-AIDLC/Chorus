// cli/sse-listener.mjs
// Subscribes to the Chorus notification SSE stream and feeds parsed events to a
// callback. Plain ESM port of packages/openclaw-plugin/src/sse-listener.ts —
// uses global fetch (Node 18+) so it adds no dependency.
//
// Endpoint: GET /api/events/notifications, Bearer <cho_ key>. Verified against
// src/app/api/events/notifications/route.ts: getAuthContext accepts the Bearer
// API key; data lines are `data: <json>\n\n`, heartbeats are `: ...` comments.
//
// Self-report: the listener appends ?clientType=claude_code&clientVersion=…&
// host=…&cwd=…&startedAt=… to the endpoint so the server's DaemonConnection
// registry (src/services/daemon-connection.service.ts → parseSelfReport) can
// record which client is on the other end. The CLI reports clientType=claude_code
// (it only drives a local Claude Code subprocess — not a generic "daemon"). These
// params are display-only metadata; auth remains the unchanged Bearer header.
//
// `cwd` is the working directory this daemon connection serves. Today the CLI
// runs single-cwd (the directory it was launched from), so it reports
// `process.cwd()`. The server keys the connection registry on
// (agentUuid, clientType, host, cwd) — so the same agent on the same host driving
// two different working directories registers as two independent connections
// instead of overwriting each other. An *older* daemon that does not send `cwd`
// registers as a `cwd=null` row (HARD-1: no error, behaves exactly as before).

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const INITIAL_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const WATCHDOG_TIMEOUT_MS = 75_000;

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

// chorus CLI version — read from the package's own package.json (the chorus CLI
// is `@chorus-aidlc/chorus`, whose package.json sits one level above cli/). This
// is the same source `chorus.mjs` uses for `--version`, so the self-reported
// version always matches the installed CLI rather than a hardcoded literal.
// Defensive: fall back to "0.0.0" if the file is unreadable for any reason — a
// missing version must never block the daemon from connecting.
function readCliVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const CLI_VERSION = readCliVersion();

// Daemon process start time, captured once at module load. ISO-8601 string is
// recomputed at URL-construction time from this fixed Date so reconnects report
// the original start, not the reconnect moment.
const PROCESS_STARTED_AT = new Date();

/**
 * @typedef {Object} SseListenerOptions
 * @property {string} url       Chorus base URL.
 * @property {string} apiKey    `cho_` API key.
 * @property {(event: Record<string, unknown>) => void} onEvent
 * @property {(connectionUuid: string) => void} [onConnectionId]  Called once the
 *   server reports which DaemonConnection this stream registered as (the first
 *   `connection_registered` data event). The daemon uses this connectionUuid to
 *   attribute its execution-state snapshots.
 * @property {(event: Record<string, unknown>) => void} [onControl]  Called for a
 *   `type:"control"` data event (the reverse control channel — 子3). This is NOT a
 *   wake: the control event is forked here BEFORE `onEvent`, so the router / WakeQueue
 *   never sees it and it can never spawn a new Claude. The handler verifies the target
 *   connection + entity and interrupts the running subprocess (see control-handler.mjs).
 * @property {(event: Record<string, unknown>) => void} [onConflict]  Called for a
 *   `type:"connection_conflict"` data event (add-daemon-connection-conflict-skip): the
 *   server refused to register THIS cwd because a live different-process daemon already
 *   holds the same (agent, host, cwd). Like `control`, it is forked BEFORE `onEvent` so
 *   it can NEVER reach the router / WakeQueue — a conflict is not a wake. The daemon's
 *   handler warns and permanently tears down this cwd's listener (it does not reconnect).
 *   The event carries `{ host, cwd }` of the conflicting identity.
 * @property {() => Promise<void>} [onReconnect]  Called after a reconnect so the
 *   caller can back-fill notifications missed during the gap.
 * @property {(registration: {connectionUuid:string,connectedAt:string}) => Promise<unknown>} [acknowledgeHeartbeat]
 *   Best-effort REST acknowledgment for a parsed heartbeat comment.
 * @property {string} [cwd]  The working directory THIS connection serves (T3 — 单
 *   daemon 多路径). A multi-path daemon runs one SseListener per declared path, each
 *   self-reporting its own cwd so the server registers them as distinct connections
 *   (the registry key includes cwd). Omitted ⇒ the daemon's process cwd (single-path
 *   / HARD-1 default — identical to today). It is JUST the served path; it carries no
 *   project binding (DEC-5: cwd ⟂ project).
 * @property {string[]} [capabilities]  Self-declared capability identifiers (e.g. `swarmWorker`).
 * @property {string|null} [gitCommonDir]  Realpath of the served cwd's git common dir
 *   (swarm delegation repository identity); omitted outside a git repository.
 * @property {() => {gitCommonDir?: string|null}} [getConnectParams]  harden-swarm-dispatch-
 *   resilience D5: called on EVERY (re)connect for the params that may change while the daemon
 *   runs (the repository identity, recomputed so a re-cloned repository reports its new
 *   gitCommonDir). Wins over the static `gitCommonDir`; a throwing getter falls back to it.
 * @property {{info(m:string):void,warn(m:string):void,error(m:string):void}} [logger]
 * @property {typeof fetch} [fetchImpl]  Injectable for tests.
 * @property {number} [initialDelayMs]
 * @property {number} [maxDelayMs]
 * @property {number} [watchdogTimeoutMs] Injectable for deterministic tests only.
 */

export class SseListener {
  /** @param {SseListenerOptions} opts */
  constructor(opts) {
    this.url = opts.url.replace(/\/$/, "");
    this.apiKey = opts.apiKey;
    this.onEvent = opts.onEvent;
    this.onConnectionId = opts.onConnectionId ?? (() => {});
    this.onControl = opts.onControl ?? (() => {});
    this.onConflict = opts.onConflict ?? (() => {});
    this.onReconnect = opts.onReconnect ?? (async () => {});
    this.acknowledgeHeartbeat = opts.acknowledgeHeartbeat ?? (async () => {});
    /** @type {string|null} The connection this stream registered as (once reported). */
    this.connectionUuid = null;
    this.logger = opts.logger ?? NOOP_LOGGER;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.initialDelayMs = opts.initialDelayMs ?? INITIAL_DELAY_MS;
    this.maxDelayMs = opts.maxDelayMs ?? MAX_DELAY_MS;
    this.watchdogTimeoutMs = opts.watchdogTimeoutMs ?? WATCHDOG_TIMEOUT_MS;

    // Build the self-reporting endpoint URL once and reuse it across every
    // (re)connect, so the reconnect path always re-sends the same params.
    // Working directory THIS connection serves. A multi-path daemon (T3) constructs
    // one SseListener per declared path, each with its own `opts.cwd`, so the server's
    // (agentUuid, clientType, host, cwd) registry key lands them as distinct rows —
    // same agent + same host + different cwd no longer overwrite each other. When no
    // cwd is supplied the daemon is single-path: report the process cwd (the directory
    // it was launched from), identical to today / an old daemon (HARD-1).
    this.cwd = opts.cwd ?? process.cwd();
    // The daemon backend driving this connection (daemon-agent-selection): the
    // server registers the row's `clientType` from this self-report, so a
    // `--agent codex` daemon shows as `codex` instead of mislabelling itself
    // `claude_code`. Defaults to claude_code (the default backend / an old
    // single-backend daemon that never sets it).
    this.clientType = opts.clientType ?? "claude_code";
    const params = new URLSearchParams({
      clientType: this.clientType,
      clientVersion: CLI_VERSION,
      host: hostname(),
      cwd: this.cwd,
      startedAt: PROCESS_STARTED_AT.toISOString(),
      livenessAck: "v1",
      wakeRecoveryProtocol: "1",
    });
    // Self-declared capabilities (add-swarm-run-single-agent): a comma-separated list the
    // server persists on the connection row, e.g. `swarmWorker` — declared by the daemon
    // only for backends that implement it (claude_code, codex). Omitted when empty.
    const capabilities = Array.isArray(opts.capabilities)
      ? opts.capabilities.filter((c) => typeof c === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(c))
      : [];
    if (capabilities.length) params.set("capabilities", [...new Set(capabilities)].join(","));
    // The repository identity of the served cwd (add-swarm-cross-agent-delegation §5): the
    // realpath of `git rev-parse --git-common-dir`. Its own param (a path may contain a
    // comma); the server stores it as the `gitCommonDir=<path>` capability entry and requires
    // an equal value for a writable delegation. Omitted outside a git repository.
    this.baseParams = params.toString();
    this.staticGitCommonDir = typeof opts.gitCommonDir === "string" && opts.gitCommonDir ? opts.gitCommonDir : null;
    this.getConnectParams = typeof opts.getConnectParams === "function" ? opts.getConnectParams : null;
    /** The endpoint of the latest (re)connect (the initial one until the first connect). */
    this.endpoint = this.buildEndpoint(this.staticGitCommonDir);

    this.status = "disconnected";
    /** @type {AbortController | null} */
    this.abortController = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.reconnectTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.watchdogTimer = null;
    /** @type {{connectionUuid:string,connectedAt:string}|null} */
    this.activeRegistration = null;
    this.reconnectDelay = this.initialDelayMs;
  }

  /** The self-reporting endpoint URL for one connect, with this connect's repository identity. */
  buildEndpoint(gitCommonDir) {
    const params = new URLSearchParams(this.baseParams);
    if (typeof gitCommonDir === "string" && gitCommonDir) params.set("gitCommonDir", gitCommonDir);
    return `${this.url}/api/events/notifications?${params.toString()}`;
  }

  /** D5: the params of THIS (re)connect — the getter is re-read every time. */
  currentEndpoint() {
    if (!this.getConnectParams) return this.buildEndpoint(this.staticGitCommonDir);
    try {
      const params = this.getConnectParams() ?? {};
      return this.buildEndpoint(params.gitCommonDir ?? null);
    } catch (err) {
      this.logger.warn(`[Chorus] SSE connect params failed: ${err}`);
      return this.buildEndpoint(this.staticGitCommonDir);
    }
  }

  /** Open the SSE connection. On failure, schedules a backoff reconnect. */
  async connect() {
    this.#clearReconnectTimer();
    this.#clearWatchdog();
    const abortController = new AbortController();
    this.abortController = abortController;
    this.activeRegistration = null;

    let response;
    this.endpoint = this.currentEndpoint();
    try {
      response = await this.fetchImpl(this.endpoint, {
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "text/event-stream" },
        signal: abortController.signal,
      });
    } catch (err) {
      if (abortController.signal.aborted) return;
      this.logger.error(`[Chorus] SSE connection failed: ${err}`);
      this.#scheduleReconnect();
      return;
    }

    if (!response.ok) {
      this.logger.error(`[Chorus] SSE endpoint returned ${response.status}`);
      this.#scheduleReconnect();
      return;
    }
    if (!response.body) {
      this.logger.error("[Chorus] SSE response has no body");
      this.#scheduleReconnect();
      return;
    }

    const wasReconnect = this.status === "reconnecting";
    this.status = "connected";
    this.reconnectDelay = this.initialDelayMs;
    this.logger.info("[Chorus] SSE connection established");
    this.#refreshWatchdog(abortController);

    if (wasReconnect) {
      try {
        await this.onReconnect();
      } catch (err) {
        this.logger.warn(`[Chorus] onReconnect callback error: ${err}`);
      }
    }

    this.#consumeStream(response.body, abortController);
  }

  /** Gracefully close the connection (no reconnect). */
  disconnect() {
    this.#clearReconnectTimer();
    this.#clearWatchdog();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.status = "disconnected";
    this.activeRegistration = null;
    this.logger.info("[Chorus] SSE connection closed");
  }

  /** @param {ReadableStream<Uint8Array>} body @param {AbortController} abortController */
  async #consumeStream(body, abortController) {
    const signal = abortController.signal;
    const decoder = new TextDecoder();
    const reader = body.getReader();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        // Transport activity is byte arrival, not successful SSE parsing. Refresh before
        // decode so comments, partial frames, and malformed payloads all prove the stream
        // is still delivering bytes.
        if (value && value.byteLength > 0) {
          this.#refreshWatchdog(abortController);
        }
        // Strip CR on ingest so CRLF transports (`\r\n\r\n` boundaries) parse the
        // same as LF — the `\n\n` boundary scan below would otherwise never match.
        buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "");
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.#processMessage(raw);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      this.logger.warn(`[Chorus] SSE stream error: ${err}`);
    } finally {
      if (this.abortController === abortController) this.#clearWatchdog();
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
    if (!signal.aborted) {
      this.logger.warn("[Chorus] SSE stream ended, scheduling reconnect");
      this.#scheduleReconnect();
    }
  }

  /** @param {string} raw */
  #processMessage(raw) {
    for (const line of raw.split("\n")) {
      // CR already stripped on ingest. Heartbeat / comment lines start with ":".
      if (line.startsWith(":")) {
        if (line.slice(1).trim() === "heartbeat" && this.activeRegistration) {
          const registration = this.activeRegistration;
          Promise.resolve()
            .then(() => this.acknowledgeHeartbeat(registration))
            .then((result) => {
              if (result && typeof result === "object" && result.ok === false) {
                // The REST client already logged the transport cause. Keep listener
                // behavior best-effort and avoid adding a retry loop here.
                return;
              }
            })
            .catch((err) => {
              this.logger.warn(`[Chorus] heartbeat acknowledgment failed: ${err}`);
            });
        }
        continue;
      }
      if (line.startsWith("data: ")) {
        const jsonStr = line.slice(6);
        let event;
        try {
          event = JSON.parse(jsonStr);
        } catch (err) {
          this.logger.warn(`[Chorus] SSE JSON parse error: ${err} — raw: ${jsonStr}`);
          continue;
        }
        // The server's first data event tells us which DaemonConnection this
        // stream registered as. Capture it (for execution-state attribution) and
        // do NOT forward it as a notification — it isn't one.
        if (
          event &&
          event.type === "connection_registered" &&
          typeof event.connectionUuid === "string"
        ) {
          this.connectionUuid = event.connectionUuid;
          this.activeRegistration =
            typeof event.connectedAt === "string"
              ? { connectionUuid: event.connectionUuid, connectedAt: event.connectedAt }
              : null;
          try {
            this.onConnectionId(event.connectionUuid);
          } catch (err) {
            this.logger.warn(`[Chorus] onConnectionId callback error: ${err}`);
          }
          continue;
        }
        // Reverse control channel (子3): a `type:"control"` event is NOT a wake. Fork
        // it to onControl and `continue` — it MUST NEVER fall through to onEvent (the
        // router / WakeQueue), or an interrupt would be mistaken for a wake and could
        // spawn a new Claude. This is the structural guarantee the spec requires.
        if (event && event.type === "control") {
          try {
            this.onControl(event);
          } catch (err) {
            this.logger.warn(`[Chorus] onControl callback error: ${err}`);
          }
          continue;
        }
        // Connection conflict (add-daemon-connection-conflict-skip): the server refused
        // to register THIS cwd because a live different-process daemon already holds the
        // same (agent, host, cwd). Like `control`, fork it to onConflict and `continue`
        // — it MUST NEVER fall through to onEvent (the router / WakeQueue), or a conflict
        // would be mistaken for a wake and could spawn a subprocess. A conflict is not a
        // wake; the daemon's handler warns and tears down this cwd's listener.
        if (event && event.type === "connection_conflict") {
          try {
            this.onConflict(event);
          } catch (err) {
            this.logger.warn(`[Chorus] onConflict callback error: ${err}`);
          }
          continue;
        }
        this.onEvent(event);
      }
    }
  }

  #scheduleReconnect() {
    this.#clearReconnectTimer();
    this.status = "reconnecting";
    this.logger.info(`[Chorus] SSE reconnecting in ${this.reconnectDelay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxDelayMs);
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /** @param {AbortController|null} abortController */
  #refreshWatchdog(abortController) {
    this.#clearWatchdog();
    if (!abortController || abortController.signal.aborted || this.abortController !== abortController) return;
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (
        this.abortController !== abortController ||
        abortController.signal.aborted ||
        this.status !== "connected"
      ) {
        return;
      }
      this.logger.warn(
        `[Chorus] SSE stream received no bytes for ${this.watchdogTimeoutMs}ms; reconnecting`
      );
      abortController.abort();
      this.#scheduleReconnect();
    }, this.watchdogTimeoutMs);
  }

  #clearWatchdog() {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }
}
