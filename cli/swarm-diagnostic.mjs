// cli/swarm-diagnostic.mjs
// add-swarm-cross-agent-delegation §7 — the ONE redaction of a swarm attempt's exit
// diagnostic, shared by the daemon (cli/swarm-worker.mjs, before the exit report leaves
// the machine) and the server (src/lib/swarm-diagnostic.ts, before the event is stored —
// it never trusts the daemon's pass). Run events are readable by every project member who
// can see the run, so the summary must carry no secret and no path outside the worktree.
//
// Rules, in order:
//   1. terminal control sequences are dropped;
//   2. credentials: Chorus `chw_` / `cho_` tokens, `Authorization` / `Bearer` / `Basic`
//      values, common provider tokens (GitHub, OpenAI / Anthropic `sk-`, Slack `xox*`,
//      AWS `AKIA` / `ASIA`, Google `AIza`, GitLab `glpat-`, JWTs) and URL userinfo;
//   3. multi-line secrets: PEM blocks (`-----BEGIN …-----` to its END, or to the end of the
//      text when truncated) and base64 / base64url runs (≥ 32 chars mixing upper, lower and
//      digits — not a git SHA or a hex hash), a run continued over several lines (a PEM
//      body whose header was cut off by the stderr tail) collapsing into ONE `[redacted]`;
//   4. secret-ish keys (`password`, `secret`, `token`, `api_key`, …, any case) with `=` /
//      `:` keep their key and lose their value; so do env-style `KEY=value` pairs — any key
//      with an upper-case letter or `_` (`DB_PASS`, `Db_Pass`, `myToken`), or any key after
//      `export` / `set` / `env` — UNLESS the key is on a small diagnostic allow-list
//      (`exit_code`, `status_code`, `max*`, `*_count`, `*_ms`, `NODE_ENV`, `request_id`, …),
//      names no secret (`pw`, `pin`, `otp`, `mfa`, `auth`, `verify`, …) and the value is a
//      short number or a simple word. A quoted value loses
//      everything up to its closing quote, over newlines (an unterminated quote: the rest of
//      its line);
//   5. absolute paths (POSIX, `~/`, Windows drive or UNC, and `file://` URLs) after any
//      non-path-name character become `[path]` unless the token — split at `:` / `=`, so
//      each entry of a PATH-style list is checked on its own, and with `.` / `..` resolved
//      — lies inside an allowed root (the attempt's worktree / working directory).
//      Conservative: whatever is not provably inside is redacted;
//   6. at most `limit` characters (`tail: true` keeps the END — a stderr tail).
//
// Plain dependency-free ESM (published with the CLI; also imported by the Next.js server).

import { posix } from "node:path";

export const SWARM_DIAGNOSTIC_LIMIT = 500;
export const REDACTED = "[redacted]";
export const REDACTED_PATH = "[path]";
/** The value published for an exit reason / signal that is not in the known set. */
export const OTHER = "other";

/**
 * Every exit reason a daemon reports (cli/waker.mjs `classifySwarmExit` / kill reasons /
 * prepare and worktree errors / reconcile). A run event only ever carries one of these, or
 * `other` — the raw string never reaches a project-visible event.
 */
export const SWARM_EXIT_REASONS = Object.freeze([
  "exited", "crashed", "crash", "interrupted", "daemon_shutdown", "daemon_restart", "spawn_failed",
  "budget_exceeded", "deadline_exceeded", "superseded", "token_revoked", "invalid_cwd",
  "prepare_failed", "token_unavailable", "unsupported_backend", "worktree_unavailable",
  "writable_requires_yolo", "attempt_already_running", "base_sha_unavailable", "not_a_git_repo",
  "start_head_diverged", "worktree_busy", "worktree_conflict", "worktree_dirty",
  // Server-defined dispatch / authority ends: never collapsed to `other` if echoed back.
  "no_capable_daemon", "executor_repo_mismatch", "executor_revoked",
]);
const EXIT_REASON_SET = new Set(SWARM_EXIT_REASONS);

/** The process signals a diagnostic may name; any other value becomes `other`. */
export const SWARM_SIGNALS = Object.freeze([
  "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGIOT", "SIGBUS", "SIGFPE",
  "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT",
  "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU",
  "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPOLL", "SIGPWR", "SIGSYS",
  "SIGBREAK", "SIGEMT", "SIGINFO", "SIGLOST",
]);
const SIGNAL_SET = new Set(SWARM_SIGNALS);

/**
 * A daemon-reported exit reason as a known code: blank → `exited` (the phase-1 default),
 * a known code as is, anything else → `other`.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeSwarmExitReason(raw) {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (!reason) return "exited";
  return EXIT_REASON_SET.has(reason) ? reason : OTHER;
}

/**
 * A process signal from the fixed enum: none (null / blank / not a string) → null, a known
 * signal (any case) as its upper-case name, anything else → `other`.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizeSwarmSignal(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const signal = raw.trim().toUpperCase();
  return SIGNAL_SET.has(signal) ? signal : OTHER;
}

/** Bound the raw input before running the regexes (the spawner keeps ≤ 8000 chars). */
const MAX_RAW_INPUT = 16_000;

const CONTROL_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
const CHORUS_TOKEN_RE = /\b(?:cho|chw)_[A-Za-z0-9_-]+/g;
const PROVIDER_TOKEN_RE = new RegExp([
  String.raw`\bgh[pousr]_[A-Za-z0-9]{10,}`,
  String.raw`\bgithub_pat_[A-Za-z0-9_]{10,}`,
  String.raw`\bsk-ant-[A-Za-z0-9_-]{8,}`,
  String.raw`\bsk-[A-Za-z0-9_-]{16,}`,
  String.raw`\bxox[abposr]-[A-Za-z0-9-]{8,}`,
  String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`\bAIza[0-9A-Za-z_-]{30,}`,
  String.raw`\bglpat-[A-Za-z0-9_-]{16,}`,
  String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+`,
].join("|"), "g");
// `Authorization: Basic …`, `Bearer …`, `Proxy-Authorization: Token …`.
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest)\s+)?[^\s"',;]+/gi;
const AUTH_SCHEME_RE = /\b(bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi;
// A PEM block (private key, certificate, …): everything to its END line; a block cut off
// by the length bound runs to the end of the text.
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{1,64}-----[\s\S]*?(?:-----END [A-Z0-9 ]{1,64}-----|$)/g;
// A base64 / base64url run, `=` padding included; isSecretRun decides. A run may follow `=`
// (`sig=…`, `--key=…`, `x=…`): only base64 body characters before it extend the run.
const BASE64_RUN_RE = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/=_-])/g;
// Sentinel for a redacted base64 run while its continuation lines are folded into it (the
// control characters were stripped before, so it never collides with input).
const B64_MARK = "\u0000b64\u0000";
// A quoted value runs to its closing quote across newlines (multi-line secrets); an
// unterminated one to the end of its line.
const QUOTED = String.raw`"[^"]*"|"[^"\n]*|'[^']*'|'[^'\n]*`;
const VALUE = String.raw`(${QUOTED}|[^\s,;"'\x60&]+)`;
// A key that names a secret, any case, with its separator; the value goes.
const SECRET_KEY_RE = new RegExp(
  String.raw`(["']?\b[A-Za-z0-9_.-]*(?:passw(?:or)?d|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|session[_-]?id|cookie|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)` +
  VALUE,
  "gi",
);
// Env-style `KEY=value` / `export k="v"`: see rule 4 for which keys count.
const ENV_PAIR_RE = new RegExp(String.raw`(\b(?:export|set|env)[ \t]+)?\b([A-Za-z_][A-Za-z0-9_]*)=(${QUOTED}|[^\s"'\x60]+)`, "g");
// An env key that may name a secret (broader than SECRET_KEY_RE: `DB_PASS`, `Db_Pw`,
// `signingKey`, `MFA_CODE`, `PIN`). Checked first: it always wins over the allow-list.
const SECRETISH_NAME_RE = /pass|pwd|pw|secret|token|key|auth|cred|sig|session|cookie|priv|salt|otp|mfa|2fa|pin|verify|cert|conn|dsn/i;
// The ONLY keys whose value may stay readable (matched on the snake_case form, so
// `maxTurns` is `max_turns`): process / HTTP status, limits and counters, timings, ports,
// environment / mode names and request / trace ids. Every other key's value is redacted.
const NUMERIC_KEY_RE = new RegExp([
  String.raw`^(?:exit_code|status_code|timeout|retries|attempts?|pid|port)$`,
  String.raw`^max(?:_|$)`,
  String.raw`_(?:count|ms|sec)$`,
].join("|"));
// Keys whose value may be a word — but only a word from a fixed vocabulary, so a
// password-like value under `ENV=` / `LEVEL=` is still redacted.
const WORD_KEY_RE = /^(?:status|node_env|env|mode|level)$/;
const WORD_VALUES = new Set([
  "production", "prod", "development", "dev", "test", "staging", "local",
  "debug", "info", "warn", "warning", "error", "fatal", "trace", "silent",
  "readonly", "writable", "yolo", "chorus", "ok", "failed", "success", "timeout", "killed",
]);
// Ids that are kept only when they look like a uuid / hex id.
const ID_KEY_RE = /^(?:request_id|trace_id)$/;
const SHORT_NUMBER_RE = /^-?\d{1,6}(?:\.\d{1,3})?$/;
const HEX_ID_RE = /^[0-9a-f]{8}(?:-?[0-9a-f]{4}){0,3}-?[0-9a-f]{0,12}$/i;

/** `maxTurns` / `MAX_TURNS` / `Max_Turns` → `max_turns`. */
const snakeKey = (key) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/**
 * True only when an env-style pair is a plain diagnostic value (kept): a non-secret key from
 * the allow-list with a value of the expected shape — a short number for numeric keys, a word
 * from a fixed vocabulary for word keys, a hex / uuid id for id keys. A bare `code` key is never
 * kept (it can hold a one-time code). Anything else is redacted.
 */
function plainEnvPair(key, value) {
  if (SECRETISH_NAME_RE.test(key)) return false;
  const k = snakeKey(key);
  if (NUMERIC_KEY_RE.test(k)) return SHORT_NUMBER_RE.test(value);
  if (WORD_KEY_RE.test(k)) return WORD_VALUES.has(value.toLowerCase()) || (k === "status" && SHORT_NUMBER_RE.test(value));
  if (ID_KEY_RE.test(k)) return HEX_ID_RE.test(value);
  return false;
}
// A URL: `file://` URLs are paths; any other keeps its host / path but loses its userinfo.
const URL_RE = /\b([A-Za-z][A-Za-z0-9+.-]*):\/\/([^\s"'`<>()]*)/g;
const NETWORK_SCHEME_BEFORE_RE = /(?:^|[^A-Za-z0-9+.-])(?:https?|wss?|git|ssh|git\+ssh|ftps?|sftp):$/i;
// An absolute path: `/a`, `\a`, `~/a`, `C:\a`, `C:/a`, `\\host\share`. It may follow any
// character except a path-name one (`src/a.ts`, `./b`, `3/4` are relative / not paths).
// A path token never spans `:` or `=` — `/wt/lib:/home/x` (a PATH-style list) and
// `/wt/a=/home/x` are separate tokens, each checked on its own — and `:line:col` suffixes
// are left outside the token.
const PATH_STOP = String.raw`\s"'\x60()<>,;|\]}:=`;
const PATH_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9._~/\\])(?:~|[A-Za-z]:)?[\\/]{1,2}(?=[^${PATH_STOP}\\/])[^${PATH_STOP}]*`,
  "g",
);

/**
 * Posix-normalised with `.` / `..` resolved (percent-escapes decoded first); null for
 * anything that can never be inside a worktree: a relative path, `~`, or a UNC / `//host`
 * path.
 */
function resolveAbsolute(path) {
  let p = decodeURIComponentSafe(String(path)).replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(p)) p = `/${p[0].toLowerCase()}:${p.slice(2)}`;
  if (!p.startsWith("/") || p.startsWith("//")) return null;
  const normalized = posix.normalize(p);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function normalizeRoots(allowedRoots) {
  return (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter((root) => typeof root === "string" && root.trim().length > 1)
    .map((root) => resolveAbsolute(root.trim()))
    .filter((root) => root && root !== "/");
}

/** True only when the token, resolved as-is (trailing `..` / `.` included), lies in a root. */
function insideRoots(path, roots) {
  const resolved = resolveAbsolute(path);
  if (!resolved) return false;
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}/`));
}

/**
 * A `file://` URL is kept only when it names a local path whose EVERY path token is inside
 * a root (`file:///wt/a.mjs:10:5` yes; `file:///wt/a:/home/x`, `file://host/x` no).
 */
function fileUrlInside(rest, roots) {
  let path = decodeURIComponentSafe(rest);
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  const tokens = [...path.matchAll(PATH_RE)].map((m) => m[0]);
  return tokens.length > 0 && tokens.every((token) => insideRoots(token, roots)) && path.startsWith(tokens[0]);
}

/** A base64 run that looks random: mixes upper, lower and digits (≥ 2 each), long segments. */
function isSecretRun(run) {
  const count = (re) => (run.match(re) ?? []).length;
  if (count(/[A-Z]/g) < 2 || count(/[a-z]/g) < 2 || count(/[0-9]/g) < 2) return false;
  // `a/b/c` path-ish runs of short segments are not secrets; a random run is mostly one piece.
  return Math.max(...run.split("/").map((part) => part.length)) >= 16;
}

/**
 * Redact base64 runs, then fold every line that continues a redacted run (a pure base64
 * line, however short — the last line of a PEM body — or another redacted run) into it.
 */
function redactBase64(text) {
  const marked = text.replace(BASE64_RUN_RE, (run) => (isSecretRun(run) ? B64_MARK : run));
  if (!marked.includes(B64_MARK)) return text;
  const out = [];
  for (const line of marked.split("\n")) {
    const trimmed = line.trim();
    const previous = out.length ? out[out.length - 1].trimEnd() : "";
    if (previous.endsWith(B64_MARK) && (trimmed === B64_MARK || /^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed))) continue;
    out.push(line);
  }
  return out.join("\n").split(B64_MARK).join(REDACTED);
}

/**
 * Redact one diagnostic text (see the rules above). Returns null for empty / non-string
 * input.
 * @param {unknown} text
 * @param {{ allowedRoots?: ReadonlyArray<string|null|undefined>, limit?: number, tail?: boolean }} [options]
 * @returns {string|null}
 */
export function redactSwarmDiagnostic(text, { allowedRoots = [], limit = SWARM_DIAGNOSTIC_LIMIT, tail = false } = {}) {
  if (typeof text !== "string") return null;
  const roots = normalizeRoots(allowedRoots);
  const keepPath = (path) => (insideRoots(path, roots) ? path : REDACTED_PATH);
  const tokensGone = text
    .slice(-MAX_RAW_INPUT)
    .replace(CONTROL_RE, "")
    .replace(PEM_BLOCK_RE, REDACTED)
    .replace(CHORUS_TOKEN_RE, REDACTED)
    .replace(PROVIDER_TOKEN_RE, REDACTED);
  const cleaned = redactBase64(tokensGone)
    .replace(AUTH_HEADER_RE, (_m, head, scheme) => `${head}${scheme ? `${scheme} ` : ""}${REDACTED}`)
    .replace(AUTH_SCHEME_RE, (_m, scheme) => `${scheme} ${REDACTED}`)
    .replace(SECRET_KEY_RE, (match, head, value) => (
      // Already redacted, or the scheme word of an (already redacted) Authorization value.
      value.startsWith(REDACTED) || /^(?:bearer|basic|token|digest)$/i.test(value) ? match : `${head}${REDACTED}`))
    .replace(ENV_PAIR_RE, (match, prefix, key, value) => (
      value.startsWith(REDACTED) || (!prefix && !/[A-Z_]/.test(key)) || plainEnvPair(key, value)
        ? match : `${prefix ?? ""}${key}=${REDACTED}`))
    .replace(URL_RE, (match, scheme, rest) => {
      if (scheme.toLowerCase() === "file") return fileUrlInside(rest, roots) ? match : REDACTED_PATH;
      // Keep the host and path; userinfo (user:pass@) is a credential.
      return `${scheme}://${rest.replace(/^[^/@]*@/, `${REDACTED}@`)}`;
    })
    .replace(PATH_RE, (match, offset, whole) => {
      // The `//host/a` of a network URL (`https://host/a`) is not a filesystem path. Any
      // other `<word>://…` (e.g. `Error://home/x`) is treated as a path: redacted.
      if (match.startsWith("//") && NETWORK_SCHEME_BEFORE_RE.test(whole.slice(Math.max(0, offset - 12), offset))) return match;
      return keepPath(match);
    })
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= limit) return cleaned;
  return tail ? `…${cleaned.slice(-(limit - 1))}` : `${cleaned.slice(0, limit - 1)}…`;
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * The daemon's `wakeError` for a non-clean exit report: the process exit code / signal
 * plus the spawner's classified message and its stderr tail, each redacted and bounded.
 * Null when there is nothing to report.
 * @param {{ wakeError?: { message?: unknown, details?: unknown, exitCode?: unknown, signal?: unknown } | null,
 *   exitCode?: number|null, signal?: string|null, cwd?: string|null }} [input]
 * @returns {{ exitCode: number|null, signal: string|null, message?: string, details?: string } | null}
 */
export function swarmExitWakeError({ wakeError = null, exitCode = null, signal = null, cwd = null } = {}) {
  const allowedRoots = cwd ? [cwd] : [];
  const code = Number.isSafeInteger(wakeError?.exitCode) ? wakeError.exitCode : Number.isSafeInteger(exitCode) ? exitCode : null;
  const sig = normalizeSwarmSignal(wakeError?.signal) ?? normalizeSwarmSignal(signal);
  const message = redactSwarmDiagnostic(wakeError?.message, { allowedRoots });
  const details = redactSwarmDiagnostic(wakeError?.details, { allowedRoots, tail: true });
  if (code === null && sig === null && !message && !details) return null;
  return {
    exitCode: code,
    signal: sig,
    ...(message ? { message } : {}),
    ...(details ? { details } : {}),
  };
}
