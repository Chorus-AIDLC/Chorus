import { Activity, Ban, CircleCheck, CircleX, ClipboardCheck, Clock, Layers, RotateCw, TriangleAlert, type LucideIcon } from "lucide-react";
import type { SwarmHealthState, WorkerState } from "./swarm-health";

// src/components/swarm/swarm-status.ts
// State pill classes for swarm runs / workers / attempts. Light hue + explicit dark:
// pair for every pill (CLAUDE.md dark-theme rules) — these are status colors with no
// semantic token.

const GREY = "bg-[#ECEFF1] text-[#546E7A] dark:bg-[#22282b] dark:text-[#A7B6BE]";
const BLUE = "bg-[#E3F2FD] text-[#1565C0] dark:bg-[#132536] dark:text-[#7DB8F0]";
const AMBER = "bg-[#FFF3E0] text-[#8A5300] dark:bg-[#33240f] dark:text-[#F0B860]";
const GREEN = "bg-[#E8F5E9] text-[#2E7D32] dark:bg-[#14281a] dark:text-[#6FD19A]";
const RED = "bg-[#FFEBEE] text-[#C62828] dark:bg-[#331619] dark:text-[#F08078]";
const PURPLE = "bg-[#F3E5F5] text-[#7B1FA2] dark:bg-[#2A1830] dark:text-[#CE93D8]";

export const SWARM_PILL = { GREY, BLUE, AMBER, GREEN, RED, PURPLE } as const;

function tone(pill: string, segment: string, icon: LucideIcon) {
  return { pill, dot: segment, segment, icon };
}
const queued = tone(GREY, "bg-[#CFD8DC] dark:bg-[#3a4448]", Clock);
const running = tone(BLUE, "bg-[#64B5F6] dark:bg-[#3D7FC0]", Activity);
const attention = tone(AMBER, "bg-[#FFB74D] dark:bg-[#C68A2E]", TriangleAlert);
export const SWARM_TONE = {
  queued, waiting_agent: queued, running, attention,
  retrying: { ...attention, icon: RotateCw },
  needs_confirmation: { ...attention, icon: ClipboardCheck },
  finishing: { ...running, icon: Layers },
  done_with_failures: attention,
  done: tone(GREEN, "bg-[#66BB6A] dark:bg-[#3F9A5C]", CircleCheck),
  failed: tone(RED, "bg-[#E57373] dark:bg-[#C0504A]", CircleX),
  cancelled: tone(GREY, "bg-[#B0BEC5] dark:bg-[#4A555A]", Ban),
} satisfies Record<SwarmHealthState | WorkerState | "retrying", ReturnType<typeof tone>>;

export function swarmTone(state: string) {
  return Object.hasOwn(SWARM_TONE, state) ? SWARM_TONE[state as keyof typeof SWARM_TONE] : queued;
}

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
  executor_revoked: RED,
  swarm_delegation_dispatched: BLUE,
  revoked_merge_authorized: AMBER,
  revoked_branch_head: BLUE,
  revoked_branch_unverified: RED,
};

export const eventToneClass = (type: string) => EVENT_TONE[type] ?? GREY;

/** A solid dot in the same hue as the event's pill (Activity rows). */
const DOT: Record<string, string> = {
  [GREY]: "bg-[#90A4AE] dark:bg-[#6B7A82]",
  [BLUE]: "bg-[#42A5F5] dark:bg-[#4A90D9]",
  [AMBER]: "bg-[#FFA726] dark:bg-[#D9962E]",
  [GREEN]: "bg-[#4CAF50] dark:bg-[#4CB874]",
  [RED]: "bg-[#EF5350] dark:bg-[#D9605A]",
  [PURPLE]: "bg-[#AB47BC] dark:bg-[#B37CC4]",
};
export const eventDotClass = (type: string) => DOT[eventToneClass(type)] ?? DOT[GREY];

/** Known values: rendered through i18n; anything else falls back to the raw value. */
export const ATTEMPT_STATUS_KEYS = Object.keys(ATTEMPT);
export const EVENT_TYPE_KEYS = [
  "request_created", "launched", "plan_created", "plan_updated", "confirmed", "dispatched", "received", "ack", "heartbeat_stalled", "progress",
  "delivery_accepted", "delivery_late", "delivery_verified", "delivery_unverified", "worker_failed", "worker_cancelled", "retry", "no_capable_daemon",
  "budget_warning", "conflict", "delivery_rejected_stale", "late_exit", "worktree_busy", "completed", "finalized",
  "worktree_retained", "cancelled", "worker_succeeded", "attempt_exited", "attempt_lost", "attempt_timed_out",
  "executor_revoked", "swarm_delegation_dispatched", "revoked_merge_authorized", "revoked_branch_head", "revoked_branch_unverified",
];

/**
 * Shared surfaces with no semantic token: the amber "act now" callout / warning banner,
 * the red failure callout, and a neutral informational banner.
 * Light + hue-matched dark pairs, including the hover and border variants.
 */
export const SWARM_CALLOUT = {
  AMBER: "rounded-md border border-[#F3D9AE] bg-[#FFF8EC] text-[#8A5300] dark:border-[#4A3618] dark:bg-[#2A1F0E] dark:text-[#F0B860]",
  RED: "rounded-md border border-[#F5C6C6] bg-[#FFF4F4] text-[#B42318] dark:border-[#4A2226] dark:bg-[#2A1416] dark:text-[#F08078]",
  NEUTRAL: "rounded-md border border-border bg-secondary text-muted-foreground",
} as const;

export const SWARM_CONFIRM_BUTTON =
  "border border-swarm-border bg-swarm-surface text-swarm hover:bg-swarm-hover focus-visible:ring-swarm-ring";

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
  if (!option) return tier ? t("codes.unknown", { code: tier }) : t("none");
  const amount = option.usd === null ? t("request.noCap") : t("request.usd", { usd: option.usd });
  return t("request.tierWithAmount", { tier: t(`request.tiers.${option.name}`), amount });
}

/** Minimum per-attempt USD a tier derives (mirrors MIN_WORKER_BUDGET_USD). */
const MIN_WORKER_BUDGET_USD = 0.05;

/**
 * Client mirror of `deriveTierBudgets` (swarm-run.types; a value import would pull zod into
 * the bundle — a parity test keeps them in step). A self-written plan takes its budget from
 * the same tier control as a goal request, so there is one budget input, not three.
 */
export function tierBudgets(tier: string | null | undefined, workerCount: number, maxAttemptsPerWorker = 1) {
  const option = BUDGET_TIERS.find((o) => o.name === (tier ?? DEFAULT_TIER)) ?? BUDGET_TIERS[1];
  if (option.usd === null || option.tokens === null || workerCount < 1) {
    return { budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null, maxAttemptsPerWorker };
  }
  const affordable = Math.max(1, Math.floor(option.usd / (workerCount * MIN_WORKER_BUDGET_USD)));
  const attempts = Math.max(1, Math.min(maxAttemptsPerWorker, affordable));
  return {
    budgetTokens: option.tokens as number | null,
    workerBudgetTokens: Math.floor(option.tokens / (workerCount * attempts)) as number | null,
    workerBudgetUsd: Math.max(MIN_WORKER_BUDGET_USD, Math.floor((option.usd * 100) / (workerCount * attempts)) / 100) as number | null,
    maxAttemptsPerWorker: attempts,
  };
}
