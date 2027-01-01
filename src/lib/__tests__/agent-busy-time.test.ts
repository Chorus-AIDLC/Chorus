import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import {
  BUSY_WINDOWS_MS,
  busyPct,
  busyPctByWindow,
  historyCompleteByWindow,
  isSessionStale,
  sessionIntervalSpan,
  turnSpan,
  unionDurationWithin,
  type Span,
} from "@/lib/agent-busy-time";
import { SESSION_STALE_THRESHOLD_MS } from "@/services/session.service";

const H = 60 * 60 * 1000;
const now = new Date("2026-12-03T12:00:00.000Z");
const at = (msBeforeNow: number) => new Date(now.getTime() - msBeforeNow);
const span = (startBefore: number, endBefore: number): Span => ({
  start: now.getTime() - startBefore,
  end: now.getTime() - endBefore,
});

describe("unionDurationWithin", () => {
  it("does not double-count overlapping session intervals and turns", () => {
    const interval = sessionIntervalSpan(
      { startedAt: at(5 * H), endedAt: at(2 * H), sessionLastActiveAt: at(2 * H) },
      now,
      SESSION_STALE_THRESHOLD_MS
    );
    const turnInside = turnSpan({ startedAt: at(4 * H), endedAt: at(3 * H), status: "ended" }, now)!;
    const turnStraddling = turnSpan({ startedAt: at(3 * H), endedAt: at(1 * H), status: "ended" }, now)!;
    // [5h,2h) ∪ [4h,3h) ∪ [3h,1h) = [5h,1h) = 4h
    expect(unionDurationWithin([interval, turnInside, turnStraddling], now.getTime() - BUSY_WINDOWS_MS["24h"], now.getTime())).toBe(4 * H);
  });

  it("sums disjoint spans and merges touching ones", () => {
    expect(unionDurationWithin([span(10 * H, 9 * H), span(9 * H, 8 * H), span(3 * H, 2 * H)], 0, now.getTime())).toBe(3 * H);
  });

  it("returns 0 for no spans", () => {
    expect(unionDurationWithin([], 0, now.getTime())).toBe(0);
  });
});

describe("sessionIntervalSpan", () => {
  it("cuts an open interval off at lastActiveAt + SESSION_STALE_THRESHOLD_MS", () => {
    const s = sessionIntervalSpan(
      { startedAt: at(10 * H), endedAt: null, sessionLastActiveAt: at(6 * H) },
      now,
      SESSION_STALE_THRESHOLD_MS
    );
    expect(SESSION_STALE_THRESHOLD_MS).toBe(H);
    expect(s).toEqual({ start: at(10 * H).getTime(), end: at(5 * H).getTime() });
  });

  it("ends an open, fresh interval at now", () => {
    const s = sessionIntervalSpan(
      { startedAt: at(2 * H), endedAt: null, sessionLastActiveAt: at(10 * 60 * 1000) },
      now,
      SESSION_STALE_THRESHOLD_MS
    );
    expect(s.end).toBe(now.getTime());
  });

  it("uses endedAt for a closed interval", () => {
    const s = sessionIntervalSpan(
      { startedAt: at(3 * H), endedAt: at(2 * H), sessionLastActiveAt: at(1 * H) },
      now,
      SESSION_STALE_THRESHOLD_MS
    );
    expect(s.end).toBe(at(2 * H).getTime());
  });
});

describe("turnSpan", () => {
  it("ends a running turn at now", () => {
    expect(turnSpan({ startedAt: at(H), endedAt: null, status: "running" }, now)).toEqual({
      start: at(H).getTime(),
      end: now.getTime(),
    });
  });

  it("skips unstarted turns and finished turns without endedAt", () => {
    expect(turnSpan({ startedAt: null, endedAt: null, status: "pending" }, now)).toBeNull();
    expect(turnSpan({ startedAt: at(H), endedAt: null, status: "interrupted" }, now)).toBeNull();
  });

  it("ends a running CLI turn at its lease expiry when the lease ran out before now", () => {
    const cli = { startedAt: at(3 * H), endedAt: null, status: "running", trigger: "cli_session" };
    expect(turnSpan({ ...cli, cliLeaseExpiresAt: at(2 * H) }, now)).toEqual({
      start: at(3 * H).getTime(),
      end: at(2 * H).getTime(),
    });
    expect(turnSpan({ ...cli, cliLeaseExpiresAt: new Date(now.getTime() + 60_000) }, now)).toEqual({
      start: at(3 * H).getTime(),
      end: now.getTime(),
    });
    expect(turnSpan({ ...cli, cliLeaseExpiresAt: null }, now)).toBeNull();
  });
});

describe("busyPctByWindow clipping", () => {
  it("clips an interval straddling the 24h edge", () => {
    // [26h, 22h) → 2h inside the 24h window, 4h inside 7d
    const pct = busyPctByWindow([span(26 * H, 22 * H)], now);
    expect(pct["24h"]).toBe(busyPct(2 * H, BUSY_WINDOWS_MS["24h"]));
    expect(pct["24h"]).toBe(8.3);
    expect(pct["7d"]).toBe(busyPct(4 * H, BUSY_WINDOWS_MS["7d"]));
    expect(pct["7d"]).toBe(2.4);
  });

  it("clips an interval straddling the 7d edge", () => {
    const sevenDays = BUSY_WINDOWS_MS["7d"];
    const pct = busyPctByWindow([span(sevenDays + 10 * H, sevenDays - 14 * H)], now);
    expect(pct["24h"]).toBe(0);
    expect(pct["7d"]).toBe(busyPct(14 * H, sevenDays));
  });

  it("reports 100 for a span covering the whole window", () => {
    expect(busyPctByWindow([span(BUSY_WINDOWS_MS["7d"] * 2, 0)], now)).toEqual({ "24h": 100, "7d": 100 });
  });

  it("returns 0 for an agent with no sessions or turns", () => {
    expect(busyPctByWindow([], now)).toEqual({ "24h": 0, "7d": 0 });
  });
});

describe("isSessionStale", () => {
  it("is false exactly at the threshold and true 1ms past it", () => {
    expect(isSessionStale(at(SESSION_STALE_THRESHOLD_MS), now, SESSION_STALE_THRESHOLD_MS)).toBe(false);
    expect(isSessionStale(at(SESSION_STALE_THRESHOLD_MS + 1), now, SESSION_STALE_THRESHOLD_MS)).toBe(true);
  });
});

describe("historyCompleteByWindow", () => {
  it("is true when history starts exactly at the window start", () => {
    expect(historyCompleteByWindow(at(BUSY_WINDOWS_MS["24h"]), now)).toEqual({ "24h": true, "7d": false });
    expect(historyCompleteByWindow(at(BUSY_WINDOWS_MS["7d"]), now)).toEqual({ "24h": true, "7d": true });
  });

  it("is false when history starts 1ms after the window start", () => {
    expect(historyCompleteByWindow(at(BUSY_WINDOWS_MS["24h"] - 1), now)["24h"]).toBe(false);
    expect(historyCompleteByWindow(at(BUSY_WINDOWS_MS["7d"] - 1), now)["7d"]).toBe(false);
  });

  it("is false for every window when history start is unknown", () => {
    expect(historyCompleteByWindow(null, now)).toEqual({ "24h": false, "7d": false });
  });
});
