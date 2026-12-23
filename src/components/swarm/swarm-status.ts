// src/components/swarm/swarm-status.ts
// State pill classes for swarm runs / workers / attempts. Light hue + explicit dark:
// pair for every pill (CLAUDE.md dark-theme rules) — these are status colors with no
// semantic token.

const GREY = "bg-[#ECEFF1] text-[#546E7A] dark:bg-[#22282b] dark:text-[#A7B6BE]";
const BLUE = "bg-[#E3F2FD] text-[#1565C0] dark:bg-[#132536] dark:text-[#7DB8F0]";
const AMBER = "bg-[#FFF3E0] text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]";
const GREEN = "bg-[#E8F5E9] text-[#2E7D32] dark:bg-[#14281a] dark:text-[#6FD19A]";
const RED = "bg-[#FFEBEE] text-[#C62828] dark:bg-[#331619] dark:text-[#F08078]";
const PURPLE = "bg-[#F3E5F5] text-[#7B1FA2] dark:bg-[#2A1830] dark:text-[#CE93D8]";

export const SWARM_PILL = { GREY, BLUE, AMBER, GREEN, RED, PURPLE } as const;

const RUN: Record<string, string> = {
  requested: AMBER,
  pending_confirmation: AMBER,
  running: BLUE,
  aggregating: PURPLE,
  completed: GREEN,
  partially_failed: AMBER,
  failed: RED,
  cancelled: GREY,
};

const WORKER: Record<string, string> = {
  pending: GREY,
  dispatched: BLUE,
  running: BLUE,
  retrying: AMBER,
  succeeded: GREEN,
  failed: RED,
  cancelled: GREY,
};

const ATTEMPT: Record<string, string> = {
  dispatched: GREY,
  received: AMBER,
  running: BLUE,
  succeeded: GREEN,
  failed: RED,
  timed_out: RED,
  lost: RED,
  cancelled: GREY,
  superseded: GREY,
};

export const runStatusClass = (status: string) => RUN[status] ?? GREY;
export const workerStatusClass = (status: string) => WORKER[status] ?? GREY;
export const attemptStatusClass = (status: string) => ATTEMPT[status] ?? GREY;

/** Event types the message board highlights as warnings / failures. */
const EVENT_TONE: Record<string, string> = {
  delivery_accepted: GREEN,
  worker_succeeded: GREEN,
  attempt_lost: RED,
  attempt_timed_out: RED,
  completed: GREEN,
  finalized: GREEN,
  confirmed: BLUE,
  request_created: AMBER,
  launched: BLUE,
  dispatched: BLUE,
  ack: BLUE,
  delivery_late: AMBER,
  delivery_verified: GREEN,
  delivery_unverified: RED,
  heartbeat_stalled: AMBER,
  budget_warning: AMBER,
  no_capable_daemon: AMBER,
  worktree_retained: AMBER,
  worktree_busy: AMBER,
  retry: AMBER,
  late_exit: AMBER,
  delivery_rejected_stale: RED,
  worker_failed: RED,
  conflict: RED,
  cancelled: GREY,
  worker_cancelled: GREY,
};

export const eventToneClass = (type: string) => EVENT_TONE[type] ?? GREY;

/** Known values: rendered through i18n; anything else falls back to the raw value. */
export const RUN_STATUS_KEYS = Object.keys(RUN);
export const WORKER_STATUS_KEYS = Object.keys(WORKER);
export const ATTEMPT_STATUS_KEYS = Object.keys(ATTEMPT);
export const EVENT_TYPE_KEYS = [
  "request_created", "launched", "plan_created", "plan_updated", "confirmed", "dispatched", "received", "ack", "heartbeat_stalled", "progress",
  "delivery_accepted", "delivery_late", "delivery_verified", "delivery_unverified", "worker_failed", "worker_cancelled", "retry", "no_capable_daemon",
  "budget_warning", "conflict", "delivery_rejected_stale", "late_exit", "worktree_busy", "completed", "finalized",
  "worktree_retained", "cancelled", "worker_succeeded", "attempt_exited", "attempt_lost", "attempt_timed_out",
];

/** Heartbeat grace before a started attempt reads as stalled (server HEARTBEAT_GRACE). */
export const HEARTBEAT_STALL_MS = 90_000;

/**
 * Goal-request budget tiers (simplify-swarm-goal-entry). Mirrors SWARM_BUDGET_TIERS in
 * swarm-run.types: a value import would pull zod into the client bundle. A parity test
 * keeps the two in step. `usd: null` is the Unlimited tier (only the hard limits apply).
 */
export const BUDGET_TIERS = [
  { name: "small", usd: 1, tokens: 200_000 },
  { name: "medium", usd: 5, tokens: 1_000_000 },
  { name: "large", usd: 20, tokens: 4_000_000 },
  { name: "unlimited", usd: null, tokens: null },
] as const;
export type BudgetTierName = (typeof BUDGET_TIERS)[number]["name"];
export const DEFAULT_TIER: BudgetTierName = "medium";
export const BUDGET_TIER_NAMES: readonly string[] = BUDGET_TIERS.map((tier) => tier.name);

/** "Medium · $5" (or "Unlimited · no cap"); an unknown tier falls back to the raw value. */
export function budgetTierLabel(t: (key: string, values?: Record<string, string | number>) => string, tier: string | null | undefined): string {
  const option = BUDGET_TIERS.find((o) => o.name === tier);
  if (!option) return tier ?? "—";
  const amount = option.usd === null ? t("request.noCap") : t("request.usd", { usd: option.usd });
  return `${t(`request.tiers.${option.name}`)} · ${amount}`;
}
