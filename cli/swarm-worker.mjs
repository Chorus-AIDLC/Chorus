// cli/swarm-worker.mjs
// add-swarm-run-single-agent §3.7 — the daemon half of one swarm worker attempt:
//
//   • capability: only the claude-code and codex backends declare `swarmWorker`; a daemon in
//     the `chorus` permission mode adds `swarmReadonlyOnly` (readonly attempts only — see
//     SWARM_READONLY_ONLY_CAPABILITY);
//   • prepareSwarmAttempt: the worker's isolated env + per-attempt MCP credential, the
//     read-only ladder and the budget ladder, as spawner-neutral launch data;
//   • createBudgetProbe: live usage from Claude `stream_event` `message_delta` frames
//     (`--include-partial-messages`) and Codex `thread/tokenUsage/updated`, plus the
//     Claude native USD cap's `error_max_budget_usd` result;
//   • createSwarmRestClient: received / ack / exit (agent key) and the worker heartbeat
//     (the attempt's `chw_` token), each returning a structured result, never throwing;
//   • createSwarmWorkerDispatcher: the EventRouter hook — `received` at enqueue, and an
//     attempt that is no longer current is reported `exit` once and never spawned;
//   • createSwarmAttemptStore + reconcileSwarmAttemptsOnStart: the local started-attempt
//     record (pid + process start time + boot id), so a restarted daemon kills provable
//     leftovers only and reports them `daemon_restart`.
//
// Verified CLI behaviour (Claude Code 2.1.323, codex-cli 0.169.0 — design.md §3.7):
//   - Claude `--permission-mode plan` rejects MCP calls headless; never used.
//   - `--restricted` + `--disallowedTools` keeps MCP, drops Bash/Edit/Write, confines reads.
//   - `--max-budget-usd` ends with result subtype `error_max_budget_usd` (may overshoot by
//     one model call).
//   - assistant frames carry zero usage; `stream_event` `message_delta` carries it.
//   - Codex `-c mcp_servers.chorus.bearer_token_env_var=…` overrides the MCP bearer source.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeMcpConfig } from "./mcp-config.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

export const SWARM_WORKER_CAPABILITY = "swarmWorker";
/**
 * Capability `swarmReadonlyOnly` — declared NEXT TO `swarmWorker` (never alone) by a daemon
 * running in the `chorus` permission mode (the default; `--chorus-only` /
 * `CHORUS_CHORUS_ONLY=1`). Semantics for the server's dispatcher:
 *   - the connection runs `readonly` attempts as usual;
 *   - it MUST NOT be handed a `writable` attempt: under the chorus posture a worker has no
 *     file-edit / shell tools (Claude `--tools mcp__chorus__*`), so it could never commit, and
 *     the daemon does not escalate its permissions for a swarm. A writable run treats such a
 *     connection as not capable (only a `yolo` daemon — `swarmWorker` without
 *     `swarmReadonlyOnly` — runs writable attempts).
 * Defence in depth: if one is handed a writable attempt anyway, prepareSwarmAttempt refuses
 * it with exit reason `writable_requires_yolo` (deterministic; a retry on the same daemon
 * fails the same way). Normal (non-swarm) wakes are unaffected in both modes.
 */
export const SWARM_READONLY_ONLY_CAPABILITY = "swarmReadonlyOnly";
/** Backends that implement the swarm worker path (agy, kiro, pi, dsh, trae do not). */
const SWARM_AGENT_TYPES = new Set(["claude-code", "codex"]);
export const SWARM_HEARTBEAT_INTERVAL_MS = 30_000;
export const SWARM_TOKEN_ENV = "CHORUS_SWARM_TOKEN";
const MCP_TOOL_GLOB = "mcp__chorus__*";

/**
 * The connection self-report capabilities for a backend under a daemon permission mode.
 * Anything but `yolo` (including an unknown mode) is the readonly-only variant.
 * @param {string} agentType @param {"chorus"|"yolo"} [permissionMode]
 */
export function swarmCapabilities(agentType, permissionMode = "chorus") {
  if (!SWARM_AGENT_TYPES.has(agentType)) return [];
  return isSwarmReadonlyOnlyMode(permissionMode) ? [SWARM_WORKER_CAPABILITY, SWARM_READONLY_ONLY_CAPABILITY] : [SWARM_WORKER_CAPABILITY];
}

/**
 * The ONE predicate behind both `swarmReadonlyOnly` and the writable refusal: every mode
 * but `yolo` (chorus, unset, unknown) runs readonly swarm attempts only.
 * @param {string|null|undefined} permissionMode
 */
export function isSwarmReadonlyOnlyMode(permissionMode) {
  return permissionMode !== "yolo";
}

export function isSwarmBackend(agentType) {
  return SWARM_AGENT_TYPES.has(agentType);
}

// ===== Read-only ladder =====

/** Write-capable tools a readonly Claude worker never gets (also denied in subagents). */
export const CLAUDE_READONLY_DENIED_TOOLS = ["Edit", "Write", "NotebookEdit", "EnterWorktree"];
export const READONLY_LEVELS = ["harness_sandbox", "tool_denylist", "credential_only"];

/**
 * The Claude permission posture of a readonly worker at a ladder level. Every posture
 * keeps `--strict-mcp-config` (only the per-attempt Chorus server) and never uses plan
 * mode. Variadic flags come first and the list ends with a single-value flag, so neither
 * the budget flags nor operator args can be swallowed as tool names.
 * @param {"harness_sandbox"|"tool_denylist"|"credential_only"} level
 */
export function claudeReadonlyArgs(level) {
  const asked = ["--disallowedTools", "AskUserQuestion", ...CLAUDE_READONLY_DENIED_TOOLS];
  if (level === "harness_sandbox") {
    // --restricted: no Bash / code-running tools / WebFetch, Read/Glob/Grep confined to cwd.
    return ["--restricted", "--strict-mcp-config", ...asked, "--allowedTools", MCP_TOOL_GLOB, "--permission-mode", "dontAsk"];
  }
  if (level === "tool_denylist") {
    // The registry allowlist the daemon's chorus mode already relies on, plus read tools.
    return ["--strict-mcp-config", "--tools", [MCP_TOOL_GLOB, "Read", "Glob", "Grep"].join(","), ...asked, "Bash",
      "--allowedTools", MCP_TOOL_GLOB, "--permission-mode", "dontAsk"];
  }
  return ["--strict-mcp-config", "--disallowedTools", "AskUserQuestion", "--allowedTools", MCP_TOOL_GLOB, "--permission-mode", "dontAsk"];
}

// ===== Budget ladder =====

/** Claude per-call tokens counted against a token budget: fresh input + cache writes + output. */
function claudeCallTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  return n(usage.input_tokens) + n(usage.cache_creation_input_tokens) + n(usage.output_tokens);
}

/** Codex cumulative thread tokens: non-cached input + output (cached input is a subset of input). */
function codexTotalTokens(total) {
  if (!total || typeof total !== "object") return null;
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  const input = n(total.inputTokens) - Math.min(n(total.inputTokens), n(total.cachedInputTokens));
  return input + n(total.outputTokens);
}

/**
 * Live budget observation for one attempt. `onExceeded` fires once when the counted
 * tokens pass `budgetTokens` (the caller kills the process tree, reason budget_exceeded).
 * Claude: per message, `message_delta` usage replaces the message's running count (a
 * message may carry several deltas), and completed messages accumulate.
 * @param {{ budgetTokens?: number|null, onExceeded?: (tokens: number) => void }} opts
 */
export function createBudgetProbe({ budgetTokens = null, onExceeded = () => {} } = {}) {
  let completed = 0;
  let current = 0;
  let codex = 0;
  let exceeded = false;
  let costUsd = null;
  let nativeBudgetHit = false;
  const total = () => completed + current + codex;
  const check = () => {
    if (exceeded || !budgetTokens || total() <= budgetTokens) return;
    exceeded = true;
    try { onExceeded(total()); } catch { /* the caller logs its own kill */ }
  };
  return {
    /** One Claude stream-json frame (assistant frames carry no usage — ignored). */
    observeClaudeFrame(obj) {
      if (!obj || typeof obj !== "object") return;
      if (obj.type === "stream_event") {
        const event = obj.event;
        if (event?.type === "message_start") {
          completed += current;
          current = 0;
        } else if (event?.type === "message_delta") {
          current = Math.max(current, claudeCallTokens(event.usage));
          check();
        } else if (event?.type === "message_stop") {
          completed += current;
          current = 0;
        }
        return;
      }
      if (obj.type === "result") {
        if (Number.isFinite(obj.total_cost_usd)) costUsd = obj.total_cost_usd;
        if (obj.subtype === "error_max_budget_usd") nativeBudgetHit = true;
      }
    },
    /** One raw Codex App Server message. `tokenUsage.total` is the thread's cumulative count. */
    observeCodexMessage(message) {
      if (message?.method !== "thread/tokenUsage/updated") return;
      const tokens = codexTotalTokens(message.params?.tokenUsage?.total);
      if (tokens === null) return;
      codex = Math.max(codex, tokens);
      check();
    },
    get tokens() { return total(); },
    get costUsd() { return costUsd; },
    get nativeBudgetHit() { return nativeBudgetHit; },
    get exceeded() { return exceeded; },
  };
}

/**
 * The string `env` block of the operator's ~/.claude/settings.json. Claude normally applies
 * it itself, but under `--restricted` it does not (verified on Claude Code 2.1.323: an
 * ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL set only there gives "Not logged in"). The
 * self-check probe and a `--restricted` Claude swarm worker both pass it as process env,
 * so they authenticate like a normal Claude session. CHORUS_* keys are never passed.
 * Never throws; {} when absent.
 * @param {{ home?: string, readFile?: (p: string) => string }} [o]
 * @returns {Record<string, string>}
 */
export function readClaudeSettingsEnv(o = {}) {
  try {
    const raw = (o.readFile ?? ((p) => readFileSync(p, "utf8")))(join(o.home ?? homedir(), ".claude", "settings.json"));
    const env = JSON.parse(raw)?.env;
    if (!env || typeof env !== "object" || Array.isArray(env)) return {};
    // CHORUS_* keys are dropped: an operator's settings block may carry the agent's
    // long-lived cho_ key / profile, which a worker must never receive.
    return Object.fromEntries(Object.entries(env).filter(([k, v]) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/^CHORUS_/i.test(k) && typeof v === "string"));
  } catch {
    return {};
  }
}

// ===== prepareSwarmAttempt =====

export class SwarmPrepareError extends Error {
  constructor(exitReason, message) {
    super(message);
    this.name = "SwarmPrepareError";
    this.exitReason = exitReason;
  }
}

/**
 * Build one attempt's launch data. Spawner-neutral: the result is handed to the backend
 * spawner as `wake({ ..., mcpConfigPath, swarm })`.
 *
 * @param {{
 *   payload: object,                  operationPayload.swarm (version 1)
 *   creds: { url: string, apiKey: string },
 *   cwd: string,                      the connection's working directory
 *   backend: "claude-code"|"codex",
 *   permissionMode?: "chorus"|"yolo",  anything but yolo (also unset) refuses writable attempts
 *   resolveReadonlyLevel?: () => Promise<string>,  Claude self-check ladder (default harness_sandbox is NEVER assumed: tool_denylist)
 *   prepareWorktree?: (o: { payload: object, cwd: string, command: string|null }) => Promise<{ cwd: string, branch?: string|null,
 *     path?: string|null, baseSha?: string|null, startHead?: string|null, setPid?: Function, verifyDelivery?: Function, cleanup?: () => void }>,
 *   command?: string|null,            the worker CLI path (the lock's identity check)
 *   writeMcpConfigFn?: typeof writeMcpConfig,
 *   readClaudeSettingsEnvFn?: () => Record<string, string>,  settings.json env for --restricted workers
 * }} opts
 */
export async function prepareSwarmAttempt(opts) {
  const { payload, creds, backend } = opts;
  if (!payload || typeof payload.token !== "string" || !payload.token.startsWith("chw_")) {
    throw new SwarmPrepareError("token_unavailable", "Swarm attempt carries no worker credential");
  }
  if (!isSwarmBackend(backend)) throw new SwarmPrepareError("unsupported_backend", `Backend ${backend} cannot run swarm workers`);
  const token = payload.token;
  const readonly = payload.mode === "readonly";
  const cleanups = [];
  const cleanup = () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try { fn(); } catch { /* best-effort */ }
    }
  };
  try {
    let cwd = opts.cwd;
    let worktree = null;
    if (!readonly && isSwarmReadonlyOnlyMode(opts.permissionMode)) {
      // A chorus-mode daemon advertises swarmReadonlyOnly; its workers cannot edit or commit.
      throw new SwarmPrepareError("writable_requires_yolo", "A chorus-mode daemon runs readonly swarm attempts only");
    }
    if (!readonly) {
      if (!opts.prepareWorktree) {
        throw new SwarmPrepareError("worktree_unavailable", "This daemon cannot prepare a writable swarm worktree");
      }
      try {
        worktree = await opts.prepareWorktree({ payload, cwd, command: opts.command ?? null });
      } catch (error) {
        // not_a_git_repo / worktree_busy / worktree_conflict / worktree_dirty / start_head_diverged /
        // base_sha_unavailable / attempt_already_running (the Waker drops that one silently).
        if (typeof error?.exitReason === "string") throw new SwarmPrepareError(error.exitReason, error.message);
        throw error;
      }
      if (worktree?.cleanup) cleanups.push(worktree.cleanup);
      cwd = worktree.cwd;
    }

    const env = {
      CHORUS_URL: creds.url,
      CHORUS_API_KEY: token,
      [SWARM_TOKEN_ENV]: token,
      CHORUS_SWARM_WORKER: "1",
      CHORUS_SWARM_RUN_UUID: payload.runUuid,
      CHORUS_SWARM_WORKER_UUID: payload.workerUuid,
      CHORUS_SWARM_ATTEMPT: String(payload.attempt),
      CHORUS_SWARM_ATTEMPT_UUID: payload.attemptUuid,
      CHORUS_DAEMON_HEADLESS: "1",
      // Writable: the HEAD recorded under the worktree lock; the delivered SHA must descend from it.
      ...(worktree?.startHead ? { CHORUS_SWARM_START_HEAD: worktree.startHead } : {}),
    };
    const unsetEnv = ["CHORUS_AGENT_PROFILE"];
    const budget = payload.budget ?? {};
    const budgetTokens = Number.isSafeInteger(budget.workerBudgetTokens) && budget.workerBudgetTokens > 0 ? budget.workerBudgetTokens : null;
    const budgetUsd = Number.isFinite(budget.workerBudgetUsd) && budget.workerBudgetUsd > 0 ? budget.workerBudgetUsd : null;

    let readonlyEnforcement = null;
    let budgetEnforcement = null;
    let mcpConfigPath;
    let claudeArgs = null;
    const extraArgs = [];
    let codex = null;

    if (backend === "claude-code") {
      const cfg = (opts.writeMcpConfigFn ?? writeMcpConfig)({ ...creds, apiKey: token });
      cleanups.push(() => cfg.cleanup());
      mcpConfigPath = cfg.path;
      if (readonly) {
        readonlyEnforcement = opts.resolveReadonlyLevel ? await opts.resolveReadonlyLevel() : "tool_denylist";
        if (!READONLY_LEVELS.includes(readonlyEnforcement)) readonlyEnforcement = "tool_denylist";
        claudeArgs = claudeReadonlyArgs(readonlyEnforcement);
        // --restricted ignores the settings.json env block; pass it as process env so the
        // worker authenticates the way the self-check probe just proved it can.
        if (readonlyEnforcement === "harness_sandbox") {
          Object.assign(env, { ...(opts.readClaudeSettingsEnvFn ?? readClaudeSettingsEnv)(), ...env });
        }
      }
      if (budgetUsd) extraArgs.push("--max-budget-usd", String(budgetUsd));
      if (budgetTokens) extraArgs.push("--include-partial-messages");
      budgetEnforcement = budgetUsd ? "harness_native" : budgetTokens ? "probe" : null;
    } else {
      // The installed Chorus block is keyless (bearer_token_env_var = CHORUS_API_KEY), so
      // the env above already re-points it; the override also beats a hand-edited block
      // carrying a literal bearer.
      // `required = true` makes Codex wait for the Chorus MCP server before the first
      // sampling step. Without it a still-starting optional server is dropped from the step's
      // tool list ("omitting pending optional MCP server", codex-cli 0.169.0), so a worker
      // that answers in one step never sees chorus_swarm_deliver and cannot deliver.
      codex = {
        config: { "mcp_servers.chorus.bearer_token_env_var": SWARM_TOKEN_ENV, "mcp_servers.chorus.required": true },
        forceReadOnly: readonly,
      };
      if (readonly) readonlyEnforcement = "harness_sandbox";
      budgetEnforcement = budgetTokens ? "probe" : budgetUsd ? "advisory" : null;
    }
    // Full only where the worker cannot read the long-lived key from disk: readonly Claude
    // under --restricted (no shell, reads confined to the cwd).
    const credentialIsolation = backend === "claude-code" && readonlyEnforcement === "harness_sandbox" ? "full" : "best_effort";

    return {
      cwd,
      env,
      unsetEnv,
      mcpConfigPath,
      codexConfigOverrides: codex?.config ?? null,
      extraArgs,
      levels: { readonlyEnforcement, budgetEnforcement, credentialIsolation },
      budget: { tokens: budgetTokens, usd: budgetUsd },
      // Reported in ack: worker, base SHA, branch, path (and startHead beside it).
      worktree: worktree ? {
        workerUuid: payload.workerUuid, baseSha: worktree.baseSha ?? payload.baseSha ?? null,
        branch: worktree.branch ?? null, path: worktree.path ?? null,
      } : null,
      startHead: worktree?.startHead ?? null,
      /** Writable only: `setPid(pid, child)` (lock identity) and `verifyDelivery(rest, attemptUuid, verify)` (delivered-SHA check). */
      worktreeHandle: worktree ? { setPid: worktree.setPid ?? null, verifyDelivery: worktree.verifyDelivery ?? null } : null,
      /** Spawner `wake({ swarm })` options. */
      spawn: backend === "claude-code"
        ? { env, unsetEnv, args: claudeArgs, extraArgs }
        : { env, unsetEnv, config: codex.config, forceReadOnly: codex.forceReadOnly },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ===== Exit classification =====

/**
 * The exit reason reported for a finished attempt. A daemon-initiated kill wins (budget,
 * deadline, superseded, revoked), then Claude's native USD cap, then interrupt/shutdown.
 */
export function classifySwarmExit({ killReason = null, nativeBudgetHit = false, interrupted = false, shuttingDown = false, childStarted = true, exitCode = null }) {
  if (killReason) return killReason;
  if (nativeBudgetHit) return "budget_exceeded";
  if (interrupted) return "interrupted";
  if (shuttingDown) return "daemon_shutdown";
  if (!childStarted) return "spawn_failed";
  return exitCode === 0 ? "exited" : "crashed";
}

// ===== Exit diagnostics (add-swarm-cross-agent-delegation §7) =====

export const SWARM_DIAGNOSTIC_LIMIT = 500;
const DIAGNOSTIC_CONTROL_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
const DIAGNOSTIC_TOKEN_RE = /\b(?:cho|chw)_[A-Za-z0-9_-]+/g;
const DIAGNOSTIC_BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
const DIAGNOSTIC_ENV_PAIR_RE = /\b([A-Z_][A-Z0-9_]+)=(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'`]+)/g;
const DIAGNOSTIC_PATH_RE = /(^|[\s"'`(=,[{<])((?:~|[A-Za-z]:)?[\\/][A-Za-z0-9._~@+-][^\s"'`()<>,;\]}]*)/g;

/**
 * Redact one diagnostic text before it leaves the daemon — the same rules as the server's
 * `redactDiagnostic` (src/lib/swarm-diagnostic.ts), which re-applies them: `chw_` / `cho_`
 * tokens and Bearer values, `KEY=value` env pairs, absolute paths outside `allowedRoots`
 * (the attempt's worktree / cwd), then at most `limit` characters (`tail: true` keeps the
 * END — a stderr tail). Returns null for empty input.
 * @param {unknown} text
 * @param {{ allowedRoots?: string[], limit?: number, tail?: boolean }} [options]
 * @returns {string|null}
 */
export function redactSwarmDiagnostic(text, { allowedRoots = [], limit = SWARM_DIAGNOSTIC_LIMIT, tail = false } = {}) {
  if (typeof text !== "string") return null;
  const roots = allowedRoots
    .filter((root) => typeof root === "string" && root.trim().length > 1)
    .map((root) => root.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
    .filter(Boolean);
  const inside = (path) => {
    const normalized = path.replace(/\\/g, "/");
    return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  };
  const cleaned = text
    .slice(-16_000)
    .replace(DIAGNOSTIC_CONTROL_RE, "")
    .replace(DIAGNOSTIC_TOKEN_RE, "[redacted]")
    .replace(DIAGNOSTIC_BEARER_RE, "Bearer [redacted]")
    .replace(DIAGNOSTIC_ENV_PAIR_RE, (_match, key) => `${key}=[redacted]`)
    .replace(DIAGNOSTIC_PATH_RE, (_match, lead, path) => `${lead}${inside(path) ? path : "[path]"}`)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= limit) return cleaned;
  return tail ? `…${cleaned.slice(-(limit - 1))}` : `${cleaned.slice(0, limit - 1)}…`;
}

/**
 * The `wakeError` of a non-clean exit report: the process exit code / signal plus the
 * spawner's classified message and its stderr tail, each redacted and bounded. Null for a
 * clean exit with nothing to say.
 * @param {{ wakeError?: { message?: unknown, details?: unknown, exitCode?: unknown, signal?: unknown } | null,
 *   exitCode?: number|null, signal?: string|null, cwd?: string|null }} [input]
 * @returns {{ exitCode: number|null, signal: string|null, message?: string, details?: string } | null}
 */
export function swarmExitWakeError({ wakeError = null, exitCode = null, signal = null, cwd = null } = {}) {
  const allowedRoots = cwd ? [cwd] : [];
  const code = Number.isSafeInteger(wakeError?.exitCode) ? wakeError.exitCode : Number.isSafeInteger(exitCode) ? exitCode : null;
  const sig = typeof wakeError?.signal === "string" && wakeError.signal ? wakeError.signal
    : typeof signal === "string" && signal ? signal : null;
  const message = redactSwarmDiagnostic(wakeError?.message, { allowedRoots });
  const details = redactSwarmDiagnostic(wakeError?.details, { allowedRoots, tail: true });
  if (code === null && sig === null && !message && !details) return null;
  return {
    exitCode: code,
    signal: sig ? sig.slice(0, 50) : null,
    ...(message ? { message } : {}),
    ...(details ? { details } : {}),
  };
}

// ===== REST =====

/**
 * Classify a received / ack report: `current` (run it), `final` (the attempt is no longer
 * this daemon's to run — superseded, revoked, unknown — never retried), or `retryable`.
 */
export function classifyAttemptReport(result) {
  if (result?.ok) return result.data?.current === true ? "current" : "final";
  const status = result?.status ?? null;
  if (status === null || status === 408 || status === 429 || status >= 500) return "retryable";
  return "final";
}

/**
 * @param {{ url: string, apiKey: string, getConnectionUuid: () => string|null, fetchImpl?: typeof fetch, logger?: any, timeoutMs?: number }} opts
 */
export function createSwarmRestClient(opts) {
  const base = opts.url.replace(/\/$/, "");
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const logger = opts.logger ?? NOOP_LOGGER;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  async function post(op, path, bearer, body, method = "POST") {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json",
          ...(method === "GET" ? {} : { "Content-Type": "application/json" }) },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const cause = error?.name === "TimeoutError" ? "timeout" : error?.cause?.code ?? "network";
      logger.warn(`[Chorus] swarm ${op} request failed (${cause})`);
      return { ok: false, status: null, error: String(cause) };
    }
    let envelope = null;
    try { envelope = await response.json(); } catch { /* non-JSON body */ }
    if (!response.ok || envelope?.success === false) {
      logger.warn(`[Chorus] swarm ${op} returned ${response.status}`);
      return { ok: false, status: response.status, error: typeof envelope?.error === "string" ? envelope.error : `HTTP ${response.status}` };
    }
    return { ok: true, status: response.status, data: envelope?.data ?? null };
  }

  const attemptPath = (uuid, op) => `/api/daemon/swarm-attempts/${encodeURIComponent(uuid)}/${op}`;
  const connection = (override) => override ?? opts.getConnectionUuid?.() ?? null;
  const daemonReport = (op, attemptUuid, body, connectionUuid) => {
    const conn = connection(connectionUuid);
    if (!conn) return Promise.resolve({ ok: false, status: null, error: "no connectionUuid" });
    return post(op, attemptPath(attemptUuid, op), opts.apiKey, { connectionUuid: conn, ...body });
  };
  return {
    received: (attemptUuid) => daemonReport("received", attemptUuid, {}),
    ack: (attemptUuid, body) => daemonReport("ack", attemptUuid, body),
    exit: (attemptUuid, { exitReason, pidGone = true, detail, wakeError, connectionUuid } = {}) =>
      daemonReport("exit", attemptUuid, {
        exitReason, pidGone, ...(detail ? { detail } : {}), ...(wakeError ? { wakeError } : {}),
      }, connectionUuid),
    /** The daemon's check of a writable delivery's commit (asked for by the exit response's `verify`). */
    verify: (attemptUuid, body) => daemonReport("verify", attemptUuid, body),
    /** The worker heartbeat, sent with the attempt's own `chw_` token. */
    heartbeat: (token) => post("heartbeat", "/api/swarm-worker/heartbeat", token, {}),
    /** The run (workers + `worktreeState`), read with the agent key before any worktree cleanup. */
    getRun: (runUuid) => post("run", `/api/swarm-runs/${encodeURIComponent(runUuid)}`, opts.apiKey, null, "GET"),
    /** Report a worktree the daemon removed (`removed`) or kept (`retained` + reason). */
    reportWorktree: (workerUuid, { state, reason } = {}) =>
      post("worktree", `/api/daemon/swarm-workers/${encodeURIComponent(workerUuid)}/worktree`, opts.apiKey,
        { state, ...(reason ? { reason } : {}) }),
  };
}

/**
 * Report an attempt exit with bounded retries; resolves true when the server settled it AND
 * the follow-up `onAccepted` (the delivered-SHA verify) settled. `onAccepted` resolving
 * exactly `false` means "the follow-up is still pending" (e.g. every verify POST failed
 * transiently): the result is then false, so the caller keeps the swarm-attempts.json entry
 * and the restart reconcile re-sends the (idempotent) exit, whose response names the
 * still-pending `verify` again.
 */
export async function reportSwarmExit(rest, attemptUuid, report, { attempts = 4, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), logger = NOOP_LOGGER, onAccepted = null } = {}) {
  for (let i = 0; i < attempts; i++) {
    const result = await rest.exit(attemptUuid, report);
    if (result?.ok) {
      // e.g. the exit response's `verify` (a writable delivery the daemon must now check).
      if (onAccepted) {
        let followUp;
        try { followUp = await onAccepted(result.data ?? null); } catch { followUp = false; }
        if (followUp === false) {
          logger.warn(`[Chorus] swarm attempt ${attemptUuid}: exit reported, delivery verification still pending — kept for the restart reconcile`);
          return false;
        }
      }
      return true;
    }
    if (classifyAttemptReport(result) === "final") {
      logger.warn(`[Chorus] swarm exit for attempt ${attemptUuid} refused (${result.status}); not retried`);
      return true;
    }
    if (i < attempts - 1) await sleep(Math.min(8_000, 1_000 * 2 ** i));
  }
  logger.warn(`[Chorus] swarm exit for attempt ${attemptUuid} could not be reported; the restart reconcile will retry`);
  return false;
}

// ===== Router hook =====

/**
 * The EventRouter's `dispatchSwarmWorker`: report `received` at enqueue, then queue the
 * attempt under `session:<anchor>`. An attempt the server says is no longer current (lost,
 * timed out, superseded, revoked, unknown) is final: it is reported `exit` (pidGone — no
 * process ever existed, which unblocks a writable retry) and never spawned, and the turn is
 * consumed so it is not re-dispatched in a loop. Only a transient failure stays retryable.
 *
 * @param {{ rest: ReturnType<typeof createSwarmRestClient>, enqueue: (key: string, item: object) => boolean,
 *   markQueued?: (notification: object, key: string, attribution: object) => void, logger?: any }} deps
 */
export function createSwarmWorkerDispatcher(deps) {
  const logger = deps.logger ?? NOOP_LOGGER;
  return async function dispatchSwarmWorker(pending) {
    const swarm = pending.swarm;
    const received = await deps.rest.received(swarm.attemptUuid);
    const verdict = classifyAttemptReport(received);
    if (verdict === "retryable") return { status: "retryable", reason: "swarm_received_unconfirmed" };
    if (verdict === "final") {
      logger.info(`[Chorus] swarm attempt ${swarm.attemptUuid} is no longer current — not starting it`);
      if (received?.ok) {
        await reportSwarmExit(deps.rest, swarm.attemptUuid, { exitReason: "superseded", pidGone: true }, { logger });
      }
      return { status: "accepted" };
    }
    const notification = {
      action: "swarm_worker",
      trigger: "swarm_worker",
      turnUuid: pending.turnUuid,
      admissionUuid: randomUUID(),
      wakeRecoveryProtocol: 1,
      sessionId: pending.sessionId,
      directIdeaUuid: swarm.rootIdeaUuid,
      entityType: "swarm_worker",
      entityUuid: swarm.workerUuid,
      promptText: pending.promptText,
      swarm,
      ...(typeof pending.runtimeCwd === "string" && pending.runtimeCwd ? { runtimeCwd: pending.runtimeCwd } : {}),
    };
    const attribution = { key: pending.key, rootIdeaUuid: swarm.rootIdeaUuid, directIdeaUuid: swarm.rootIdeaUuid };
    if (deps.enqueue(pending.key, { notification, attribution, isolated: true }) === false) {
      return { status: "retryable", reason: "queue_refused" };
    }
    try { deps.markQueued?.(notification, pending.key, attribution); } catch { /* snapshot only */ }
    return { status: "accepted" };
  };
}

// ===== Started-attempt record (restart reconciliation) =====

export function defaultSwarmAttemptsPath() {
  return join(homedir(), ".chorus", "swarm-attempts.json");
}

/**
 * Tiny synchronous JSON store of the attempts this host has started: `{ attemptUuid,
 * agentUuid, connectionUuid, pid, command, worktree, startedAt }`, plus the writable
 * worktrees it created (`{ path, repoRoot, runUuid, workerUuid, index, branch, agentUuid }`)
 * so a restarted daemon can ask the server whether each one may be removed. Never throws.
 */
export function createSwarmAttemptStore({ path = defaultSwarmAttemptsPath(), logger = NOOP_LOGGER } = {}) {
  const read = () => {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
      return { attempts: obj(parsed?.attempts), worktrees: obj(parsed?.worktrees) };
    } catch {
      return { attempts: {}, worktrees: {} };
    }
  };
  const write = (state) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, ...state }, null, 2), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      logger.warn(`[Chorus] swarm attempt record could not be saved: ${error?.code ?? error}`);
    }
  };
  const mine = (agentUuid) => (e) => (e?.agentUuid ?? null) === (agentUuid ?? null);
  return {
    record(entry) {
      const state = read();
      state.attempts[entry.attemptUuid] = { ...entry };
      write(state);
    },
    remove(attemptUuid) {
      const state = read();
      if (!(attemptUuid in state.attempts)) return;
      delete state.attempts[attemptUuid];
      write(state);
    },
    list(agentUuid) {
      // Strictly this agent's records: a multi-agent daemon must never report (or drop)
      // another agent's attempts with the wrong key.
      return Object.values(read().attempts).filter((e) => e && typeof e.attemptUuid === "string" && mine(agentUuid)(e));
    },
    recordWorktree(entry) {
      const state = read();
      state.worktrees[entry.path] = { ...entry, recordedAt: new Date().toISOString() };
      write(state);
    },
    removeWorktree(worktreePath) {
      const state = read();
      if (!(worktreePath in state.worktrees)) return;
      delete state.worktrees[worktreePath];
      write(state);
    },
    listWorktrees(agentUuid) {
      return Object.values(read().worktrees).filter((e) => e && typeof e.path === "string" && typeof e.runUuid === "string" && mine(agentUuid)(e));
    },
  };
}

// ===== Process identity (pid-reuse proof) =====
//
// A pid alone never proves "this is the worker we started": swarm-attempts.json and the lock
// generation files survive a daemon crash AND a reboot, and the pid may since belong to an
// unrelated process (e.g. an interactive `claude` that became its own group leader). So every
// recorded worker pid carries `{ startTime, bootId }`, captured right after spawn:
//   - Linux:   startTime = `/proc/<pid>/stat` field 22 (clock ticks since boot),
//              bootId    = `/proc/sys/kernel/random/boot_id`;
//   - macOS / other POSIX: startTime = `ps -o lstart= -p <pid>` run with TZ=UTC + LC_ALL=C and
//              parsed into epoch seconds (1 s resolution; never the raw, locale-dependent text),
//              bootId    = `sysctl -n kern.boottime` (`sec.usec`);
//   - Windows (best-effort): startTime = Win32_Process.CreationDate, bootId =
//              Win32_OperatingSystem.LastBootUpTime, both via `powershell -NoProfile` (CIM).
// A kill needs the recorded pair to equal the live process's pair. An unreadable identity
// (probe failure, missing PowerShell, a legacy record without the fields) is never a match:
// the process is left alone and reported as not confirmed gone.

const IDENTITY_TIMEOUT_MS = 5_000;

function powershell(exec, script) {
  const out = String(exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: IDENTITY_TIMEOUT_MS })).trim();
  return out || null;
}

/**
 * This host's boot identity, or null when unreadable. Never throws.
 * @param {{ platform?: string, exec?: typeof execFileSync, readFile?: (p: string) => string }} [o]
 */
export function readBootId({ platform = process.platform, exec = execFileSync, readFile = (p) => readFileSync(p, "utf8") } = {}) {
  try {
    if (platform === "linux") return readFile("/proc/sys/kernel/random/boot_id").trim() || null;
    if (platform === "win32") {
      return powershell(exec, "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')");
    }
    const out = String(exec("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: IDENTITY_TIMEOUT_MS })).trim();
    const m = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(out);
    // Only the numeric `sec.usec` is used; the trailing date text is locale-dependent.
    return m ? `${m[1]}.${m[2]}` : null;
  } catch {
    return null;
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o lstart=` under LC_ALL=C + TZ=UTC (`Wed Dec 25 09:00:01 2026`) → epoch seconds, or null. */
export function parseCLstart(text) {
  const m = /^(?:[A-Z][a-z]{2}\s+)?([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  const ms = Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Only these forms are comparable; anything else (legacy / garbled) can never prove "different". */
const CANONICAL_START_TIME_RE = /^(linux:\d+|ps:\d+|win32:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z)$/;
export function isCanonicalStartTime(v) {
  return typeof v === "string" && CANONICAL_START_TIME_RE.test(v);
}

/**
 * The start time of `pid` as a canonical, platform-tagged string (`linux:<ticks>`,
 * `ps:<epoch seconds UTC>`, `win32:<ISO-8601 UTC>`), or null. Never throws.
 * @param {number} pid
 * @param {{ platform?: string, exec?: typeof execFileSync, readFile?: (p: string) => string }} [o]
 */
export function readProcessStartTime(pid, { platform = process.platform, exec = execFileSync, readFile = (p) => readFileSync(p, "utf8"), env = process.env } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (platform === "linux") {
      const stat = readFile(`/proc/${pid}/stat`);
      // `pid (comm) state ppid …`: comm may contain spaces / parens, so split after the LAST `)`.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      const ticks = fields[19]; // field 22 overall (fields here start at field 3, `state`)
      return /^\d+$/.test(ticks ?? "") ? `linux:${ticks}` : null;
    }
    if (platform === "win32") {
      const out = powershell(exec, `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`);
      return out ? `win32:${out}` : null;
    }
    // `lstart` text depends on TZ / locale (and DST): pin both, then parse it into epoch
    // seconds. Anything that does not parse is unreadable (null → "unknown", never "gone").
    const out = String(exec("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", timeout: IDENTITY_TIMEOUT_MS, env: { ...env, TZ: "UTC", LC_ALL: "C", LANG: "C" },
    })).trim();
    const epoch = parseCLstart(out);
    return epoch === null ? null : `ps:${epoch}`;
  } catch {
    return null;
  }
}

/**
 * `{ startTime, bootId }` of a live pid (either field may be null when unreadable). Never throws.
 * @param {number} pid
 */
export function readProcessIdentity(pid, o = {}) {
  return { startTime: readProcessStartTime(pid, o), bootId: readBootId(o) };
}

/**
 * Compare a recorded `{ startTime, bootId }` with the live process at that pid:
 *  - `same`: both recorded fields are present and equal the live ones;
 *  - `different`: a field is readable on both sides and differs (another boot, or the pid was
 *    reused by another process) — the recorded process is provably gone;
 *  - `unknown`: anything less (a legacy record without the fields, an unreadable probe).
 * @param {{ startTime?: string|null, bootId?: string|null }|null|undefined} recorded
 * @param {{ startTime?: string|null, bootId?: string|null }|null|undefined} live
 */
export function compareProcessIdentity(recorded, live) {
  const r = recorded ?? {};
  const l = live ?? {};
  // A start time is only comparable in its canonical form: a non-canonical (legacy, garbled,
  // locale-dependent) value on either side is unknown — alive / busy, never "gone".
  const rStart = isCanonicalStartTime(r.startTime) ? r.startTime : null;
  const lStart = isCanonicalStartTime(l.startTime) ? l.startTime : null;
  if (r.bootId && l.bootId && r.bootId !== l.bootId) return "different";
  if (rStart && lStart && rStart !== lStart) return "different";
  if (r.bootId && l.bootId && rStart && lStart) return "same";
  return "unknown";
}

/**
 * Who `pid` is, relative to the worker `command` that was recorded for it:
 *  - `gone`: no such process;
 *  - `match`: alive and verifiably that worker (POSIX: its own process-group leader whose
 *    args name the command; Windows: the image is the command, or `cmd.exe` for a
 *    `.cmd` / `.bat` shim — the pid a shim launch records);
 *  - `unknown`: alive, but the identity cannot be confirmed (pid reuse, a probe failure).
 * Callers that guard a writer must treat `unknown` as alive (never as gone).
 */
export function identifyPid(pid, command, { platform = process.platform, exec = execFileSync, isAlive = isPidAlive,
  expected = null, readIdentity = (p) => readProcessIdentity(p, { platform, exec }) } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "gone";
  if (!isAlive(pid)) return "gone";
  // `expected` = the recorded { startTime, bootId }: a different boot or start time means the
  // recorded process is gone and the pid now belongs to someone else; without a full match
  // the identity is at best `unknown` (never killed).
  let identityProven = true;
  if (expected && (expected.startTime || expected.bootId)) {
    const verdict = compareProcessIdentity(expected, readIdentity(pid));
    if (verdict === "different") return "gone";
    identityProven = verdict === "same";
  }
  const result = identifyByCommand(pid, command, { platform, exec, isAlive });
  return result === "match" && !identityProven ? "unknown" : result;
}

function identifyByCommand(pid, command, { platform, exec, isAlive }) {
  const raw = basename(String(command || "").replace(/\\/g, "/"));
  const shim = /\.(cmd|bat)$/i.test(raw);
  const name = raw.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  try {
    if (platform === "win32") {
      const out = String(exec("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5_000 })).toLowerCase();
      if (!out.includes(`"${pid}"`)) return "gone";
      const image = (out.match(/^"([^"]*)"/m)?.[1] ?? "").replace(/\.exe$/, "");
      if (!name || image === name || (shim && image === "cmd")) return "match";
      return "unknown";
    }
    const out = String(exec("ps", ["-o", "pgid=", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 })).trim();
    if (!out) return isAlive(pid) ? "unknown" : "gone";
    const [pgid, ...args] = out.split(/\s+/);
    // The worker was spawned detached (its own process-group leader).
    return Number(pgid) === pid && (!name || args.join(" ").toLowerCase().includes(name)) ? "match" : "unknown";
  } catch {
    return isAlive(pid) ? "unknown" : "gone";
  }
}

/** True when `pid` is alive and is (by its command line) the worker this record started. */
export function defaultInspectPid(pid, command, { platform = process.platform, exec = execFileSync } = {}) {
  return identifyPid(pid, command, { platform, exec, isAlive: () => true }) === "match";
}

function defaultKillPid(pid, { platform = process.platform, exec = execFileSync } = {}) {
  try {
    if (platform === "win32") {
      exec("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch { /* already gone */ }
}

/** Signal-0 liveness; EPERM (alive, not ours) counts as alive. */
export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * On daemon start: every attempt this agent recorded as started is killed if its process is
 * still alive and provably the worker, then reported `exit` with reason daemon_restart, so
 * the server retries it as a new attempt instead of waiting for the heartbeat grace.
 *
 * Kill rule (readonly and writable alike): the pid is alive, its live `{ startTime, bootId }`
 * equals the recorded pair (compareProcessIdentity `same`), the command check passes
 * (inspectPid) and, for writable, the worktree lock still names it (confirmOwner).
 *  - An entry from another boot is never killed: a reboot ended the process, so it is
 *    reported pidGone without touching whatever now has that pid.
 *  - A live pid whose start time differs was reused: the recorded worker is gone (pidGone),
 *    the other process is left alone.
 *  - Anything unconfirmed is neither killed nor reported gone (a writable retry keeps waiting).
 * An entry stays recorded until its exit AND any delivered-SHA verify settled.
 */
export async function reconcileSwarmAttemptsOnStart({ store, agentUuid, rest, logger = NOOP_LOGGER,
  inspectPid = defaultInspectPid, killPid = defaultKillPid, isAlive = isPidAlive,
  readIdentity = readProcessIdentity, bootId = readBootId,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), killWaitMs = 5_000, reportOptions = {},
  confirmOwner = () => true, verifyDelivery = null }) {
  const entries = store.list(agentUuid);
  const outcomes = [];
  let currentBoot;
  try { currentBoot = typeof bootId === "function" ? bootId() : bootId; } catch { currentBoot = null; }
  for (const entry of entries) {
    let pidGone;
    let proven = false;
    if (entry.bootId && currentBoot && entry.bootId !== currentBoot) {
      logger.info(`[Chorus] swarm attempt ${entry.attemptUuid} was started before the last reboot — nothing to kill`);
      pidGone = true;
    } else {
      pidGone = !isAlive(entry.pid);
      if (!pidGone) {
        let live = null;
        try { live = readIdentity(entry.pid); } catch { /* unreadable = unconfirmed */ }
        const verdict = compareProcessIdentity({ startTime: entry.startTime ?? null, bootId: entry.bootId ?? null }, live);
        if (verdict === "different") {
          logger.info(`[Chorus] swarm attempt ${entry.attemptUuid}: pid ${entry.pid} now belongs to another process — not killed`);
          pidGone = true;
        } else {
          proven = verdict === "same";
        }
      }
    }
    if (!pidGone && proven && inspectPid(entry.pid, entry.command) && confirmOwner(entry)) {
      logger.warn(`[Chorus] swarm attempt ${entry.attemptUuid} outlived the previous daemon (pid ${entry.pid}) — killing it`);
      killPid(entry.pid);
      const deadline = Date.now() + killWaitMs;
      while (isAlive(entry.pid) && Date.now() < deadline) await sleep(100);
      pidGone = !isAlive(entry.pid);
    }
    const settled = await reportSwarmExit(rest, entry.attemptUuid,
      { exitReason: "daemon_restart", pidGone, connectionUuid: entry.connectionUuid }, {
        logger, ...reportOptions,
        // The previous daemon may have died before verifying the delivered commit.
        ...(verifyDelivery && pidGone ? { onAccepted: (data) => verifyDelivery(entry, data?.verify ?? null) } : {}),
      });
    if (settled && pidGone) store.remove(entry.attemptUuid);
    outcomes.push({ attemptUuid: entry.attemptUuid, pidGone, settled });
  }
  return outcomes;
}
