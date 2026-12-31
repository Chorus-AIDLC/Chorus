// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WindowLimitState } from "@/lib/plan-limit-state";
import type { AgentTokens, TokenTotals } from "@/services/agent-token-usage.service";
import type { PlanLimitEntry } from "@/services/plan-limit.service";
import en from "../../../../../messages/en.json";
import { AgentLimits, AgentUsage, uncountedSources } from "../agent-usage";

const NOW = new Date("2026-12-09T12:00:00.000Z");

const totals = (in_: number, out: number, estUsd: number | null, cacheRead = 0, cacheWrite = 0): TokenTotals => ({
  in: in_, out, cacheRead, cacheWrite, estUsd,
});

const NO_TOKENS: AgentTokens = { h24: totals(0, 0, 0), d7: totals(0, 0, 0), byModel: [], coverage: [] };

function limit(kind: string, window: string, overrides: Partial<PlanLimitEntry> = {}): PlanLimitEntry {
  return {
    credentialKey: `sample:${kind}`,
    credentialKind: kind,
    source: kind === "codex" ? "codex" : "claude_code",
    window,
    usedPercent: 42,
    resetsAt: "2026-12-09T15:00:00.000Z",
    status: "allowed",
    observedAt: "2026-12-09T11:30:00.000Z",
    stale: false,
    ...overrides,
  };
}

const NO_DATA = { usedPercent: null, resetsAt: null, status: "no_data", observedAt: null, stale: false };

const TOKENS: AgentTokens = {
  h24: totals(1500, 2500, 1.25, 1_000_000, 50_000),
  d7: totals(12_000, 30_000, 12.5, 8_000_000, 400_000),
  byModel: [
    { model: "claude-opus-5-5", h24: totals(1500, 2500, 1.25, 1_000_000, 50_000), d7: totals(12_000, 30_000, 12.5, 8_000_000, 400_000) },
  ],
  coverage: ["daemon", "cli_session"],
};

function renderLocalized(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" now={NOW}>
      {ui}
    </NextIntlClientProvider>,
  );
}

function renderUsage(tokens: AgentTokens | undefined, planLimits: PlanLimitEntry[] | undefined) {
  renderLocalized(<AgentUsage tokens={tokens} planLimits={planLimits} now={NOW} />);
  return within(screen.getByRole("region", { name: "Token spend and plan limits" }));
}

/** The value shown under a label in the tokens and cost column. */
const metric = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe("AgentUsage", () => {
  it("shows 24h/7d tokens, the API-equivalent estimate and 5h/weekly bars with reset and as-of", () => {
    const usage = renderUsage(TOKENS, [limit("daemon", "five_hour", { usedPercent: 92 }), limit("daemon", "seven_day", { usedPercent: 30 })]);
    expect(screen.getByText("API-equivalent est. (24h)")).toHaveAttribute("title", "Estimated at API list prices; not an invoice");
    // Headline is input + output, as elsewhere in the app; cache is the second line.
    expect(metric("Tokens (24h)")).toHaveTextContent(/^4kcache read 1M · write 50k$/);
    expect(metric("Tokens (24h)").firstElementChild).toHaveAttribute("title", "Input 1.5k, output 2.5k, cache read 1M, cache write 50k");
    expect(metric("Tokens (7d)")).toHaveTextContent(/^42kcache read 8M · write 400k$/);
    expect(metric("API-equivalent est. (24h)")).toHaveTextContent("$1.25");
    expect(metric("API-equivalent est. (7d)")).toHaveTextContent("$12.50");

    const bars = usage.getAllByTestId("limit-bar");
    expect(usage.getByText("Daemon token")).toHaveAttribute("title", "sample:daemon");
    expect(bars[0]).toHaveTextContent("5-hour92%Resets in 3 hours");
    expect(bars[0]).toHaveAttribute("title", "As of Dec 9, 2026, 11:30 AM");
    expect(within(bars[0]).getByRole("progressbar", { name: "5-hour" })).toBeInTheDocument();
    expect(bars[1]).toHaveTextContent("Weekly30%");
    expect(usage.queryByText("Stale")).not.toBeInTheDocument();
  });

  it("lists each login with its own plain bars, without markers or states", () => {
    const usage = renderUsage(TOKENS, ["daemon", "seat", "codex"].flatMap((kind, i) => [
      limit(kind, "five_hour", { usedPercent: 10 + i }), limit(kind, "seven_day", { usedPercent: 20 + i }),
    ]));
    for (const login of ["Daemon token", "Stored seat", "Codex"]) expect(usage.getByText(login)).toBeInTheDocument();
    expect(usage.getAllByTestId("limit-bar").map((bar) => bar.textContent)).toEqual([
      "5-hour10%", "Weekly20%", "5-hour11%", "Weekly21%", "5-hour12%", "Weekly22%",
    ].map((text) => `${text}Resets in 3 hours`));
    expect(usage.queryByRole("img")).not.toBeInTheDocument();
    expect(usage.queryByTestId("limit-state")).not.toBeInTheDocument();
  });

  it.each([
    [74, "allowed", null],
    [75, "allowed", "[--progress-indicator:#D4A017]"],
    [89, "allowed_warning", "[--progress-indicator:#D4A017]"],
    [90, "allowed_warning", "[--progress-indicator:var(--color-destructive)]"],
    [20, "rejected", "[--progress-indicator:var(--color-destructive)]"],
  ] as const)("colours a %s%% %s bar by threshold and status", (usedPercent, status, colour) => {
    const bar = renderUsage(TOKENS, [limit("daemon", "five_hour", { usedPercent, status })]).getAllByRole("progressbar")[0];
    if (colour) expect(bar).toHaveClass(colour);
    else expect(bar.className).not.toContain("--progress-indicator");
  });

  it("marks values older than the stale threshold", () => {
    const bars = renderUsage(TOKENS, [
      limit("seat", "five_hour", { stale: true, observedAt: "2026-12-09T03:00:00.000Z" }),
      limit("seat", "seven_day"),
    ]).getAllByTestId("limit-bar");
    expect(within(bars[0]).getByText("Stale")).toBeInTheDocument();
    expect(within(bars[0]).getByRole("progressbar")).toHaveClass("opacity-50");
    expect(bars[0]).toHaveAttribute("title", "As of Dec 9, 2026, 3:00 AM");
    expect(within(bars[1]).queryByText("Stale")).not.toBeInTheDocument();
  });

  it("says a stale reading's reset has passed instead of a reset in the past", () => {
    const bars = renderUsage(TOKENS, [
      limit("daemon", "five_hour", { stale: true, observedAt: "2026-12-09T02:00:00.000Z", resetsAt: "2026-12-09T05:00:00.000Z" }),
      limit("daemon", "seven_day"),
    ]).getAllByTestId("limit-bar");
    expect(bars[0]).toHaveTextContent("Reset since this reading");
    expect(bars[0]).not.toHaveTextContent(/ago/);
    expect(bars[1]).toHaveTextContent("Resets in 3 hours");
  });

  it("shows n/a, never 0, for no_data placeholders, a missing window, missing tokens and a null estimate", () => {
    const usage = renderUsage(NO_TOKENS, [
      limit("daemon", "five_hour", { ...NO_DATA }),
      limit("daemon", "seven_day", { ...NO_DATA }),
      // Codex reported only its weekly window: the 5h bar is n/a, not 0%.
      limit("codex", "seven_day", { usedPercent: 10 }),
    ]);
    expect(metric("Tokens (24h)")).toHaveTextContent(/^n\/a$/);
    expect(metric("Tokens (24h)").firstElementChild).toHaveAttribute("title", "No token usage reported in the last 7 days");
    expect(metric("Tokens (7d)")).toHaveTextContent(/^n\/a$/);
    expect(metric("API-equivalent est. (24h)")).toHaveTextContent(/^—$/);
    expect(metric("API-equivalent est. (7d)")).toHaveTextContent(/^—$/);
    const bars = usage.getAllByTestId("limit-bar");
    expect(bars).toHaveLength(4);
    expect(bars[0]).toHaveTextContent("5-hourn/a");
    expect(bars[0]).toHaveAttribute("title", "Not reported");
    expect(within(bars[0]).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(bars[2]).toHaveTextContent("5-hourn/a");
    expect(bars[3]).toHaveTextContent("Weekly10%");
    expect(screen.getByRole("region")).not.toHaveTextContent(/\b0%/);
    expect(usage.queryByRole("table")).not.toBeInTheDocument();
  });

  it("shows n/a for an agent without any login", () => {
    expect(renderUsage(NO_TOKENS, []).getByTitle("Not reported")).toHaveTextContent(/^n\/a$/);
  });

  it("shows — for an estimate with an unknown model, the priced part, and usage by model without a click", () => {
    const usage = renderUsage({
      h24: totals(100, 200, null),
      d7: totals(1000, 2000, null),
      byModel: [
        { model: "claude-sonnet-5-5", h24: totals(50, 100, 0.5), d7: totals(500, 1000, 2) },
        { model: null, h24: totals(50, 100, null), d7: totals(500, 1000, null) },
      ],
      coverage: ["daemon"],
    }, []);
    const estimate = metric("API-equivalent est. (24h)");
    expect(estimate).toHaveTextContent("—$0.50 for priced models");
    expect(metric("API-equivalent est. (7d)")).toHaveTextContent("—$2.00 for priced models");
    expect(within(estimate).getByText("—")).toHaveAttribute("title", "Not estimated: some usage has a model with no price");

    const rows = within(usage.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("claude-sonnet-5-51501.5k$2.00");
    expect(rows[1]).toHaveTextContent("Unknown model1501.5k—");
  });

  it("names every source this agent's numbers leave out", () => {
    const daemonOnly = renderUsage({ ...TOKENS, coverage: ["daemon"] }, []);
    expect(daemonOnly.getByTestId("coverage-note")).toHaveTextContent(
      "Not counted: sessions that never report to Chorus, hand-started Codex sessions, hand-started Claude sessions (none reported yet).",
    );
    cleanup();
    expect(renderUsage(TOKENS, []).getByTestId("coverage-note")).toHaveTextContent(
      /^Not counted: sessions that never report to Chorus, hand-started Codex sessions\.$/,
    );
    expect(uncountedSources(undefined)).toContain("handStartedClaude");
  });
});

describe("session limit markers and state", () => {
  const win = (window: WindowLimitState["window"], o: Partial<WindowLimitState> = {}): WindowLimitState => ({
    window, usedPercent: 40, resetsAt: null, slow: 70, stop: 90, state: "ok", source: "default",
    observedAt: "2026-12-09T11:30:00.000Z", stale: false, staleReason: null, ...o,
  });
  function renderLimits(windows: WindowLimitState[], effectiveState: "ok" | "slow" | "stop" = "ok", compact = false) {
    renderLocalized(<AgentLimits limits={{ effectiveState, windows }} now={NOW} compact={compact} />);
  }
  const bars = () => screen.getAllByTestId("limit-bar");

  it.each([[0], [1], [70], [90], [100]])("places a marker at %i%%, labelled for assistive tech", (pct) => {
    renderLimits([win("five_hour", { slow: pct, stop: pct }), win("seven_day")]);
    const slow = within(bars()[0]).getByTestId("limit-marker-slow");
    expect(slow).toHaveStyle({ left: `${pct}%` });
    expect(slow).toHaveAccessibleName(`Slow at ${pct}% · Source: Default`);
    expect(within(bars()[0]).getByRole("img", { name: `Stop at ${pct}% · Source: Default` })).toHaveStyle({ left: `${pct}%` });
  });

  it("keeps both markers when the thresholds sit one point apart", () => {
    renderLimits([win("five_hour", { slow: 98, stop: 99 }), win("seven_day")]);
    expect(within(bars()[0]).getByTestId("limit-marker-slow")).toHaveStyle({ left: "98%" });
    expect(within(bars()[0]).getByTestId("limit-marker-stop")).toHaveStyle({ left: "99%" });
  });

  it.each([
    ["ok", "OK", null],
    ["slow", "Slow", "[--progress-indicator:#D4A017]"],
    ["stop", "Stop", "[--progress-indicator:var(--color-destructive)]"],
  ] as const)("colours a %s bar and states it in text", (state, text, colour) => {
    renderLimits([win("five_hour", { state, usedPercent: 95 }), win("seven_day")]);
    const bar = within(bars()[0]).getByRole("progressbar");
    if (colour) expect(bar).toHaveClass(colour);
    else expect(bar.className).not.toContain("--progress-indicator");
    expect(within(bars()[0]).getByTestId("limit-state")).toHaveTextContent(text);
    expect(bar.querySelector("[data-slot=progress-indicator]")).toHaveStyle({ transform: "translateX(-5%)" });
  });

  it("shows the agent's worst state across both windows", () => {
    renderLimits([win("five_hour", { state: "slow" }), win("seven_day", { state: "stop" })], "stop");
    const summary = screen.getByTestId("agent-limits");
    expect(summary).toHaveTextContent("worst fresh credential");
    expect(within(summary).getAllByTestId("limit-state")[0]).toHaveAttribute("data-state", "stop");
  });

  it("says beside the overall state that Chorus does not act on the limits, but not in the compact list", () => {
    renderLimits([win("five_hour", { state: "stop" }), win("seven_day")], "stop");
    const note = "For display only: Chorus does not pause or stop an agent that reaches these limits.";
    expect(screen.getByTestId("agent-limits")).toHaveTextContent(note);
    cleanup();
    renderLimits([win("five_hour", { state: "stop" }), win("seven_day")], "stop", true);
    expect(screen.queryByText(note)).not.toBeInTheDocument();
  });

  it.each([["agent", "Per-agent"], ["global", "Global"], ["default", "Default"]] as const)("names the %s threshold source in the marker tooltip", (source, text) => {
    renderLimits([win("five_hour", { source }), win("seven_day")]);
    const slow = within(bars()[0]).getByTestId("limit-marker-slow");
    expect(slow).toHaveAccessibleName(`Slow at 70% · Source: ${text}`);
    expect(within(bars()[0]).getByTestId("limit-marker-stop")).toHaveAccessibleName(`Stop at 90% · Source: ${text}`);
  });

  it("shows the threshold source in a tooltip when the marker takes keyboard focus", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    renderLimits([win("five_hour", { source: "agent" }), win("seven_day")]);
    const slow = within(bars()[0]).getByTestId("limit-marker-slow");
    expect(slow).toHaveAttribute("tabindex", "0");
    act(() => slow.focus());
    expect((await screen.findAllByText("Slow at 70% · Source: Per-agent")).length).toBeGreaterThan(0);
  });

  it("renders a missing reading neutral as 'No reading', still showing thresholds, and counts it as ok", () => {
    const none = { usedPercent: null, observedAt: null, stale: true, staleReason: "no_reading" as const };
    renderLimits([win("five_hour", none), win("seven_day", none)]);
    const bar = within(bars()[0]).getByRole("progressbar");
    expect(bar).toHaveClass("[--progress-indicator:var(--color-muted-foreground)]");
    expect(bar.querySelector("[data-slot=progress-indicator]")).toHaveStyle({ transform: "translateX(-100%)" });
    expect(within(bars()[0]).getByTestId("limit-state")).toHaveTextContent("No reading");
    expect(within(bars()[0]).getByTestId("limit-marker-stop")).toBeInTheDocument();
    expect(screen.getAllByTestId("limit-state")[0]).toHaveAttribute("data-state", "neutral");
    expect(within(bars()[0]).queryByText("Stale")).not.toBeInTheDocument();
  });

  it("renders a stale reading above stop neutral rather than as stop", () => {
    const stale = { usedPercent: 99, stale: true, staleReason: "older_than_6h" as const, observedAt: "2026-12-09T03:00:00.000Z" };
    renderLimits([win("five_hour", stale), win("seven_day")]);
    const bar = within(bars()[0]).getByRole("progressbar");
    expect(bar).not.toHaveClass("[--progress-indicator:var(--color-destructive)]");
    expect(within(bars()[0]).getByTestId("limit-state")).toHaveAttribute("data-state", "neutral");
    expect(within(bars()[0]).getByText("Stale")).toBeInTheDocument();
  });

  it("shows the reset time of an overall bar, also for a stale reading", () => {
    renderLimits([
      win("five_hour", { resetsAt: "2026-12-09T15:00:00.000Z" }),
      win("seven_day", { resetsAt: "2026-12-11T12:00:00.000Z", stale: true, staleReason: "older_than_6h" }),
    ]);
    expect(bars()[0]).toHaveTextContent("5-hourOK40%Resets in 3 hours");
    expect(bars()[1]).toHaveTextContent("WeeklyStaleNo readingResets in 2 days");
  });

  it("drops only the captions in the compact form", () => {
    renderLimits([win("five_hour"), win("seven_day", { state: "slow" })], "slow", true);
    expect(screen.queryByText("State (worst window)")).not.toBeInTheDocument();
    expect(screen.queryByText("Bars show the worst fresh credential")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("limit-state").map((badge) => badge.textContent)).toEqual(["OK", "Slow"]);
    expect(screen.getAllByRole("img")).toHaveLength(4);
  });
});
