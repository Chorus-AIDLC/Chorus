// src/lib/swarm-diagnostic.ts
// add-swarm-cross-agent-delegation §7 — the redacted exit diagnostic of a failed / timed
// out / lost / revoked swarm attempt. Run events are readable by every project member who
// can see the run, so the summary (the daemon's stderr tail) is redacted again here before
// it is stored — the daemon's own pass is never trusted. The redaction itself lives in ONE
// place, the dependency-free cli/swarm-diagnostic.mjs (the daemon uses it before sending):
// credentials and secret-ish keys, env `KEY=value` pairs, absolute paths outside the
// attempt's worktree (after resolving `..`), then SWARM_DIAGNOSTIC_LIMIT characters.

import {
  REDACTED,
  REDACTED_PATH,
  SWARM_DIAGNOSTIC_LIMIT,
  redactSwarmDiagnostic,
} from "../../cli/swarm-diagnostic.mjs";

export { REDACTED, REDACTED_PATH, SWARM_DIAGNOSTIC_LIMIT };

const MAX_SIGNAL_LENGTH = 50;
const MAX_REASON_LENGTH = 100;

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

/**
 * Redact one diagnostic text. `allowedRoots` are the attempt's worktree (writable) or
 * working directory (readonly): paths inside them stay, every other absolute path becomes
 * `[path]`. Returns null for empty input.
 */
export function redactDiagnostic(
  text: unknown,
  options: { allowedRoots?: ReadonlyArray<string | null | undefined>; limit?: number } = {},
): string | null {
  return redactSwarmDiagnostic(text, {
    allowedRoots: options.allowedRoots ?? [],
    ...(options.limit ? { limit: options.limit } : {}),
  });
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
