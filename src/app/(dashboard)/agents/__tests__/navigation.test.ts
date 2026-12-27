import { describe, expect, it } from "vitest";
import { agentListParams, getAgentBackLink, getAgentDetailHref, getAgentTab, parseAgentListState } from "../navigation";

describe("agent navigation", () => {
  const state = {
    query: "連携 & tools #1",
    type: "tool",
    sort: { column: "24h", direction: "ascending" },
  } as const;

  it("round-trips all four values through the detail and return links", () => {
    const detailUrl = new URL(getAgentDetailHref("demo", { from: "agents", state }), "https://chorus.example");
    expect(detailUrl.pathname).toBe("/agents/demo");
    expect(detailUrl.searchParams.get("from")).toBe("agents");
    expect(getAgentTab(Object.fromEntries(detailUrl.searchParams))).toBe("capabilities");
    expect(parseAgentListState(detailUrl.searchParams)).toEqual(state);

    const back = getAgentBackLink(Object.fromEntries(detailUrl.searchParams), true);
    expect(back.destination).toBe("agents");
    expect(back.href).toBe(`/agents?${agentListParams(state)}`);
    expect(back.href).not.toContain("from");
  });

  it("omits defaults and preserves unrelated query values on URL writes", () => {
    const defaults = parseAgentListState(null);
    expect(agentListParams(defaults).toString()).toBe("");
    expect(getAgentDetailHref("demo", { from: "agents", state: defaults })).toBe("/agents/demo?from=agents");
    expect(agentListParams(defaults, new URLSearchParams("extra=keep&q=old&sort=heartbeat&dir=ascending")).toString()).toBe("extra=keep");
    expect(parseAgentListState(new URLSearchParams("sort=name")).sort).toEqual({ column: "name", direction: "ascending" });
  });

  it("falls back when parameters do not match the allowed values", () => {
    const invalid = { type: "bad", sort: "bogus", dir: "sideways", tab: "other" };
    expect(parseAgentListState(new URLSearchParams(invalid))).toEqual(parseAgentListState(null));
    expect(getAgentBackLink(invalid, true)).toEqual({ href: "/agents", destination: "agents" });
    expect(getAgentTab(invalid)).toBe("capabilities");
  });

  it("opens limits from Settings and always returns restricted viewers to Settings", () => {
    const settingsUrl = new URL(getAgentDetailHref("demo", { from: "settings" }), "https://chorus.example");
    const query = Object.fromEntries(settingsUrl.searchParams);
    const settings = { href: "/settings", destination: "settings" };
    expect(getAgentTab(query)).toBe("limits");
    expect(getAgentBackLink(query, true)).toEqual(settings);
    expect(getAgentBackLink({ from: "agents", q: "tools" }, false)).toEqual(settings);
    expect(getAgentBackLink({}, false)).toEqual(settings);
  });

  it.each([undefined, "/projects", "https://elsewhere.example", "//elsewhere.example"])(
    "returns to Agents for an absent or unknown origin (%s)",
    (from) => {
      expect(getAgentBackLink({ from, q: "tools" }, true)).toEqual({ href: "/agents?q=tools", destination: "agents" });
    },
  );

  it.each([
    ["sessions", "sessions"], ["limits", "limits"], [["sessions", "limits"], "sessions"],
    ["capabilities", "capabilities"], ["usage", "capabilities"], [undefined, "capabilities"],
  ])("reads tab %s as %s", (tab, expected) => {
    expect(getAgentTab({ tab })).toBe(expected);
  });
});
