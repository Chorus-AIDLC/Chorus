import { describe, expect, it } from "vitest";
import {
  agentLimitState, limitSourceFor, limitStateFor, staleReasonFor, windowLimitState, worstState,
  type EffectiveThresholds, type ReadingLike,
} from "@/lib/plan-limit-state";

const now = new Date("2026-12-21T12:00:00.000Z");
const iso = (msBefore: number) => new Date(now.getTime() - msBefore).toISOString();
const H = 3_600_000;
const limit: EffectiveThresholds = {
  fiveHourSlowPercent: 70, fiveHourStopPercent: 90, weeklySlowPercent: 60, weeklyStopPercent: 80, source: "override",
};
const reading = (over: Partial<ReadingLike>): ReadingLike => ({
  window: "five_hour", usedPercent: 10, resetsAt: new Date(now.getTime() + H).toISOString(), observedAt: iso(H), ...over,
});

describe("limitStateFor boundaries", () => {
  it.each([[69, "ok"], [70, "slow"], [89, "slow"], [90, "stop"], [100, "stop"], [0, "ok"]])("%i%% -> %s", (pct, state) => {
    expect(limitStateFor(pct, 70, 90)).toBe(state);
  });
});

describe("staleReasonFor", () => {
  it("is no_reading without a timestamp", () => {
    expect(staleReasonFor({ observedAt: null, resetsAt: null }, now)).toBe("no_reading");
  });
  it("is older_than_6h strictly after six hours", () => {
    expect(staleReasonFor({ observedAt: iso(6 * H), resetsAt: null }, now)).toBeNull();
    expect(staleReasonFor({ observedAt: iso(6 * H + 1), resetsAt: null }, now)).toBe("older_than_6h");
  });
  it("is reset_since_reading once resetsAt has passed", () => {
    expect(staleReasonFor({ observedAt: iso(H), resetsAt: now.toISOString() }, now)).toBe("reset_since_reading");
    expect(staleReasonFor({ observedAt: iso(H), resetsAt: iso(-1) }, now)).toBeNull();
  });
});

describe("windowLimitState", () => {
  it("uses the weekly thresholds for seven_day", () => {
    const w = windowLimitState("seven_day", [reading({ window: "seven_day", usedPercent: 60 })], limit, now);
    expect(w).toMatchObject({ slow: 60, stop: 80, state: "slow", source: "agent", stale: false });
  });
  it("lets the worst fresh credential decide and ignores a stale higher one", () => {
    const w = windowLimitState("five_hour", [
      reading({ usedPercent: 40 }), reading({ usedPercent: 75 }), reading({ usedPercent: 99, observedAt: iso(9 * H) }),
    ], limit, now);
    expect(w).toMatchObject({ usedPercent: 75, state: "slow", stale: false });
  });
  it("falls back to the newest stale reading as ok when none are fresh", () => {
    const w = windowLimitState("five_hour", [
      reading({ usedPercent: 99, observedAt: iso(9 * H) }), reading({ usedPercent: 95, observedAt: iso(7 * H) }),
    ], limit, now);
    expect(w).toMatchObject({ usedPercent: 95, state: "ok", stale: true, staleReason: "older_than_6h" });
  });
  it("takes the reset time from the reading that gives the percentage", () => {
    const resets = (hours: number) => new Date(now.getTime() + hours * H).toISOString();
    const fresh = windowLimitState("five_hour", [
      reading({ usedPercent: 40, resetsAt: resets(1) }), reading({ usedPercent: 75, resetsAt: resets(2) }),
      reading({ usedPercent: 99, observedAt: iso(9 * H), resetsAt: resets(3) }),
    ], limit, now);
    expect(fresh).toMatchObject({ usedPercent: 75, resetsAt: resets(2) });
    const stale = windowLimitState("five_hour", [
      reading({ usedPercent: 99, observedAt: iso(9 * H), resetsAt: resets(1) }),
      reading({ usedPercent: 95, observedAt: iso(7 * H), resetsAt: resets(2) }),
    ], limit, now);
    expect(stale).toMatchObject({ usedPercent: 95, stale: true, resetsAt: resets(2) });
  });
  it("returns ok/no_reading when the window has no reading", () => {
    expect(windowLimitState("five_hour", [], limit, now)).toEqual({
      window: "five_hour", usedPercent: null, resetsAt: null, slow: 70, stop: 90, state: "ok", source: "agent",
      observedAt: null, stale: true, staleReason: "no_reading",
    });
    expect(windowLimitState("five_hour", [reading({ usedPercent: null, observedAt: null })], limit, now).staleReason).toBe("no_reading");
  });
});

describe("agentLimitState", () => {
  it("takes the worst state across both windows", () => {
    const s = agentLimitState([reading({ usedPercent: 5 }), reading({ window: "seven_day", usedPercent: 85 })], limit, now);
    expect(s.effectiveState).toBe("stop");
    expect(s.windows.map((w) => w.window)).toEqual(["five_hour", "seven_day"]);
  });
});

describe("helpers", () => {
  it("worstState orders ok < slow < stop", () => {
    expect(worstState([])).toBe("ok");
    expect(worstState(["ok", "slow"])).toBe("slow");
    expect(worstState(["stop", "slow", "ok"])).toBe("stop");
  });
  it("maps storage sources to contract names", () => {
    expect([limitSourceFor("override"), limitSourceFor("default"), limitSourceFor("builtin")]).toEqual(["agent", "global", "default"]);
  });
});
