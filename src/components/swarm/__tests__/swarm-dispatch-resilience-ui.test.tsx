// @vitest-environment jsdom
// harden-swarm-dispatch-resilience — wait-reason labels (D1), the persistent re-confirm prompt
// and a version-consistent plan dialog (D7 / I-4), and the HEAD drift hints (D8).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";

const subscribers = vi.hoisted(() => new Set<(event: Record<string, unknown>) => void>());
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@/components/markdown-content", () => ({
  MarkdownContent: ({ children }: { children: string }) => <div data-testid="markdown">{children}</div>,
}));
vi.mock("@/contexts/dashboard-event-context", () => ({
  STREAM_RESET_EVENT: "stream_reset",
  useDashboardEventsOptional: () => ({
    subscribe: (fn: (event: Record<string, unknown>) => void) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
  }),
}));
vi.mock("@/contexts/realtime-context", () => ({
  useRealtimeEntityTypeEvent: () => {},
  useRealtimeEntityEvent: () => {},
}));
vi.mock("@/contexts/agent-presence-context", () => ({
  useAgentPresenceOptional: () => ({ connections: [], openChatForAgent: vi.fn(), openChatForActiveSession: vi.fn(), setModalOpen: vi.fn() }),
}));

import { SwarmModalProvider, useSwarmModalOptional } from "../swarm-modal-context";
import { SwarmPlanDialog } from "../swarm-plan-dialog";
import { ExecutorCell, executorInfoOf, needsReconfirmation } from "../executor-chip";
import { PlanSummary, planSummaryFromRun } from "../plan-summary";
import { replaySwarmEvents, swarmEventsCaughtUp } from "../swarm-client";
import type { SwarmRunEventDTO } from "@/services/swarm-run.types";

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;
let handler: Handler;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const r = handler(String(url), init) ?? { status: 404, body: { success: false, error: { code: "not_found", message: "nf" } } };
  const status = r.status ?? 200;
  return { ok: status >= 200 && status < 300, status, json: async () => r.body } as Response;
});
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  subscribers.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown) => ({ body: { success: true, data } });
const NOW = new Date().toISOString();
const A = "a0000000-0000-4000-8000-000000000000";
const B = "b0000000-0000-4000-8000-000000000000";
const C = "c0000000-0000-4000-8000-000000000000";

function worker(over: Record<string, unknown> = {}) {
  return {
    uuid: "w1", runUuid: "r1", index: 1, goal: "Audit", input: null, expectedOutput: "Findings", writeScope: [], status: "pending",
    currentAttempt: 0, dispatchWaitStartedAt: null, waitReason: null, failureReason: null, branch: null, worktreePath: null, worktreeState: null,
    acceptedDeliveryUuid: null, executorAgentUuid: A, executorName: "Ada", kind: null, executorSource: "plan", planKey: "k1",
    recommendReason: null, executionHost: null, executionCwd: null, revokedBranch: false, attempts: [], ...over,
  };
}

function runDetail(over: Record<string, unknown> = {}) {
  return {
    uuid: "r1", projectUuid: "p1", targetType: "task", targetUuid: "t1", rootIdeaUuid: "i1", mainAgentUuid: A, mainSessionId: "task:t1",
    createdByType: "agent", createdByUuid: A, mode: "readonly", status: "pending_confirmation", goal: "Split", requestGoal: null, budgetTier: null,
    planVersion: 3, confirmedVersion: null, confirmedByUuid: null, confirmedAt: null, spawnDepth: 0, maxWorkers: 2, workerTimeoutSec: 1800,
    maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null,
    baseSha: null, executionHost: null, executionCwd: null, candidateAgentUuids: [A, B], summary: null, cancelReason: null, lastEventSeq: 3,
    startedAt: null, endedAt: null, createdAt: NOW, updatedAt: NOW, workerCounts: { pending: 2 },
    workers: [
      worker(),
      worker({ uuid: "w2", index: 2, goal: "Review", planKey: "k2", executorAgentUuid: B, executorName: "Bea" }),
    ],
    deliveries: [], usage: {}, workerUsage: {}, executorUsage: {}, ...over,
  };
}

function event(seq: number, type: string, payload: Record<string, unknown> = {}): SwarmRunEventDTO {
  return {
    uuid: `e${seq}`, runUuid: "r1", seq, type, workerUuid: null, attempt: null, actorType: "agent", actorUuid: A, actorLabel: "Ada",
    payload, wakeDeliveredAt: null, createdAt: NOW,
  };
}

const NAMES = { [A]: "Ada", [B]: "Bea", [C]: "Cy" };
const created = event(1, "plan_created", { workers: [] });
const moved = event(2, "plan_updated", {
  escalated: true, agentNames: NAMES, escalationKeys: ["executor_changed"], poolAdded: [],
  executorChanges: [{ workerKey: "k2", workerIndex: 2, goal: "Review", from: A, to: B }],
});

// A 200-event plan history (one full page) whose seq 1..200 reach lastEventSeq=200: the
// replay must still read the next page, and a failure there is NOT a complete history.
const fullPage = [created, moved, ...Array.from({ length: 198 }, (_, i) => event(i + 3, "plan_updated", { escalated: false, executorChanges: [], poolAdded: [], escalationKeys: [] }))];
function pagedEvents(url: string, secondPage: "fail" | "ok") {
  const after = Number(new URL(url, "http://x").searchParams.get("afterSeq"));
  if (after === 0) return ok({ events: fullPage, lastSeq: 200 });
  if (secondPage === "fail") return { status: 503, body: { success: false, error: { code: "unavailable", message: "down" } } };
  return ok({ events: [], lastSeq: 200 });
}

describe("replaySwarmEvents across pages", () => {
  it("page 1 OK and page 2 HTTP 503 is incomplete (with the prefix), never caught up", async () => {
    handler = (url) => (url.startsWith("/api/swarm-runs/r1/events") ? pagedEvents(url, "fail") : undefined);
    const result = await replaySwarmEvents("r1", 0);
    const eventCalls = fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/swarm-runs/r1/events"));
    expect(eventCalls.map(([u]) => new URL(String(u), "http://x").searchParams.get("afterSeq"))).toEqual(["0", "200"]);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBe(503);
    expect(result.partial).toHaveLength(200);
    // The prefix alone reaches lastEventSeq, yet a failed replay is not a confirmable history.
    expect(swarmEventsCaughtUp({ lastEventSeq: 200 }, result.partial, result.ok)).toBe(false);
  });

  it("a first-page failure has an empty prefix; a complete replay is caught up", async () => {
    handler = (url) => (url.startsWith("/api/swarm-runs/r1/events") ? { status: 503, body: { success: false } } : undefined);
    const failed = await replaySwarmEvents("r1", 0);
    expect(failed).toMatchObject({ ok: false, partial: [] });
    handler = (url) => (url.startsWith("/api/swarm-runs/r1/events") ? pagedEvents(url, "ok") : undefined);
    const done = await replaySwarmEvents("r1", 0);
    expect(done.ok && done.data).toHaveLength(200);
    expect(swarmEventsCaughtUp({ lastEventSeq: 200 }, done.ok ? done.data : [], done.ok)).toBe(true);
  });
});

describe("needsReconfirmation", () => {
  const run = runDetail() as unknown as Parameters<typeof needsReconfirmation>[0];

  it("Prompt survives a later goal edit: the change stays until the plan is confirmed", () => {
    const goalOnly = event(3, "plan_updated", { escalated: false, executorChanges: [], poolAdded: [], escalationKeys: [] });
    const prompt = needsReconfirmation(run, [created, moved, goalOnly]);
    expect(prompt?.changes).toEqual([expect.objectContaining({ workerKey: "k2", currentIndex: 2, from: A, to: B })]);
    // Cleared by the confirmation (and never shown once the run left pending_confirmation).
    expect(needsReconfirmation(run, [created, moved, goalOnly, event(4, "confirmed", { planVersion: 3 })])).toBeNull();
    expect(needsReconfirmation({ ...run, status: "running" }, [created, moved])).toBeNull();
  });

  it("a reorder (no server escalation) gives no prompt; a reorder after an escalation follows the worker by key", () => {
    const reorder = event(3, "plan_updated", { escalated: false, executorChanges: [], poolAdded: [], escalationKeys: [] });
    expect(needsReconfirmation(run, [created, reorder])).toBeNull();
    const reordered = { ...run, workers: [{ ...run.workers[1], index: 1 }, { ...run.workers[0], index: 2 }] };
    expect(needsReconfirmation(reordered, [created, moved, reorder])?.changes[0]).toMatchObject({ workerKey: "k2", currentIndex: 1 });
  });

  it("a removed worker keeps that version's index, marked removed; a new worker never inherits the key", () => {
    const onlyFirst = { ...run, workers: [run.workers[0], { ...run.workers[1], planKey: "k-new", goal: "Other" }] };
    expect(needsReconfirmation(onlyFirst, [created, moved])?.changes[0]).toMatchObject({ workerKey: "k2", currentIndex: null, workerIndex: 2 });
  });

  it("a new delegated worker and a pool-only addition both prompt", () => {
    const added = event(2, "plan_updated", {
      escalated: true, escalationKeys: ["delegate_added"], poolAdded: [],
      executorChanges: [{ workerKey: "k3", workerIndex: 3, goal: "New", from: A, to: B }],
    });
    expect(needsReconfirmation(run, [created, added])?.changes).toHaveLength(1);
    const pool = event(2, "plan_updated", { escalated: true, escalationKeys: ["pool_added"], poolAdded: [C], executorChanges: [], agentNames: NAMES });
    expect(needsReconfirmation(run, [created, pool])).toMatchObject({ changes: [], poolAdded: [C] });
  });
});

describe("plan card rendering", () => {
  const renderSummary = (events: SwarmRunEventDTO[], messages: Record<string, unknown> = en, over: Record<string, unknown> = {}) => {
    const run = runDetail(over) as never;
    return render(
      <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
        <PlanSummary plan={planSummaryFromRun(run)} clientType={null} executorsChanged={needsReconfirmation(run, events)} />
      </NextIntlClientProvider>,
    );
  };

  it("lists 'Worker 2: Ada → Bea' and the pool additions (en + zh)", () => {
    const pool = event(3, "plan_updated", { escalated: true, escalationKeys: ["pool_added"], poolAdded: [C], executorChanges: [], agentNames: NAMES });
    renderSummary([created, moved, pool]);
    const notice = screen.getByTestId("swarm-executor-reconfirm");
    expect(within(notice).getByTestId("swarm-reconfirm-change").textContent).toBe("Worker 2: Ada → Bea");
    expect(within(notice).getByTestId("swarm-reconfirm-pool").textContent).toContain("Cy");
    cleanup();
    renderSummary([created, moved], zh);
    expect(screen.getByTestId("swarm-reconfirm-change").textContent).toContain("Ada → Bea");
  });

  it("the run-level HEAD divergence hint lists the distinct commits", () => {
    renderSummary([], en, {
      status: "running",
      headDivergence: [{ head: "abc1234", workerUuids: ["w1"] }, { head: "def5678", workerUuids: ["w2"] }],
    });
    const hint = screen.getByTestId("swarm-head-divergence").textContent ?? "";
    expect(hint).toContain("abc1234 (Worker 1)");
    expect(hint).toContain("def5678 (Worker 2)");
  });
});

describe("wait-reason labels", () => {
  const cell = (over: Record<string, unknown>, messages: Record<string, unknown> = en) => render(
    <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
      <ExecutorCell executor={executorInfoOf(worker(over))!} mode="readonly" />
    </NextIntlClientProvider>,
  );

  it("Queued worker is labelled queued", () => {
    cell({ waitReason: "queued" });
    expect(screen.getByTestId("swarm-wait-reason")).toMatchObject({ textContent: "Queued" });
  });

  it("Offline executor is labelled with its name, in en and zh", () => {
    cell({ status: "retrying", currentAttempt: 1, waitReason: "executor_offline", executorAgentUuid: B, executorName: "Bea" });
    expect(screen.getByTestId("swarm-wait-reason").textContent).toBe("Waiting for Bea's daemon");
    cleanup();
    cell({ status: "retrying", currentAttempt: 1, waitReason: "executor_offline", executorAgentUuid: B, executorName: "Bea" }, zh);
    expect(screen.getByTestId("swarm-wait-reason").textContent).toBe("正在等待 Bea 的守护进程");
  });

  it("shows no label once dispatched, a neutral one for an unknown reason, and the HEAD mismatch hint", () => {
    cell({ status: "running", waitReason: "queued" });
    expect(screen.queryByTestId("swarm-wait-reason")).toBeNull();
    cleanup();
    cell({ waitReason: "something_new" });
    expect(screen.getByTestId("swarm-wait-reason").textContent).toBe("Waiting");
    cleanup();
    cell({ status: "running", headMismatch: { expected: "abc1234", actual: "def5678" } });
    expect(screen.getByTestId("swarm-head-mismatch").textContent).toBe("Read commit def5678, but the plan starts from abc1234.");
  });
});

describe("confirm dialog stays on one plan version", () => {
  function Opener() {
    const modal = useSwarmModalOptional()!;
    return <button onClick={() => modal.openSwarmConfirm("r1")}>open-confirm</button>;
  }
  const renderDialog = () => render(
    <NextIntlClientProvider locale="en" messages={en} onError={() => {}}>
      <SwarmModalProvider>
        <Opener />
        <SwarmPlanDialog />
      </SwarmModalProvider>
    </NextIntlClientProvider>,
  );
  const confirmBodies = () => fetchMock.mock.calls
    .filter(([u, init]) => String(u) === "/api/swarm-runs/r1/confirm" && init?.method === "POST")
    .map(([, init]) => JSON.parse(String(init!.body)));

  it("Dialog follows a concurrent edit: refreshes run + events on run-changed and confirms the new version", async () => {
    let version = 3;
    let events = [created];
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ planVersion: version, lastEventSeq: events.length }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events, lastSeq: events.length });
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok({ eligible: true, connection: null });
      if (url === "/api/swarm-runs/r1/confirm" && init?.method === "POST") return ok(runDetail({ status: "running" }));
    };
    renderDialog();
    fireEvent.click(screen.getByText("open-confirm"));
    expect(await screen.findByText("Plan v3")).toBeTruthy();
    expect(screen.queryByTestId("swarm-executor-reconfirm")).toBeNull();
    // Another editor saves version 4, moving worker 2 to Bea.
    version = 4;
    events = [created, moved];
    for (const fn of subscribers) fn({ type: "swarm_run_changed", runUuid: "r1" });
    expect(await screen.findByText("Plan v4")).toBeTruthy();
    expect((await screen.findByTestId("swarm-reconfirm-change")).textContent).toBe("Worker 2: Ada → Bea");
    fireEvent.click(screen.getByTestId("swarm-plan-confirm"));
    await waitFor(() => expect(confirmBodies()).toHaveLength(1));
    expect(confirmBodies()[0]).toMatchObject({ planVersion: 4 });
  });

  it("a stale_plan_version rejection refreshes the dialog and asks for a review", async () => {
    let version = 3;
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ planVersion: version, lastEventSeq: 1 }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [created], lastSeq: 1 });
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok({ eligible: true, connection: null });
      if (url === "/api/swarm-runs/r1/confirm" && init?.method === "POST") {
        version = 5;
        return { status: 409, body: { success: false, error: { code: "stale_plan_version", message: "stale" } } };
      }
    };
    renderDialog();
    fireEvent.click(screen.getByText("open-confirm"));
    expect(await screen.findByText("Plan v3")).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-plan-confirm"));
    expect((await screen.findByTestId("swarm-plan-error")).textContent).toBe(en.swarm.plan.reconfirm.stale);
    expect(await screen.findByText("Plan v5")).toBeTruthy();
    expect(screen.getByTestId("swarm-plan-dialog")).toBeTruthy();
    expect(confirmBodies()[0]).toMatchObject({ planVersion: 3 });
  });

  it("confirm stays disabled with Retry while events fail to load or lag behind lastEventSeq", async () => {
    let mode: "fail" | "behind" | "ok" = "fail";
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ planVersion: 4, lastEventSeq: 2 }));
      if (url.startsWith("/api/swarm-runs/r1/events")) {
        if (mode === "fail") return { status: 500, body: { success: false, error: { code: "internal", message: "down" } } };
        const events = mode === "behind" ? [created] : [created, moved];
        return ok({ events, lastSeq: events.length });
      }
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok({ eligible: true, connection: null });
      if (url === "/api/swarm-runs/r1/confirm" && init?.method === "POST") return ok(runDetail({ status: "running" }));
    };
    renderDialog();
    fireEvent.click(screen.getByText("open-confirm"));
    expect(await screen.findByText("Plan v4")).toBeTruthy();
    const confirm = () => screen.getByTestId("swarm-plan-confirm") as HTMLButtonElement;
    const retry = await screen.findByTestId("swarm-plan-events-retry");
    expect(retry.textContent).toContain(en.swarm.plan.eventsBehind);
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    // Retry with a replay that is still behind lastEventSeq: still disabled.
    mode = "behind";
    fireEvent.click(within(retry).getByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/swarm-runs/r1/events")).length).toBeGreaterThanOrEqual(2));
    expect(screen.getByTestId("swarm-plan-events-retry")).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    // Caught up: the change list renders and confirm is enabled.
    mode = "ok";
    fireEvent.click(within(screen.getByTestId("swarm-plan-events-retry")).getByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-events-retry")).toBeNull());
    expect((await screen.findByTestId("swarm-reconfirm-change")).textContent).toBe("Worker 2: Ada → Bea");
    expect(confirm().disabled).toBe(false);
    expect(confirmBodies()).toHaveLength(0);
    fireEvent.click(confirm());
    await waitFor(() => expect(confirmBodies()).toEqual([expect.objectContaining({ planVersion: 4 })]));
  });

  it("a later-page failure keeps confirm disabled with Retry; after recovery the change list shows and confirm works", async () => {
    let secondPage: "fail" | "ok" = "fail";
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ planVersion: 4, lastEventSeq: 200 }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return pagedEvents(url, secondPage);
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok({ eligible: true, connection: null });
      if (url === "/api/swarm-runs/r1/confirm" && init?.method === "POST") return ok(runDetail({ status: "running" }));
    };
    renderDialog();
    fireEvent.click(screen.getByText("open-confirm"));
    expect(await screen.findByText("Plan v4")).toBeTruthy();
    const confirm = () => screen.getByTestId("swarm-plan-confirm") as HTMLButtonElement;
    const retry = await screen.findByTestId("swarm-plan-events-retry");
    expect(retry.textContent).toContain(en.swarm.plan.eventsBehind);
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(confirmBodies()).toHaveLength(0);
    secondPage = "ok";
    fireEvent.click(within(retry).getByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-events-retry")).toBeNull());
    expect((await screen.findByTestId("swarm-reconfirm-change")).textContent).toBe("Worker 2: Ada → Bea");
    expect(confirm().disabled).toBe(false);
    fireEvent.click(confirm());
    await waitFor(() => expect(confirmBodies()).toEqual([expect.objectContaining({ planVersion: 4 })]));
  });

  it("Cancel plan is conditional on pending_confirmation + the shown version; a mismatch says the plan changed", async () => {
    let version = 3;
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ planVersion: version, lastEventSeq: 1 }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [created], lastSeq: 1 });
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok({ eligible: true, connection: null });
      if (url === "/api/swarm-runs/r1/cancel" && init?.method === "POST") {
        version = 4;
        return { status: 409, body: { success: false, error: { code: "stale_plan_version", message: "The run is running" } } };
      }
    };
    renderDialog();
    fireEvent.click(screen.getByText("open-confirm"));
    expect(await screen.findByText("Plan v3")).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-plan-cancel"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: en.swarm.plan.cancelPlan }));
    expect((await screen.findByTestId("swarm-plan-error")).textContent).toBe(en.swarm.plan.cancelStale);
    const bodies = fetchMock.mock.calls.filter(([u, i]) => String(u) === "/api/swarm-runs/r1/cancel" && i?.method === "POST").map(([, i]) => JSON.parse(String(i!.body)));
    expect(bodies).toEqual([{ expectedStatus: "pending_confirmation", expectedPlanVersion: 3 }]);
    expect(await screen.findByText("Plan v4")).toBeTruthy();
  });
});
