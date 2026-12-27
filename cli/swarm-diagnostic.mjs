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
//   3. secret-ish keys (`password`, `secret`, `token`, `api_key`, …, any case) with `=` /
//      `:` keep their key and lose their value; so do env-style `KEY=value` pairs;
//   4. absolute paths (POSIX, `~/`, Windows drive or UNC, and `file://` URLs), whatever
//      character precedes them, become `[path]` unless — after resolving `.` / `..` — they
//      lie inside an allowed root (the attempt's worktree / working directory);
//   5. at most `limit` characters (`tail: true` keeps the END — a stderr tail).
//
// Plain dependency-free ESM (published with the CLI; also imported by the Next.js server).

import { posix } from "node:path";

export const SWARM_DIAGNOSTIC_LIMIT = 500;
export const REDACTED = "[redacted]";
export const REDACTED_PATH = "[path]";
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
// A key that names a secret, any case, with its separator; the value goes.
const SECRET_KEY_RE = new RegExp(
  String.raw`(["']?\b[A-Za-z0-9_.-]*(?:passw(?:or)?d|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|session[_-]?id|cookie|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)` +
  String.raw`("[^"\n]*"?|'[^'\n]*'?|[^\s,;"'\x60&]+)`,
  "gi",
);
// Env-style `KEY=value` / `export K="v"` (upper-case keys, single letters included).
const ENV_PAIR_RE = /\b([A-Z_][A-Z0-9_]*)=("[^"\n]*"?|'[^'\n]*'?|[^\s"'`]+)/g;
// A URL: `file://` URLs are paths; any other keeps its host / path but loses its userinfo.
const URL_RE = /\b([A-Za-z][A-Za-z0-9+.-]*):\/\/([^\s"'`<>]*)/g;
// An absolute path: `/a`, `\a`, `~/a`, `C:\a`, `C:/a`, `\\host\share` — whatever precedes
// it, except a path-name character (`src/a.ts` stays: it is relative).
const PATH_RE = /(?<![A-Za-z0-9._~@+\-/\\])(?:~|[A-Za-z]:)?(?:[\\/]{1,2})(?=[^\s\\/])[^\s"'`()<>,;|\]}]*/g;

/** Posix-normalised, `..` resolved; null for anything that cannot be an absolute path. */
function resolveAbsolute(path) {
  let p = String(path).replace(/\\/g, "/");
  if (/^[A-Za-z]:/.test(p)) p = `/${p[0].toLowerCase()}:${p.slice(2)}`;
  else if (p.startsWith("~")) return null; // a home path is never inside a worktree
  if (!p.startsWith("/")) return null;
  const normalized = posix.normalize(p.replace(/^\/{2,}/, "/"));
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function normalizeRoots(allowedRoots) {
  return (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter((root) => typeof root === "string" && root.trim().length > 1)
    .map((root) => resolveAbsolute(root.trim()))
    .filter((root) => root && root !== "/");
}

function insideRoots(path, roots) {
  const resolved = resolveAbsolute(path);
  if (!resolved) return false;
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}/`));
}

/** Strip a path-like match of its trailing `:line:col` / punctuation before the inside check. */
function pathCore(match) {
  return match.replace(/(?::\d+)+$/, "").replace(/[.:]+$/, "");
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
  const keepPath = (path) => (insideRoots(pathCore(path), roots) ? path : REDACTED_PATH);
  const cleaned = text
    .slice(-MAX_RAW_INPUT)
    .replace(CONTROL_RE, "")
    .replace(CHORUS_TOKEN_RE, REDACTED)
    .replace(PROVIDER_TOKEN_RE, REDACTED)
    .replace(AUTH_HEADER_RE, (_m, head, scheme) => `${head}${scheme ? `${scheme} ` : ""}${REDACTED}`)
    .replace(AUTH_SCHEME_RE, (_m, scheme) => `${scheme} ${REDACTED}`)
    .replace(SECRET_KEY_RE, (match, head, value) => (
      // Already redacted, or the scheme word of an (already redacted) Authorization value.
      value.startsWith(REDACTED) || /^(?:bearer|basic|token|digest)$/i.test(value) ? match : `${head}${REDACTED}`))
    .replace(ENV_PAIR_RE, (_m, key) => `${key}=${REDACTED}`)
    .replace(URL_RE, (match, scheme, rest) => {
      if (scheme.toLowerCase() === "file") {
        // file:///abs, file://host/share, file:///C:/x
        const path = rest.startsWith("/") ? rest : `//${rest}`;
        return insideRoots(pathCore(decodeURIComponentSafe(path)), roots) ? match : REDACTED_PATH;
      }
      // Keep the host and path; userinfo (user:pass@) is a credential.
      return `${scheme}://${rest.replace(/^[^/@]*@/, `${REDACTED}@`)}`;
    })
    .replace(PATH_RE, (match, offset, whole) => {
      // The `//host/a` of a kept URL (`https://host/a`) is not a filesystem path.
      if (match.startsWith("//") && /[A-Za-z][A-Za-z0-9+.-]*:$/.test(whole.slice(0, offset))) return match;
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
  const sig = typeof wakeError?.signal === "string" && wakeError.signal ? wakeError.signal
    : typeof signal === "string" && signal ? signal : null;
  const message = redactSwarmDiagnostic(wakeError?.message, { allowedRoots });
  const details = redactSwarmDiagnostic(wakeError?.details, { allowedRoots, tail: true });
  if (code === null && sig === null && !message && !details) return null;
  return {
    exitCode: code,
    signal: sig && /^[A-Za-z0-9_+-]{1,50}$/.test(sig) ? sig : null,
    ...(message ? { message } : {}),
    ...(details ? { details } : {}),
  };
}
