// @vitest-environment jsdom
// add-swarm-run-single-agent §4 — Use swarm button, plan-card dialog, drawer section,
// run modal (tabs, signals, redaction boundary, SSE reset replay).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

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
const presence = vi.hoisted(() => ({ connections: [] as unknown[] }));
vi.mock("@/contexts/agent-presence-context", () => ({
  useAgentPresenceOptional: () => ({ connections: presence.connections }),
}));
vi.mock("@/components/agent-presence/chat/transcript-view", () => ({
  TranscriptView: ({ title }: { title: string }) => <div data-testid="transcript-view">{title}</div>,
}));

import { SwarmModalProvider, useSwarmModalOptional } from "../swarm-modal-context";
import { SwarmPlanDialog, draftProblem, defaultDraft, draftToPlan, usdEnforcementFor } from "../swarm-plan-dialog";
import { SwarmRunModal, attemptLiveness, eventDetail } from "../swarm-run-modal";
import { SwarmRunsSection } from "../swarm-runs-section";
import { UseSwarmButton } from "../use-swarm-button";
import { mergeEvents } from "../swarm-client";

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
  sse.subscribers.clear();
  realtime.handlers = [];
  presence.connections = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown) => ({ body: { success: true, data } });
const NOW = new Date().toISOString();

function eligibility(over: Record<string, unknown> = {}) {
  return { eligible: true, reason: null, mainAgentUuid: "a1", capableDaemon: true, connection: { uuid: "c1", host: "h", cwd: "/r", clientType: "claude_code" }, ...over };
}

function attempt(over: Record<string, unknown> = {}) {
  return {
    uuid: "att1", workerUuid: "w1", attempt: 1, sessionId: "swarm:w1:1", daemonSessionUuid: "ds1", connectionUuid: "c1",
    status: "running", receivedAt: NOW, ackAt: NOW, lastHeartbeatAt: NOW, deadlineAt: NOW, exitConfirmedAt: null, endedAt: null,
    startHead: null, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "probe", credentialIsolation: "full", failureReason: null, createdAt: NOW,
    ...over,
  };
}

function runDetail(over: Record<string, unknown> = {}) {
  return {
    uuid: "r1", projectUuid: "p1", targetType: "task", targetUuid: "t1", rootIdeaUuid: "i1", mainAgentUuid: "a1", mainSessionId: "task:t1",
    createdByType: "user", createdByUuid: "u1", mode: "readonly", status: "running", goal: "Split the audit", planVersion: 1,
    confirmedVersion: 1, confirmedByUuid: "u1", confirmedAt: NOW, spawnDepth: 0, maxWorkers: 2, workerTimeoutSec: 1800,
    maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: 1000, workerBudgetTokens: 500, workerBudgetUsd: null,
    baseSha: null, executionHost: "h", executionCwd: "/r", summary: null, cancelReason: null, lastEventSeq: 2, startedAt: NOW,
    endedAt: null, createdAt: NOW, updatedAt: NOW, workerCounts: { running: 1 },
    workers: [{
      uuid: "w1", runUuid: "r1", index: 1, goal: "Audit A", input: null, expectedOutput: "Findings", writeScope: [], status: "running",
      currentAttempt: 1, dispatchWaitStartedAt: null, failureReason: null, branch: null, worktreePath: null, worktreeState: null,
      acceptedDeliveryUuid: null, attempts: [attempt()],
    }],
    deliveries: [],
    usage: { knownInputTokens: 10, knownOutputTokens: 5, knownTotalTokens: 15, reportedTurns: 1, unreportedTurns: 2 },
    workerUsage: { w1: { knownInputTokens: 10, knownOutputTokens: 5, knownTotalTokens: 15, reportedTurns: 1, unreportedTurns: 2 } },
    ...over,
  };
}

function event(seq: number, type: string, over: Record<string, unknown> = {}) {
  return { uuid: `e${seq}`, runUuid: "r1", seq, type, workerUuid: null, attempt: null, actorType: "system", actorUuid: "system", actorLabel: "Chorus", payload: {}, wakeDeliveredAt: null, createdAt: NOW, ...over };
}

function Opener({ run, plan }: { run?: string; plan?: { targetType: "task"; targetUuid: string } }) {
  const modal = useSwarmModalOptional()!;
  return (
    <>
      {run && <button onClick={() => modal.openSwarmRun(run)}>open-run</button>}
      {plan && <button onClick={() => modal.openSwarmPlan(plan)}>open-plan</button>}
    </>
  );
}

function renderShell(children: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SwarmModalProvider>
        {children}
        <SwarmRunModal />
        <SwarmPlanDialog />
      </SwarmModalProvider>
    </NextIntlClientProvider>,
  );
}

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

  it("renders nothing outside the shell provider", () => {
    handler = () => undefined;
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <UseSwarmButton targetType="task" targetUuid="t1" />
      </NextIntlClientProvider>,
    );
    expect(screen.queryByTestId("use-swarm-button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("SwarmPlanDialog (create)", () => {
  async function openFilled(clientType = "claude_code") {
    handler = (url, init) => {
      if (url.includes("/eligibility")) return ok(eligibility({ connection: { uuid: "c1", host: "h", cwd: "/r", clientType } }));
      if (url === "/api/swarm-runs" && init?.method === "POST") return ok(runDetail());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url === "/api/swarm-runs/r1") return ok(runDetail());
      return undefined;
    };
    renderShell(<UseSwarmButton targetType="task" targetUuid="t1" title="Task T" />);
    const button = await screen.findByTestId("use-swarm-button");
    await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(button);
    const dialog = await screen.findByTestId("swarm-plan-dialog");
    fireEvent.change(within(dialog).getByLabelText(en.swarm.plan.goal), { target: { value: "Audit" } });
    const goals = within(dialog).getAllByLabelText(en.swarm.plan.shardGoal);
    const outs = within(dialog).getAllByLabelText(en.swarm.plan.expectedOutput);
    goals.forEach((g, i) => fireEvent.change(g, { target: { value: `shard ${i}` } }));
    outs.forEach((o) => fireEvent.change(o, { target: { value: "notes" } }));
    return dialog;
  }

  it("separates enforced limits from estimates and labels a Claude USD cap as enforced", async () => {
    const dialog = await openFilled("claude_code");
    const enforced = within(dialog).getByTestId("swarm-enforced-limits");
    expect(within(enforced).getByLabelText(en.swarm.plan.workerBudgetUsd)).toBeTruthy();
    fireEvent.change(within(enforced).getByLabelText(en.swarm.plan.workerBudgetUsd), { target: { value: "2" } });
    const label = within(dialog).getByTestId("swarm-usd-label");
    expect(label.getAttribute("data-enforcement")).toBe("enforced");
    expect(label.textContent).toBe(en.swarm.plan.usdEnforced);
    expect(within(dialog).getByTestId("swarm-estimated-cost")).toBeTruthy();
  });

  it("labels an unenforceable (Codex) USD budget as an estimate", async () => {
    const dialog = await openFilled("codex");
    const estimated = within(dialog).getByTestId("swarm-estimated-cost");
    expect(within(within(dialog).getByTestId("swarm-enforced-limits")).queryByLabelText(en.swarm.plan.workerBudgetUsd)).toBeNull();
    fireEvent.change(within(estimated).getByLabelText(en.swarm.plan.workerBudgetUsd), { target: { value: "2" } });
    const label = within(dialog).getByTestId("swarm-usd-label");
    expect(label.getAttribute("data-enforcement")).toBe("estimate");
    expect(label.textContent).toBe(en.swarm.plan.usdEstimate);
  });

  it("Start creates exactly one run on a double click, with one idempotency key", async () => {
    const dialog = await openFilled();
    const start = within(dialog).getByTestId("swarm-plan-start");
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(screen.queryByTestId("swarm-plan-dialog")).toBeNull());
    const posts = fetchMock.mock.calls.filter(([url, init]) => url === "/api/swarm-runs" && init?.method === "POST");
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0][1]!.body));
    expect(body).toMatchObject({ targetType: "task", targetUuid: "t1", plan: { goal: "Audit", mode: "readonly", workers: [{ goal: "shard 0" }, { goal: "shard 1" }] } });
    expect(typeof body.idempotencyKey).toBe("string");
    // The run modal opens on the new run.
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
  });

  it("shows the server reason for a closed target", async () => {
    const dialog = await openFilled();
    const prev = handler;
    handler = (url, init) => (url === "/api/swarm-runs" && init?.method === "POST"
      ? { status: 409, body: { success: false, error: { code: "target_not_actionable", message: "The task is done" } } }
      : prev(url, init));
    fireEvent.click(within(dialog).getByTestId("swarm-plan-start"));
    const alert = await within(dialog).findByTestId("swarm-plan-error");
    expect(alert.textContent).toBe(`${en.swarm.serverError.target_not_actionable}: The task is done`);
  });
});

describe("SwarmPlanDialog (confirm)", () => {
  it("opens a pending agent plan with Confirm and surfaces a stale-version error", async () => {
    const pending = runDetail({ status: "pending_confirmation", planVersion: 3, createdByType: "agent" });
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(pending);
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
    const confirm = await screen.findByTestId("swarm-plan-confirm");
    fireEvent.click(confirm);
    const alert = await screen.findByTestId("swarm-plan-error");
    expect(alert.textContent).toContain(en.swarm.serverError.stale_plan_version);
    expect(alert.textContent).toContain("current 4");
  });
});

describe("plan helpers", () => {
  it("validates writable plans and converts minutes to seconds", () => {
    const draft = { ...defaultDraft(), goal: "g", mode: "writable" as const, shards: [{ goal: "a", expectedOutput: "b", writeScope: "" }] };
    expect(draftProblem(draft)).toBe("plan.problem.baseSha");
    expect(draftProblem({ ...draft, baseSha: "abc1234" })).toBe("plan.problem.writeScope");
    const fixed = { ...draft, baseSha: "abc1234", shards: [{ goal: "a", expectedOutput: "b", writeScope: "src/**\ndocs/*" }] };
    expect(draftProblem(fixed)).toBeNull();
    expect(draftToPlan(fixed)).toMatchObject({ workerTimeoutSec: 1800, dispatchWaitSec: 1800, baseSha: "abc1234", workers: [{ writeScope: ["src/**", "docs/*"] }] });
    expect(usdEnforcementFor("claude_code")).toBe("enforced");
    expect(usdEnforcementFor("codex")).toBe("estimate");
    expect(usdEnforcementFor(null)).toBe("estimate");
  });
});

describe("SwarmRunsSection", () => {
  it("lists runs with target title, mode, state, worker counts and usage; a row opens the modal", async () => {
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs?ideaUuid=i1")) {
        return ok([{ ...runDetail(), targetTitle: "Task T", workerCounts: { running: 1, succeeded: 2 } }]);
      }
      if (url === "/api/swarm-runs/r1") return ok(runDetail());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      return undefined;
    };
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    const row = await screen.findByTestId("swarm-run-row");
    expect(row.textContent).toContain("Task: Task T");
    expect(row.textContent).toContain(en.swarm.mode.readonly);
    expect(row.textContent).toContain(en.swarm.runStatus.running);
    expect(row.textContent).toContain(`2 ${en.swarm.workerStatus.succeeded}`);
    expect(within(row).getByTestId("swarm-run-usage").textContent).toBe("15 tokens known · 2 turns unreported");
    fireEvent.click(row);
    expect(await screen.findByTestId("swarm-run-modal")).toBeTruthy();
  });

  it("renders nothing without runs and reloads on swarm_run events", async () => {
    let runs: unknown[] = [];
    handler = (url) => (url.startsWith("/api/swarm-runs?ideaUuid=") ? ok(runs) : undefined);
    renderShell(<SwarmRunsSection ideaUuid="i1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId("swarm-runs-section")).toBeNull();
    runs = [{ ...runDetail(), targetTitle: null }];
    await act(async () => realtime.handlers.at(-1)!());
    expect(await screen.findByTestId("swarm-runs-section")).toBeTruthy();
  });
});

describe("SwarmRunModal", () => {
  function setup(over: { transcriptStatus?: number; run?: Record<string, unknown> } = {}) {
    const eventsCalls: number[] = [];
    let log = [event(1, "plan_created"), event(2, "dispatched", { workerUuid: "w1", attempt: 1 })];
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail(over.run));
      const m = /\/api\/swarm-runs\/r1\/events\?afterSeq=(\d+)/.exec(url);
      if (m) {
        const after = Number(m[1]);
        eventsCalls.push(after);
        const events = log.filter((e) => e.seq > after);
        return ok({ events, lastSeq: events.at(-1)?.seq ?? after });
      }
      if (url.startsWith("/api/daemon-sessions/ds1")) {
        return over.transcriptStatus && over.transcriptStatus !== 200
          ? { status: over.transcriptStatus, body: { success: false, error: { code: "NOT_FOUND", message: "Session not found" } } }
          : ok({ session: { sessionId: "swarm:w1:1" }, turns: [], hasMore: false, oldestTurnSeq: null, oldestMsgSeq: null });
      }
      return undefined;
    };
    renderShell(<Opener run="r1" />);
    fireEvent.click(screen.getByText("open-run"));
    return {
      eventsCalls,
      append: (e: ReturnType<typeof event>) => {
        log = [...log, e];
      },
    };
  }

  it("Overview shows the run state, budget and cancel controls", async () => {
    setup();
    expect((await screen.findByTestId("swarm-run-status")).textContent).toBe(en.swarm.runStatus.running);
    expect(screen.getByTestId("swarm-cancel-run")).toBeTruthy();
    expect(screen.getByTestId("swarm-cancel-worker")).toBeTruthy();
    expect(screen.getByTestId("swarm-budget").textContent).toContain("15 / 1,000 tokens");
  });

  it("Workers tab shows separate connection / liveness / delivery signals and the owner-only placeholder on 404", async () => {
    presence.connections = [{ uuid: "c1", effectiveStatus: "offline", lastSeenAt: new Date(Date.now() - 300_000).toISOString() }];
    setup({ transcriptStatus: 404 });
    await screen.findByTestId("swarm-run-status");
    fireEvent.mouseDown(screen.getByTestId("swarm-tab-workers"));
    fireEvent.click(screen.getByTestId("swarm-tab-workers"));
    const connection = await screen.findByTestId("swarm-signal-connection");
    expect(connection.textContent).toContain(en.swarm.signal.offline);
    expect(screen.getByTestId("swarm-signal-liveness").textContent).toContain(en.swarm.liveness.alive);
    expect(screen.getByTestId("swarm-signal-delivery").textContent).toContain(en.swarm.delivery.none);
    expect(await screen.findByTestId("swarm-transcript-owner-only")).toBeTruthy();
    expect(screen.queryByTestId("transcript-view")).toBeNull();
  });

  it("translates server enum codes (reasons, enforcement levels) and wraps unknown codes", async () => {
    setup({ run: { status: "cancelled", cancelReason: "cancelled_from_pending" } });
    await screen.findByTestId("swarm-run-status");
    expect(screen.getByText(new RegExp(en.swarm.codes.reason.cancelled_from_pending))).toBeTruthy();
    expect(screen.queryByText(/cancelled_from_pending/)).toBeNull();
    fireEvent.mouseDown(screen.getByTestId("swarm-tab-workers"));
    fireEvent.click(screen.getByTestId("swarm-tab-workers"));
    expect(await screen.findByText(en.swarm.codes.readonly.harness_sandbox)).toBeTruthy();
    expect(screen.getByText(en.swarm.codes.budget.probe)).toBeTruthy();
    expect(screen.getByText(en.swarm.codes.isolation.full)).toBeTruthy();
  });

  it("wraps an unknown reason code in a translated label", async () => {
    setup({ run: { status: "cancelled", cancelReason: "brand_new_code" } });
    await screen.findByTestId("swarm-run-status");
    expect(screen.getByText(new RegExp(en.swarm.codes.unknown.replace("{code}", "brand_new_code")))).toBeTruthy();
  });

  it("renders TranscriptView when the owner-scoped session read succeeds", async () => {
    setup({ transcriptStatus: 200 });
    await screen.findByTestId("swarm-run-status");
    fireEvent.mouseDown(screen.getByTestId("swarm-tab-workers"));
    fireEvent.click(screen.getByTestId("swarm-tab-workers"));
    expect(await screen.findByTestId("transcript-view")).toBeTruthy();
  });

  it("replays events afterSeq on swarm_run_changed and after an SSE reset, with no gaps", async () => {
    const { eventsCalls, append } = setup();
    await screen.findByTestId("swarm-run-status");
    await waitFor(() => expect(eventsCalls).toEqual([0]));
    append(event(3, "delivery_rejected_stale", { workerUuid: "w1", attempt: 1, payload: { reason: "revoked" } }));
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "swarm_run_changed", runUuid: "r1" });
    });
    await waitFor(() => expect(eventsCalls).toEqual([0, 2]));
    append(event(4, "late_exit", { workerUuid: "w1", attempt: 1, payload: { exitReason: "daemon_restart" } }));
    // An unrelated run's change is ignored.
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "swarm_run_changed", runUuid: "other" });
    });
    await act(async () => {
      for (const cb of sse.subscribers) cb({ type: "stream_reset" });
    });
    await waitFor(() => expect(eventsCalls).toEqual([0, 2, 3]));
    fireEvent.mouseDown(screen.getByTestId("swarm-tab-board"));
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    const board = await screen.findByTestId("swarm-message-board");
    await waitFor(() => expect(within(board).getAllByTestId("swarm-event").map((li) => li.getAttribute("data-seq"))).toEqual(["1", "2", "3", "4"]));
    expect(board.textContent).toContain(en.swarm.eventType.delivery_rejected_stale);
    expect(board.textContent).toContain(en.swarm.eventType.late_exit);
    // And on the attempt card.
    fireEvent.mouseDown(screen.getByTestId("swarm-tab-workers"));
    fireEvent.click(screen.getByTestId("swarm-tab-workers"));
    const notable = await screen.findByTestId("swarm-attempt-events");
    expect(notable.textContent).toContain(en.swarm.eventType.delivery_rejected_stale);
    expect(notable.textContent).toContain("daemon_restart");
  });
});

describe("modal helpers", () => {
  it("attemptLiveness keeps queued, alive and stalled apart", () => {
    const now = Date.now();
    expect(attemptLiveness(attempt({ status: "received", ackAt: null }) as never, now)).toBe("awaiting_ack");
    expect(attemptLiveness(attempt({ status: "dispatched", ackAt: null }) as never, now)).toBe("awaiting_receipt");
    expect(attemptLiveness(attempt({ lastHeartbeatAt: new Date(now - 120_000).toISOString() }) as never, now)).toBe("stalled");
    expect(attemptLiveness(attempt({ status: "succeeded" }) as never, now)).toBe("ended");
  });

  it("eventDetail and mergeEvents", () => {
    expect(eventDetail({ text: "hi" })).toBe("hi");
    expect(eventDetail({ from: "a", to: "b" })).toBe("a → b");
    expect(eventDetail(null)).toBeNull();
    const merged = mergeEvents([event(2, "x"), event(1, "y")] as never, [event(2, "z"), event(3, "w")] as never);
    expect(merged.map((e) => [e.seq, e.type])).toEqual([[1, "y"], [2, "z"], [3, "w"]]);
  });
});
