import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  claudeStreamLimitsAdapter,
  codexLimitsAdapter,
  createCodexRateLimitTracker,
  mergeCodexRateLimitSnapshot,
} from "../plan-limit-adapters.mjs";
import { planLimitSnapshotSchema } from "../../src/services/plan-limit.service.ts";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/plan-limits/${name}`, import.meta.url), "utf8"));
const CLAUDE = fixture("claude-rate-limit-events.json").frames;
const CODEX = fixture("codex-rate-limits-updated.json").notifications;
const OBSERVED = "2026-12-09T16:18:15.000Z";
const clone = (v) => JSON.parse(JSON.stringify(v));

describe("claudeStreamLimitsAdapter", () => {
  it.each(Object.keys(CLAUDE))("converts the recorded %s frame to a C1 the server accepts", (name) => {
    const c1 = claudeStreamLimitsAdapter(CLAUDE[name], { observedAt: OBSERVED });
    expect(planLimitSnapshotSchema.safeParse(c1).success).toBe(true);
    expect(c1.credentialKind).toBe("daemon");
    expect(c1.windows.map((w) => w.window)).toEqual(["five_hour", "seven_day"]);
  });

  it("maps utilization 0-1 to usedPercent 0-100 and epoch-second resets to ISO", () => {
    expect(claudeStreamLimitsAdapter(CLAUDE.rikerDaemon, { observedAt: OBSERVED })).toEqual({
      credentialKind: "daemon",
      source: "claude_code",
      observedAt: OBSERVED,
      windows: [
        { window: "five_hour", usedPercent: 20, resetsAt: "2026-12-09T21:00:00.000Z", status: "allowed" },
        { window: "seven_day", usedPercent: 35, resetsAt: "2026-12-15T18:00:00.000Z", status: "allowed" },
      ],
    });
  });

  it("clamps utilization above 1 (over the limit) to 100% and keeps the reported status", () => {
    const frame = clone(CLAUDE.bobDaemon);
    Object.assign(frame.rate_limit_info.unifiedWindows.five_hour, { utilization: 1.07, status: "rejected" });
    expect(claudeStreamLimitsAdapter(frame, { observedAt: OBSERVED }).windows[0])
      .toEqual({ window: "five_hour", usedPercent: 100, resetsAt: "2026-12-09T21:00:00.000Z", status: "rejected" });
  });

  it("accepts the bare rate_limit_info as well as the frame", () => {
    expect(claudeStreamLimitsAdapter(CLAUDE.bobDaemon.rate_limit_info, { observedAt: OBSERVED }))
      .toEqual(claudeStreamLimitsAdapter(CLAUDE.bobDaemon, { observedAt: OBSERVED }));
  });

  it("keeps only the window that is present, never inventing the missing one", () => {
    const frame = clone(CLAUDE.homerDaemon);
    delete frame.rate_limit_info.unifiedWindows.five_hour;
    const c1 = claudeStreamLimitsAdapter(frame, { observedAt: OBSERVED });
    expect(c1.windows).toEqual([
      { window: "seven_day", usedPercent: 34, resetsAt: "2026-12-15T18:00:00.000Z", status: "allowed" },
    ]);
  });

  it.each([
    ["a non-object", "rate_limit_event"],
    ["no unifiedWindows", { type: "rate_limit_event", rate_limit_info: { utilization: 0.3 } }],
    ["empty unifiedWindows", { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {} } }],
    ["string utilization", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.five_hour.utilization = "0.2"; return f; })()],
    ["infinite utilization", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.seven_day.utilization = Infinity; return f; })()],
    ["NaN utilization", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.seven_day.utilization = NaN; return f; })()],
    ["negative utilization", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.seven_day.utilization = -0.1; return f; })()],
    ["string resetsAt", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.five_hour.resetsAt = "soon"; return f; })()],
    ["non-string status", (() => { const f = clone(CLAUDE.bobDaemon); f.rate_limit_info.unifiedWindows.five_hour.status = 3; return f; })()],
    ["an invalid observedAt", CLAUDE.bobDaemon, "not a date"],
  ])("returns null for %s", (_label, input, observedAt = OBSERVED) => {
    expect(claudeStreamLimitsAdapter(input, { observedAt })).toBeNull();
  });
});

describe("codexLimitsAdapter", () => {
  it.each(Object.keys(CODEX))("converts the recorded %s notification to a single seven_day window", (name) => {
    const c1 = codexLimitsAdapter(CODEX[name].params.rateLimits, { observedAt: OBSERVED });
    expect(planLimitSnapshotSchema.safeParse(c1).success).toBe(true);
    expect(c1).toMatchObject({ credentialKind: "codex", source: "codex" });
    // Codex reports only the weekly window: never a 0% five_hour.
    expect(c1.windows).toEqual([
      { window: "seven_day", usedPercent: 57, resetsAt: expect.stringMatching(/^2026-12-14T20:17:(39|40)\.000Z$/), status: null },
    ]);
  });

  it("maps windows by windowDurationMins regardless of slot", () => {
    const c1 = codexLimitsAdapter({
      primary: { usedPercent: 12.5, windowDurationMins: 10080, resetsAt: 1797279459 },
      secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null },
    }, { observedAt: OBSERVED });
    expect(c1.windows).toEqual([
      { window: "seven_day", usedPercent: 12.5, resetsAt: "2026-12-14T20:17:39.000Z", status: null },
      { window: "five_hour", usedPercent: 40, resetsAt: null, status: null },
    ]);
  });

  it("drops a window with an unknown duration", () => {
    const c1 = codexLimitsAdapter({
      primary: { usedPercent: 57, windowDurationMins: 10080, resetsAt: 1797279459 },
      secondary: { usedPercent: 3, windowDurationMins: 1440, resetsAt: 1797279459 },
    }, { observedAt: OBSERVED });
    expect(c1.windows.map((w) => w.window)).toEqual(["seven_day"]);
    expect(codexLimitsAdapter({ primary: { usedPercent: 3, windowDurationMins: 60, resetsAt: null }, secondary: null },
      { observedAt: OBSERVED })).toBeNull();
  });

  it.each([
    ["null", null],
    ["no windows", { limitId: "codex", primary: null, secondary: null }],
    ["usedPercent above 100", { primary: { usedPercent: 140, windowDurationMins: 10080, resetsAt: 1 } }],
    ["string usedPercent", { primary: { usedPercent: "57", windowDurationMins: 10080, resetsAt: 1 } }],
    ["non-object window", { primary: 57 }],
    ["two windows of the same duration", {
      primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1 },
      secondary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1 },
    }],
  ])("returns null for %s", (_label, input) => {
    expect(codexLimitsAdapter(input, { observedAt: OBSERVED })).toBeNull();
  });
});

describe("mergeCodexRateLimitSnapshot", () => {
  it("keeps earlier values that a sparse update leaves null or absent", () => {
    const first = CODEX.mario.params.rateLimits;
    const merged = mergeCodexRateLimitSnapshot(first, {
      limitId: "codex", planType: null, primary: { usedPercent: 58, windowDurationMins: null, resetsAt: null }, secondary: null,
    });
    expect(merged).toMatchObject({
      limitId: "codex",
      planType: "self_serve_business_prolite",
      primary: { usedPercent: 58, windowDurationMins: 10080, resetsAt: 1797279459 },
      secondary: null,
    });
  });

  it("adds a window that appears in a later update", () => {
    const merged = mergeCodexRateLimitSnapshot(CODEX.bender.params.rateLimits, {
      secondary: { usedPercent: 9, windowDurationMins: 300, resetsAt: 1796850000 },
    });
    expect(codexLimitsAdapter(merged, { observedAt: OBSERVED }).windows.map((w) => w.window))
      .toEqual(["seven_day", "five_hour"]);
  });

  it("replaces rather than merges a snapshot for a different limitId", () => {
    const merged = mergeCodexRateLimitSnapshot(CODEX.mario.params.rateLimits, {
      limitId: "other", primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: null },
    });
    expect(merged).toEqual({ limitId: "other", primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: null } });
  });

  it("ignores a non-object update", () => {
    expect(mergeCodexRateLimitSnapshot(null, "x")).toBeNull();
    const first = CODEX.mario.params.rateLimits;
    expect(mergeCodexRateLimitSnapshot(first, null)).toBe(first);
  });
});

describe("createCodexRateLimitTracker", () => {
  const update = (rateLimits) => ({ method: "account/rateLimits/updated", params: { rateLimits } });
  const weekly = (usedPercent, limitId) => update({
    ...(limitId === undefined ? {} : { limitId }), primary: { usedPercent, windowDurationMins: 10080, resetsAt: 1797279460 }, secondary: null,
  });

  it("keeps only the codex plan bucket when other limitIds interleave", () => {
    const tracker = createCodexRateLimitTracker({ now: () => new Date(OBSERVED) });
    expect(tracker.accept(weekly(57, "codex"))).toBe(true);
    expect(tracker.accept(weekly(3, "gpt-6.2-sol-pro"))).toBe(false);
    expect(tracker.accept(weekly(58, null))).toBe(true);
    expect(tracker.accept(weekly(4, "other-model"))).toBe(false);
    const { snapshot } = tracker.snapshot();
    expect(snapshot.limitId).toBe("codex");
    expect(codexLimitsAdapter(snapshot, { observedAt: OBSERVED }).windows).toEqual([
      { window: "seven_day", usedPercent: 58, resetsAt: "2026-12-14T20:17:40.000Z", status: null },
    ]);
  });

  it("ignores responses and other methods", () => {
    const tracker = createCodexRateLimitTracker();
    expect(tracker.accept({ ...weekly(1, "codex"), id: 7 })).toBe(false);
    expect(tracker.accept({ method: "thread/started", params: {} })).toBe(false);
    expect(tracker.snapshot()).toBeNull();
  });
});
