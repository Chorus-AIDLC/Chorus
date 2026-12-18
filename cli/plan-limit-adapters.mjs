// Plan-limit adapters: provider rate-limit frames -> the C1 snapshot that rides turnAdvance.
// Each adapter returns null on input it cannot parse; it never throws or invents a value.

const CODEX_WINDOW_BY_MINUTES = new Map([[300, "five_hour"], [10080, "seven_day"]]);
const CLAUDE_WINDOWS = ["five_hour", "seven_day"];
const CODEX_PLAN_LIMIT_ID = "codex";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function malformed() {
  throw new TypeError("malformed rate-limit value");
}

function isoFromEpochSeconds(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) malformed();
  return new Date(value * 1000).toISOString();
}

function percent(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) malformed();
  // 0.35 * 100 is 35.00000000000001; keep two decimals.
  return Math.round(value * 100) / 100;
}

function status(value) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= 60 ? value : malformed();
}

function observedAtIso(observedAt) {
  const date = observedAt instanceof Date ? observedAt : new Date(observedAt ?? Date.now());
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Copy `next`'s keys onto `base`, skipping null/undefined values (they never clear a value). */
function assignDefined(base, next) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(next)) if (value !== null && value !== undefined) merged[key] = value;
  return merged;
}

/**
 * Claude Code stream `rate_limit_event` (or its `rate_limit_info`) -> C1 for a daemon wake.
 * @param {unknown} frame
 * @param {{ observedAt?: Date|string|number, credentialKind?: "daemon"|"seat" }} [opts]
 * @returns {object|null}
 */
export function claudeStreamLimitsAdapter(frame, opts = {}) {
  try {
    const info = isObject(frame) && frame.type === "rate_limit_event" ? frame.rate_limit_info : frame;
    if (!isObject(info) || !isObject(info.unifiedWindows)) return null;
    const windows = [];
    for (const name of CLAUDE_WINDOWS) {
      const raw = info.unifiedWindows[name];
      if (raw === undefined || raw === null) continue;
      if (!isObject(raw) || !Number.isFinite(raw.utilization)) malformed();
      windows.push({
        window: name,
        // Over the limit or in overage, utilization can exceed 1; report it as 100%.
        usedPercent: percent(Math.min(raw.utilization, 1) * 100),
        resetsAt: isoFromEpochSeconds(raw.resetsAt),
        status: status(raw.status),
      });
    }
    const observedAt = observedAtIso(opts.observedAt);
    if (windows.length === 0 || !observedAt) return null;
    return { credentialKind: opts.credentialKind ?? "daemon", source: "claude_code", observedAt, windows };
  } catch {
    return null;
  }
}

/**
 * Merge a sparse Codex `account/rateLimits/updated` RateLimitSnapshot into the last one.
 * Per the v2 protocol, a null field in an update does not clear a value seen earlier.
 * A snapshot for a different `limitId` replaces rather than merges.
 * @param {object|null} previous
 * @param {unknown} update
 * @returns {object|null}
 */
export function mergeCodexRateLimitSnapshot(previous, update) {
  if (!isObject(update)) return previous ?? null;
  const base = isObject(previous) && (update.limitId == null || previous.limitId == null || update.limitId === previous.limitId)
    ? previous : {};
  const merged = assignDefined(base, update);
  for (const slot of ["primary", "secondary"]) {
    const next = update[slot];
    if (isObject(next)) merged[slot] = isObject(base[slot]) ? assignDefined(base[slot], next) : { ...next };
    else if (slot in base || slot in update) merged[slot] = isObject(base[slot]) ? base[slot] : null;
  }
  return merged;
}

/**
 * Tracks one wake's `account/rateLimits/updated` notifications for the Codex plan bucket
 * (`limitId` "codex" or absent); other buckets, e.g. per-model limits, are ignored.
 * @param {{ now?: () => Date }} [opts]
 */
export function createCodexRateLimitTracker({ now = () => new Date() } = {}) {
  let latest = null;
  return {
    /** @returns {boolean} whether the message was a rate-limit update */
    accept(message) {
      if (message?.method !== "account/rateLimits/updated" || Object.hasOwn(message, "id")) return false;
      const update = message.params?.rateLimits;
      if (!isObject(update) || (update.limitId != null && update.limitId !== CODEX_PLAN_LIMIT_ID)) return false;
      latest = { snapshot: mergeCodexRateLimitSnapshot(latest?.snapshot ?? null, update), observedAt: now() };
      return true;
    },
    /** @returns {{ snapshot: object, observedAt: Date }|null} */
    snapshot() {
      return latest;
    },
  };
}

/**
 * Codex RateLimitSnapshot (merged) -> C1. Windows map by `windowDurationMins`
 * (300 five_hour, 10080 seven_day); any other duration is dropped.
 * @param {unknown} snapshot
 * @param {{ observedAt?: Date|string|number }} [opts]
 * @returns {object|null}
 */
export function codexLimitsAdapter(snapshot, opts = {}) {
  try {
    if (!isObject(snapshot)) return null;
    const windows = [];
    for (const slot of ["primary", "secondary"]) {
      const raw = snapshot[slot];
      if (raw === undefined || raw === null) continue;
      if (!isObject(raw)) malformed();
      const name = CODEX_WINDOW_BY_MINUTES.get(raw.windowDurationMins);
      if (!name) continue;
      if (windows.some((w) => w.window === name)) malformed();
      windows.push({ window: name, usedPercent: percent(raw.usedPercent), resetsAt: isoFromEpochSeconds(raw.resetsAt), status: null });
    }
    const observedAt = observedAtIso(opts.observedAt);
    if (windows.length === 0 || !observedAt) return null;
    return { credentialKind: "codex", source: "codex", observedAt, windows };
  } catch {
    return null;
  }
}
