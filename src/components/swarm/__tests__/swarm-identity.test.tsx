// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SwarmHealthDot } from "../swarm-status-badge";
import { swarmTone, SWARM_TONE } from "../swarm-status";
import { deriveSwarmHealth, workerStateCounts } from "../swarm-health";

afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

describe("Swarm identity", () => {
  it("meets foreground/surface contrast in both themes", () => {
    const css = readFileSync(resolve("src/app/globals.css"), "utf8");
    const luminance = (hex: string) => {
      const channels = hex.match(/../g)!.map((pair) => Number.parseInt(pair, 16) / 255);
      const [red, green, blue] = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    for (const selector of [":root {", ".dark {"]) {
      const block = css.split(selector)[1].split("}")[0];
      const foreground = luminance(/--swarm-fg: #([a-f0-9]{6})/i.exec(block)![1]);
      const surface = luminance(/--swarm-surface: #([a-f0-9]{6})/i.exec(block)![1]);
      const contrast = (Math.max(surface, foreground) + 0.05) / (Math.min(surface, foreground) + 0.05);
      expect(contrast).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("plays once per run across recovery, reopening and refresh", () => {
    const dot = (runUuid: string, health = "running") => <SwarmHealthDot health={health} runUuid={runUuid} />;
    const view = render(dot("first"));
    expect(view.container.querySelector(".swarm-breathe")).not.toBeNull();
    expect(JSON.parse(sessionStorage.getItem("chorus-swarm-breathed")!)).toContain("first");
    view.rerender(dot("first", "attention"));
    expect(view.container.querySelector(".swarm-breathe")).toBeNull();
    view.rerender(dot("first"));
    expect(view.container.querySelector(".swarm-breathe")).toBeNull();
    view.unmount();
    const reopened = render(dot("first"));
    expect(reopened.container.querySelector(".swarm-breathe")).toBeNull();
    sessionStorage.setItem("chorus-swarm-breathed", JSON.stringify(["after-reload"]));
    reopened.rerender(dot("after-reload"));
    expect(reopened.container.querySelector(".swarm-breathe")).toBeNull();
    reopened.rerender(dot("another"));
    expect(reopened.container.querySelector(".swarm-breathe")).not.toBeNull();
  });
  it("never animates secondary dots, attention, terminal states or reduced motion", () => {
    const view = render(<SwarmHealthDot health="running" />);
    for (const health of ["attention", "done", "finishing", "failed", "cancelled"]) {
      view.rerender(<SwarmHealthDot health={health} runUuid="static" />);
      expect(view.container.querySelector(".swarm-breathe")).toBeNull();
    }
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    view.rerender(<SwarmHealthDot health="running" runUuid="static" />);
    expect(view.container.querySelector(".swarm-breathe")).toBeNull();
  });
  it("uses neutral tones for unknown values and never infers attention from raw retries", () => {
    expect(swarmTone("future")).toBe(SWARM_TONE.queued);
    expect(swarmTone("constructor")).toBe(SWARM_TONE.queued);
    const run = { status: "running", workerCounts: { retrying: 2, running: 1 } };
    const aggregate = { attentionCount: 1, waitingCounts: { queued: 1, executor_offline: 1, main_place_pending: 0, exit_confirm: 0 } };
    expect(deriveSwarmHealth(run).state).toBe("running");
    expect(deriveSwarmHealth({ ...run, ...aggregate }).state).toBe("attention");
    // The real status buckets stay whole; attention is reported alongside them.
    expect(workerStateCounts(run.workerCounts, aggregate.attentionCount)).toEqual({ running: 1, queued: 2, attention: 1, done: 0, failed: 0, cancelled: 0 });
  });
});
