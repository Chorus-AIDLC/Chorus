// harden-swarm-dispatch-resilience — pure rules: the dispatch-wait expiry predicate (D1/D2), the
// wait clocks (D1), the pool cap (D6) and the completion summary's HEAD-drift lines (D8).
import { describe, expect, it } from "vitest";
import {
  DELEGATED_RETRY_GRACE_MS,
  MAX_CANDIDATE_AGENTS,
  assertPoolSize,
  dispatchWaitExpiry,
  parsePlan,
} from "../swarm-run.types";
import { readonlyHeadGroups, readonlyHeadSummary, sameCommit } from "../swarm-run.service";
import { nextWaitState } from "../swarm-dispatch.service";

const NOW = new Date("2026-12-31T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const RUN = { mainAgentUuid: "A", dispatchWaitSec: 1800 };
const waiting = (over: Record<string, unknown> = {}) => ({
  status: "retrying", waitReason: "executor_offline", dispatchWaitStartedAt: ago(60_000), offlineSince: ago(60_000), executorAgentUuid: "B",
  ...over,
}) as Parameters<typeof dispatchWaitExpiry>[0];

describe("dispatchWaitExpiry", () => {
  it("only a classified counting wait can expire; queued and legacy null never do", () => {
    for (const waitReason of [null, "queued", "something_else"]) {
      expect(dispatchWaitExpiry(waiting({ waitReason, dispatchWaitStartedAt: ago(10 * 3600_000), offlineSince: null }), RUN, NOW)).toBeNull();
    }
    expect(dispatchWaitExpiry(waiting({ status: "dispatched", dispatchWaitStartedAt: ago(10 * 3600_000) }), RUN, NOW)).toBeNull();
  });

  it("a delegated retry offline expires at the 240 s grace; the total bound applies to every counting reason", () => {
    expect(dispatchWaitExpiry(waiting({ offlineSince: ago(DELEGATED_RETRY_GRACE_MS - 1) }), RUN, NOW)).toBeNull();
    expect(dispatchWaitExpiry(waiting({ offlineSince: ago(DELEGATED_RETRY_GRACE_MS) }), RUN, NOW)).toEqual({ deadline: "grace" });
    // The main agent's worker, a pending (first-dispatch) worker and exit_confirm get no grace.
    expect(dispatchWaitExpiry(waiting({ executorAgentUuid: "A", offlineSince: ago(600_000) }), RUN, NOW)).toBeNull();
    expect(dispatchWaitExpiry(waiting({ status: "pending", offlineSince: ago(600_000) }), RUN, NOW)).toBeNull();
    expect(dispatchWaitExpiry(waiting({ waitReason: "exit_confirm", offlineSince: null, dispatchWaitStartedAt: ago(600_000) }), RUN, NOW)).toBeNull();
    for (const waitReason of ["executor_offline", "main_place_pending", "exit_confirm"]) {
      expect(dispatchWaitExpiry(waiting({ waitReason, executorAgentUuid: "A", dispatchWaitStartedAt: ago(1800_000) }), RUN, NOW)).toEqual({ deadline: "total" });
    }
  });
});

describe("dispatchWaitExpiry: attribution to the earliest absolute deadline", () => {
  it("both deadlines passed: the one that fired FIRST wins (the total bound can precede the grace)", () => {
    // The total clock started long before the retry went offline: total fired first.
    const totalFirst = waiting({ dispatchWaitStartedAt: ago(1800_000 + 600_000), offlineSince: ago(DELEGATED_RETRY_GRACE_MS + 1000) });
    expect(dispatchWaitExpiry(totalFirst, RUN, NOW)).toEqual({ deadline: "total" });
    // The grace fired before the total bound.
    const graceFirst = waiting({ dispatchWaitStartedAt: ago(1800_000 + 1000), offlineSince: ago(1800_000) });
    expect(dispatchWaitExpiry(graceFirst, RUN, NOW)).toEqual({ deadline: "grace" });
    // Only the total passed while the grace is still open (offline just started).
    expect(dispatchWaitExpiry(waiting({ dispatchWaitStartedAt: ago(1800_000), offlineSince: ago(1000) }), RUN, NOW)).toEqual({ deadline: "total" });
  });
});

describe("nextWaitState", () => {
  const state = (waitReason: string | null, dispatchWaitStartedAt: Date | null, offlineSince: Date | null = null) =>
    ({ waitReason, dispatchWaitStartedAt, offlineSince });

  it("queued clears both clocks; entering a counting reason from queued / null starts the total clock now", () => {
    expect(nextWaitState(state("executor_offline", ago(5000), ago(5000)), "queued", NOW)).toEqual(state("queued", null, null));
    expect(nextWaitState(state(null, ago(3600_000)), "main_place_pending", NOW)).toEqual(state("main_place_pending", NOW));
    expect(nextWaitState(state("queued", null), "exit_confirm", NOW)).toEqual(state("exit_confirm", NOW));
  });

  it("keeps the total clock across counting reasons; the grace clock starts on entering executor_offline and is kept there", () => {
    const start = ago(300_000);
    const offline = nextWaitState(state("exit_confirm", start), "executor_offline", NOW);
    expect(offline).toEqual(state("executor_offline", start, NOW));
    const later = new Date(NOW.getTime() + 60_000);
    expect(nextWaitState(offline, "executor_offline", later)).toEqual(offline);
    expect(nextWaitState(offline, "exit_confirm", later)).toEqual(state("exit_confirm", start, null));
  });
});

describe("assertPoolSize / the plan schema", () => {
  it("allows 50 agents including the main agent, rejects 51, and the raw list may be longer up to 200", () => {
    const pool = (n: number) => Array.from({ length: n }, (_, i) => `agent-${i}`);
    expect(() => assertPoolSize(pool(MAX_CANDIDATE_AGENTS))).not.toThrow();
    expect(() => assertPoolSize(pool(MAX_CANDIDATE_AGENTS + 1))).toThrow(expect.objectContaining({ swarmCode: "invalid_plan" }));
    const uuid = "a0000000-0000-4000-8000-000000000000";
    const plan = { goal: "g", mode: "readonly", maxWorkers: 1, workerTimeoutSec: 600, workers: [{ goal: "w", expectedOutput: "o" }] };
    expect(parsePlan({ ...plan, candidateAgentUuids: new Array(200).fill(uuid) }).candidateAgentUuids).toHaveLength(200);
    expect(() => parsePlan({ ...plan, candidateAgentUuids: new Array(201).fill(uuid) })).toThrow();
    // Read-only baseSha is optional but must be a SHA when present.
    expect(parsePlan({ ...plan, baseSha: "abc1234" }).baseSha).toBe("abc1234");
    expect(() => parsePlan({ ...plan, baseSha: "nope" })).toThrow();
  });
});

describe("read-only HEAD warnings in the completion summary", () => {
  it("lists mismatches and the divergence; nothing without warnings", () => {
    const indexOf = new Map([["w1", 1], ["w2", 2]]);
    expect(readonlyHeadSummary([], indexOf)).toBe("");
    const text = readonlyHeadSummary([
      { type: "readonly_head_mismatch", payload: { workerUuid: "w2", attempt: 1, expected: "abc1234", actual: "def5678" } },
      { type: "readonly_head_divergence", payload: { heads: [{ head: "abc1234", workerUuids: ["w1"] }, { head: "def5678", workerUuids: ["w2"] }] } },
    ], indexOf);
    expect(text).toContain("worker 2 attempt 1 read def5678, expected baseSha abc1234");
    expect(text).toContain("abc1234 (worker 1); def5678 (worker 2)");
    expect(sameCommit("abc1234", "abc1234ffff")).toBe(true);
    expect(sameCommit("abc1234", "abd1234")).toBe(false);
  });
});

describe("completion wake HEAD grouping is regrouped from the attempts", () => {
  it("includes every worker, even one that acked after the last divergence event, using each worker's latest HEAD", () => {
    const indexOf = new Map([["w1", 1], ["w2", 2], ["w3", 3]]);
    const staleEvent = [{ type: "readonly_head_divergence" as const, payload: { heads: [{ head: "aaa1111", workerUuids: ["w1"] }, { head: "bbb2222", workerUuids: ["w2"] }] } }];
    const groups = readonlyHeadGroups([
      { workerUuid: "w1", attempt: 1, startHead: "aaa1111" },
      { workerUuid: "w2", attempt: 1, startHead: "aaa1111" },
      { workerUuid: "w2", attempt: 2, startHead: "bbb2222" },
      { workerUuid: "w3", attempt: 1, startHead: "aaa1111" },
      { workerUuid: "w3", attempt: 2, startHead: null },
    ]);
    expect(groups).toEqual([{ head: "aaa1111", workerUuids: ["w1", "w3"] }, { head: "bbb2222", workerUuids: ["w2"] }]);
    const text = readonlyHeadSummary(staleEvent, indexOf, groups);
    expect(text).toContain("aaa1111 (worker 1, worker 3); bbb2222 (worker 2)");
    // A single HEAD (or a baseSha run: null) writes no divergence line, whatever the events say.
    expect(readonlyHeadGroups([{ workerUuid: "w1", attempt: 1, startHead: "aaa1111" }, { workerUuid: "w2", attempt: 1, startHead: "aaa1111" }])).toBeNull();
    expect(readonlyHeadSummary(staleEvent, indexOf, null)).toBe("");
    // No groups argument (older caller): the last event is still used.
    expect(readonlyHeadSummary(staleEvent, indexOf)).toContain("aaa1111 (worker 1); bbb2222 (worker 2)");
  });
});

describe("skill docs: a delegated retry waits, a first dispatch does not", () => {
  const files = [
    "public/skill/develop-chorus/SKILL.md", "public/chorus-plugin/skills/develop/SKILL.md", "public/agy-plugin/skills/chorus-develop/CONTINUED.md",
    "public/kiro-plugin/.kiro/skills/chorus-develop/SKILL.md", "packages/chorus-hermes/chorus/skills/develop/SKILL.md",
    "packages/openclaw-plugin/skills/develop/SKILL.md", "packages/chorus-dsh/skills/develop-chorus/SKILL.md", "packages/chorus-pi/skills/develop/SKILL.md",
    "docs/MCP_TOOLS.md",
  ];
  it.each(files)("%s", async (file) => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    expect(text).not.toMatch(/delegated worker never waits/);
    expect(text).toMatch(/240 s/);
    expect(text).toMatch(/`queued`/);
    expect(text).toMatch(/readonly_head_mismatch/);
  });
});
