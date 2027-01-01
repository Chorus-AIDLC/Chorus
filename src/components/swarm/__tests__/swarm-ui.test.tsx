// @vitest-environment jsdom
// redesign-swarm-ui — entry button, start dialog, plan confirm, drawer card and the
// master-detail run view (Result first, worker output first, Details, Activity, SSE replay).
import React from "react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@/components/markdown-content", () => ({
  MarkdownContent: ({ children }: { children: string }) => <div data-testid="markdown">{children}</div>,
}));

// Captured dashboard SSE subscriber, so tests can push swarm_run_changed / stream_reset.
const sse = vi.hoisted(() => ({ subscribers: new Set<(e: Record<string, unknown>) => void>() }));
vi.mock("@/contexts/dashboard-event-context", () => ({
  STREAM_RESET_EVENT: "stream_reset",
  useDashboardEventsOptional: () => ({
    subscribe: (cb: (e: Record<string, unknown>) => void) => {
      sse.subscribers.add(cb);
      return () => sse.subscribers.delete(cb);
    },
  }),
}));
const realtime = vi.hoisted(() => ({ handlers: [] as Array<() => void> }));
vi.mock("@/contexts/realtime-context", () => ({
  useRealtimeEntityTypeEvent: (_type: string, cb: () => void) => {
    realtime.handlers.push(cb);
  },
}));
const presence = vi.hoisted(() => ({
  status: "ok",
  connections: [] as unknown[],
  openChatForAgent: vi.fn(),
  openChatForActiveSession: vi.fn(),
  setModalOpen: vi.fn(),
}));
vi.mock("@/contexts/agent-presence-context", () => ({
  useAgentPresenceOptional: () => presence,
}));

import { SwarmModalProvider, useSwarmModalOptional } from "../swarm-modal-context";
import { SwarmPlanDialog, draftProblem, defaultDraft, draftToPlan, usdEnforcementFor } from "../swarm-plan-dialog";
import { SwarmRunModal, eventDetail, parseRunSummary } from "../swarm-run-modal";
import { SwarmRunsSection } from "../swarm-runs-section";
import { WorkerExecutorCell } from "../executor-chip";
import { PlanSummary, type PlanSummaryData } from "../plan-summary";
import { UseSwarmButton } from "../use-swarm-button";
import { SwarmSessionBackLink } from "../swarm-session-link";
import { mergeEvents } from "../swarm-client";
import { BUDGET_TIERS, tierBudgets } from "../swarm-status";
import { SWARM_BUDGET_TIERS, deriveTierBudgets } from "@/services/swarm-run.types";
import { swarmRunUuidOf } from "@/components/notification-popup";

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;
let handler: Handler;
// Unhandled run-list reads answer "no runs" (the entry stays disabled until they answer);
// a test that wants the read to fail returns an error for them explicitly.
const noRuns = (url: string): { status?: number; body: unknown } | undefined =>
  url.endsWith("/root-idea") ? { body: { success: true, data: { rootIdeaUuid: null, directIdeaUuid: null } } }
    : url.startsWith("/api/swarm-runs?ideaUuid=") ? { body: { success: true, data: [] } } : undefined;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const r = handler(String(url), init) ?? noRuns(String(url)) ?? { status: 404, body: { success: false, error: { code: "not_found", message: "nf" } } };
  const status = r.status ?? 200;
  return { ok: status >= 200 && status < 300, status, json: async () => r.body } as Response;
});

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  sse.subscribers.clear();
  realtime.handlers = [];
  presence.connections = [];
  presence.status = "ok";
  presence.openChatForAgent.mockClear();
  presence.openChatForActiveSession.mockClear();
  presence.setModalOpen.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown) => ({ body: { success: true, data } });
const NOW = new Date().toISOString();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const posts = () => fetchMock.mock.calls.filter(([url, init]) => url === "/api/swarm-runs" && init?.method === "POST");

function eligibility(over: Record<string, unknown> = {}) {
  return { eligible: true, reason: null, mainAgentUuid: "a1", capableDaemon: true, writableAvailable: true, connection: { uuid: "c1", host: "h", cwd: "/r", clientType: "claude_code", readonlyOnly: false }, ...over };
}

const usage = (over: Record<string, unknown> = {}) => ({
  knownInputTokens: 10, knownOutputTokens: 5, knownCacheReadTokens: 0, knownCacheCreationTokens: 0, knownTotalTokens: 15,
  budgetCountedTokens: 15, reportedTurns: 1, unreportedTurns: 2, ...over,
});

function attempt(over: Record<string, unknown> = {}) {
  return {
    uuid: "att1", workerUuid: "w1", attempt: 1, sessionId: "swarm:w1:1", daemonSessionUuid: "ds1", connectionUuid: "c1",
    status: "running", receivedAt: NOW, ackAt: NOW, lastHeartbeatAt: NOW, deadlineAt: NOW, exitConfirmedAt: null, endedAt: null,
    startHead: null, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "probe", credentialIsolation: "full", cliVersion: null, failureReason: null, createdAt: NOW,
    ...over,
  };
}

function worker(over: Record<string, unknown> = {}) {
  return {
    uuid: "w1", runUuid: "r1", index: 1, goal: "Audit A", input: null, expectedOutput: "Findings", writeScope: [], status: "running",
    currentAttempt: 1, dispatchWaitStartedAt: null, failureReason: null, branch: null, worktreePath: null, worktreeState: null,
    acceptedDeliveryUuid: null, attempts: [attempt()],
    ...over,
  };
}

function runDetail(over: Record<string, unknown> = {}) {
  return {
    uuid: "r1", projectUuid: "p1", targetType: "task", targetUuid: "t1", rootIdeaUuid: "i1", mainAgentUuid: "a1", mainSessionId: "task:t1",
    createdByType: "user", createdByUuid: "u1", mode: "readonly", status: "running", goal: "Split the audit", requestGoal: null, budgetTier: null, planVersion: 1,
    confirmedVersion: 1, confirmedByUuid: "u1", confirmedAt: NOW, spawnDepth: 0, maxWorkers: 2, workerTimeoutSec: 1800,
    maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: 1000, workerBudgetTokens: 500, workerBudgetUsd: null,
    baseSha: null, executionHost: "h", executionCwd: "/r", summary: null, cancelReason: null, lastEventSeq: 2, startedAt: NOW,
    endedAt: null, createdAt: NOW, updatedAt: NOW, workerCounts: { running: 1 },
    workers: [worker()],
    deliveries: [],
    usage: usage(),
    workerUsage: { w1: usage() },
    ...over,
  };
}

function requestedRun(over: Record<string, unknown> = {}) {
  return runDetail({
    status: "requested", goal: "Audit the API", requestGoal: "Audit the API", budgetTier: "large", planVersion: 0,
    confirmedVersion: null, confirmedByUuid: null, confirmedAt: null, maxWorkers: 8, budgetTokens: null, workerBudgetTokens: null,
    startedAt: null, workerCounts: {}, workers: [], usage: usage({ knownInputTokens: 0, knownOutputTokens: 0, knownTotalTokens: 0, budgetCountedTokens: 0, reportedTurns: 0, unreportedTurns: 0 }),
    workerUsage: {}, ...over,
  });
}

/** A completed two-worker writable run: one merged, one in conflict and kept. */
function finishedRun(over: Record<string, unknown> = {}) {
  return runDetail({
    status: "completed", mode: "writable", baseSha: "abc1234", endedAt: NOW, workerCounts: { succeeded: 2 },
    summary: [
      { text: "Auth module refactored", deliveryUuid: "d1", attempt: 1, sha: "a".repeat(40) },
      { text: "Docs updated", deliveryUuid: "d2", attempt: 1 },
    ],
    workers: [
      worker({ status: "succeeded", acceptedDeliveryUuid: "d1", branch: "swarm/w1", worktreeState: "merged", attempts: [attempt({ status: "succeeded", endedAt: NOW })] }),
      worker({ uuid: "w2", index: 2, goal: "Update docs", status: "succeeded", acceptedDeliveryUuid: "d2", branch: "swarm/w2", worktreeState: "retained", worktreePath: "/wt/w2", attempts: [attempt({ uuid: "att2", workerUuid: "w2", status: "succeeded", endedAt: NOW, daemonSessionUuid: "ds2" })] }),
    ],
    deliveries: [
      { uuid: "d1", runUuid: "r1", workerUuid: "w1", attempt: 1, accepted: true, outcome: "succeeded", summary: "Refactored auth into three files", detail: null, commitSha: "a".repeat(40), shaVerification: "verified", verifiedSha: "a".repeat(40), createdAt: NOW },
      { uuid: "d2", runUuid: "r1", workerUuid: "w2", attempt: 1, accepted: true, outcome: "succeeded", summary: "Docs for the auth module", detail: null, commitSha: "b".repeat(40), shaVerification: "verified", verifiedSha: "b".repeat(40), createdAt: NOW },
    ],
    ...over,
  });
}

function event(seq: number, type: string, over: Record<string, unknown> = {}) {
  return { uuid: `e${seq}`, runUuid: "r1", seq, type, workerUuid: null, attempt: null, actorType: "system", actorUuid: "system", actorLabel: "Chorus", payload: {}, wakeDeliveredAt: null, createdAt: NOW, ...over };
}

function Opener({ run, worker: workerUuid }: { run?: string; worker?: string }) {
  const modal = useSwarmModalOptional()!;
  return <>{run && <button onClick={() => modal.openSwarmRun(run, workerUuid ? { workerUuid } : undefined)}>open-run</button>}</>;
}

function renderShell(children: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SwarmModalProvider>
        {children}
        <SwarmRunModal />
        <SwarmPlanDialog />
      </SwarmModalProvider>
    </NextIntlClientProvider>,
  );
}

/** Serve a run + its event log; returns the afterSeq values the view asked for. */
function serveRun(run: Record<string, unknown>, events: ReturnType<typeof event>[] = []) {
  const eventsCalls: number[] = [];
  let log = events;
  const runs: Record<string, unknown>[] = [run];
  handler = (url) => {
    if (url === `/api/swarm-runs/${run.uuid}`) return ok(runs[0]);
    const m = /\/api\/swarm-runs\/[^/]+\/events\?afterSeq=(\d+)/.exec(url);
    if (m) {
      const after = Number(m[1]);
      eventsCalls.push(after);
      const page = log.filter((e) => e.seq > after);
      return ok({ events: page, lastSeq: page.at(-1)?.seq ?? after });
    }
    if (url.startsWith("/api/swarm-runs?ideaUuid=")) return ok([{ ...run, targetTitle: "Task T" }]);
    return undefined;
  };
  return {
    eventsCalls,
    append: (e: ReturnType<typeof event>) => { log = [...log, e]; },
    replace: (next: Record<string, unknown>) => { runs[0] = next; },
  };
}

async function openRun(run: Record<string, unknown>, events: ReturnType<typeof event>[] = [], workerUuid?: string) {
  const served = serveRun(run, events);
  renderShell(<Opener run={String(run.uuid)} worker={workerUuid} />);
  fireEvent.click(screen.getByText("open-run"));
  await screen.findByTestId("swarm-run-status");
  return served;
}

const openMenu = (trigger: HTMLElement) => {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
};

// ===== Entry button =====

describe("UseSwarmButton", () => {
  it("is disabled with the no_agent_owner reason and does not open the dialog", async () => {
    handler = (url) => (url.includes("/eligibility") ? ok(eligibility({ eligible: false, reason: "no_agent_owner", capableDaemon: false, connection: null })) : undefined);
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" />);
    const button = await screen.findByTestId("use-swarm-button");
    await waitFor(() => expect(button.textContent).toContain(en.swarm.eligibility.no_agent_owner));
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull();
  });

  it("a target change resets eligibility: the new target is checking until its own answer arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    handler = (url) => (url.includes("targetUuid=t1") ? ok(eligibility()) : undefined);
    const view = renderShell(<UseSwarmButton targetType="task" targetUuid="t1" />);
    const button = await screen.findByTestId("use-swarm-button");
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("false"));
    fetchMock.mockImplementationOnce(async () => {
      await gate;
      return { ok: true, status: 200, json: async () => ({ success: true, data: eligibility({ eligible: false, reason: "no_agent_owner" }) }) } as Response;
    });
    view.rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <SwarmModalProvider>
          <UseSwarmButton targetType="task" targetUuid="t2" />
          <SwarmRunModal />
          <SwarmPlanDialog />
        </SwarmModalProvider>
      </NextIntlClientProvider>,
    );
    const next = screen.getByTestId("use-swarm-button");
    expect(next.getAttribute("aria-disabled")).toBe("true");
    expect(next.textContent).toContain(en.swarm.eligibility.checking);
    fireEvent.click(next);
    expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull();
    release();
    await waitFor(() => expect(next.textContent).toContain(en.swarm.eligibility.no_agent_owner));
  });

  it("renders nothing outside the shell provider", () => {
    handler = () => undefined;
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <UseSwarmButton targetType="task" targetUuid="t1" />
      </NextIntlClientProvider>,
    );
    expect(screen.queryByTestId("use-swarm-button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an active run on the target becomes health + progress that opens it; 'Start another' is in the overflow", async () => {
    const active = { ...runDetail({ workerCounts: { running: 1, succeeded: 1 } }), targetTitle: "Task T" };
    handler = (url) => {
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url === "/api/entities/task/t1/root-idea") return ok({ rootIdeaUuid: "i0", directIdeaUuid: "i1" });
      if (url === "/api/swarm-runs?ideaUuid=i1") return ok([active, { ...active, uuid: "r-other", targetUuid: "t9" }]);
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ workerCounts: { running: 1, succeeded: 1 } }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      return undefined;
    };
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    await screen.findByTestId("use-swarm-active");
    const button = screen.getByTestId("use-swarm-button");
    expect(button.textContent).toBe(`Swarm · ${en.swarm.health.running} 1/2`);
    fireEvent.click(button);
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
    expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("the entry button uses the list row's health: neutral without the aggregate, attention with it, never a detail fetch", async () => {
    presence.connections = [{ uuid: "c1", effectiveStatus: "online", lastSeenAt: NOW }];
    const stalled = runDetail({ workerCounts: { running: 1 }, workers: [worker({ attempts: [attempt({ lastHeartbeatAt: ago(5 * 60_000) })] })] });
    let row: Record<string, unknown> = { ...stalled, workers: undefined, targetTitle: "Task T" };
    handler = (url) => {
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url === "/api/entities/task/t1/root-idea") return ok({ rootIdeaUuid: "i1", directIdeaUuid: "i1" });
      if (url === "/api/swarm-runs?ideaUuid=i1") return ok([row]);
      if (url === "/api/swarm-runs/r1") return ok(stalled);
      return undefined;
    };
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    await screen.findByTestId("use-swarm-active");
    expect(screen.getByTestId("use-swarm-button").getAttribute("data-health")).toBe("running");
    expect(screen.getByTestId("use-swarm-button").textContent).toBe(`Swarm · ${en.swarm.health.running} 0/1`);
    row = { ...row, attentionCount: 1, waitingCounts: { queued: 0, executor_offline: 0, main_place_pending: 0, exit_confirm: 0 } };
    act(() => realtime.handlers.forEach((h) => h()));
    await waitFor(() => expect(screen.getByTestId("use-swarm-button").getAttribute("data-health")).toBe("attention"));
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/swarm-runs/r1")).toBe(false);
  });

  it("a failed run-list read never offers a duplicate 'Use swarm': it keeps the last known run, or stays disabled with Retry", async () => {
    let listFails = false;
    handler = (url) => {
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url === "/api/entities/task/t1/root-idea") return ok({ rootIdeaUuid: "i1", directIdeaUuid: "i1" });
      if (url === "/api/swarm-runs?ideaUuid=i1") {
        return listFails ? { status: 500, body: { success: false, error: { code: "internal", message: "x" } } } : ok([{ ...runDetail({ workerCounts: { running: 1 } }), workers: undefined, targetTitle: "Task T" }]);
      }
      return undefined;
    };
    const view = renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    await screen.findByTestId("use-swarm-active");
    // A later read fails: the last known run stays (no second "Use swarm").
    listFails = true;
    act(() => realtime.handlers.forEach((h) => h()));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === "/api/swarm-runs?ideaUuid=i1").length).toBeGreaterThanOrEqual(2));
    await act(async () => {});
    expect(screen.getByTestId("use-swarm-active")).toBeTruthy();
    expect(screen.getByTestId("use-swarm-button").getAttribute("data-health")).toBe("running");
    view.unmount();

    // No last known answer: disabled with the reason and a Retry that re-reads the list.
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    const button = screen.getByTestId("use-swarm-button");
    await waitFor(() => expect(button.textContent).toContain(en.swarm.entry.runsUnavailable));
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull();
    expect(posts()).toHaveLength(0);
    listFails = false;
    fireEvent.click(await screen.findByRole("button", { name: en.swarm.ux.retry }));
    expect(await screen.findByTestId("use-swarm-active")).toBeTruthy();
  });

  it("'Start another' from the overflow opens the start dialog", async () => {
    handler = (url) => {
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url === "/api/entities/task/t1/root-idea") return ok({ rootIdeaUuid: "i1", directIdeaUuid: "i1" });
      if (url === "/api/swarm-runs?ideaUuid=i1") return ok([{ ...requestedRun(), targetTitle: "Task T" }]);
      return undefined;
    };
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    await screen.findByTestId("use-swarm-active");
    expect(screen.getByTestId("use-swarm-button").textContent).toBe(`Swarm · ${en.swarm.health.waiting_agent}`);
    openMenu(screen.getByTestId("use-swarm-more"));
    const item = await screen.findByTestId("use-swarm-start-another");
    await waitFor(() => expect(item.getAttribute("data-disabled")).toBeNull());
    fireEvent.click(item);
    expect(await screen.findByTestId("swarm-plan-dialog")).toBeTruthy();
  });
});

// ===== Start dialog =====

describe("SwarmPlanDialog (start)", () => {
  async function openStart(clientType = "claude_code", elig: Record<string, unknown> = {}) {
    handler = (url, init) => {
      if (url.includes("/eligibility")) return ok(eligibility({ connection: { uuid: "c1", host: "h", cwd: "/r", clientType, readonlyOnly: false }, ...elig }));
      if (url === "/api/swarm-runs" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return ok(body.plan ? runDetail() : requestedRun());
      }
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url === "/api/swarm-runs/r1") return ok(runDetail());
      return undefined;
    };
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    const button = await screen.findByTestId("use-swarm-button");
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(button);
    return screen.findByTestId("swarm-plan-dialog");
  }

  function fillPlan(dialog: HTMLElement) {
    within(dialog).getAllByLabelText(en.swarm.plan.workerGoal).forEach((g, i) => fireEvent.change(g, { target: { value: `part ${i}` } }));
    within(dialog).getAllByLabelText(en.swarm.plan.expectedOutput).forEach((o) => fireEvent.change(o, { target: { value: "notes" } }));
  }

  it("is one step: goal, segmented tier (Medium preselected), one hint and Start swarm", async () => {
    const dialog = await openStart();
    expect(within(dialog).getByLabelText(en.swarm.request.goal)).toBeTruthy();
    const radios = within(within(dialog).getByTestId("swarm-request-tier")).getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("value"))).toEqual(["small", "medium", "large", "unlimited"]);
    expect(radios.find((r) => r.getAttribute("aria-checked") === "true")?.getAttribute("value")).toBe("medium");
    expect(within(dialog).getByTestId("swarm-tier-small").textContent).toContain("$1");
    expect(within(dialog).getByTestId("swarm-tier-large").textContent).toContain("$20");
    expect(within(dialog).getByTestId("swarm-tier-unlimited").textContent).toBe(en.swarm.request.tiers.unlimited);
    expect(within(dialog).getByTestId("swarm-request-hint").textContent).toContain("up to 8");
    const start = within(dialog).getByTestId("swarm-start") as HTMLButtonElement;
    expect(start.textContent).toBe(en.swarm.plan.start);
    expect(start.disabled).toBe(true);
    // The plan editor stays collapsed.
    expect(within(dialog).queryByLabelText(en.swarm.plan.workerGoal)).toBeNull();
  });

  it("a double click creates exactly one goal request, with one idempotency key", async () => {
    const dialog = await openStart();
    fireEvent.change(within(dialog).getByLabelText(en.swarm.request.goal), { target: { value: "  Audit the API  " } });
    const start = within(dialog).getByTestId("swarm-start");
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull());
    expect(posts()).toHaveLength(1);
    const body = JSON.parse(String(posts()[0][1]!.body));
    expect(body).toMatchObject({ targetType: "task", targetUuid: "t1", request: { goal: "Audit the API", budgetTier: "medium" } });
    expect(body.plan).toBeUndefined();
    expect(typeof body.idempotencyKey).toBe("string");
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
  });

  it("sends the chosen tier and keeps the key across a retry after an error", async () => {
    const dialog = await openStart();
    const prev = handler;
    let fail = true;
    handler = (url, init) => {
      if (url === "/api/swarm-runs" && init?.method === "POST" && fail) {
        fail = false;
        return { status: 500, body: { success: false, error: { code: "internal", message: "boom" } } };
      }
      return prev(url, init);
    };
    fireEvent.change(within(dialog).getByLabelText(en.swarm.request.goal), { target: { value: "Audit" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: new RegExp(en.swarm.request.tiers.large) }));
    fireEvent.click(within(dialog).getByTestId("swarm-start"));
    expect((await within(dialog).findByTestId("swarm-plan-error")).textContent).toBe(en.swarm.serverError.generic);
    fireEvent.click(within(dialog).getByTestId("swarm-start"));
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull());
    const bodies = posts().map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies.every((b) => b.request.budgetTier === "large")).toBe(true);
    expect(bodies[0].idempotencyKey).toBe(bodies[1].idempotencyKey);
  });

  it("'Plan it yourself' expands in place, keeps goal + tier, has no Max workers and collapses Limits", async () => {
    const dialog = await openStart();
    const goal = within(dialog).getByLabelText(en.swarm.request.goal) as HTMLTextAreaElement;
    fireEvent.change(goal, { target: { value: "Audit" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: new RegExp(en.swarm.request.tiers.small) }));
    fireEvent.click(within(dialog).getByTestId("swarm-advanced-toggle"));
    expect(await within(dialog).findByTestId("swarm-advanced")).toBeTruthy();
    // Same goal field, same tier, still visible.
    expect((within(dialog).getByLabelText(en.swarm.request.goal) as HTMLTextAreaElement).value).toBe("Audit");
    expect(within(dialog).getByRole("radio", { name: new RegExp(en.swarm.request.tiers.small) }).getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getAllByLabelText(en.swarm.plan.workerGoal)).toHaveLength(2);
    expect(within(dialog).queryByText(/Max workers/i)).toBeNull();
    // Limits are collapsed with their defaults summarised.
    expect(within(dialog).getByTestId("swarm-limits").getAttribute("data-state")).toBe("closed");
    expect(within(dialog).queryByLabelText(en.swarm.plan.timeoutMin)).toBeNull();
    expect(within(dialog).getByTestId("swarm-limits-toggle").textContent).toContain("30 min per attempt");
    fireEvent.click(within(dialog).getByTestId("swarm-limits-toggle"));
    expect((within(dialog).getByLabelText(en.swarm.plan.timeoutMin) as HTMLInputElement).value).toBe("30");
    // One estimate line from the tier (Small: $1 over 2 workers × 2 tries).
    expect(within(dialog).getByTestId("swarm-estimate").textContent).toContain("Up to $1");
    expect(within(dialog).getByTestId("swarm-start").textContent).toBe(en.swarm.plan.start);
  });

  it("a self-written plan: a double click makes one POST with the derived worker count and tier budgets", async () => {
    const dialog = await openStart();
    fireEvent.change(within(dialog).getByLabelText(en.swarm.request.goal), { target: { value: "Audit" } });
    fireEvent.click(within(dialog).getByTestId("swarm-advanced-toggle"));
    await within(dialog).findByTestId("swarm-advanced");
    fillPlan(dialog);
    const start = within(dialog).getByTestId("swarm-start");
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull());
    expect(posts()).toHaveLength(1);
    const body = JSON.parse(String(posts()[0][1]!.body));
    const tier = deriveTierBudgets("medium", 2, 2);
    expect(body.request).toBeUndefined();
    expect(body.plan).toMatchObject({
      goal: "Audit", mode: "readonly", maxWorkers: 2, workers: [{ goal: "part 0" }, { goal: "part 1" }],
      budgetTokens: tier.budgetTokens, workerBudgetTokens: tier.workerBudgetTokens, workerBudgetUsd: tier.workerBudgetUsd,
    });
  });

  it("labels a Claude USD cap as enforced and any other backend's as an estimate", async () => {
    let dialog = await openStart("claude_code");
    fireEvent.click(within(dialog).getByTestId("swarm-advanced-toggle"));
    expect((await within(dialog).findByTestId("swarm-usd-label")).getAttribute("data-enforcement")).toBe("enforced");
    expect(within(dialog).getByTestId("swarm-usd-label").textContent).toBe(en.swarm.planSummary.usdEnforced);
    cleanup();
    dialog = await openStart("codex");
    fireEvent.click(within(dialog).getByTestId("swarm-advanced-toggle"));
    expect((await within(dialog).findByTestId("swarm-usd-label")).getAttribute("data-enforcement")).toBe("estimate");
  });

  it("shows the server reason by code, never the server's text", async () => {
    const dialog = await openStart();
    const prev = handler;
    handler = (url, init) => (url === "/api/swarm-runs" && init?.method === "POST"
      ? { status: 409, body: { success: false, error: { code: "target_not_actionable", message: "The task is done" } } }
      : prev(url, init));
    fireEvent.change(within(dialog).getByLabelText(en.swarm.request.goal), { target: { value: "Audit" } });
    fireEvent.click(within(dialog).getByTestId("swarm-start"));
    expect((await within(dialog).findByTestId("swarm-plan-error")).textContent).toBe(en.swarm.serverError.target_not_actionable);
  });

  it("says only read-only runs are possible on a chorus-mode daemon and disables writable", async () => {
    const dialog = await openStart("claude_code", { writableAvailable: false });
    expect(within(dialog).getByTestId("swarm-writable-unavailable").textContent).toBe(en.swarm.plan.writableUnavailable);
    fireEvent.click(within(dialog).getByTestId("swarm-advanced-toggle"));
    await within(dialog).findByTestId("swarm-advanced");
    expect(within(dialog).getByRole("radio", { name: en.swarm.mode.writable }).hasAttribute("disabled")).toBe(true);
  });

  it("the client tier mirrors match the server", () => {
    expect(Object.fromEntries(BUDGET_TIERS.map((o) => [o.name, o.usd === null ? null : { usd: o.usd, tokens: o.tokens }]))).toEqual(SWARM_BUDGET_TIERS);
    for (const tier of ["small", "medium", "large", "unlimited"]) {
      for (const workers of [1, 3, 8]) {
        for (const attempts of [1, 2, 5]) expect(tierBudgets(tier, workers, attempts)).toEqual(deriveTierBudgets(tier, workers, attempts));
      }
    }
  });

  it("plan helpers validate a writable plan and derive maxWorkers", () => {
    const draft = { ...defaultDraft(), goal: "g", mode: "writable" as const, workers: [{ goal: "a", expectedOutput: "b", writeScope: "" }] };
    expect(draftProblem(draft)).toBe("plan.problem.baseSha");
    expect(draftProblem({ ...draft, baseSha: "abc1234" })).toBe("plan.problem.writeScope");
    expect(draftProblem({ ...draft, timeoutMin: "0" })).toBe("plan.problem.timeout");
    const fixed = { ...draft, baseSha: "abc1234", workers: [{ goal: "a", expectedOutput: "b", writeScope: "src/**\ndocs/*" }] };
    expect(draftProblem(fixed)).toBeNull();
    expect(draftToPlan(fixed, "unlimited")).toMatchObject({
      maxWorkers: 1, workerTimeoutSec: 1800, dispatchWaitSec: 1800, baseSha: "abc1234", budgetTokens: null,
      workers: [{ writeScope: ["src/**", "docs/*"] }],
    });
    expect(usdEnforcementFor("claude_code")).toBe("enforced");
    expect(usdEnforcementFor("codex")).toBe("estimate");
  });
});

describe("SwarmPlanDialog (confirm)", () => {
  it("shows the full shared plan summary and surfaces a stale-version error", async () => {
    const pending = runDetail({
      status: "pending_confirmation", planVersion: 3, createdByType: "agent", workerBudgetUsd: 1.25, lastEventSeq: 0,
      workers: [worker({ status: "pending", attempts: [], currentAttempt: 0 }), worker({ uuid: "w2", index: 2, goal: "Audit B", status: "pending", attempts: [], currentAttempt: 0 })],
    });
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(pending);
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url.endsWith("/confirm") && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toMatchObject({ planVersion: 3 });
        return { status: 409, body: { success: false, error: { code: "stale_plan_version", message: "Plan version 3 is stale (current 4)" } } };
      }
      return undefined;
    };
    function ConfirmOpener() {
      const modal = useSwarmModalOptional()!;
      return <button onClick={() => modal.openSwarmConfirm("r1")}>open-confirm</button>;
    }
    renderShell(<ConfirmOpener />);
    fireEvent.click(screen.getByText("open-confirm"));
    const summary = await screen.findByTestId("swarm-plan-summary");
    expect(within(summary).getAllByTestId("swarm-plan-summary-worker").map((w) => w.textContent)).toEqual([
      expect.stringContaining("Audit A"), expect.stringContaining("Audit B"),
    ]);
    expect(within(summary).getByTestId("swarm-estimate").textContent).toContain("Up to $5");
    expect(within(summary).getByTestId("swarm-plan-summary-limits").textContent).toContain("30 min per attempt");
    fireEvent.click(screen.getByTestId("swarm-plan-confirm"));
    const alert = await screen.findByTestId("swarm-plan-error");
    // harden-swarm-dispatch-resilience D7: the dialog refreshes and asks for a fresh review.
    expect(alert.textContent).toBe(en.swarm.plan.reconfirm.stale);
  });
});

// ===== Drawer =====

describe("SwarmRunsSection", () => {
  // A list row, as the server sends it: no workers (health comes from the row alone).
  const listItem = (over: Record<string, unknown> = {}) => ({ ...runDetail(over), workers: undefined, targetTitle: "Task T" });

  it("shows at most three rows plus Show all; each row is health, goal, worker bar and done/elapsed/tokens", async () => {
    const runs = [
      listItem({ uuid: "r1", status: "completed", endedAt: NOW, workerCounts: { succeeded: 2, failed: 1 }, usage: usage({ budgetCountedTokens: 412_000, knownTotalTokens: 900_000 }) }),
      listItem({ uuid: "r2", status: "partially_failed", goal: "Second", workerCounts: { succeeded: 1, failed: 1 } }),
      listItem({ uuid: "r3", status: "cancelled", goal: "Third" }),
      listItem({ uuid: "r4", status: "failed", goal: "Fourth" }),
    ];
    handler = (url) => (url.startsWith("/api/swarm-runs?ideaUuid=i1") ? ok(runs) : undefined);
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    await waitFor(() => expect(screen.getAllByTestId("swarm-run-row")).toHaveLength(3));
    const [first] = screen.getAllByTestId("swarm-run-row");
    expect(within(first).getByTestId("swarm-run-health").textContent).toBe(en.swarm.health.done);
    expect(within(first).getByTestId("swarm-run-goal").textContent).toBe("Split the audit");
    expect(within(first).getByTestId("swarm-run-bar").querySelectorAll("[data-segment]").length).toBe(2);
    expect(within(first).getByTestId("swarm-run-usage").textContent).toMatch(/^2\/3 · .+ · 412K tokens$/);
    expect(screen.getAllByTestId("swarm-run-health").map((b) => b.textContent)).toEqual([
      en.swarm.health.done, en.swarm.health.done_with_failures, en.swarm.health.cancelled,
    ]);
    fireEvent.click(screen.getByTestId("swarm-runs-show-all"));
    expect(screen.getAllByTestId("swarm-run-row")).toHaveLength(4);
  });

  it("without the aggregate a running row stays neutral and never fetches the run detail", async () => {
    presence.connections = [{ uuid: "c1", effectiveStatus: "online", lastSeenAt: NOW }];
    const stalled = runDetail({ workers: [worker({ attempts: [attempt({ lastHeartbeatAt: ago(5 * 60_000) })] })] });
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs?ideaUuid=i1")) return ok([listItem({ workerCounts: { running: 1, retrying: 1 } })]);
      if (url === "/api/swarm-runs/r1") return ok(stalled);
      return undefined;
    };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    const row = await screen.findByTestId("swarm-run-row");
    expect(row.getAttribute("data-health")).toBe("running");
    expect(screen.getByTestId("swarm-run-health").textContent).toBe(en.swarm.health.running);
    expect([...row.querySelectorAll("[data-segment]")].map((s) => s.getAttribute("data-segment"))).toEqual(["running", "queued"]);
    expect(screen.getByTestId("swarm-run-usage").textContent).not.toContain("attention");
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/swarm-runs/r1"))).toBe(false);
  });

  it("the drawer re-reads running runs on a cadence and does not stale a healthy worker", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      presence.connections = [{ uuid: "c1", effectiveStatus: "online", lastSeenAt: NOW }];
      const fresh = runDetail({ workers: [worker({ attempts: [attempt({ lastHeartbeatAt: new Date().toISOString() })] })] });
      handler = (url) => {
        if (url.startsWith("/api/swarm-runs?ideaUuid=i1")) return ok([listItem()]);
        if (url === "/api/swarm-runs/r1") return ok(fresh);
        return undefined;
      };
      renderShell(<SwarmRunsSection ideaUuid="i1" />);
      await waitFor(() => expect(screen.getByTestId("swarm-run-row").getAttribute("data-health")).toBe("running"));
      const lists = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/swarm-runs?ideaUuid=i1")).length;
      const details = () => fetchMock.mock.calls.filter(([url]) => url === "/api/swarm-runs/r1").length;
      const [l0, d0] = [lists(), details()];
      // 95 s with no SSE: re-reads at 25 / 50 / 75 s; the newest snapshot is 75 s old.
      for (const step of [25_000, 25_000, 25_000, 20_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(step);
        });
      }
      expect(lists()).toBeGreaterThanOrEqual(l0 + 3);
      // The list row carries the health: re-reads never fan out to per-run details.
      expect(details()).toBe(d0);
      expect(screen.getByTestId("swarm-run-row").getAttribute("data-health")).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a requested run reads as waiting with its goal and tier, and cancels from the overflow", async () => {
    const cancels: string[] = [];
    handler = (url, init) => {
      if (url.startsWith("/api/swarm-runs?ideaUuid=i1")) return ok([{ ...requestedRun(), targetTitle: "Task T" }]);
      if (url === "/api/swarm-runs/r1/cancel" && init?.method === "POST") {
        cancels.push(url);
        return ok(requestedRun({ status: "cancelled" }));
      }
      return undefined;
    };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    const row = await screen.findByTestId("swarm-run-row");
    expect(within(row).getByTestId("swarm-run-health").textContent).toBe(en.swarm.health.waiting_agent);
    expect(row.textContent).toContain("Audit the API");
    expect(within(row).getByTestId("swarm-run-usage").textContent).toContain(`${en.swarm.request.tiers.large} · $20`);
    openMenu(screen.getByTestId("swarm-run-menu"));
    fireEvent.click(await screen.findByTestId("swarm-run-cancel"));
    expect(await screen.findByText(en.swarm.cancel.requestTitle)).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-run-cancel-confirm"));
    await waitFor(() => expect(cancels).toHaveLength(1));
  });

  it("drawer cancel of a pending plan is conditional on the shown version; a confirmed-meanwhile run is left running", async () => {
    const bodies: unknown[] = [];
    handler = (url, init) => {
      if (url.startsWith("/api/swarm-runs?ideaUuid=i1")) return ok([{ ...listItem(), status: "pending_confirmation", planVersion: 4 }]);
      if (url === "/api/swarm-runs/r1/cancel" && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return { ok: false, status: 409, json: async () => ({ success: false, error: { code: "stale_plan_version", message: "stale" } }) } as unknown as Response;
      }
      return undefined;
    };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    openMenu(await screen.findByTestId("swarm-run-menu"));
    fireEvent.click(await screen.findByTestId("swarm-run-cancel"));
    fireEvent.click(await screen.findByTestId("swarm-run-cancel-confirm"));
    await waitFor(() => expect(bodies).toEqual([{ expectedStatus: "pending_confirmation", expectedPlanVersion: 4 }]));
  });

  it("renders nothing without runs, reloads on swarm_run events, and a row opens the run view", async () => {
    let runs: unknown[] = [];
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs?ideaUuid=")) return ok(runs);
      if (url === "/api/swarm-runs/r1") return ok(runDetail());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      return undefined;
    };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId("swarm-runs-section")).toBeNull();
    runs = [listItem()];
    await act(async () => realtime.handlers.at(-1)!());
    fireEvent.click(await screen.findByTestId("swarm-run-row"));
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
  });
});

// ===== Run view =====

describe("SwarmRunModal mobile sheet", () => {
  const original = window.matchMedia;
  afterEach(() => { Object.defineProperty(window, "matchMedia", { configurable: true, value: original }); });

  it("drags from the top handle only, snaps back below 96px, and dismisses at the threshold (like the chat sheet)", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(max-width: 639px)", media: query, onchange: null,
        addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
      }),
    });
    await openRun(runDetail());
    const sheet = screen.getByRole("dialog");
    const handle = sheet.querySelector<HTMLElement>('[data-slot="swarm-sheet-handle"]');
    expect(handle).not.toBeNull();
    expect(handle?.className).toContain("touch-none");

    const status = screen.getByTestId("swarm-run-status");
    fireEvent.pointerDown(status, { pointerId: 1, isPrimary: true, button: 0, clientY: 20 });
    fireEvent.pointerMove(status, { pointerId: 1, isPrimary: true, clientY: 300 });
    expect(sheet.style.transform).toBe("");

    fireEvent.pointerDown(handle!, { pointerId: 2, isPrimary: true, button: 0, clientY: 20 });
    fireEvent.pointerMove(handle!, { pointerId: 2, isPrimary: true, clientY: 115 });
    expect(sheet.style.transform).toBe("translate3d(0, 95px, 0)");
    fireEvent.pointerUp(handle!, { pointerId: 2, isPrimary: true, clientY: 115 });
    expect(screen.getByRole("dialog")).toBe(sheet);
    expect(sheet.style.transform).toBe("translate3d(0, 0, 0)");

    fireEvent.pointerDown(handle!, { pointerId: 3, isPrimary: true, button: 0, clientY: 20 });
    fireEvent.pointerMove(handle!, { pointerId: 3, isPrimary: true, clientY: 116 });
    fireEvent.pointerUp(handle!, { pointerId: 3, isPrimary: true, clientY: 116 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("SwarmRunModal", () => {
  it("translates a load failure by code; an unknown code gets the generic message", async () => {
    handler = (url) => (url === "/api/swarm-runs/r1"
      ? { status: 404, body: { success: false, error: { code: "not_found", message: "Swarm run not found" } } }
      : url.startsWith("/api/swarm-runs/r1/events") ? ok({ events: [], lastSeq: 0 }) : undefined);
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    expect((await screen.findByRole("alert")).textContent).toBe(en.swarm.serverError.not_found);
    cleanup();
    handler = (url) => (url === "/api/swarm-runs/r1" ? { status: 500, body: { success: false, error: "Internal boom" } } : undefined);
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    expect((await screen.findByRole("alert")).textContent).toBe(en.swarm.serverError.generic);
  });

  it("a finished run opens on Result: summary items linked to workers, merged / conflict / kept, outputs", async () => {
    await openRun(finishedRun(), [event(5, "conflict", { workerUuid: "w2", attempt: 1, payload: { branch: "swarm/w2", files: ["src/a.ts"], detail: null } })]);
    expect(screen.getByTestId("swarm-run-status").textContent).toBe(en.swarm.health.done);
    expect(await screen.findByTestId("swarm-target-link")).toHaveProperty("textContent", "Task T");
    expect(screen.getByTestId("swarm-target-link").getAttribute("href")).toBe("/projects/p1/tasks/t1");
    expect(screen.getByTestId("swarm-run-facts").textContent).toContain("2 of 2 done");
    expect(screen.getByTestId("swarm-nav-overview").textContent).toBe(en.swarm.nav.result);
    const result = screen.getByTestId("swarm-result");
    const items = within(result).getAllByTestId("swarm-summary-item");
    expect(items.map((i) => within(i).getByTestId("markdown").textContent)).toEqual(["Auth module refactored", "Docs updated"]);
    expect(within(items[0]).getByTestId("swarm-summary-worker-link").textContent).toBe("From worker 1");
    expect(within(result).getByTestId("swarm-merged").textContent).toContain("a".repeat(12));
    expect(within(result).getByTestId("swarm-conflict").textContent).toContain("src/a.ts");
    expect(within(result).getByTestId("swarm-retained").textContent).toContain("/wt/w2");
    expect(within(result).getAllByTestId("swarm-output-row")[0].textContent).toContain("Refactored auth into three files");
    // A summary link selects its worker.
    fireEvent.click(within(items[1]).getByTestId("swarm-summary-worker-link"));
    expect((await screen.findByTestId("swarm-worker-detail")).textContent).toContain("Update docs");
  });

  it("a running run with one stalled worker reads Needs attention in the header, callout and worker row", async () => {
    presence.connections = [{ uuid: "c1", agentUuid: "a1", agentName: "Clay", effectiveStatus: "online", lastSeenAt: NOW }];
    const run = runDetail({
      workers: [
        worker(),
        worker({ uuid: "w2", index: 2, goal: "Audit B", attempts: [attempt({ uuid: "att2", workerUuid: "w2", lastHeartbeatAt: ago(3 * 60_000) })] }),
      ],
    });
    await openRun(run);
    expect(screen.getByTestId("swarm-run-status").getAttribute("data-health")).toBe("attention");
    expect(screen.getByTestId("swarm-callout").textContent).toContain("Worker 2 stopped responding");
    const rows = screen.getAllByTestId("swarm-worker-row");
    expect(rows.map((r) => within(r).getByTestId("swarm-worker-state").getAttribute("data-state"))).toEqual(["running", "attention"]);
    expect(rows[1].textContent).toContain("Audit B");
    expect(screen.getByTestId("swarm-nav-overview").textContent).toBe(en.swarm.nav.progress);
    // The callout jumps to the worker; Details keep connection online and the attempt stalled.
    fireEvent.click(screen.getByTestId("swarm-callout-action"));
    fireEvent.click(await screen.findByTestId("swarm-worker-details-toggle"));
    expect(screen.getByTestId("swarm-signal-connection").textContent).toContain(en.swarm.signal.online);
    expect(screen.getByTestId("swarm-signal-liveness").textContent).toContain(en.swarm.liveness.stalled);
  });

  it("a worker shows its output first and opens its session in the Agent Session modal — no transcript embedded", async () => {
    presence.connections = [{ uuid: "c1", agentUuid: "a1", agentName: "Clay", host: "h", cwd: "/r", effectiveStatus: "online", lastSeenAt: NOW }];
    await openRun(finishedRun(), [], "w1");
    const detail = await screen.findByTestId("swarm-worker-detail");
    expect(within(detail).getByTestId("swarm-worker-output").textContent).toContain("Refactored auth into three files");
    // Details are collapsed by default.
    expect(within(detail).getByTestId("swarm-worker-details").getAttribute("data-state")).toBe("closed");
    expect(within(detail).queryByTestId("swarm-signal-connection")).toBeNull();
    fireEvent.click(within(detail).getByTestId("swarm-open-session"));
    expect(presence.openChatForActiveSession).toHaveBeenCalledWith(expect.objectContaining({ sessionUuid: "ds1", agentUuid: "a1", canOpen: true }));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/daemon-sessions/"))).toBe(false);
    expect(screen.queryByTestId("swarm-run-modal")).toBeNull();
  });

  it("a healthy worker stays Running past the 90 s grace with no SSE: liveness is judged at fetch time, and the view re-reads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const t0 = Date.now();
      presence.connections = [{ uuid: "c1", agentUuid: "a1", effectiveStatus: "online", lastSeenAt: new Date(t0).toISOString() }];
      // The server's snapshot never changes: the heartbeat was fresh when it was taken.
      const snapshot = runDetail({ workers: [worker({ attempts: [attempt({ lastHeartbeatAt: new Date(t0).toISOString() })] })] });
      await openRun(snapshot);
      const runReads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/swarm-runs/r1").length;
      const before = runReads();
      expect(screen.getByTestId("swarm-run-status").getAttribute("data-health")).toBe("running");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(95_000);
      });
      // Re-read on the cadence (no SSE was pushed)…
      expect(runReads()).toBeGreaterThanOrEqual(before + 3);
      // …and a heartbeat that was fresh at each fetch never reads as stalled on the open page.
      expect(screen.getByTestId("swarm-run-status").getAttribute("data-health")).toBe("running");
      expect(within(screen.getAllByTestId("swarm-worker-row")[0]).getByTestId("swarm-worker-state").getAttribute("data-state")).toBe("running");
      // A focus re-reads immediately.
      const atFocus = runReads();
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(runReads()).toBe(atFocus + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("a finished run is not polled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await openRun(finishedRun());
      const reads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/swarm-runs/r1").length;
      const before = reads();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(80_000);
      });
      expect(reads()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Details hold attempts, the three signals, timestamps, enforcement, tokens and branch/SHA", async () => {
    presence.connections = [{ uuid: "c1", agentUuid: "a1", effectiveStatus: "offline", lastSeenAt: ago(300_000) }];
    await openRun(finishedRun(), [], "w1");
    fireEvent.click(await screen.findByTestId("swarm-worker-details-toggle"));
    const details = screen.getByTestId("swarm-worker-details");
    expect(within(details).getAllByTestId("swarm-attempt")).toHaveLength(1);
    expect(within(details).getByTestId("swarm-signal-connection").textContent).toContain(en.swarm.signal.offline);
    expect(within(details).getByTestId("swarm-signal-delivery").textContent).toContain(en.swarm.delivery.accepted_succeeded);
    expect(within(details).getByText(en.swarm.codes.readonly.harness_sandbox)).toBeTruthy();
    expect(within(details).getByText(en.swarm.codes.isolation.full)).toBeTruthy();
    expect(within(details).getByTestId("swarm-usage-breakdown").textContent).toContain("Input 10 · Output 5 · Cache read 0 · Cache write 0");
    expect(within(details).getByTestId("swarm-git-details").textContent).toContain("swarm/w1");
  });

  it("default views carry no infrastructure jargon", async () => {
    await openRun(runDetail(), [event(1, "ack", { workerUuid: "w1", attempt: 1 }), event(2, "heartbeat_stalled", { workerUuid: "w1", attempt: 1 })]);
    fireEvent.click(screen.getByTestId("swarm-activity-toggle"));
    const text = screen.getByTestId("swarm-run-view").textContent ?? "";
    for (const word of [/\back\b/i, /heartbeat/i, /unreported/i, /dispatch wait/i, /credential isolation/i, /harness_sandbox/]) {
      expect(text).not.toMatch(word);
    }
  });

  it("Activity lists notable events in plain language; 'Show all events' reveals the raw log", async () => {
    await openRun(runDetail(), [
      event(1, "plan_created"),
      event(2, "dispatched", { workerUuid: "w1", attempt: 1 }),
      event(3, "retry", { workerUuid: "w1", attempt: 1, payload: { reason: "daemon_restart" } }),
    ]);
    fireEvent.click(screen.getByTestId("swarm-activity-toggle"));
    const activity = await screen.findByTestId("swarm-activity");
    expect(within(activity).getAllByTestId("swarm-activity-item").map((li) => li.textContent)).toEqual([
      expect.stringContaining("Worker 1 is being retried: the daemon restarted"),
    ]);
    fireEvent.click(screen.getByTestId("swarm-activity-all"));
    const log = await screen.findByTestId("swarm-event-log");
    expect(within(log).getAllByTestId("swarm-event").map((li) => li.getAttribute("data-seq"))).toEqual(["3", "2", "1"]);
    expect(log.textContent).not.toContain("#");
  });

  it("replays events afterSeq on swarm_run_changed and after an SSE reset, with no gaps", async () => {
    const { eventsCalls, append } = await openRun(runDetail(), [event(1, "plan_created"), event(2, "dispatched", { workerUuid: "w1", attempt: 1 })]);
    await waitFor(() => expect(eventsCalls).toEqual([0]));
    append(event(3, "worker_failed", { workerUuid: "w1", attempt: 1, payload: { reason: "deadline_exceeded" } }));
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "swarm_run_changed", runUuid: "r1" });
    });
    await waitFor(() => expect(eventsCalls).toEqual([0, 2]));
    append(event(4, "completed"));
    // An unrelated run's change is ignored.
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "swarm_run_changed", runUuid: "other" });
    });
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "stream_reset" });
    });
    await waitFor(() => expect(eventsCalls).toEqual([0, 2, 3]));
    fireEvent.click(screen.getByTestId("swarm-activity-toggle"));
    fireEvent.click(await screen.findByTestId("swarm-activity-all"));
    const log = await screen.findByTestId("swarm-event-log");
    await waitFor(() => expect(within(log).getAllByTestId("swarm-event").map((li) => li.getAttribute("data-seq"))).toEqual(["4", "3", "2", "1"]));
  });

  it("cancel: a synchronous double click sends one POST, and a failure toast is translated", async () => {
    const { toast } = await import("sonner");
    await openRun(runDetail());
    const prev = handler;
    let cancels = 0;
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1/cancel" && init?.method === "POST") {
        cancels++;
        return { status: 409, body: { success: false, error: { code: "invalid_transition", message: "Run is aggregating" } } };
      }
      return prev(url, init);
    };
    fireEvent.click(screen.getByTestId("swarm-cancel-run"));
    const confirm = await screen.findByTestId("swarm-cancel-confirm");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(en.swarm.serverError.invalid_transition));
    expect(cancels).toBe(1);
  });

  it("a requested run shows the waiting card with goal, tier and expiry, and a cancel-request action", async () => {
    await openRun(requestedRun(), [event(1, "request_created")]);
    expect(screen.getByTestId("swarm-run-status").textContent).toBe(en.swarm.health.waiting_agent);
    const card = screen.getByTestId("swarm-request-card");
    expect(within(card).getByTestId("swarm-request-goal").textContent).toBe("Audit the API");
    expect(within(card).getByTestId("swarm-request-tier-value").textContent).toBe(`${en.swarm.request.tiers.large} · $20`);
    expect(within(card).getByTestId("swarm-request-expiry").textContent).toMatch(/^in 2[34]h/);
    fireEvent.click(screen.getByTestId("swarm-cancel-run"));
    expect(await screen.findByText(en.swarm.cancel.requestTitle)).toBeTruthy();
  });

  it("pending confirmation: amber callout + Review plan, plan summary expanded", async () => {
    await openRun(runDetail({ status: "pending_confirmation", workers: [worker({ status: "pending", attempts: [], currentAttempt: 0 })] }));
    expect(screen.getByTestId("swarm-run-status").textContent).toBe(en.swarm.health.needs_confirmation);
    expect(screen.getByTestId("swarm-callout").textContent).toContain("proposed a plan with 1 worker");
    expect(screen.getByTestId("swarm-plan-summary")).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-review-plan"));
    expect(await screen.findByTestId("swarm-plan-dialog")).toBeTruthy();
  });

  it("partially failed: callout names the failures; a cancelled run translates its reason code", async () => {
    await openRun(finishedRun({
      status: "partially_failed",
      workers: [finishedRun().workers[0], worker({ uuid: "w2", index: 2, status: "failed", failureReason: "brand_new_code", attempts: [] })],
      deliveries: [finishedRun().deliveries[0]],
    }));
    expect(screen.getByTestId("swarm-callout").textContent).toContain("1 worker did not finish");
    expect(screen.getAllByTestId("swarm-output-row")[1].textContent).toContain(en.swarm.codes.unknown.replace("{code}", "brand_new_code"));
    cleanup();
    await openRun(runDetail({ status: "cancelled", cancelReason: "cancelled_from_pending", endedAt: NOW }));
    expect(screen.getByTestId("swarm-cancel-reason").textContent).toContain(en.swarm.codes.reason.cancelled_from_pending);
    expect(screen.queryByText(/cancelled_from_pending/)).toBeNull();
  });
});

// ===== Deep links + helpers =====

describe("deep links", () => {
  it("swarm notifications carry their run uuid; others do not", () => {
    const uuid = "97dc2a13-e300-4faa-9662-0fe613a92f76";
    expect(swarmRunUuidOf({ action: "swarm_run_completed", message: `Swarm run ${uuid} finished: 2 succeeded` })).toBe(uuid);
    expect(swarmRunUuidOf({ action: "swarm_run_auto_finalized", message: `Swarm run ${uuid} was finalized automatically` })).toBe(uuid);
    expect(swarmRunUuidOf({ action: "task_assigned", message: `Swarm run ${uuid}` })).toBeNull();
  });

  it("finds the run uuid whatever the wording around it", () => {
    const uuid = "97dc2a13-e300-4faa-9662-0fe613a92f76";
    const other = "11111111-2222-4333-8444-555555555555";
    expect(swarmRunUuidOf({ action: "swarm_run_completed", message: `Task ${other}: Swarm run (id ${uuid.toUpperCase()}) is done.` })).toBe(uuid);
    expect(swarmRunUuidOf({ action: "swarm_run_completed", message: `Ergebnis für ${uuid} ist fertig` })).toBe(uuid);
    expect(swarmRunUuidOf({ action: "swarm_run_completed", message: "no id here" })).toBeNull();
  });

  it("a worker session links back to its run and opens it on that worker", async () => {
    handler = (url) => {
      if (url === "/api/swarm-runs?ideaUuid=i1") return ok([{ ...runDetail({ uuid: "r0" }), targetTitle: null }, { ...runDetail(), targetTitle: null }]);
      if (url === "/api/swarm-runs/r0") return ok(runDetail({ uuid: "r0", workers: [worker({ uuid: "wx" })] }));
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ workers: [worker({ uuid: "w-back" })] }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      return undefined;
    };
    renderShell(<SwarmSessionBackLink sessionId="swarm:w-back:2" directIdeaUuid="i1" />);
    const link = await screen.findByTestId("swarm-session-backlink");
    expect(link.textContent).toBe("Part of swarm: Split the audit");
    fireEvent.click(within(link).getByRole("button"));
    expect(presence.setModalOpen).toHaveBeenCalledWith(false);
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
    expect(await screen.findByTestId("swarm-worker-detail")).toBeTruthy();
  });

  it("a non-swarm session renders no back-link", () => {
    handler = () => undefined;
    renderShell(<SwarmSessionBackLink sessionId="task:task:t1" directIdeaUuid="i1" />);
    expect(screen.queryByTestId("swarm-session-backlink")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("helpers", () => {
  it("eventDetail, mergeEvents and parseRunSummary", () => {
    expect(eventDetail({ text: "hi" })).toBe("hi");
    expect(eventDetail({ from: "a", to: "b" })).toBe("a → b");
    expect(eventDetail(null)).toBeNull();
    const merged = mergeEvents([event(2, "x"), event(1, "y")] as never, [event(2, "z"), event(3, "w")] as never);
    expect(merged.map((e) => [e.seq, e.type])).toEqual([[1, "y"], [2, "z"], [3, "w"]]);
    expect(parseRunSummary([{ text: "a", deliveryUuid: "d", attempt: 1 }, { nope: 1 }, "b"])).toEqual([
      { text: "a", deliveryUuid: "d", attempt: 1, sha: null },
      { text: "b", deliveryUuid: null, attempt: null, sha: null },
    ]);
    expect(parseRunSummary(null)).toEqual([]);
  });
});

// ===== Long content (fix-swarm-ui-overflow) =====
// jsdom cannot measure layout, so these pin the classes that keep long content inside its
// box: wrap-anywhere text, truncated single-line rows with the full text in a title, and
// min-w-0 on the flex / grid children that would otherwise grow to their widest token.

describe("long content stays inside its box", () => {
  const LONG = "x".repeat(2000);
  const PATH = "src/app/(dashboard)/projects/[uuid]/tasks/[taskUuid]/task-actions.tsx".repeat(4);
  const CJK = "这个蜂群的界面真是又复杂又难用".repeat(30);
  const BRANCH = "chorus/swarm/abcdef12-3456-7890-abcd-ef1234567890/w8";
  const cls = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);
  const wraps = (el: Element | null) => {
    expect(cls(el)).toEqual(expect.arrayContaining(["min-w-0", "[overflow-wrap:anywhere]"]));
  };
  const truncates = (el: Element | null) => {
    expect(cls(el)).toContain("truncate");
  };

  function longRun() {
    return finishedRun({
      goal: LONG, requestGoal: CJK,
      summary: [{ text: LONG, deliveryUuid: "d1", attempt: 1, sha: "a".repeat(40) }],
      workers: [
        worker({ goal: PATH + LONG, expectedOutput: LONG, status: "succeeded", acceptedDeliveryUuid: "d1", branch: BRANCH, worktreeState: "merged", worktreePath: "/wt/" + LONG, attempts: [attempt({ status: "succeeded", endedAt: NOW, failureReason: LONG })] }),
        worker({ uuid: "w2", index: 2, goal: CJK, status: "failed", failureReason: LONG, worktreeState: "retained", worktreePath: "/wt/" + LONG, attempts: [attempt({ uuid: "att2", workerUuid: "w2", status: "failed", endedAt: NOW })] }),
      ],
      deliveries: [
        { uuid: "d1", runUuid: "r1", workerUuid: "w1", attempt: 1, accepted: true, outcome: "succeeded", summary: LONG, detail: null, commitSha: "a".repeat(40), shaVerification: "verified", verifiedSha: "a".repeat(40), createdAt: NOW },
      ],
    });
  }

  it("the header clamps the goal with its full text in a title; facts and the target link never push the header wider", async () => {
    await openRun(longRun());
    const header = screen.getByTestId("swarm-run-header");
    expect(cls(header)).toContain("min-w-0");
    const goal = screen.getByTestId("swarm-run-goal");
    expect(cls(goal)).toEqual(expect.arrayContaining(["line-clamp-2", "min-w-0", "[overflow-wrap:anywhere]"]));
    expect(goal.getAttribute("title")).toBe(CJK);
    wraps(screen.getByTestId("swarm-run-facts"));
    const link = await screen.findByTestId("swarm-target-link");
    expect(cls(link)).toContain("min-w-0");
    truncates(link.querySelector("span"));
    // The whole view is a wrap-anywhere, min-w-0 column; the detail ScrollArea's table wrapper is forced to block.
    wraps(screen.getByTestId("swarm-run-view"));
    expect(cls(screen.getByTestId("swarm-run-detail"))).toEqual(expect.arrayContaining(["min-w-0", "[&>[data-slot=scroll-area-viewport]>div]:!block"]));
  });

  it("list rows clamp the worker goal with a title; result rows truncate their goal link and wrap previews", async () => {
    await openRun(longRun());
    const row = screen.getAllByTestId("swarm-worker-row")[0];
    expect(cls(row)).toEqual(expect.arrayContaining(["min-w-0", "w-full", "shrink"]));
    expect(row.getAttribute("title")).toBe(PATH + LONG);
    const rowGoal = within(row).getByTestId("swarm-worker-row-goal");
    expect(cls(rowGoal)).toEqual(expect.arrayContaining(["line-clamp-2", "min-w-0", "[overflow-wrap:anywhere]"]));

    const result = screen.getByTestId("swarm-result");
    expect(cls(result)).toContain("min-w-0");
    const item = within(result).getByTestId("swarm-summary-item");
    expect(cls(item)).toContain("min-w-0");
    wraps(within(item).getByTestId("swarm-summary-text"));

    const output = within(result).getAllByTestId("swarm-output-row")[0];
    expect(cls(output)).toContain("min-w-0");
    expect(cls(output.firstElementChild)).toContain("min-w-0");
    const goalLink = within(output).getByTestId("swarm-row-goal");
    expect(cls(goalLink)).toEqual(expect.arrayContaining(["min-w-0", "shrink"]));
    expect(goalLink.getAttribute("title")).toBe(PATH + LONG);
    truncates(goalLink.querySelector("span"));
    wraps(output.querySelector("p"));

    const merged = within(result).getByTestId("swarm-merged");
    expect(cls(merged)).toContain("min-w-0");
    truncates(merged.querySelector("button span"));
    wraps(within(result).getByTestId("swarm-retained"));
  });

  it("a worker's goal, output and Details (branch, path, failure) wrap anywhere", async () => {
    await openRun(longRun(), [], "w1");
    const detail = await screen.findByTestId("swarm-worker-detail");
    expect(cls(detail)).toContain("min-w-0");
    wraps(within(detail).getByTestId("swarm-worker-goal"));
    wraps(within(detail).getByTestId("swarm-worker-output-body"));
    fireEvent.click(within(detail).getByTestId("swarm-worker-details-toggle"));
    const git = await screen.findByTestId("swarm-git-details");
    wraps(git);
    const branch = within(git).getByText(BRANCH);
    wraps(branch);
    const attemptCard = screen.getByTestId("swarm-attempt");
    expect(cls(attemptCard)).toContain("min-w-0");
    wraps(within(attemptCard).getByText((text) => text.includes(LONG.slice(0, 50))));
  });

  it("Activity rows wrap their sentence and clamp long raw details with a title", async () => {
    await openRun(runDetail(), [
      event(1, "retry", { workerUuid: "w1", attempt: 1, actorLabel: "worker-" + LONG.slice(0, 200), payload: { reason: LONG } }),
    ]);
    fireEvent.click(screen.getByTestId("swarm-activity-toggle"));
    const item = (await screen.findAllByTestId("swarm-activity-item"))[0];
    expect(cls(item)).toContain("min-w-0");
    wraps(item.children[1]);
    expect(cls(screen.getByTestId("swarm-activity-scroll"))).toContain("[&>[data-slot=scroll-area-viewport]>div]:!block");
    fireEvent.click(screen.getByTestId("swarm-activity-all"));
    const raw = (await screen.findAllByTestId("swarm-event"))[0];
    expect(cls(raw)).toContain("min-w-0");
    const actor = within(raw).getByText("worker-" + LONG.slice(0, 200));
    truncates(actor);
    expect(actor.getAttribute("title")).toBe("worker-" + LONG.slice(0, 200));
    const line = within(raw).getByText(LONG);
    expect(cls(line)).toEqual(expect.arrayContaining(["line-clamp-4", "min-w-0", "[overflow-wrap:anywhere]"]));
    expect(line.getAttribute("title")).toBe(LONG);
  });

  it("drawer rows truncate the goal (full text in a title) and keep min-w-0 on every flex child", async () => {
    const runs = [{ ...runDetail({ uuid: "r1", status: "completed", endedAt: NOW, goal: LONG, requestGoal: CJK, workerCounts: { succeeded: 1 } }), targetTitle: LONG }];
    handler = (url) => (url.startsWith("/api/swarm-runs?ideaUuid=i1") ? ok(runs) : undefined);
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    const row = (await screen.findAllByTestId("swarm-run-row"))[0];
    expect(cls(row)).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "shrink"]));
    expect(row.getAttribute("title")).toBe(CJK);
    expect(cls(row.parentElement)).toContain("min-w-0");
    const goal = within(row).getByTestId("swarm-run-goal");
    expect(cls(goal)).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
    expect(cls(goal.parentElement)).toContain("min-w-0");
    expect(cls(within(row).getByTestId("swarm-run-usage"))).toEqual(expect.arrayContaining(["min-w-0", "truncate"]));
  });

  it("the plan summary wraps worker goals, outputs and scopes; the plan dialog scrolls its body under a fixed footer", async () => {
    const pending = runDetail({
      status: "pending_confirmation", mode: "writable", goal: LONG, baseSha: "a".repeat(40),
      workers: Array.from({ length: 8 }, (_, i) => worker({ uuid: `w${i + 1}`, index: i + 1, goal: LONG, expectedOutput: PATH, writeScope: [BRANCH + LONG], status: "pending", attempts: [] })),
    });
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(pending);
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok(eligibility());
      return undefined;
    };
    function ConfirmOpener() {
      const modal = useSwarmModalOptional()!;
      return <button onClick={() => modal.openSwarmConfirm("r1")}>open-confirm</button>;
    }
    renderShell(<ConfirmOpener />);
    fireEvent.click(screen.getByText("open-confirm"));
    const summary = await screen.findByTestId("swarm-plan-summary");
    wraps(summary);
    wraps(within(summary).getByTestId("swarm-plan-summary-goal"));
    const workers = within(summary).getAllByTestId("swarm-plan-summary-worker");
    expect(workers).toHaveLength(8);
    for (const p of workers[0].querySelectorAll("p")) wraps(p);
    const body = screen.getByTestId("swarm-plan-body");
    expect(cls(body)).toEqual(expect.arrayContaining(["min-h-0", "min-w-0", "flex-1", "overflow-y-auto", "overflow-x-hidden"]));
    expect(cls(screen.getByTestId("swarm-plan-confirm").parentElement)).toContain("shrink-0");
  });
});

describe("Swarm recovery and results", () => {
  it.each(["keyboard", "pointer"])("retries entry eligibility by %s without re-fetching in the dialog", async (method) => {
    let requests = 0;
    handler = (url) => url.includes("/eligibility") && ++requests > 1 ? ok(eligibility()) : undefined;
    const user = userEvent.setup();
    renderShell(<UseSwarmButton targetType="idea" targetUuid="i1" />);
    const button = screen.getByTestId("use-swarm-button");
    await waitFor(() => expect(button).toHaveTextContent(en.swarm.eligibility.unavailable));
    if (method === "keyboard") { button.focus(); await user.keyboard("{Enter}"); } else await user.click(button);
    const retry = await screen.findByRole("button", { name: en.swarm.ux.retry });
    if (method === "keyboard") { retry.focus(); await user.keyboard(" "); } else await user.click(retry);
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
    await user.click(button);
    expect(await screen.findByTestId("swarm-plan-dialog")).toBeTruthy();
    expect(requests).toBe(2);
  });

  it.each([true, false])("preserves automatic results (has deliveries: %s)", async (hasDeliveries) => {
    await openRun(finishedRun(hasDeliveries ? {} : { deliveries: [], summary: [] }), [event(1, "finalized", { payload: { auto: true } })]);
    expect(screen.getByTestId("swarm-auto-finalized")).toHaveTextContent(en.swarm.ux.autoFinalized);
    expect(screen.queryByTestId("swarm-summary-empty")).toBeNull();
    expect(screen.queryAllByTestId("swarm-summary-item")).toHaveLength(hasDeliveries ? 2 : 0);
  });
  it("reopening a finalized run after cleanup still lists the merged worker and its SHA (from the finalize event)", async () => {
    const sha = "c".repeat(40);
    const finished = finishedRun();
    const cleaned = { ...finished, workers: finished.workers.map((w) => ({ ...w, worktreeState: "removed", worktreePath: null })) };
    await openRun(cleaned, [event(1, "finalized", { payload: { status: "completed", mergedWorkerUuids: ["w1"], merged: [{ workerUuid: "w1", sha }], retainedWorkerUuids: [] } })]);
    const merged = within(screen.getByTestId("swarm-result")).getAllByTestId("swarm-merged");
    expect(merged.map((m) => m.getAttribute("data-worker"))).toEqual(["w1"]);
    expect(merged[0].textContent).toContain(sha.slice(0, 12));
    expect(screen.queryByTestId("swarm-retained")).toBeNull();
  });
  it("a terminal run whose events fail to load says so with Retry, then shows the auto-finalize notice", async () => {
    let fail = true;
    const run = finishedRun();
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(run);
      if (url.startsWith("/api/swarm-runs/r1/events")) {
        return fail ? { status: 500, body: { success: false, error: { code: "internal", message: "x" } } } : ok({ events: [event(1, "finalized", { payload: { auto: true } })], lastSeq: 1 });
      }
      return undefined;
    };
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    const error = await screen.findByTestId("swarm-events-error");
    expect(error).toHaveTextContent(en.swarm.result.eventsUnavailable);
    expect(screen.queryByTestId("swarm-auto-finalized")).toBeNull();
    fail = false;
    fireEvent.click(within(error).getByRole("button", { name: en.swarm.ux.retry }));
    expect(await screen.findByTestId("swarm-auto-finalized")).toHaveTextContent(en.swarm.ux.autoFinalized);
    expect(screen.queryByTestId("swarm-events-error")).toBeNull();
  });
  it("a later-page events failure keeps the loaded prefix, says history is incomplete with Retry, and recovers the merged worker + SHA", async () => {
    const sha = "c".repeat(40);
    const finished = finishedRun();
    const cleaned = { ...finished, workers: finished.workers.map((w) => ({ ...w, worktreeState: "removed", worktreePath: null })) };
    // Page 1 is a full page (seq 1..200, a conflict among them); `finalized` is on page 2.
    const page1 = Array.from({ length: 200 }, (_, i) => i === 4
      ? event(5, "conflict", { workerUuid: "w2", attempt: 1, payload: { branch: "swarm/w2", files: ["src/a.ts"], detail: null } })
      : event(i + 1, "heartbeat"));
    const finalized = event(201, "finalized", { payload: { status: "completed", mergedWorkerUuids: ["w1"], merged: [{ workerUuid: "w1", sha }], retainedWorkerUuids: [] } });
    let secondPageOk = false;
    const afterSeqs: string[] = [];
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(cleaned);
      if (url.startsWith("/api/swarm-runs/r1/events")) {
        const after = new URL(url, "http://x").searchParams.get("afterSeq")!;
        afterSeqs.push(after);
        if (after === "0") return ok({ events: page1, lastSeq: 200 });
        return secondPageOk ? ok({ events: [finalized], lastSeq: 201 }) : { status: 503, body: { success: false, error: { code: "internal", message: "x" } } };
      }
      return undefined;
    };
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    const error = await screen.findByTestId("swarm-events-error");
    expect(error).toHaveTextContent(en.swarm.result.eventsIncomplete);
    expect(error.getAttribute("data-incomplete")).toBe("true");
    // The prefix is kept (its conflict renders), the finalize record is not there yet.
    expect(screen.getByTestId("swarm-conflict")).toBeTruthy();
    expect(screen.queryAllByTestId("swarm-merged")).toHaveLength(0);
    expect(afterSeqs).toEqual(["0", "200"]);
    secondPageOk = true;
    fireEvent.click(within(error).getByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(screen.queryByTestId("swarm-events-error")).toBeNull());
    // Retry resumes after the prefix rather than re-reading it.
    expect(afterSeqs.slice(2)).toEqual(["200"]);
    const merged = within(screen.getByTestId("swarm-result")).getAllByTestId("swarm-merged");
    expect(merged.map((m) => m.getAttribute("data-worker"))).toEqual(["w1"]);
    expect(merged[0].textContent).toContain(sha.slice(0, 12));
    expect(screen.getByTestId("swarm-conflict")).toBeTruthy();
  });
  it("shows an empty manual result, but keeps aggregating on Progress", async () => {
    await openRun(finishedRun({ status: "partially_failed", summary: [] }), [event(1, "finalized")]);
    expect(screen.getByTestId("swarm-summary-empty")).toBeTruthy();
    expect(screen.queryByTestId("swarm-auto-finalized")).toBeNull();
    cleanup();
    await openRun(runDetail({ status: "aggregating" }));
    expect(screen.getByTestId("swarm-finishing")).toHaveTextContent(en.swarm.ux.summarising);
    expect(screen.queryByTestId("swarm-result")).toBeNull();
  });
  it.each(["declined_by_agent", "<b>Not enough context</b>", "other", "crash"])("explains the stored decline: %s", async (reason) => {
    await openRun(runDetail({ status: "cancelled", cancelReason: reason }));
    // Only the default code is localized; any other reason (even one shaped like a code) is verbatim.
    const text = reason === "declined_by_agent" ? en.swarm.codes.reason.declined_by_agent : en.swarm.ux.declined.replace("{reason}", reason);
    expect(screen.getByTestId("swarm-cancel-reason").textContent).toBe(text);
    expect(screen.getByTestId("swarm-cancel-reason").querySelector("b")).toBeNull();
  });
  it("localizes server cancel codes and shows a user's own reason verbatim as a cancellation", async () => {
    await openRun(runDetail({ status: "cancelled", cancelReason: "plan_expired" }));
    expect(screen.getByTestId("swarm-cancel-reason").textContent).toBe(en.swarm.result.cancelledBecause.replace("{reason}", en.swarm.codes.reason.plan_expired));
    cleanup();
    await openRun(runDetail({ status: "cancelled", cancelReason: "Wrong branch" }), [event(1, "cancelled", { actorType: "user", payload: { reason: "Wrong branch", from: "running" } })]);
    expect(screen.getByTestId("swarm-cancel-reason").textContent).toBe(en.swarm.result.cancelledBecause.replace("{reason}", "Wrong branch"));
  });
  it.each([
    { status: "ok", owns: false, capable: true, hint: false },
    { status: "ok", owns: true, capable: false, hint: true },
    { status: "error", owns: true, capable: false, hint: false },
  ])("only explains offline planning for a known offline main agent: $status/$owns/$capable", async ({ status, owns, capable, hint }) => {
    presence.status = status;
    presence.connections = [{ agentUuid: owns ? "a1" : "other", effectiveStatus: "online", swarmCapable: capable }];
    await openRun(requestedRun());
    const card = within(screen.getByTestId("swarm-request-card"));
    expect(Boolean(card.queryByText(en.swarm.ux.mainOffline))).toBe(hint);
    expect(Boolean(card.queryByRole("button", { name: en.swarm.ux.session }))).toBe(hint);
  });
  it("retries a failed drawer load and hides the successful empty result", async () => {
    let calls = 0;
    handler = () => ++calls > 1 ? ok([]) : { status: 500, body: { success: false, error: { code: "internal", message: "x" } } };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    fireEvent.click(await screen.findByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(screen.queryByTestId("swarm-runs-section")).toBeNull());
  });
});

describe("Swarm executor presentation", () => {
  it("shows the same health in the aggregate drawer row and loaded run with one retry and one queued worker", async () => {
    const counts = { retrying: 1, pending: 1 };
    const run = runDetail({ workerCounts: counts, workers: [
      worker({ status: "retrying", waitReason: "executor_offline", dispatchWaitStartedAt: ago(300_000), attempts: [] }),
      worker({ uuid: "w2", index: 2, status: "pending", waitReason: "queued", attempts: [] }),
    ] });
    handler = (url) => url.startsWith("/api/swarm-runs?ideaUuid=") ? ok([{
      ...run, workers: undefined, waitingCounts: { executor_offline: 1, queued: 1, main_place_pending: 0, exit_confirm: 0 }, attentionCount: 1,
    }]) : undefined;
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    const row = await screen.findByTestId("swarm-run-row");
    expect(row.getAttribute("data-health")).toBe("attention");
    // The bar keeps the real status buckets (2 undispatched = queued); attention is a separate fact.
    expect([...row.querySelectorAll("[data-segment]")].map((s) => s.getAttribute("data-segment"))).toEqual(["queued"]);
    expect(within(row).getByTestId("swarm-run-usage").textContent).toContain("1 needs attention");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/swarm-runs/r1")).toBe(false);
    cleanup();
    await openRun(run);
    expect(screen.getByTestId("swarm-run-status").getAttribute("data-health")).toBe("attention");
  });

  it.each(["none", "restricted", "unrestricted", "unconfirmed"] as const)("labels %s execution on the attempt only", async (level) => {
    const reported = level === "unconfirmed" ? {} : { executionCapability: level };
    await openRun(runDetail({ workers: [worker({ executorAgentUuid: "a1", attempts: [attempt(reported)] })] }), [], "w1");
    fireEvent.click(await screen.findByTestId("swarm-worker-details-toggle"));
    const chip = within(screen.getByTestId("swarm-attempt")).getByTestId("swarm-attempt-capability");
    expect(chip).toHaveTextContent(en.swarm.execution.level[level]);
    expect(screen.getAllByTestId("swarm-executor").every((executor) => !executor.contains(chip))).toBe(true);
  });

  it("uses the snapshot until a successful poll of the viewer’s swarm-capable connections", () => {
    const row = (snapshot: boolean | null, status = "running") => <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <WorkerExecutorCell mode="readonly" worker={{ executorAgentUuid: "a1", executorOnline: snapshot, status }} />
    </NextIntlClientProvider>;
    const view = render(row(null));
    expect(screen.queryByTestId("swarm-executor-online")).toBeNull();
    view.rerender(row(false));
    expect(screen.getByTestId("swarm-executor-online")).toHaveTextContent(en.swarm.agents.offline);
    presence.connections = [{ agentUuid: "a1", effectiveStatus: "online", swarmCapable: false }];
    view.rerender(row(true));
    expect(screen.getByTestId("swarm-executor-online")).toHaveTextContent(en.swarm.agents.offline);
    presence.connections.push({ agentUuid: "a1", effectiveStatus: "online", swarmCapable: true });
    presence.status = "error";
    view.rerender(row(false));
    expect(screen.getByTestId("swarm-executor-online")).toHaveTextContent(en.swarm.agents.offline);
    presence.status = "ok";
    view.rerender(row(false));
    expect(screen.getByTestId("swarm-executor-online")).toHaveTextContent(en.swarm.agents.online);
    view.rerender(row(true, "succeeded"));
    expect(screen.queryByTestId("swarm-executor-online")).toBeNull();
  });

  it("renders each supplied executor change once and in order across a goal-only update", () => {
    const changes = [
      { workerKey: "first", workerIndex: 1, goal: "Review", from: "Clay", to: "Leo" },
      { workerKey: "second", workerIndex: 2, goal: "Test", from: "Leo", to: "Clay" },
    ];
    const plan: PlanSummaryData = { ...runDetail(), workers: [], candidateAgentUuids: ["Clay", "Leo"] };
    const summary = (goal: string, confirmed = false) => <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <PlanSummary plan={{ ...plan, goal }} clientType={null} executorChanges={confirmed ? [] : changes} />
    </NextIntlClientProvider>;
    const view = render(summary("Version 1"));
    const ordered = () => within(screen.getByTestId("swarm-executor-reconfirm")).getAllByRole("listitem").map((entry) => entry.textContent);
    expect(ordered()).toEqual(["Worker 1: Clay → Leo", "Worker 2: Leo → Clay"]);
    view.rerender(summary("Changed goal only"));
    expect(ordered()).toEqual(["Worker 1: Clay → Leo", "Worker 2: Leo → Clay"]);
    view.rerender(summary("Confirmed", true));
    expect(screen.queryByTestId("swarm-executor-reconfirm")).toBeNull();
  });

  it("uses the supplied prompt's semantic labels, current positions, removed worker, pool and budget escalation", () => {
    const messages = { ...en, swarm: { ...en.swarm, plan: { ...en.swarm.plan, reconfirm: {
      title: "Review changes", change: "{worker}: {from} → {to}", removed: "{worker} (removed): {from} → {to}",
      poolAdded: "Added: {agents}", escalation: { budget: "Higher budget" },
    } } } };
    const plan: PlanSummaryData = { ...runDetail(), workers: [] };
    const changes = [
      { workerKey: "first", workerIndex: 8, currentIndex: 2, goal: "Audit", from: "a1", to: "a2" },
      { workerKey: "second", workerIndex: 3, currentIndex: null, goal: "Build", from: "a2", to: "a1" },
    ];
    render(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC"><PlanSummary plan={plan} clientType={null}
      executorsChanged={{ changes, names: { a1: "Clay", a2: "Leo" }, poolAdded: ["a2"], escalationKeys: ["executor_changed", "budget"] }} />
    </NextIntlClientProvider>);
    const notice = within(screen.getByTestId("swarm-executor-reconfirm"));
    expect(notice.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Worker 2: Clay → Leo", "Worker 3 (Build) (removed): Leo → Clay"]);
    expect(notice.getByText("Added: Leo")).toBeTruthy();
    expect(notice.getByText("Higher budget")).toBeTruthy();
  });

  it.each([
    ["en", en, "Candidate pool: Clay, Leo, Mia", "src/a, src/b"],
    ["zh", zh, "Clay、Leo、Mia", "src/a、src/b"],
  ] as const)("enumerates with the locale's list punctuation (%s)", (locale, messages, pool, scope) => {
    const plan: PlanSummaryData = { ...runDetail(), mode: "writable", candidateAgentUuids: ["Clay", "Leo", "Mia"],
      workers: [{ key: "w1", index: 1, goal: "Build", expectedOutput: "Code", writeScope: ["src/a", "src/b"] }] };
    render(<NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC"><PlanSummary plan={plan} clientType={null} /></NextIntlClientProvider>);
    const summary = screen.getByTestId("swarm-plan-summary");
    expect(summary.textContent).toContain(pool);
    expect(summary.textContent).toContain(scope);
  });

  it("shows the remaining attention count next to the first worker", async () => {
    await openRun(runDetail({ workers: [1, 2, 3].map((index) => worker({ uuid: `w${index}`, index, status: "retrying" })) }));
    expect(screen.getByTestId("swarm-callout")).toHaveTextContent("Worker 1");
    expect(screen.getByTestId("swarm-callout")).toHaveTextContent("+2 more");
  });

  it("recovers a run load without closing the modal", async () => {
    let recovered = false;
    handler = (url) => {
      if (url === "/api/swarm-runs/r1" && recovered) return ok(runDetail());
      if (url.includes("/events")) return ok({ events: [], lastSeq: 0 });
    };
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    const retry = await screen.findByRole("button", { name: en.swarm.ux.retry });
    expect(screen.getAllByRole("button", { name: en.swarm.plan.close }).length).toBeGreaterThan(0);
    recovered = true;
    fireEvent.click(retry);
    expect(await screen.findByTestId("swarm-run-status")).toHaveTextContent(en.swarm.health.running);
  });
});
