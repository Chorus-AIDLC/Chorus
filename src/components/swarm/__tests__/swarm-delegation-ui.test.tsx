// @vitest-environment jsdom
// add-swarm-cross-agent-delegation §9 — the owner's Agents multi-select in the request form,
// the executor column (plan card + run modal), the executor-change re-confirm notice, the
// "Merge retained branch" confirm, the redacted exit diagnostic, and the Idea panel Team section.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import ja from "../../../../messages/ja.json";
import ko from "../../../../messages/ko.json";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@/components/markdown-content", () => ({
  MarkdownContent: ({ children }: { children: string }) => <div data-testid="markdown">{children}</div>,
}));
vi.mock("@/contexts/dashboard-event-context", () => ({
  STREAM_RESET_EVENT: "stream_reset",
  useDashboardEventsOptional: () => ({ subscribe: () => () => {} }),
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
import { SwarmRunModal, diagnosticOf } from "../swarm-run-modal";
import { defaultPool, groupOf, hiddenInMode, unavailableReason } from "../agent-pool-select";
import { executorsChangedInLatestPlan } from "../executor-chip";
import { IdeaTeamSection } from "@/components/agent-team/idea-team-section";
import type { SwarmExecutorCandidate } from "@/services/swarm-executor.service";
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
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (data: unknown) => ({ body: { success: true, data } });
const forbidden = { status: 403, body: { success: false, error: { code: "forbidden", message: "no" } } };
const NOW = new Date().toISOString();
const A = "a0000000-0000-4000-8000-000000000000";
const W = "b0000000-0000-4000-8000-000000000000";
const W2 = "c0000000-0000-4000-8000-000000000000";
const LEO = "d0000000-0000-4000-8000-000000000000";
const PAM = "e0000000-0000-4000-8000-000000000000";
const OTTO = "f0000000-0000-4000-8000-000000000000";
const FAR = "f1000000-0000-4000-8000-000000000000";

function candidate(agentUuid: string, name: string, over: Partial<SwarmExecutorCandidate> = {}): SwarmExecutorCandidate {
  return {
    agentUuid, name, isMainAgent: agentUuid === A, teamRoles: [], eligible: true, readPermissions: true, online: true,
    swarmCapable: true, writableCapable: true, load: 0, inDefaultPool: false, ...over,
  };
}

function executors(mode = "readonly") {
  return {
    targetType: "task", targetUuid: "t1", mainAgentUuid: A, mode, teamState: "active",
    candidates: [
      candidate(A, "Ada"),
      candidate(W, "Wes", { teamRoles: ["worker"], load: 2 }),
      candidate(W2, "Walt", { teamRoles: ["worker"], online: false, swarmCapable: false, writableCapable: false }),
      candidate(LEO, "Leo", { teamRoles: ["development"] }),
      candidate(PAM, "Pam", { teamRoles: ["product"], swarmCapable: false, writableCapable: false }),
      candidate(OTTO, "Otto"),
      // On another host: swarm-capable, but cannot write into the main agent's repository.
      candidate(FAR, "Fay", { writableCapable: false }),
    ],
    recommendation: {
      research: { executorAgentUuid: OTTO, executorSource: "recommended", effectiveKind: "research", recommendReason: "role_minimum_load" },
      development: { executorAgentUuid: LEO, executorSource: "recommended", effectiveKind: "development", recommendReason: "role_minimum_load" },
      review: { executorAgentUuid: A, executorSource: "default", effectiveKind: "review", recommendReason: "tie_main_agent" },
    },
  };
}

function eligibility() {
  return { eligible: true, reason: null, mainAgentUuid: A, capableDaemon: true, writableAvailable: true, connection: { uuid: "c1", host: "h", cwd: "/r", clientType: "claude_code", readonlyOnly: false } };
}

const usage = () => ({
  knownInputTokens: 10, knownOutputTokens: 5, knownCacheReadTokens: 0, knownCacheCreationTokens: 0, knownTotalTokens: 15,
  budgetCountedTokens: 15, reportedTurns: 1, unreportedTurns: 0,
});

function attempt(over: Record<string, unknown> = {}) {
  return {
    uuid: "att1", workerUuid: "w1", attempt: 1, sessionId: "swarm:w1:1", daemonSessionUuid: null, connectionUuid: null,
    status: "running", receivedAt: NOW, ackAt: NOW, lastHeartbeatAt: NOW, deadlineAt: NOW, exitConfirmedAt: null, endedAt: null,
    startHead: null, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "probe", credentialIsolation: "full", cliVersion: null,
    failureReason: null, executorAgentUuid: W, createdAt: NOW, ...over,
  };
}

function worker(over: Record<string, unknown> = {}) {
  return {
    uuid: "w1", runUuid: "r1", index: 1, goal: "Audit A", input: null, expectedOutput: "Findings", writeScope: [], status: "running",
    currentAttempt: 1, dispatchWaitStartedAt: null, failureReason: null, branch: null, worktreePath: null, worktreeState: null,
    acceptedDeliveryUuid: null, executorAgentUuid: W, executorName: "Wes", kind: null, executorSource: "recommended",
    recommendReason: "role_minimum_load", executionHost: "h", executionCwd: "/r", revokedBranch: false, attempts: [attempt()], ...over,
  };
}

function runDetail(over: Record<string, unknown> = {}) {
  return {
    uuid: "r1", projectUuid: "p1", targetType: "task", targetUuid: "t1", rootIdeaUuid: "i1", mainAgentUuid: A, mainSessionId: "task:t1",
    createdByType: "user", createdByUuid: "u1", mode: "readonly", status: "running", goal: "Split the audit", requestGoal: null, budgetTier: null,
    planVersion: 1, confirmedVersion: 1, confirmedByUuid: "u1", confirmedAt: NOW, spawnDepth: 0, maxWorkers: 2, workerTimeoutSec: 1800,
    maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: 1000, workerBudgetTokens: 500, workerBudgetUsd: null,
    baseSha: null, executionHost: "h", executionCwd: "/r", candidateAgentUuids: [A, W], summary: null, cancelReason: null, lastEventSeq: 2,
    startedAt: NOW, endedAt: null, createdAt: NOW, updatedAt: NOW, workerCounts: { running: 1 },
    workers: [worker()], deliveries: [], usage: usage(), workerUsage: {}, executorUsage: {}, ...over,
  };
}

function event(seq: number, type: string, over: Partial<SwarmRunEventDTO> = {}): SwarmRunEventDTO {
  return {
    uuid: `e${seq}`, runUuid: "r1", seq, type, workerUuid: null, attempt: null, actorType: "agent", actorUuid: A, actorLabel: "Ada",
    payload: {}, wakeDeliveredAt: null, createdAt: NOW, ...over,
  };
}

function Opener({ plan, runUuid, workerUuid }: { plan?: "create" | "confirm"; runUuid?: string; workerUuid?: string }) {
  const modal = useSwarmModalOptional()!;
  return (
    <>
      {plan === "create" && <button onClick={() => modal.openSwarmPlan({ targetType: "task", targetUuid: "t1", title: "T" })}>open-plan</button>}
      {plan === "confirm" && <button onClick={() => modal.openSwarmConfirm("r1")}>open-confirm</button>}
      {runUuid && <button onClick={() => modal.openSwarmRun(runUuid, { workerUuid })}>open-run</button>}
    </>
  );
}

function renderShell(props: { plan?: "create" | "confirm"; runUuid?: string; workerUuid?: string }, messages: Record<string, unknown> = en) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} onError={() => {}}>
      <SwarmModalProvider>
        <Opener {...props} />
        <SwarmPlanDialog />
        <SwarmRunModal />
      </SwarmModalProvider>
    </NextIntlClientProvider>,
  );
}

const rowOf = (uuid: string) => screen.getAllByTestId("swarm-agent-row").find((row) => row.getAttribute("data-agent") === uuid)!;
const checkboxOf = (uuid: string) => within(rowOf(uuid)).getByTestId("swarm-agent-checkbox");
const postBody = (url: string) => {
  const call = fetchMock.mock.calls.find(([u, init]) => u === url && init?.method === "POST");
  return call ? JSON.parse(String(call[1]!.body)) : null;
};

describe("Agents multi-select (request form)", () => {
  it("groups the owner's agents, fixes the assignee, preselects only online capable workers and highlights recommendations", async () => {
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok(eligibility());
      if (url.startsWith("/api/swarm-runs/executors")) return ok(executors());
      if (url === "/api/swarm-runs") return ok(runDetail({ status: "requested" }));
    };
    renderShell({ plan: "create" });
    fireEvent.click(screen.getByText("open-plan"));
    await screen.findByTestId("swarm-agents");

    const groups = screen.getAllByTestId(/^swarm-agents-group-/).map((g) => g.getAttribute("data-testid"));
    expect(groups).toEqual([
      "swarm-agents-group-main", "swarm-agents-group-worker", "swarm-agents-group-development",
      "swarm-agents-group-product", "swarm-agents-group-other",
    ]);
    // Assignee: fixed, checked, disabled.
    expect(checkboxOf(A).getAttribute("data-state")).toBe("checked");
    expect(checkboxOf(A)).toHaveProperty("disabled", true);
    // Online capable worker preselected; offline worker listed but disabled with a reason.
    expect(checkboxOf(W).getAttribute("data-state")).toBe("checked");
    expect(checkboxOf(W2).getAttribute("data-state")).toBe("unchecked");
    expect(rowOf(W2).getAttribute("data-reason")).toBe("offline");
    expect(checkboxOf(W2)).toHaveProperty("disabled", true);
    expect(within(rowOf(W2)).getByText(en.swarm.agents.reason.offline)).toBeTruthy();
    // Development member Leo: listed, not selected, highlighted as recommended.
    expect(checkboxOf(LEO).getAttribute("data-state")).toBe("unchecked");
    expect(within(rowOf(LEO)).getByTestId("swarm-agent-recommended")).toBeTruthy();
    // Not swarm-capable: disabled.
    expect(rowOf(PAM).getAttribute("data-reason")).toBe("not_capable");
    // Rows show online, capability and load.
    expect(within(rowOf(W)).getByTestId("swarm-agent-online").getAttribute("data-online")).toBe("true");
    expect(within(rowOf(W)).getByTestId("swarm-agent-capable").textContent).toBe("Swarm-capable");
    expect(within(rowOf(W)).getByTestId("swarm-agent-load").textContent).toBe("2 active");

    // Select Leo too, then submit: the request carries the pool.
    fireEvent.click(checkboxOf(LEO));
    fireEvent.change(screen.getByLabelText(en.swarm.request.goal), { target: { value: "Audit" } });
    fireEvent.click(screen.getByTestId("swarm-start"));
    await waitFor(() => expect(postBody("/api/swarm-runs")).not.toBeNull());
    expect(postBody("/api/swarm-runs").request.candidateAgentUuids.sort()).toEqual([W, LEO].sort());
  });

  it("is not shown to a requester who does not own the main agent, and their request carries no pool", async () => {
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok(eligibility());
      if (url.startsWith("/api/swarm-runs/executors")) return forbidden;
      if (url === "/api/swarm-runs") return ok(runDetail({ status: "requested" }));
    };
    renderShell({ plan: "create" });
    fireEvent.click(screen.getByText("open-plan"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/swarm-runs/executors"))).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("swarm-agents-loading")).toBeNull());
    expect(screen.queryByTestId("swarm-agents")).toBeNull();
    fireEvent.change(screen.getByLabelText(en.swarm.request.goal), { target: { value: "Audit" } });
    fireEvent.click(screen.getByTestId("swarm-start"));
    await waitFor(() => expect(postBody("/api/swarm-runs")).not.toBeNull());
    expect(postBody("/api/swarm-runs").request.candidateAgentUuids).toBeUndefined();
  });

  it("writable plans re-read the list and hide delegates that cannot write into the main agent's repository", async () => {
    handler = (url) => {
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok(eligibility());
      if (url.startsWith("/api/swarm-runs/executors")) return ok(executors(url.includes("mode=writable") ? "writable" : "readonly"));
    };
    renderShell({ plan: "create" });
    fireEvent.click(screen.getByText("open-plan"));
    await screen.findByTestId("swarm-agents");
    expect(rowOf(FAR)).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-advanced-toggle"));
    fireEvent.click(screen.getByTestId("swarm-mode-writable"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes("mode=writable"))).toBe(true));
    await waitFor(() => expect(screen.getAllByTestId("swarm-agent-row").some((r) => r.getAttribute("data-agent") === FAR)).toBe(false));
  });

  it("pure helpers: reasons, hiding, grouping and the default pool", () => {
    const list = executors().candidates;
    expect(defaultPool(list, "readonly")).toEqual([W]);
    expect(unavailableReason(candidate(W, "x", { eligible: false }), "readonly")).toBe("ineligible");
    expect(unavailableReason(candidate(W, "x", { writableCapable: false }), "writable")).toBe("not_capable");
    expect(hiddenInMode(candidate(FAR, "x", { writableCapable: false }), "writable")).toBe(true);
    expect(hiddenInMode(candidate(A, "x", { writableCapable: false }), "writable")).toBe(false);
    expect(groupOf(candidate(W, "x", { teamRoles: ["product", "worker"] }))).toBe("worker");
    expect(groupOf(candidate(OTTO, "x"))).toBe("other");
  });
});

describe("Executor column", () => {
  it.each(["readonly", "writable"])("shows the verification warning only for read-only plans (%s)", async mode => {
    handler = url => url === "/api/swarm-runs/r1" ? ok(runDetail({ status: "pending_confirmation", mode })) : url.includes("eligibility") ? ok(eligibility()) : ok({ events: [], lastSeq: 0 });
    renderShell({ plan: "confirm" });
    fireEvent.click(screen.getByText("open-confirm"));
    const card = await screen.findByTestId("swarm-plan-summary");
    expect(Boolean(within(card).queryByText(en.swarm.execution.plan))).toBe(mode === "readonly");
  });

  it.each(["none", "restricted", "unrestricted", "unconfirmed"] as const)("labels a delivery's test claims according to its own attempt (%s)", async (capability) => {
    const run = runDetail({ workers: [worker({ attempts: [attempt({ executionCapability: capability === "unconfirmed" ? null : capability })] })],
      deliveries: [{ uuid: "d1", workerUuid: "w1", attempt: 1, accepted: true, outcome: "succeeded", summary: "all tests passed" }] });
    handler = url => url === "/api/swarm-runs/r1" ? ok(run) : ok({ events: [], lastSeq: 0 });
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    const body = await screen.findByTestId("swarm-worker-output-body");
    expect(within(body).getByTestId("markdown").textContent).toBe("all tests passed");
    if (capability === "unrestricted") expect(within(body).queryByTestId("swarm-delivery-note")).toBeNull();
    else expect(within(body).getByTestId("swarm-delivery-note").textContent).toBe(en.swarm.execution.note[capability]);
    if (capability === "restricted") expect(body.textContent).not.toMatch(/not executed|not run/i);
    expect(body.querySelector('[data-slot="badge"]')).toBeNull();
    fireEvent.click(screen.getByTestId("swarm-worker-details-toggle"));
    expect(within(screen.getByTestId("swarm-worker-details")).getByText(en.swarm.execution.level[capability])).toBeTruthy();
  });

  it("renders candidate, executor and cancellation reasons in the run history", async () => {
    const history = [event(1, "candidate_revoked", { payload: { executorAgentName: "Bo" } }),
      event(2, "executor_revoked", { payload: { executorAgentName: "Bo", workerIndexes: [1, 3] } })];
    handler = url => url === "/api/swarm-runs/r1" ? ok(runDetail({ status: "cancelled", cancelReason: "main_agent_revoked" })) : ok({ events: history, lastSeq: 2 });
    renderShell({ runUuid: "r1" });
    fireEvent.click(screen.getByText("open-run"));
    expect((await screen.findByTestId("swarm-result")).textContent).toContain(en.swarm.codes.reason.main_agent_revoked);
    fireEvent.click(screen.getByTestId("swarm-activity-toggle"));
    expect(await screen.findByText("Bo was removed from the candidate pool.")).toBeTruthy();
    expect(await screen.findByText("Bo lost access for workers 1, 3.")).toBeTruthy();
  });

  it("the plan card shows each worker's executor with role tag, source chip and enforcement, and a re-confirm notice after an executor change", async () => {
    const pending = runDetail({
      status: "pending_confirmation", planVersion: 2, confirmedVersion: null,
      workers: [worker({ status: "pending", attempts: [], executorSource: "recommended", kind: "development", executorTeamRoles: ["development", "worker"] })],
    });
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(pending);
      if (url.startsWith("/api/swarm-runs/eligibility")) return ok(eligibility());
      if (url.startsWith("/api/swarm-runs/r1/events")) {
        return ok({
          events: [
            event(1, "plan_created", { payload: { workers: [{ index: 1, executorAgentUuid: A }] } }),
            event(2, "plan_updated", { payload: { escalated: true, workers: [{ index: 1, executorAgentUuid: W }] } }),
          ],
          lastSeq: 2,
        });
      }
    };
    renderShell({ plan: "confirm" });
    fireEvent.click(screen.getByText("open-confirm"));
    const cell = await screen.findByTestId("swarm-executor");
    expect(within(cell).getByTestId("swarm-executor-name").textContent).toBe("Wes");
    // Role tags are the executor's Team roles; the worker kind is a separate tag.
    expect(within(cell).getAllByTestId("swarm-executor-role").map((r) => r.textContent)).toEqual(["Development", "Swarm executor"]);
    expect(within(cell).getByTestId("swarm-executor-kind").textContent).toBe("Kind: Development");
    expect(within(cell).getByTestId("swarm-executor-source").textContent).toBe("Recommended");
    expect(within(cell).getByTestId("swarm-executor-enforcement").textContent).toBe(en.swarm.executor.enforcementPending);
    expect(await screen.findByTestId("swarm-executor-reconfirm")).toBeTruthy();
  });

  it("the run modal's worker shows executor, role, source and the attempt's enforcement level", async () => {
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ workers: [worker({ executorSource: "plan", kind: "review", executorTeamRoles: ["worker"] })] }));
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    const detail = await screen.findByTestId("swarm-worker-detail");
    const cell = within(detail).getByTestId("swarm-executor");
    expect(within(cell).getByTestId("swarm-executor-source").textContent).toBe("Set in plan");
    expect(within(cell).getAllByTestId("swarm-executor-role").map((r) => r.getAttribute("data-role"))).toEqual(["worker"]);
    expect(within(cell).getByTestId("swarm-executor-kind").textContent).toBe("Kind: Review");
    expect(within(cell).getByTestId("swarm-executor-enforcement").textContent).toBe("Read-only: harness sandbox · Budget: usage probe");
    // The worker list rows carry the compact executor too.
    const nav = screen.getByTestId("swarm-run-list");
    expect(within(nav).getByTestId("swarm-executor-name").textContent).toBe("Wes");
  });

  it("an executor with no Team role (or a non-owner viewer, null) shows no role tag but still its kind", async () => {
    for (const executorTeamRoles of [[], null]) {
      handler = (url) => {
        if (url === "/api/swarm-runs/r1") return ok(runDetail({ workers: [worker({ executorSource: "plan", kind: "research", executorTeamRoles })] }));
        if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      };
      renderShell({ runUuid: "r1", workerUuid: "w1" });
      fireEvent.click(screen.getByText("open-run"));
      const detail = await screen.findByTestId("swarm-worker-detail");
      const cell = within(detail).getByTestId("swarm-executor");
      expect(within(cell).queryByTestId("swarm-executor-role")).toBeNull();
      expect(within(cell).getByTestId("swarm-executor-kind").textContent).toBe("Kind: Research");
      cleanup();
    }
  });

  it("executorsChangedInLatestPlan (compat shim) returns the server's escalation since the latest confirmation", () => {
    const created = event(1, "plan_created", { payload: { workers: [{ executorAgentUuid: A }, { executorAgentUuid: W }] } });
    expect(executorsChangedInLatestPlan([created])).toBeNull();
    expect(executorsChangedInLatestPlan([created, event(2, "plan_updated", { payload: { escalated: false, workers: [] } })])).toBeNull();
    expect(executorsChangedInLatestPlan([created, event(2, "plan_updated", {
      payload: { escalated: true, executorChanges: [{ workerKey: "k2", workerIndex: 2, goal: "g", from: W, to: LEO }], workers: [] },
    })])?.changes).toEqual([expect.objectContaining({ workerKey: "k2", from: W, to: LEO })]);
  });
});

describe("Revoked branch + diagnostics", () => {
  const revokedRun = () => runDetail({
    status: "aggregating", mode: "writable", baseSha: "abc1234",
    workers: [worker({
      status: "failed", failureReason: "executor_revoked", revokedBranch: true, branch: "swarm/r1/w1", worktreeState: "retained",
      attempts: [attempt({ status: "failed", failureReason: "executor_revoked", readonlyEnforcement: null })],
    })],
  });
  const diagEvents = [event(5, "attempt_exited", {
    workerUuid: "w1", attempt: 1,
    payload: { reason: "executor_revoked", diagnostic: { exitCode: 137, signal: "SIGKILL", reason: "executor_revoked", summary: "fatal: token [redacted]" } },
  })];

  const SHA = "f".repeat(40);
  const branchState = (over: Record<string, unknown> = {}) => ({
    workerUuid: "w1", verifiedSha: SHA, source: "daemon_head", hasCommits: true, authorized: false, ...over,
  });
  const accessGets = () => fetchMock.mock.calls.filter(([u, init]) => u === "/api/swarm-runs/r1/revoked-merge" && init?.method !== "POST").length;

  it("offers a revoked-merge retry without incorrectly claiming owner-only access", async () => {
    let available = false;
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(runDetail({ workers: [worker({ revokedBranch: true })] }));
      if (url.includes("/events")) return ok({ events: [], lastSeq: 0 });
      if (url.includes("/revoked-merge")) return available ? ok({ canConfirm: true, branches: [branchState()] }) : undefined;
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    const callout = await screen.findByTestId("swarm-revoked-branch");
    const retry = await within(callout).findByRole("button", { name: en.swarm.ux.retry });
    expect(screen.queryByTestId("swarm-revoked-owner-only")).toBeNull();
    available = true;
    fireEvent.click(retry);
    expect(await screen.findByTestId("swarm-revoked-merge")).toBeTruthy();
  });

  it("the owner chooses 'Allow merge' for the verified SHA; the callout says the main agent merges at finalize; the diagnostic is shown", async () => {
    handler = (url, init) => {
      if (url === "/api/swarm-runs/r1") return ok(revokedRun());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: diagEvents, lastSeq: 5 });
      if (url === "/api/swarm-runs/r1/revoked-merge" && init?.method === "POST") {
        return ok({ runUuid: "r1", workerUuid: "w1", confirmed: true, sha: SHA, created: true });
      }
      if (url === "/api/swarm-runs/r1/revoked-merge") return ok({ canConfirm: true, confirmedWorkerUuids: [], branches: [branchState()] });
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    const callout = await screen.findByTestId("swarm-revoked-branch");
    expect(callout.textContent).toContain("swarm/r1/w1");
    // Revoked mid-work: the copy never claims the work completed.
    expect(callout.textContent).toMatch(/lost access while it was working on Worker 1/);
    expect(callout.textContent).not.toMatch(/completed/i);
    expect(within(callout).getByTestId("swarm-revoked-finalize-note").textContent).toMatch(/allows the main agent to merge this exact commit/);
    // Diagnostic: exit code, signal, reason, redacted summary.
    const diag = (await screen.findAllByTestId("swarm-diagnostic"))[0];
    expect(diag.textContent).toContain("exit code 137");
    expect(diag.textContent).toContain("signal SIGKILL");
    expect(within(diag).getByTestId("swarm-diagnostic-summary").textContent).toBe("fatal: token [redacted]");

    const button = await within(callout).findByTestId("swarm-revoked-merge");
    expect(button.textContent).toBe("Allow merge");
    expect(within(callout).getByTestId("swarm-revoked-sha").textContent).toContain(SHA.slice(0, 12));
    fireEvent.click(button);
    await act(async () => {
      fireEvent.click(await screen.findByTestId("swarm-revoked-merge-confirm"));
    });
    await waitFor(() => expect(postBody("/api/swarm-runs/r1/revoked-merge")).toEqual({ workerUuid: "w1", sha: SHA }));
    expect(await screen.findByTestId("swarm-revoked-confirmed")).toBeTruthy();
  });

  it("access is fetched once per run, not once per worker callout", async () => {
    const revoked = { status: "failed", failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" };
    const run = runDetail({ status: "aggregating", mode: "writable", baseSha: "abc1234", workers: [
      worker({ ...revoked, branch: "swarm/r1/w1" }), worker({ ...revoked, uuid: "w2", index: 2, branch: "swarm/r1/w2" }),
    ] });
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(run);
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url === "/api/swarm-runs/r1/revoked-merge") {
        return ok({ canConfirm: true, confirmedWorkerUuids: [], branches: [branchState(), branchState({ workerUuid: "w2" })] });
      }
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    await screen.findByTestId("swarm-revoked-merge");
    expect(accessGets()).toBe(1);
  });

  it("a branch pending verification offers no merge action", async () => {
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(revokedRun());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url === "/api/swarm-runs/r1/revoked-merge") {
        return ok({ canConfirm: true, confirmedWorkerUuids: [], branches: [branchState({ verifiedSha: null, source: null })] });
      }
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    const sha = await screen.findByTestId("swarm-revoked-sha");
    await waitFor(() => expect(accessGets()).toBe(1));
    expect(sha.textContent).toMatch(/Waiting for the executor's daemon/);
    expect(screen.queryByTestId("swarm-revoked-merge")).toBeNull();
  });

  it("a non-owner sees the kept branch but no merge action", async () => {
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(revokedRun());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [], lastSeq: 0 });
      if (url === "/api/swarm-runs/r1/revoked-merge") return ok({ canConfirm: false, confirmedWorkerUuids: [], branches: [branchState()] });
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    await screen.findByTestId("swarm-revoked-owner-only");
    expect(screen.queryByTestId("swarm-revoked-merge")).toBeNull();
  });

  it("a branch authorised at its current SHA reads as allowed", async () => {
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ok(revokedRun());
      if (url.startsWith("/api/swarm-runs/r1/events")) return ok({ events: [event(6, "revoked_merge_authorized", { workerUuid: "w1" })], lastSeq: 6 });
      if (url === "/api/swarm-runs/r1/revoked-merge") {
        return ok({ canConfirm: true, confirmedWorkerUuids: ["w1"], branches: [branchState({ authorized: true })] });
      }
    };
    renderShell({ runUuid: "r1", workerUuid: "w1" });
    fireEvent.click(screen.getByText("open-run"));
    expect(await screen.findByTestId("swarm-revoked-confirmed")).toBeTruthy();
  });

  it("diagnosticOf ignores payloads without a diagnostic", () => {
    expect(diagnosticOf({})).toBeNull();
    expect(diagnosticOf({ diagnostic: { exitCode: null, signal: null, reason: "", summary: null } })).toBeNull();
    expect(diagnosticOf({ diagnostic: { exitCode: 1, signal: null, reason: "crash", summary: "x" } })).toEqual({ exitCode: 1, signal: null, reason: "crash", summary: "x" });
  });
});

describe("Idea panel Team section", () => {
  const member = (agentUuid: string, agentName: string, online: boolean) => ({
    agentUuid, agentName, eligible: true, missingPermissions: [], hasProjectAccess: true, online, activeCount: 0,
  });
  const context = (over: Record<string, unknown> = {}) => ({
    ideaUuid: "i1", managed: true, state: "active", reason: null, orchestrator: { agentUuid: A, agentName: "Ada" }, yolo: false,
    routing: {
      ownerUuid: "u1", productAgentUuid: PAM,
      roles: {
        product: [member(PAM, "Pam", true)], development: [member(LEO, "Leo", true), member(W2, "Walt", false)],
        review: [], lead: [member(A, "Ada", true)], worker: [member(W, "Wes", false)],
      },
    },
    ...over,
  });
  const renderSection = () => render(
    <NextIntlClientProvider locale="en" messages={en} onError={() => {}}>
      <IdeaTeamSection ideaUuid="i1" />
    </NextIntlClientProvider>,
  );

  it("shows orchestrator, product delegate, state and online count per role to the owner", async () => {
    handler = (url) => (url === "/api/ideas/i1/team-context" ? ok(context()) : undefined);
    renderSection();
    const section = await screen.findByTestId("idea-team-section");
    expect(within(section).getByTestId("idea-team-state").textContent).toBe("Active");
    expect(within(section).getByTestId("idea-team-orchestrator").textContent).toContain("Ada");
    expect(within(section).getByTestId("idea-team-product").textContent).toContain("Pam");
    const roles = within(section).getAllByTestId("idea-team-role");
    expect(roles.map((r) => r.getAttribute("data-role"))).toEqual(["product", "development", "review", "lead", "worker"]);
    expect(roles[1].textContent).toContain("1/2 online");
    expect(roles[4].textContent).toContain("Swarm executor");
  });

  it("a paused Team shows the paused state with its reason", async () => {
    handler = (url) => (url === "/api/ideas/i1/team-context" ? ok(context({ state: "paused", reason: "orchestrator_ineligible" })) : undefined);
    renderSection();
    expect((await screen.findByTestId("idea-team-state")).textContent).toBe("Paused");
    expect(screen.getByTestId("idea-team-reason").textContent).toContain(en.ideaTeamSection.reason.orchestrator_ineligible);
  });

  it("an unmanaged Idea shows the viewer's own Team with an Unmanaged state and no orchestrator / product delegate", async () => {
    const { routing } = context() as { routing: { roles: unknown } };
    handler = (url) => (url === "/api/ideas/i1/team-context"
      ? ok(context({ managed: false, state: "unmanaged", orchestrator: null, routing: null, viewerTeam: { ownerUuid: "u1", roles: routing.roles } }))
      : undefined);
    renderSection();
    const section = await screen.findByTestId("idea-team-section");
    const state = within(section).getByTestId("idea-team-state");
    expect(state.textContent).toBe("Unmanaged");
    expect(state.getAttribute("data-state")).toBe("unmanaged");
    expect(within(section).getByTestId("idea-team-unmanaged-hint").textContent).toBe(en.ideaTeamSection.unmanagedHint);
    expect(within(section).queryByTestId("idea-team-orchestrator")).toBeNull();
    expect(within(section).queryByTestId("idea-team-product")).toBeNull();
    const roles = within(section).getAllByTestId("idea-team-role");
    expect(roles).toHaveLength(5);
    expect(roles[1].textContent).toContain("1/2 online");
    expect(roles[4].textContent).toContain("0/1 online");
  });

  it("an unmanaged Idea is hidden when the viewer has no Team on the project (or is not its owner)", async () => {
    handler = (url) => (url === "/api/ideas/i1/team-context"
      ? ok(context({ managed: false, state: "unmanaged", orchestrator: null, routing: null, viewerTeam: null }))
      : undefined);
    renderSection();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId("idea-team-section")).toBeNull();
  });

  it("a managed Idea ignores viewerTeam: hidden for a non-owner without routing", async () => {
    const { routing } = context() as { routing: { roles: unknown } };
    handler = (url) => (url === "/api/ideas/i1/team-context"
      ? ok(context({ routing: null, viewerTeam: { ownerUuid: "u2", roles: routing.roles } }))
      : undefined);
    renderSection();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId("idea-team-section")).toBeNull();
  });

  it("is hidden without a private roster (viewer has no Team on the project)", async () => {
    handler = (url) => (url === "/api/ideas/i1/team-context" ? ok(context({ routing: null })) : undefined);
    renderSection();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId("idea-team-section")).toBeNull();
  });
});

describe("i18n parity", () => {
  const keys = (o: unknown, prefix = ""): string[] => (o && typeof o === "object"
    ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k))
    : [prefix]);
  const pick = (m: Record<string, unknown>) => {
    const swarm = m.swarm as Record<string, unknown>;
    return [
      ...keys({ executor: swarm.executor, agents: swarm.agents, diagnostic: swarm.diagnostic, revoked: swarm.revoked }),
      ...keys(m.ideaTeamSection, "ideaTeamSection"),
    ].sort();
  };
  it("every new key exists in en, zh, ja and ko", () => {
    const base = pick(en as Record<string, unknown>);
    for (const locale of [zh, ja, ko]) expect(pick(locale as Record<string, unknown>)).toEqual(base);
  });
});

describe("Plan recovery", () => {
  const failed = (code: string, message: string = code, details?: unknown) => ({ status: 422, body: { success: false, error: { code, message, details } } });

  it("recovers an eligibility error inside the dialog and explains the empty goal in the footer", async () => {
    let checks = 0;
    handler = (url) => {
      if (url.includes("/eligibility")) return ++checks === 1 ? failed("network") : ok(eligibility());
      if (url.includes("/executors")) return failed("forbidden");
    };
    renderShell({ plan: "create" });
    fireEvent.click(screen.getByText("open-plan"));
    const retry = await screen.findByRole("button", { name: en.swarm.ux.retry });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId("swarm-plan-problem").textContent).toBe(en.swarm.plan.problem.goal));
    expect(screen.queryByTestId("swarm-agents")).toBeNull();
    expect(checks).toBe(2);
  });

  it("distinguishes a failed pool, a cap rejection, and an empty pool", async () => {
    let checks = 0;
    handler = (url) => {
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url.includes("/executors")) {
        checks++;
        if (checks === 1) return failed("network");
        if (checks === 2) return failed("invalid_plan", "Pool limit exceeded", { max: 50, size: 51 });
        return ok({ ...executors(), candidates: [candidate(A, "Ada")] });
      }
    };
    renderShell({ plan: "create" });
    fireEvent.click(screen.getByText("open-plan"));
    expect(await screen.findByText(en.swarm.ux.poolError)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.swarm.ux.retry }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("limit is 50"));
    expect(screen.queryByText(en.swarm.ux.emptyPool)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: en.swarm.ux.retry }));
    expect(await screen.findByText(en.swarm.ux.emptyPool)).toBeTruthy();
    expect(screen.getByRole("link", { name: en.swarm.ux.teamSettings }).getAttribute("href")).toBe("/settings/teams");
  });

  it("times out to the server default and still surfaces a server pool-cap rejection", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      handler = (url) => {
        if (url.includes("/eligibility")) return ok(eligibility());
        if (url === "/api/swarm-runs") return failed("invalid_plan", "At most 50 candidate agents");
      };
      const realFetch = fetch;
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url.includes("/executors") ? new Promise(() => {}) : realFetch(url, init));
      renderShell({ plan: "create" });
      fireEvent.click(screen.getByText("open-plan"));
      const goal = await screen.findByLabelText(en.swarm.request.goal);
      fireEvent.change(goal, { target: { value: "Audit" } });
      expect((screen.getByTestId("swarm-start") as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      fireEvent.click(screen.getByTestId("swarm-start"));
      expect((await screen.findByTestId("swarm-plan-error")).textContent).toContain("limit is 50");
      expect(postBody("/api/swarm-runs").request.candidateAgentUuids).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("retries a failed confirm view and gates cancellation with a confirmation", async () => {
    let loads = 0;
    handler = (url) => {
      if (url === "/api/swarm-runs/r1") return ++loads === 1 ? failed("network") : ok(runDetail({ status: "pending_confirmation" }));
      if (url.includes("/eligibility")) return ok(eligibility());
      if (url.includes("/events")) return ok({ events: [], lastSeq: 0 });
    };
    renderShell({ plan: "confirm" });
    fireEvent.click(screen.getByText("open-confirm"));
    fireEvent.click(await screen.findByRole("button", { name: en.swarm.ux.retry }));
    fireEvent.click(await screen.findByTestId("swarm-plan-cancel"));
    const confirmation = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmation).getByRole("button", { name: en.swarm.plan.close }));
    expect(screen.getByTestId("swarm-plan-cancel")).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  });
});
