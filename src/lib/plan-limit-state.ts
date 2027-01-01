// src/lib/plan-limit-state.ts
// Pure plan-limit state rules for the agent dashboard; the MCP tool shares staleReasonFor (no server imports).

import { PLAN_LIMIT_STALE_MS, PLAN_LIMIT_WINDOWS, type PlanLimitWindow } from "@/lib/plan-limit-constants";

export type LimitState = "ok" | "slow" | "stop";
export type LimitSource = "agent" | "global" | "default";
export type StaleReason = "no_reading" | "older_than_6h" | "reset_since_reading";

const STATE_RANK: Record<LimitState, number> = { ok: 0, slow: 1, stop: 2 };

/** ok below slow, slow from slow up to stop, stop at or above stop. */
export function limitStateFor(usedPercent: number, slow: number, stop: number): LimitState {
  return usedPercent >= stop ? "stop" : usedPercent >= slow ? "slow" : "ok";
}

export function worstState(states: Iterable<LimitState>): LimitState {
  let worst: LimitState = "ok";
  for (const s of states) if (STATE_RANK[s] > STATE_RANK[worst]) worst = s;
  return worst;
}

export function isOlderThanStale(observedAt: string | Date, now: Date): boolean {
  return now.getTime() - new Date(observedAt).getTime() > PLAN_LIMIT_STALE_MS;
}

/** A reading is stale when absent, older than six hours, or its window reset after it was taken. */
export function staleReasonFor(
  reading: { observedAt: string; resetsAt: string | null }, now: Date,
): Exclude<StaleReason, "no_reading"> | null;
export function staleReasonFor(
  reading: { observedAt: string | null; resetsAt: string | null }, now: Date,
): StaleReason | null;
export function staleReasonFor(
  reading: { observedAt: string | null; resetsAt: string | null }, now: Date,
): StaleReason | null {
  if (reading.observedAt === null) return "no_reading";
  if (isOlderThanStale(reading.observedAt, now)) return "older_than_6h";
  if (reading.resetsAt && Date.parse(reading.resetsAt) <= now.getTime()) return "reset_since_reading";
  return null;
}

/** Storage source names (builtin|default|override) mapped to the contract names. */
export function limitSourceFor(stored: "builtin" | "default" | "override"): LimitSource {
  return stored === "override" ? "agent" : stored === "default" ? "global" : "default";
}

export interface WindowLimitState {
  window: PlanLimitWindow;
  usedPercent: number | null;
  /** From the reading behind usedPercent; null without one. */
  resetsAt: string | null;
  slow: number;
  stop: number;
  state: LimitState;
  source: LimitSource;
  observedAt: string | null;
  stale: boolean;
  staleReason: StaleReason | null;
}

export interface AgentLimitState {
  effectiveState: LimitState;
  windows: WindowLimitState[];
}

export interface EffectiveThresholds {
  fiveHourSlowPercent: number;
  fiveHourStopPercent: number;
  weeklySlowPercent: number;
  weeklyStopPercent: number;
  source: "builtin" | "default" | "override";
}

export interface ReadingLike {
  window: string;
  usedPercent: number | null;
  resetsAt: string | null;
  observedAt: string | null;
}

type Reported = ReadingLike & { usedPercent: number; observedAt: string };
const isReported = (r: ReadingLike): r is Reported => r.usedPercent !== null && r.observedAt !== null;

/** One window: a stale or missing reading is state ok; otherwise the worst fresh credential decides. */
export function windowLimitState(
  window: PlanLimitWindow, readings: ReadingLike[], limit: EffectiveThresholds, now: Date,
): WindowLimitState {
  const five = window === "five_hour";
  const slow = five ? limit.fiveHourSlowPercent : limit.weeklySlowPercent;
  const stop = five ? limit.fiveHourStopPercent : limit.weeklyStopPercent;
  const base = { window, slow, stop, source: limitSourceFor(limit.source) };

  let worstFresh: Reported | undefined;
  let newestStale: Reported | undefined;
  for (const r of readings) {
    if (r.window !== window || !isReported(r)) continue;
    if (staleReasonFor(r, now) === null) {
      if (!worstFresh || r.usedPercent > worstFresh.usedPercent) worstFresh = r;
    } else if (!newestStale || Date.parse(r.observedAt) > Date.parse(newestStale.observedAt)) {
      newestStale = r;
    }
  }
  const pick = worstFresh ?? newestStale;
  if (!pick) {
    return { ...base, usedPercent: null, resetsAt: null, state: "ok", observedAt: null, stale: true, staleReason: "no_reading" };
  }
  return {
    ...base,
    usedPercent: pick.usedPercent,
    resetsAt: pick.resetsAt,
    state: worstFresh ? limitStateFor(pick.usedPercent, slow, stop) : "ok",
    observedAt: pick.observedAt,
    stale: !worstFresh,
    staleReason: worstFresh ? null : staleReasonFor(pick, now),
  };
}

export function agentLimitState(readings: ReadingLike[], limit: EffectiveThresholds, now: Date): AgentLimitState {
  const windows = PLAN_LIMIT_WINDOWS.map((w) => windowLimitState(w, readings, limit, now));
  return { effectiveState: worstState(windows.map((w) => w.state)), windows };
}
