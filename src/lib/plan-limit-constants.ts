// src/lib/plan-limit-constants.ts
// Plan-limit enums shared by the server service and the Agents page (no server imports).

export const CREDENTIAL_KINDS = ["daemon", "seat", "codex"] as const;
export const PLAN_LIMIT_WINDOWS = ["five_hour", "seven_day"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
export type PlanLimitWindow = (typeof PLAN_LIMIT_WINDOWS)[number];

/** A reading older than this no longer describes the window. */
export const PLAN_LIMIT_STALE_MS = 6 * 60 * 60 * 1000;

/** A reading older than this is no longer shown; it stays stored until the 14-day cleanup. */
export const PLAN_LIMIT_EXPIRY_MS = 24 * 60 * 60 * 1000;
