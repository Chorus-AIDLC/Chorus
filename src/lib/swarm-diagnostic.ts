// src/lib/swarm-diagnostic.ts
// add-swarm-cross-agent-delegation §7 — the redacted exit diagnostic of a failed / timed
// out / lost / revoked swarm attempt. Run events are readable by every project member who
// can see the run, so the summary (the daemon's stderr tail) is redacted before it is
// stored: Chorus tokens (`chw_` / `cho_`, Bearer), `KEY=value` environment pairs and
// absolute paths outside the attempt's worktree are stripped, then the text is cut to
// SWARM_DIAGNOSTIC_LIMIT characters. The daemon applies the same rules before sending
// (cli/swarm-worker.mjs `redactSwarmDiagnostic`); the server never trusts that.
//
// Dependency-free on purpose (pure string work, unit-testable).

export const SWARM_DIAGNOSTIC_LIMIT = 500;
const MAX_SIGNAL_LENGTH = 50;
const MAX_REASON_LENGTH = 100;
/** Bound the raw input before running the regexes (the daemon sends at most 8000 chars). */
const MAX_RAW_INPUT = 16_000;

export const REDACTED = "[redacted]";
export const REDACTED_PATH = "[path]";

export interface SwarmExitDiagnostic {
  exitCode: number | null;
  signal: string | null;
  reason: string;
  summary: string | null;
}

/** What the daemon reports with its exit (all optional, loosely typed: client input). */
export interface DaemonExitWakeError {
  message?: unknown;
  details?: unknown;
  exitCode?: unknown;
  signal?: unknown;
}

const CONTROL_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
const TOKEN_RE = /\b(?:cho|chw)_[A-Za-z0-9_-]+/g;
const BEARER_RE = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
// `KEY=value` / `export KEY="value"` — keys are env-style (upper-case, digits, underscores).
const ENV_PAIR_RE = /\b([A-Z_][A-Z0-9_]+)=(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'`]+)/g;
// An absolute path: POSIX `/a/b`, home `~/a`, or Windows `C:\a` / `C:/a`. It must start the
// text or follow a separator — never inside a URL (`https://host/x`) or a relative path —
// and a name character must follow the first slash (a lone "a / b" is not a path).
const PATH_RE = /(^|[\s"'`(=,[{<])((?:~|[A-Za-z]:)?[\\/][A-Za-z0-9._~@+-][^\s"'`()<>,;\]}]*)/g;

function normalizeRoot(root: string): string {
  return root.replace(/\\/g, "/").replace(/\/+$/, "");
}

function insideRoot(path: string, roots: readonly string[]): boolean {
  const normalized = path.replace(/\\/g, "/");
  return roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

/**
 * Redact one diagnostic text. `allowedRoots` are the attempt's worktree (writable) or
 * working directory (readonly): paths inside them stay, every other absolute path becomes
 * `[path]`. Returns null for empty input.
 */
export function redactDiagnostic(
  text: unknown,
  options: { allowedRoots?: ReadonlyArray<string | null | undefined>; limit?: number } = {},
): string | null {
  if (typeof text !== "string") return null;
  const roots = (options.allowedRoots ?? [])
    .filter((root): root is string => typeof root === "string" && root.trim().length > 1)
    .map((root) => normalizeRoot(root.trim()))
    .filter((root) => root.length > 0);
  const limit = options.limit ?? SWARM_DIAGNOSTIC_LIMIT;
  const cleaned = text
    .slice(-MAX_RAW_INPUT)
    .replace(CONTROL_RE, "")
    .replace(TOKEN_RE, REDACTED)
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(ENV_PAIR_RE, (_match, key: string) => `${key}=${REDACTED}`)
    .replace(PATH_RE, (_match, lead: string, path: string) => `${lead}${insideRoot(path, roots) ? path : REDACTED_PATH}`)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

/**
 * The event diagnostic of an ended attempt. `wakeError` is the daemon's report (exit
 * code, signal, message, stderr tail); a server-side end (lost / timed out / revoked)
 * passes none and gets `{ exitCode: null, signal: null, summary: null }` plus its reason.
 */
export function buildSwarmDiagnostic(input: {
  reason: string;
  wakeError?: DaemonExitWakeError | null;
  allowedRoots?: ReadonlyArray<string | null | undefined>;
}): SwarmExitDiagnostic {
  const raw = input.wakeError && typeof input.wakeError === "object" ? input.wakeError : null;
  const exitCode = typeof raw?.exitCode === "number" && Number.isSafeInteger(raw.exitCode) ? raw.exitCode : null;
  const signal = typeof raw?.signal === "string" && /^[A-Za-z0-9_+-]{1,50}$/.test(raw.signal.trim())
    ? raw.signal.trim().slice(0, MAX_SIGNAL_LENGTH)
    : null;
  const message = typeof raw?.message === "string" ? raw.message.trim() : "";
  const details = typeof raw?.details === "string" ? raw.details.trim() : "";
  // The message first (the classified error), then the stderr tail. The daemon's details
  // usually already start with the message (`<message>\n\n<stderr>`): never say it twice.
  const text = !details ? message : !message || details.startsWith(message) ? details : `${message}\n${details}`;
  return {
    exitCode,
    signal,
    reason: input.reason.slice(0, MAX_REASON_LENGTH),
    summary: redactDiagnostic(text, { allowedRoots: input.allowedRoots }),
  };
}
