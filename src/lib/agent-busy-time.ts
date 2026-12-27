// src/lib/agent-busy-time.ts
// Pure busy-time math for the agent dashboard (no I/O).

import { CLI_SESSION_TRIGGER } from "@/services/daemon-cli-lease";

export type BusyWindow = "24h" | "7d";

export const BUSY_WINDOWS_MS: Record<BusyWindow, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

/** Half-open span [start, end) in epoch ms. */
export interface Span {
  start: number;
  end: number;
}

export interface SessionIntervalInput {
  startedAt: Date;
  endedAt: Date | null;
  sessionLastActiveAt: Date;
}

export interface TurnInput {
  startedAt: Date | null;
  endedAt: Date | null;
  status: string;
  trigger?: string;
  cliLeaseExpiresAt?: Date | null;
}

/** An open interval ends at min(now, sessionLastActiveAt + staleThresholdMs). */
export function sessionIntervalSpan(
  interval: SessionIntervalInput,
  now: Date,
  staleThresholdMs: number
): Span {
  const start = interval.startedAt.getTime();
  const end = interval.endedAt
    ? interval.endedAt.getTime()
    : Math.min(now.getTime(), interval.sessionLastActiveAt.getTime() + staleThresholdMs);
  return { start, end };
}

/** Unstarted turns, and finished turns missing endedAt, contribute nothing. */
export function turnSpan(turn: TurnInput, now: Date): Span | null {
  if (!turn.startedAt) return null;
  if (turn.endedAt) return { start: turn.startedAt.getTime(), end: turn.endedAt.getTime() };
  if (turn.status !== "running") return null;
  // A crashed CLI run leaves its turn running; only its lease says when it stopped.
  if (turn.trigger === CLI_SESSION_TRIGGER) {
    if (!turn.cliLeaseExpiresAt) return null;
    return { start: turn.startedAt.getTime(), end: Math.min(now.getTime(), turn.cliLeaseExpiresAt.getTime()) };
  }
  return { start: turn.startedAt.getTime(), end: now.getTime() };
}

/** Length of the union of `spans` clipped to [windowStart, windowEnd). */
export function unionDurationWithin(spans: Span[], windowStart: number, windowEnd: number): number {
  const clipped = spans
    .map((s) => ({ start: Math.max(s.start, windowStart), end: Math.min(s.end, windowEnd) }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);

  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const s of clipped) {
    if (s.start > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = s.start;
      curEnd = s.end;
    } else if (s.end > curEnd) {
      curEnd = s.end;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

export function busyPct(busyMs: number, windowMs: number): number {
  return Math.round((busyMs / windowMs) * 1000) / 10;
}

export function busyPctByWindow(spans: Span[], now: Date): Record<BusyWindow, number> {
  const end = now.getTime();
  const pct = (w: BusyWindow) =>
    busyPct(unionDurationWithin(spans, end - BUSY_WINDOWS_MS[w], end), BUSY_WINDOWS_MS[w]);
  return { "24h": pct("24h"), "7d": pct("7d") };
}

export function isSessionStale(lastActiveAt: Date, now: Date, staleThresholdMs: number): boolean {
  return now.getTime() - lastActiveAt.getTime() > staleThresholdMs;
}

/** A null historyStart means no recorded history yet. */
export function historyCompleteByWindow(
  historyStart: Date | null,
  now: Date
): Record<BusyWindow, boolean> {
  const complete = (w: BusyWindow) =>
    historyStart !== null && historyStart.getTime() <= now.getTime() - BUSY_WINDOWS_MS[w];
  return { "24h": complete("24h"), "7d": complete("7d") };
}
