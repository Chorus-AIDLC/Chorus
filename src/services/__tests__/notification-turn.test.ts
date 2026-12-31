import { describe, it, expect, vi, beforeEach } from "vitest";
import { createWakeContext } from "@/services/daemon-wake-context";

// ===== Mocks =====
// The bridge composes three services + the logger. Mock them all so this is a true
// unit test of the mapping / resolution / failure-isolation logic, with no DB.

const mockListConnectionsForAgent = vi.hoisted(() => vi.fn());
const mockCanReceive = vi.hoisted(() => vi.fn());
vi.mock("@/services/project-access.service", () => ({ canActorAccessProject: mockCanReceive }));
vi.mock("@/services/daemon-connection.service", () => ({
  listConnectionsForAgent: mockListConnectionsForAgent,
}));

const mockResolveOrCreateSession = vi.hoisted(() => vi.fn());
const mockCreatePendingTurn = vi.hoisted(() => vi.fn());
const mockResolveDirectIdeaUuid = vi.hoisted(() => vi.fn());
// fix #444 — idempotent human_instruction: the bridge now checks for a reusable pending
// instruction turn before creating one. Default null ⇒ no reuse ⇒ createPendingTurn runs
// (byte-identical to pre-change behavior for these tests); a specific test may override.
const mockFindReusablePendingInstructionTurn = vi.hoisted(() => vi.fn());
vi.mock("@/services/daemon-session.service", () => ({
  resolveOrCreateSession: mockResolveOrCreateSession,
  createPendingTurn: mockCreatePendingTurn,
  resolveDirectIdeaUuid: mockResolveDirectIdeaUuid,
  findReusablePendingInstructionTurn: mockFindReusablePendingInstructionTurn,
}));

// The assignment pin is now INSTANCE-based (T11): the bridge reads the wake's Task row
// (`assigneeType`/`assigneeUuid`) and, for the same-agent inheritance, the root Idea's row
// — then resolves an `agent_instance` assignee to its `(host, cwd)` place via
// prisma.agentInstance.findFirst. The directed-delivery change ALSO reads
// prisma.daemonSession.findFirst to (a) resolve an elaboration_verified wake's existing
// idea-session origin and (b) detect a cross-cwd directed mention (existing session origin
// != resolved target). Mock all four so these stay pure unit tests with no DB. Defaults:
// no Task pin (plain `agent` assignee → no instance pin); no root-idea pin (idea row also a
// plain agent); no instance row; no existing daemon session.
const mockTaskFindFirst = vi.hoisted(() => vi.fn());
const mockIdeaFindFirst = vi.hoisted(() => vi.fn());
const mockAgentInstanceFindFirst = vi.hoisted(() => vi.fn());
const mockDaemonSessionFindFirst = vi.hoisted(() => vi.fn());
// fix-daemon-conversation-split-cwd-agent: a cross-cwd directed idea wake RE-POINTS the
// idea's canonical session (prisma.daemonSession.update) instead of forking a per-instance
// `${idea}::${conn}` thread. Mock update so we can assert the re-point without a DB.
const mockDaemonSessionUpdate = vi.hoisted(() => vi.fn());
const mockPreferenceFindFirst = vi.hoisted(() => vi.fn());
// idea 5b8ee573: the autonomous-wake project-owner cwd fallback reads the agent's owner
// (prisma.agent.findFirst) then that owner's ProjectAgentCwdPreference. Mock agent too.
const mockAgentFindFirst = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  prisma: {
    agent: { findFirst: mockAgentFindFirst },
    task: { findFirst: mockTaskFindFirst },
    idea: { findFirst: mockIdeaFindFirst },
    agentInstance: { findFirst: mockAgentInstanceFindFirst },
    daemonSession: { findFirst: mockDaemonSessionFindFirst, update: mockDaemonSessionUpdate },
    projectAgentCwdPreference: { findFirst: mockPreferenceFindFirst },
  },
}));

// The instance-inheritance step resolves the wake's ROOT idea via the shared lineage
// resolver. Mock it so we control which idea the wake inherits a pin from (or none).
// Default: the entity's lineage roots at `ideaUuid` (the same idea the session anchors on).
const mockResolveRootIdea = vi.hoisted(() => vi.fn());
vi.mock("@/services/lineage.service", () => ({
  resolveRootIdea: mockResolveRootIdea,
}));

// The directed `deliver_turn` ping reuses `deliverTurnPing` from the daemon-instruction
// service (the human_instruction keystone). Mock that module so we can assert the ping is
// emitted to ONLY the resolved target for a directed wake — and NOT for un-pinned / offline
// wakes — without an event bus.
const mockDeliverTurnPing = vi.hoisted(() => vi.fn());
vi.mock("@/services/daemon-instruction.service", () => ({
  deliverTurnPing: mockDeliverTurnPing,
}));

// Capture logger.error so we can assert the VISIBLE-failure (no silent swallow) rule.
// The child logger object is built at hoist time so the module-level
// `logger.child(...)` call (evaluated at import) returns a stable spy-bearing object.
const mockChildLogger = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));
const mockLoggerError = mockChildLogger.error;
const mockLogger = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("@/lib/logger", () => ({
  default: { ...mockLogger, child: () => mockChildLogger },
}));

import {
  maybeCreateTurnForWakeNotification,
  createTurnAndResolveTarget,
  triggerForAction,
  NOTIFICATION_ACTION_TO_TURN_TRIGGER,
  type WakeNotificationContext,
} from "@/services/notification-turn";

describe("wake access rechecks", () => {
  it("does not create a wake after inherited access is revoked", async () => {
    mockCanReceive.mockResolvedValue(false);
    expect(await createTurnAndResolveTarget(ctx({ projectUuid: "private-project" }))).toMatchObject({
      turn: null, suppressWake: true,
    });
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
  });

  it("rechecks a revoke that lands while connections and pins are being resolved", async () => {
    mockCanReceive.mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await createTurnAndResolveTarget(ctx({ projectUuid: "private-project" }))).toMatchObject({
      turn: null, suppressWake: true,
    });
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
  });
});

// ===== Helpers =====
const companyUuid = "company-0000-0000-0000-000000000001";
const agentUuid = "agent-0000-0000-0000-000000000001";
const connectionUuid = "conn-0000-0000-0000-000000000001";
const ideaUuid = "idea-0000-0000-0000-000000000001";
const taskUuid = "task-0000-0000-0000-000000000001";
const sessionUuid = "session-0000-0000-0000-000000000001";
const instanceUuid = "instance-0000-0000-0000-000000000001";

/**
 * Pin the wake's TASK row to an `agent_instance` at `(host, cwd)`. Sets the Task's
 * `assigneeType`/`assigneeUuid` to point at an instance, and stubs the AgentInstance
 * lookup to resolve that instance to its place (owned by `agentUuid` by default — the
 * task-override resolution does NOT apply the same-agent guard, but supplying the owner
 * keeps fixtures realistic).
 */
function pinTaskToInstance(
  host: string,
  cwd: string | null,
  opts: { instanceAgentUuid?: string; uuid?: string } = {},
) {
  const uuid = opts.uuid ?? instanceUuid;
  mockTaskFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: uuid });
  mockAgentInstanceFindFirst.mockResolvedValue({
    host,
    cwd,
    agentUuid: opts.instanceAgentUuid ?? agentUuid,
  });
}

/**
 * Pin the wake's ROOT IDEA to an `agent_instance` at `(host, cwd)` — the inheritance
 * source. `instanceAgentUuid` controls the same-agent guard: equal to the wake's target
 * agent → inherits; different → does NOT inherit (resolves its own agent). The Task stays
 * a plain `agent` (no override) so the root-idea step is reached.
 */
function pinIdeaToInstance(
  host: string,
  cwd: string | null,
  opts: { instanceAgentUuid?: string; uuid?: string } = {},
) {
  const uuid = opts.uuid ?? instanceUuid;
  mockIdeaFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: uuid });
  mockAgentInstanceFindFirst.mockResolvedValue({
    host,
    cwd,
    agentUuid: opts.instanceAgentUuid ?? agentUuid,
  });
}

function onlineConn(overrides: Record<string, unknown> = {}) {
  return {
    uuid: connectionUuid,
    agentUuid,
    agentName: "Daemon Agent",
    clientType: "claude_code",
    clientVersion: null,
    host: "host-1",
    cwd: "/home/u/dev/chorus",
    startedAt: null,
    status: "online",
    effectiveStatus: "online" as const,
    connectedAt: "2026-06-19T00:00:00.000Z",
    lastSeenAt: "2026-06-19T00:00:00.000Z",
    disconnectedAt: null,
    ...overrides,
  };
}

function offlineConn(overrides: Record<string, unknown> = {}) {
  return onlineConn({ status: "offline", effectiveStatus: "offline", ...overrides });
}

function sessionView(overrides: Record<string, unknown> = {}) {
  return {
    uuid: sessionUuid,
    agentUuid,
    sessionId: ideaUuid,
    directIdeaUuid: ideaUuid,
    originConnectionUuid: connectionUuid,
    status: "active",
    title: null,
    lastTurnAt: "2026-06-19T00:00:00.000Z",
    createdAt: "2026-06-19T00:00:00.000Z",
    updatedAt: "2026-06-19T00:00:00.000Z",
    ...overrides,
  };
}

function turnView(overrides: Record<string, unknown> = {}) {
  return {
    uuid: "turn-0000-0000-0000-000000000001",
    sessionUuid,
    seq: 1,
    trigger: "task_assigned",
    promptText: null,
    status: "pending",
    executionUuid: null,
    startedAt: null,
    endedAt: null,
    createdAt: "2026-06-19T00:00:00.000Z",
    ...overrides,
  };
}

function ctx(overrides: Partial<WakeNotificationContext> = {}): WakeNotificationContext {
  return {
    companyUuid,
    recipientType: "agent",
    recipientUuid: agentUuid,
    entityType: "task",
    entityUuid: taskUuid,
    action: "task_assigned",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCanReceive.mockResolvedValue(true);
  // Default happy path: one online connection, lineage resolves to an idea, session
  // resolves, turn created.
  mockListConnectionsForAgent.mockResolvedValue([onlineConn()]);
  mockResolveDirectIdeaUuid.mockResolvedValue(ideaUuid);
  mockResolveOrCreateSession.mockResolvedValue(sessionView());
  mockCreatePendingTurn.mockImplementation(async (p: { trigger: string; promptText?: string | null }) =>
    turnView({ trigger: p.trigger, promptText: p.promptText ?? null }),
  );
  // Default: no reusable pending instruction turn (fix #444 idempotency) → createPendingTurn
  // runs as before. A dedicated idempotency test overrides this to return an existing turn.
  mockFindReusablePendingInstructionTurn.mockResolvedValue(null);
  // Default: the assigned Task is a plain `agent` (un-pinned) — the unchanged online-first
  // path, no instance pin. Pin-honoring tests override per-case.
  mockTaskFindFirst.mockResolvedValue({ assigneeType: "agent", assigneeUuid: agentUuid });
  // Default: the wake's root idea is also a plain `agent` (no instance to inherit).
  mockIdeaFindFirst.mockResolvedValue({ assigneeType: "agent", assigneeUuid: agentUuid });
  // Default: no AgentInstance row resolves (no test pins to one unless it overrides).
  mockAgentInstanceFindFirst.mockResolvedValue(null);
  // Default: the entity's lineage roots at `ideaUuid` (the canonical idea anchor).
  mockResolveRootIdea.mockResolvedValue({ rootIdeaUuid: ideaUuid });
  // Default: no existing idea-anchored daemon session — so a directed wake creates the
  // canonical session fresh and an elaboration_verified wake has no origin to upgrade to
  // (online-first fallback). Cross-cwd / origin tests override per-case.
  mockDaemonSessionFindFirst.mockResolvedValue(null);
  // Default: the canonical-session re-point update resolves (no-op body) unless a case
  // asserts on its args.
  mockDaemonSessionUpdate.mockResolvedValue({});
  mockPreferenceFindFirst.mockResolvedValue(null);
  // Default: the wake's agent has an owner, but that owner has NO project cwd preference
  // (mockPreferenceFindFirst → null) — so the project-owner cwd fallback is a no-op and every
  // existing test keeps its unchanged online-first behavior. Tests that also leave projectUuid
  // unset on the ctx skip the fallback entirely (its `ctx.projectUuid` gate is false).
  mockAgentFindFirst.mockResolvedValue({ ownerUuid: "owner-0000-0000-0000-000000000001" });
});

describe("project-Agent fixed cwd resolution", () => {
  it.each([
    {
      label: "replacement",
      preference: { host: "replacement-host", cwd: "/work/replacement" },
    },
    { label: "clear", preference: null },
  ])(
    "keeps an active root session on its captured target after preference $label",
    async ({ preference }) => {
      const rootConnection = "root-connection";
      mockPreferenceFindFirst.mockResolvedValue(preference);
      mockListConnectionsForAgent.mockResolvedValue([
        onlineConn({ uuid: rootConnection, host: "root-host", cwd: "/work/root" }),
        onlineConn({
          uuid: "replacement-connection",
          host: "replacement-host",
          cwd: "/work/replacement",
        }),
      ]);
      mockDaemonSessionFindFirst.mockResolvedValue({
        uuid: sessionUuid,
        originConnectionUuid: rootConnection,
      });

      const result = await createTurnAndResolveTarget(
        ctx({
          resolvedCwdSource: "registered_instance",
          resolvedCwdHost: "root-host",
          resolvedRuntimeCwd: "/work/root",
        }),
      );

      expect(result.targetConnectionUuid).toBe(rootConnection);
      expect(result.runtimeCwd).toBe("/work/root");
      expect(mockDaemonSessionUpdate).not.toHaveBeenCalled();
      expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: `task:${taskUuid}`,
          originConnectionUuid: rootConnection,
          runtimeCwd: "/work/root",
        }),
      );
      expect(mockPreferenceFindFirst).not.toHaveBeenCalled();
    },
  );

  it("routes a temporary runtime cwd through its selected host without persisting an instance", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "temporary-anchor", host: "host-a", cwd: "/startup" }),
      onlineConn({ uuid: "other-anchor", host: "host-b", cwd: "/other" }),
    ]);

    const result = await createTurnAndResolveTarget(
      ctx({
        actorType: "user",
        actorUuid: "user-1",
        temporaryHost: "host-a",
        temporaryRuntimeCwd: "/work/temporary",
      }),
    );

    expect(result.targetConnectionUuid).toBe("temporary-anchor");
    expect(result.runtimeCwd).toBe("/work/temporary");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        originConnectionUuid: "temporary-anchor",
        runtimeCwd: "/work/temporary",
      }),
    );
  });

  it("uses the fixed host/runtime cwd ahead of an inline mention pin", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "fixed-anchor", host: "fixed-host", cwd: "/startup" }),
      onlineConn({ uuid: "inline-target", host: "inline-host", cwd: "/inline" }),
    ]);

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        projectUuid: "project-1",
        actorType: "user",
        actorUuid: "user-1",
        resolvedCwdSource: "project_fixed",
        resolvedCwdHost: "fixed-host",
        resolvedRuntimeCwd: "/work/fixed",
        pinnedHost: "inline-host",
        pinnedCwd: "/inline",
      }),
    );

    expect(result.targetConnectionUuid).toBe("fixed-anchor");
    expect(result.runtimeCwd).toBe("/work/fixed");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        originConnectionUuid: "fixed-anchor",
        runtimeCwd: "/work/fixed",
      }),
    );
  });

  it("blocks on an offline fixed host without rerouting to another online host", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "other-host", host: "online-elsewhere", cwd: "/repo" }),
    ]);

    const result = await createTurnAndResolveTarget(
      ctx({
        projectUuid: "project-1",
        actorType: "user",
        actorUuid: "user-1",
        resolvedCwdSource: "project_fixed",
        resolvedCwdHost: "offline-fixed-host",
        resolvedRuntimeCwd: "/work/fixed",
      }),
    );

    expect(result).toEqual({
      turn: null,
      targetConnectionUuid: null,
      runtimeCwd: "/work/fixed",
      suppressWake: true,
    });
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
  });
});

// ===== Action → trigger mapping =====
describe("triggerForAction / NOTIFICATION_ACTION_TO_TURN_TRIGGER", () => {
  it("maps @mention to the mentioned trigger", () => {
    expect(triggerForAction("mentioned")).toBe("mentioned");
  });

  it("maps elaboration request and answer to the elaboration trigger", () => {
    expect(triggerForAction("elaboration_requested")).toBe("elaboration");
    expect(triggerForAction("elaboration_answered")).toBe("elaboration");
  });

  it("maps the human-verify wake to the distinct elaboration_verified trigger (NOT elaboration)", () => {
    expect(triggerForAction("elaboration_verified")).toBe("elaboration_verified");
    // It must be its own trigger so the daemon prompt can tell "write the proposal"
    // apart from "answer the questions" — never collapsed into "elaboration".
    expect(triggerForAction("elaboration_verified")).not.toBe("elaboration");
  });

  it("maps the human-typed instruction to the human_instruction trigger", () => {
    expect(triggerForAction("human_instruction")).toBe("human_instruction");
  });

  it("maps every autonomous task-style dispatch to the task_assigned trigger", () => {
    for (const action of [
      "task_assigned",
      "task_reopened",
      "task_verified",
      "idea_claimed",
      "proposal_approved",
      "proposal_rejected",
    ]) {
      expect(triggerForAction(action)).toBe("task_assigned");
    }
  });

  it("returns null for non-wake-triggering notification actions", () => {
    for (const action of [
      "task_status_changed",
      "task_submitted_for_verify",
      "comment_added",
      "report_created",
      "count_update",
      "agent_checkin",
    ]) {
      expect(triggerForAction(action)).toBeNull();
    }
  });

  it("does NOT include resource_resumed (synthetic control-channel dispatch, never a persisted notification)", () => {
    expect(NOTIFICATION_ACTION_TO_TURN_TRIGGER).not.toHaveProperty("resource_resumed");
    expect(triggerForAction("resource_resumed")).toBeNull();
  });

  it("maps the human start-development wake to the distinct start_development trigger (NOT task_assigned)", () => {
    expect(triggerForAction("start_development")).toBe("start_development");
    // Its own trigger — never collapsed into task_assigned (that collapse was the
    // anti-pattern behind the 0.13.0 random-cwd wake defect).
    expect(triggerForAction("start_development")).not.toBe("task_assigned");
  });

  it("every mapped trigger value is a member of the turn-trigger taxonomy", () => {
    const allowed = new Set([
      "task_assigned",
      "mentioned",
      "elaboration",
      "elaboration_verified",
      "start_development",
      "yolo_requested",
      "resume",
      "human_instruction",
      "idea_creation_requested",
      "research_requested",
      "swarm_run_completed",
      "swarm_requested",
    ]);
    for (const trigger of Object.values(NOTIFICATION_ACTION_TO_TURN_TRIGGER)) {
      expect(allowed.has(trigger)).toBe(true);
    }
  });
});

// ===== maybeCreateTurnForWakeNotification — happy paths per wake kind =====
describe("maybeCreateTurnForWakeNotification — creates exactly one pending turn per wake kind", () => {
  const cases: { action: string; trigger: string }[] = [
    { action: "task_assigned", trigger: "task_assigned" },
    { action: "mentioned", trigger: "mentioned" },
    { action: "elaboration_requested", trigger: "elaboration" },
    { action: "elaboration_answered", trigger: "elaboration" },
    { action: "elaboration_verified", trigger: "elaboration_verified" },
    { action: "start_development", trigger: "start_development" },
    { action: "task_reopened", trigger: "task_assigned" },
    { action: "task_verified", trigger: "task_assigned" },
    { action: "idea_claimed", trigger: "task_assigned" },
    { action: "proposal_approved", trigger: "task_assigned" },
    { action: "proposal_rejected", trigger: "task_assigned" },
  ];

  for (const { action, trigger } of cases) {
    it(`action "${action}" → one pending turn with trigger "${trigger}"`, async () => {
      const result = await maybeCreateTurnForWakeNotification(ctx({ action }));

      expect(mockCreatePendingTurn).toHaveBeenCalledTimes(1);
      expect(mockCreatePendingTurn).toHaveBeenCalledWith(
        expect.objectContaining({ sessionUuid, trigger }),
      );
      expect(result?.trigger).toBe(trigger);
      expect(result?.status).toBe("pending");
    });
  }

  it("resolves the session keyed on the entity's direct idea (lineage) and pins the online origin connection", async () => {
    await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockResolveDirectIdeaUuid).toHaveBeenCalledWith(companyUuid, "task", taskUuid);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        companyUuid,
        agentUuid,
        sessionId: `task:${taskUuid}`,
        directIdeaUuid: ideaUuid,
        originConnectionUuid: connectionUuid,
      }),
    );
  });

  it("retains the standalone task UUID as session provenance when lineage finds no idea", async () => {
    mockResolveDirectIdeaUuid.mockResolvedValue(null);

    await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: taskUuid, directIdeaUuid: null }),
    );
  });

  it("does NOT walk lineage for a non-lineage entityType (e.g. comment); uses the entity uuid as sessionId", async () => {
    await maybeCreateTurnForWakeNotification(
      ctx({ action: "mentioned", entityType: "comment", entityUuid: "comment-1" }),
    );

    expect(mockResolveDirectIdeaUuid).not.toHaveBeenCalled();
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "comment-1", directIdeaUuid: null }),
    );
  });

  it("idea-anchored elaboration_verified wake records a turn on the idea's session with the distinct trigger", async () => {
    // The verify wake targets the idea itself (entityType "idea"); lineage resolves
    // it to its own directIdeaUuid and the turn carries the distinct trigger so the
    // daemon knows to write the proposal (not answer questions).
    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(mockResolveDirectIdeaUuid).toHaveBeenCalledWith(companyUuid, "idea", ideaUuid);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: connectionUuid }),
    );
    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionUuid, trigger: "elaboration_verified", promptText: null }),
    );
    expect(result?.trigger).toBe("elaboration_verified");
    expect(result?.status).toBe("pending");
  });

  it("creates NO live turn for an offline agent on an elaboration_verified wake (notification persists for backfill)", async () => {
    // Mirrors the offline/backfill contract: no online connection ⇒ no turn now, but
    // the (already-created) notification survives for reconnect-backfill. No error.
    mockListConnectionsForAgent.mockResolvedValue([offlineConn()]);

    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(result).toBeNull();
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("picks the first online connection when several connections exist (origin-pinned)", async () => {
    const fresh = "conn-fresh";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: fresh }),
      onlineConn({ uuid: "conn-older" }),
      offlineConn({ uuid: "conn-offline" }),
    ]);

    await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: fresh }),
    );
  });
});

// ===== Pinned-target instance routing (cwd-addressable instances, T11) =====
//
// The wake honors a pinned (host, cwd): a `mentioned` wake carries the pin on the
// context (threaded from the mention markup by mention.service); an assignment wake
// (task_assigned / idea_claimed) reads it from the Task's / root Idea's `agent_instance`
// assignee, resolved to its place. ALL pins are HARD now (owner choice B,
// pin-cwd-before-wake) — there is no SOFT assignment pin any more. ONLINE-ONLY selection:
//   - pin matches an ONLINE connection       → pin the session origin THERE (not [0])
//   - HARD pin matches NO online connection   → offline_pin: notify-only, NO wake (#354),
//                                               NEVER re-routed (mention AND assignment)
//   - no pin at all                           → online-first (unchanged)
//   - no online connection at all             → no turn (the notification stands)
// DEC-5: the cwd is ONLY ever the explicit pin — never inferred from the project.
describe("maybeCreateTurnForWakeNotification — pinned-target instance routing (T11)", () => {
  const pinnedHost = "Laptop-Q3";
  const pinnedCwd = "/home/u/dev/payments";
  const pinnedConnUuid = "conn-pinned-target";

  function pinnedConn(overrides: Record<string, unknown> = {}) {
    return onlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd, ...overrides });
  }

  // ----- mentioned wake: pin carried on the context -----

  it("pins the session origin to the (host, cwd)-matching LIVE connection (not online-first) for a mentioned wake", async () => {
    // Online-first would pick `conn-online-first`; the pin must override that and
    // select the pinned-target connection even though it is NOT first in the list.
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "other-host", cwd: "/home/u/dev/other" }),
      pinnedConn(),
    ]);

    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
    expect(result?.trigger).toBe("mentioned");
    expect(result?.status).toBe("pending");
    expect(mockLoggerError).not.toHaveBeenCalled();
    // The pin is context-only; the task read resolves purpose-based ownership.
    expect(mockTaskFindFirst).toHaveBeenCalledWith(expect.objectContaining({ select: { assigneeType: true, assigneeUuid: true } }));
  });

  it("does NOT read the Task pin for a mentioned wake (pin is context-only)", async () => {
    await maybeCreateTurnForWakeNotification(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd, entityType: "task", entityUuid: taskUuid }),
    );
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
  });

  // ----- task_assigned wake: HARD pin read from the Task's agent_instance assignee -----

  it("reads the Task's agent_instance override and pins the matching LIVE connection for a task_assigned wake (HARD)", async () => {
    pinTaskToInstance(pinnedHost, pinnedCwd);
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "other-host", cwd: "/home/u/dev/other" }),
      pinnedConn(),
    ]);

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockTaskFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ uuid: taskUuid, companyUuid }),
      }),
    );
    // The Task's agent_instance assigneeUuid is resolved to its (host, cwd) place.
    expect(mockAgentInstanceFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ uuid: instanceUuid, companyUuid }),
      }),
    );
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
    expect(result?.status).toBe("pending");
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  // ----- OFFLINE PIN = notify-only, NO wake (deliberate REVERSAL of #354) -----
  //
  // fix-pinned-wake-directed-delivery (T1) REVERSES #354's "offline pin → online-first":
  // a PINNED wake whose pin matches NO online connection now creates NO turn, emits NO
  // ping, and surfaces NO target. The already-created Notification stands as the plain
  // record. Silently re-routing a pinned wake to a cwd the user did NOT choose is the
  // user-visible defect this change fixes, so there is NO online-first fallback for a
  // pinned wake (an UN-pinned wake still goes online-first, tested below).

  it("offline pin (place not registered): creates NO turn, NO ping, NO target (notify-only — REVERSAL of #354)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: "conn-offline", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      // Pin to a place that is not registered for this agent at all.
      ctx({ action: "mentioned", pinnedHost: "ghost-host", pinnedCwd: "/no/such/path" }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // It must NOT fall back to the online-first instance (the defect being fixed).
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    // A notify-only offline pin is normal, not an error.
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  // ----- HARD assignment pin offline = notify-only, NO re-route (owner choice B) -----
  //
  // An assignment pin (Task agent_instance override / inherited idea instance) is now HARD
  // (owner choice B, pin-cwd-before-wake), identical to a mention pin: when its instance has
  // no online connection the wake is offline_pin (notify-only, suppressWake TRUE) — it is
  // NEVER re-routed to the agent's online-first connection. This INVERTS the former SOFT
  // "degrade to online-first" behavior.

  it("offline HARD Task pin (place not registered): notify-only, suppressWake TRUE, NO re-route to online-first", async () => {
    // Task pinned to an instance whose place is not registered online for this agent at all.
    pinTaskToInstance("ghost-host", "/no/such/path");
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // HARD offline pin → notify-only: NO turn, NO ping, NO target.
    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // Crucially it must NOT re-route to the agent's online-first connection.
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    // The offline-pin discriminator: suppressWake TRUE so every connection suppresses.
    expect(suppressWake).toBe(true);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("offline HARD Task pin matching an OFFLINE connection (online-elsewhere): notify-only, NO re-route", async () => {
    // The pinned instance is OFFLINE; another instance is online. A HARD pin is notify-only
    // and NEVER re-routes to the online-elsewhere connection (routing to an unchosen cwd is
    // the defect).
    pinTaskToInstance(pinnedHost, pinnedCwd);
    const onlineElsewhere = "conn-online-elsewhere";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineElsewhere, host: "other-host", cwd: "/home/u/dev/other" }),
      offlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // Must NOT re-route to the online-elsewhere connection.
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(suppressWake).toBe(true);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("a mention pin matching an OFFLINE connection (online-elsewhere) creates NO turn, NO ping, NO target (no silent re-route)", async () => {
    // The pinned (host, cwd) instance is OFFLINE; another instance is online. The wake must
    // NOT fall back to that online-elsewhere instance — routing to an unchosen cwd is the
    // defect. Notify-only, no wake anywhere.
    const onlineElsewhere = "conn-online-elsewhere";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineElsewhere, host: "other-host", cwd: "/home/u/dev/other" }),
      offlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // It must NOT have routed to the online-elsewhere connection.
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    // A notify-only offline pin is normal, not an error.
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("a HARD Task pin whose only connection is the offline pinned one → offline_pin, suppressWake TRUE", async () => {
    // The pinned instance is offline and it is the agent's ONLY connection. With a HARD pin
    // this is still offline_pin (a pin was present and matched no ONLINE connection), NOT
    // `none` — so suppressWake is TRUE. `none` is reserved for a genuinely UN-pinned wake
    // with no online connection. NO turn either way — the notification stands.
    pinTaskToInstance(pinnedHost, pinnedCwd);
    mockListConnectionsForAgent.mockResolvedValue([
      offlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);

    const { turn, suppressWake } = await createTurnAndResolveTarget(ctx({ action: "task_assigned" }));

    expect(turn).toBeNull();
    expect(suppressWake).toBe(true);
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    // Not an error — a fully-offline target is a notification-only event.
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  // ----- un-pinned: unchanged online-first -----

  it("an un-pinned mentioned wake uses online-first exactly as before (no Task read, no pin narrowing)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-older", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    await maybeCreateTurnForWakeNotification(ctx({ action: "mentioned" }));

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    // No instance pin, but task ownership is still needed for the session anchor.
    expect(mockTaskFindFirst).toHaveBeenCalledWith(expect.objectContaining({ select: { assigneeType: true, assigneeUuid: true } }));
  });

  it("a task_assigned wake whose Task is a plain agent (no instance) uses online-first, unchanged", async () => {
    // mockTaskFindFirst default returns { assigneeType: "agent" } and the root idea is a
    // plain agent too — so no pin is resolved and the wake stays online-first.
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: "conn-offline", host: pinnedHost, cwd: pinnedCwd }),
    ]);

    await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
  });

  it("treats an unknown-host + unknown-path pin (host '' + cwd null) as no pin → online-first (no false narrowing)", async () => {
    // A pin carrying no disambiguating info matches any legacy/unknown instance, so it
    // is NOT used to narrow — the wake stays online-first.
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
    ]);

    await maybeCreateTurnForWakeNotification(
      ctx({ action: "mentioned", pinnedHost: "", pinnedCwd: null }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
  });

  it("matches a pin against the registry's sentinels: host-only pin (unknown-path cwd null) on an ONLINE instance", async () => {
    // The owner pinned a host but the instance has an unknown path (legacy null cwd).
    // The pin's cwd normalizes to null and must match the connection's null cwd. The
    // matched instance is ONLINE, so the pin wins over the online-first entry.
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-nullcwd", host: pinnedHost, cwd: null }),
    ]);

    await maybeCreateTurnForWakeNotification(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd: null }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: "conn-nullcwd" }),
    );
  });
});

// ===== Directed live delivery (fix-pinned-wake-directed-delivery, T1) =====
//
// The five behavioral branches the spec delta defines for the LIVE wake:
//   1. pinned-online   → turn created on the pinned connection + `deliver_turn` ping to it
//                        + the resolved target SURFACED (transport-only) for suppression.
//   2. offline-pin     → NO turn, NO ping, NO target (notify-only; REVERSES #354 — see the
//                        OFFLINE-PIN block above for the no-fallback assertions).
//   3. un-pinned       → NO ping, NO target → broadcast → online-first, byte-identical.
//   4. elaboration_verified → directed to the idea's EXISTING online session origin (ping
//                        + target); no session / offline origin → no target (online-first).
//   5. cross-cwd mention → a pin resolving to a (host,cwd) different from the idea's
//                        existing session origin creates a PER-INSTANCE session (own
//                        transcript); the existing session's origin is never re-pointed.
describe("createTurnAndResolveTarget — directed live delivery", () => {
  it("persists the exact source context before its directed ping, and never pings a failed write", async () => {
    const wakeContext = createWakeContext({
      uuid: "exact-source", action: "mentioned", entityType: "task", entityUuid: taskUuid,
      projectUuid: "project", projectName: "fixture", recipientType: "agent", recipientUuid: agentUuid,
      actorType: "user", actorUuid: "owner", actorName: "Fixture", entityTitle: "Task", message: "Do this",
    })!;
    const request = ctx({ action: "mentioned", pinnedHost: "fixture-host", pinnedCwd: "/fixture", wakeContext });
    mockListConnectionsForAgent.mockResolvedValue([onlineConn({ host: "fixture-host", cwd: "/fixture" })]);
    await createTurnAndResolveTarget(request);
    expect(mockCreatePendingTurn).toHaveBeenCalledWith(expect.objectContaining({ wakeContext }));
    expect(mockDeliverTurnPing).toHaveBeenCalled();
    expect(mockCreatePendingTurn.mock.invocationCallOrder[0]).toBeLessThan(mockDeliverTurnPing.mock.invocationCallOrder[0]);
    mockDeliverTurnPing.mockClear();
    mockCreatePendingTurn.mockRejectedValueOnce(new Error("isolated persistence fault"));
    expect(await createTurnAndResolveTarget(request)).toMatchObject({ turn: null });
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
  });
  const pinnedHost = "Laptop-Q3";
  const pinnedCwd = "/home/u/dev/payments";
  const pinnedConnUuid = "conn-pinned-target";

  function pinnedConn(overrides: Record<string, unknown> = {}) {
    return onlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd, ...overrides });
  }

  // ----- (1) pinned-online → turn + ping + target -----

  it("a pinned mentioned wake matching an ONLINE connection: creates the turn, PINGS that connection, and surfaces it as the target", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "other-host", cwd: "/home/u/dev/other" }),
      pinnedConn(),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd }),
    );

    // Turn created on the pinned connection.
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
    // deliver_turn ping emitted to ONLY the resolved target, carrying the precise turnUuid
    // AND the resolved connection's OWN cwd as runtimeCwd (mention-wake-respect-pinned-cwd:
    // an explicit pin is FIXED to that pin's cwd — the daemon must spawn there, not in a
    // stale session cwd).
    expect(mockDeliverTurnPing).toHaveBeenCalledTimes(1);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith({
      companyUuid,
      originConnectionUuid: pinnedConnUuid,
      turnUuid: turn?.uuid,
      runtimeCwd: pinnedCwd,
    });
    // The resolved target is surfaced transport-only (for non-target broadcast suppression).
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
    // A directed wake does NOT set suppressWake — the target wakes (others suppress by target).
    expect(suppressWake).toBe(false);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  // ----- (1b) spawn cwd = the RESOLVED pin, NEVER a stale session cwd (idea e40f2b2c) -----

  it("a directed (host,cwd) mention whose idea session has a STALE runtimeCwd stamps the PIN's cwd, not the stale one", async () => {
    // Daemon-seam repro: the idea's canonical session still lives on an OLD origin (ai-pm)
    // carrying a stale runtimeCwd, but THIS @mention is pinned to a DIFFERENT online
    // connection (strands). The wake must spawn in the PINNED connection's cwd — falling back
    // to the stale session.runtimeCwd is exactly the bug (codex woke in ai-pm despite the
    // strands pin, because the daemon honors notification.runtimeCwd over the receiving
    // connection's own cwd). So the server MUST stamp the RESOLVED connection's cwd.
    const staleCwd = "/home/u/dev/ai-pm";
    const oldOriginUuid = "conn-old-origin-aipm";
    mockListConnectionsForAgent.mockResolvedValue([
      pinnedConn(), // strands-equivalent: host=pinnedHost, cwd=pinnedCwd
      onlineConn({ uuid: oldOriginUuid, host: pinnedHost, cwd: staleCwd }),
    ]);
    // Existing idea session lives on the OLD origin and carries the STALE cwd.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: sessionUuid,
      originConnectionUuid: oldOriginUuid,
    });
    mockResolveOrCreateSession.mockResolvedValue(
      sessionView({ originConnectionUuid: pinnedConnUuid, runtimeCwd: staleCwd }),
    );

    const { targetConnectionUuid, runtimeCwd } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", entityType: "idea", entityUuid: ideaUuid, pinnedHost, pinnedCwd }),
    );

    // Directed to the pinned (strands) connection...
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
    // ...and the spawn cwd is the PIN's cwd, NOT the stale session.runtimeCwd.
    expect(runtimeCwd).toBe(pinnedCwd);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid, runtimeCwd: pinnedCwd }),
    );
    // The cross-cwd re-point ALSO refreshes the stored session.runtimeCwd to the resolved cwd,
    // so a later wake never re-reads the stale value.
    expect(mockDaemonSessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          originConnectionUuid: pinnedConnUuid,
          runtimeCwd: pinnedCwd,
        }),
      }),
    );
  });

  it("a pinned task_assigned wake matching an ONLINE connection: creates the turn, PINGS it, surfaces the target", async () => {
    pinTaskToInstance(pinnedHost, pinnedCwd);
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "other-host", cwd: "/home/u/dev/other" }),
      pinnedConn(),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
  });

  // ----- (2) offline-pin → none -----

  it("an offline pin emits NO ping and surfaces NO target, but STAMPS suppressWake (notify-only, distinguishable from un-pinned)", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-elsewhere", host: "other-host", cwd: "/home/u/dev/other" }),
      offlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // The offline-pin discriminator: suppressWake is TRUE so the daemon suppresses on EVERY
    // connection (an online-elsewhere instance must NOT be silently re-woken). This is what
    // makes an offline-pin distinguishable from an un-pinned wake (both carry null target).
    expect(suppressWake).toBe(true);
  });

  it("a fully-offline agent (none — no online connection at all) does NOT set suppressWake", async () => {
    // `none` (the agent has NO online connection) differs from `offline_pin`: nobody is
    // connected to receive the broadcast, and an un-pinned momentary-no-online wake must stay
    // byte-identical to before. So suppressWake stays FALSE — only a real offline-PIN suppresses.
    mockListConnectionsForAgent.mockResolvedValue([
      offlineConn({ uuid: "conn-offline-only", host: "host-A", cwd: "/home/u/dev/a" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned" }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(suppressWake).toBe(false);
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
  });

  // ----- (3) un-pinned residual → Step 4b narrow: DIRECTED to the deterministic online-first
  // connection (single-active-session guard, idea 62920792). Previously these broadcast with a
  // null target; now no instance/origin/project pin means "narrow to one connection" so the
  // same agent's other connections don't each wake. -----

  it("an un-pinned mentioned wake narrows to the deterministic online-first connection (Step 4b)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-older", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned" }),
    );

    // Turn IS created on the online-first origin AND, with Step 4b, the wake is now DIRECTED
    // there (ping + target) so the second online connection suppresses its broadcast copy.
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
    // Still NOT an offline-pin suppress-all: the single narrowed connection wakes.
    expect(suppressWake).toBe(false);
  });

  it("an un-pinned task_assigned wake (no Task pin) narrows to the online-first connection (Step 4b)", async () => {
    // Defaults: Task and root idea are both plain `agent` → no instance pin resolved.
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
  });

  // ----- (4) elaboration_verified → idea's existing online session origin + fallbacks ----

  it("elaboration_verified resolves the idea's EXISTING ONLINE session origin → ping + target", async () => {
    // The idea already has a daemon session whose origin lives on a SPECIFIC online
    // connection (NOT the online-first entry). The verify wake must be directed there.
    const ideaOriginConn = "conn-idea-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    // The idea-anchored session (sessionId === ideaUuid) lives on ideaOriginConn.
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    // The session lookup is keyed on the idea anchor.
    expect(mockDaemonSessionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyUuid, agentUuid, sessionId: ideaUuid }),
      }),
    );
    // Directed to the idea's existing origin, NOT online-first.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(ideaOriginConn);
  });

  it("elaboration_verified with NO existing session narrows to online-first (Step 4b directed)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);
    // Default mockDaemonSessionFindFirst → null (no existing idea session), so step 4 declines
    // and Step 4b narrows the wake to the deterministic online-first connection.

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    // Turn created on the online-first origin, and Step 4b directs the wake there.
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
  });

  it("elaboration_verified whose idea session origin is OFFLINE narrows to online-first, NOT the dead origin (Step 4b)", async () => {
    const onlineFirst = "conn-online-first";
    const offlineIdeaOrigin = "conn-idea-origin-offline";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: offlineIdeaOrigin, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    // The idea session exists but its origin connection is OFFLINE → step 4 declines (not
    // wakeable), so Step 4b narrows to the online-first connection — never the dead origin.
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: offlineIdeaOrigin });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(targetConnectionUuid).not.toBe(offlineIdeaOrigin);
  });

  // ----- (4b) start_development → same session-origin upgrade as elaboration_verified ----

  it("start_development resolves the idea's EXISTING ONLINE session origin → ping + target", async () => {
    // Q2: the start-development wake lands where the idea's conversation already
    // runs, never an arbitrary online cwd.
    const ideaOriginConn = "conn-idea-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "start_development", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    // The pending turn carries the dedicated trigger, not task_assigned.
    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: "start_development" }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(ideaOriginConn);
  });

  it("start_development whose idea session origin is OFFLINE narrows to online-first, NOT the dead origin (Step 4b)", async () => {
    // Residual divergence (proposal review note 3): the server action validated
    // "any connection online", but the idea's session ORIGIN may still be offline.
    // Step 4 declines a dead origin, so Step 4b narrows to online-first (single-active).
    const onlineFirst = "conn-online-first";
    const offlineIdeaOrigin = "conn-idea-origin-offline";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: offlineIdeaOrigin, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: offlineIdeaOrigin });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "start_development", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(targetConnectionUuid).not.toBe(offlineIdeaOrigin);
  });

  it("start_development with NO existing idea session narrows to online-first (Step 4b directed)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);
    // Default mockDaemonSessionFindFirst → null (no existing idea session).

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "start_development", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
  });

  // ----- (5) cross-cwd directed idea wake → RE-POINT the canonical session, never fork -----
  // fix-daemon-conversation-split-cwd-agent (idea 2ddd1d11): the old behavior forked a
  // per-instance `${idea}::${conn}` session (splitting the user's turn from the AI's replies
  // → no interrupt). The new behavior keeps ONE conversation per idea and re-points its
  // origin to the resolved online connection.

  it("a cross-cwd mention (pin differs from the idea's existing session origin) RE-POINTS the canonical session, never forking a per-instance thread", async () => {
    // The idea's canonical session (sessionId === ideaUuid) lives on conn-idea-origin
    // (/dev/ai-pm). A mention pins a DIFFERENT online instance (/dev/strands). The wake must
    // re-point that SAME session's origin to the resolved connection — keeping sessionId ===
    // ideaUuid and directIdeaUuid non-null — and NEVER mint an `${idea}::${conn}` thread.
    const ideaSessionOrigin = "conn-idea-origin";
    const ideaSessionUuid = "sess-idea-canonical";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: ideaSessionOrigin, host: pinnedHost, cwd: "/home/u/dev/ai-pm" }),
      pinnedConn(),
    ]);
    // The existing idea-anchored session (sessionId === ideaUuid) lives on a DIFFERENT cwd.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: ideaSessionUuid,
      originConnectionUuid: ideaSessionOrigin,
    });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        pinnedHost,
        pinnedCwd,
      }),
    );

    // The canonical session's origin is RE-POINTED (companyUuid-scoped update on its uuid).
    expect(mockDaemonSessionUpdate).toHaveBeenCalledWith({
      where: { uuid: ideaSessionUuid, companyUuid: companyUuid },
      data: { originConnectionUuid: pinnedConnUuid, runtimeCwd: pinnedCwd },
    });
    // The turn lands on the SAME canonical session: sessionId === ideaUuid, directIdeaUuid
    // non-null, origin = the resolved (pinned) connection. NO `::` per-instance thread.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ideaUuid,
        directIdeaUuid: ideaUuid,
        originConnectionUuid: pinnedConnUuid,
      }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: `${ideaUuid}::${pinnedConnUuid}` }),
    );
    // Directed delivery to the resolved connection (where the conversation now lives).
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
  });

  it("a pinned mention whose pin EQUALS the idea's existing session origin reuses the idea session (no per-instance suffix)", async () => {
    // When the pin resolves to the SAME connection the idea's session already lives on,
    // there is no cross-cwd divergence — the canonical idea session is reused (sessionId ===
    // ideaUuid, directIdeaUuid === ideaUuid), still directed.
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "other-host", cwd: "/home/u/dev/other" }),
      pinnedConn(),
    ]);
    // The idea's existing session already lives on the pinned connection.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: "sess-idea-canonical",
      originConnectionUuid: pinnedConnUuid,
    });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        pinnedHost,
        pinnedCwd,
      }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ideaUuid,
        directIdeaUuid: ideaUuid,
        originConnectionUuid: pinnedConnUuid,
      }),
    );
    // Origin already matches → NO re-point (scoped to origin !== resolved).
    expect(mockDaemonSessionUpdate).not.toHaveBeenCalled();
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
  });

  it("does NOT emit a directed ping for human_instruction (the keystone path is unchanged here)", async () => {
    // human_instruction's directed delivery is owned by daemon-instruction.service, not
    // this chokepoint — so createTurnAndResolveTarget must NOT also ping for it (no double
    // delivery) and surfaces no target.
    mockListConnectionsForAgent.mockResolvedValue([onlineConn()]);

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "human_instruction", instructionText: "do it" }),
    );

    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    expect(targetConnectionUuid).toBeNull();
  });

  it("a directed cross-cwd human_instruction RE-POINTS the canonical session, never forking (AC-2 headline bug)", async () => {
    // The headline bug: a human types an instruction on an idea whose canonical session
    // lives on /dev/ai-pm, but the idea is instance-pinned to a DIFFERENT online cwd
    // (/dev/strands). The wake resolves `directed` on the pinned instance, so this MUST
    // re-point the canonical session (NOT fork `${idea}::${conn}`, which sent the user's
    // turn to a residual thread while the AI replied on the old one → could not interrupt).
    const ideaSessionOrigin = "conn-idea-origin";
    const ideaSessionUuid = "sess-idea-canonical";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: ideaSessionOrigin, host: pinnedHost, cwd: "/home/u/dev/ai-pm" }),
      pinnedConn(),
    ]);
    // The idea is instance-pinned to the (pinned) /dev/strands instance → resolves directed.
    mockIdeaFindFirst.mockResolvedValue({
      assigneeType: "agent_instance",
      assigneeUuid: "inst-strands",
    });
    mockAgentInstanceFindFirst.mockResolvedValue({
      agentUuid,
      host: pinnedHost,
      cwd: pinnedCwd,
    });
    // The idea's canonical session lives on the OTHER cwd.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: ideaSessionUuid,
      originConnectionUuid: ideaSessionOrigin,
    });

    const { turn } = await createTurnAndResolveTarget(
      ctx({
        action: "human_instruction",
        entityType: "idea",
        entityUuid: ideaUuid,
        instructionText: "please continue over here",
      }),
    );

    // Re-point the canonical session — NOT a per-instance fork.
    expect(mockDaemonSessionUpdate).toHaveBeenCalledWith({
      where: { uuid: ideaSessionUuid, companyUuid: companyUuid },
      data: { originConnectionUuid: pinnedConnUuid, runtimeCwd: pinnedCwd },
    });
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ideaUuid,
        directIdeaUuid: ideaUuid,
        originConnectionUuid: pinnedConnUuid,
      }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: `${ideaUuid}::${pinnedConnUuid}` }),
    );
    // The turn's canonical instruction body still lands on the (re-pointed) session.
    expect(turn?.promptText).toBe("please continue over here");
  });

  it("emits exactly ONE directed ping per directed wake (the precise turn, not a connection sweep)", async () => {
    // deliverTurnPing is non-throwing by contract (its own try/catch swallows + logs), so a
    // directed wake always returns the turn + target, with a single ping carrying the
    // PRECISE turnUuid (never a connection-wide sweep that would drag other pending turns).
    mockListConnectionsForAgent.mockResolvedValue([pinnedConn()]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", pinnedHost, pinnedCwd }),
    );

    expect(mockDeliverTurnPing).toHaveBeenCalledTimes(1);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ turnUuid: turn?.uuid }),
    );
    expect(turn?.status).toBe("pending");
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });
});

// ===== human_instruction — promptText denormalization =====
describe("maybeCreateTurnForWakeNotification — human_instruction promptText", () => {
  it("sets the turn's promptText to the notification's instructionText (canonical lives on the turn)", async () => {
    await maybeCreateTurnForWakeNotification(
      ctx({ action: "human_instruction", instructionText: "Please update the README" }),
    );

    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: "human_instruction",
        promptText: "Please update the README",
      }),
    );
  });

  it("leaves promptText null for autonomous (non-human_instruction) triggers even if instructionText is somehow present", async () => {
    await maybeCreateTurnForWakeNotification(
      ctx({ action: "task_assigned", instructionText: "ignored for autonomous wakes" }),
    );

    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: "task_assigned", promptText: null }),
    );
  });

  it("tolerates a missing instructionText on a human_instruction (promptText null)", async () => {
    await maybeCreateTurnForWakeNotification(ctx({ action: "human_instruction" }));

    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: "human_instruction", promptText: null }),
    );
  });

  // fix #444 — idempotency: a re-sent identical instruction with an unconsumed pending turn
  // reuses it instead of creating a duplicate (the empty turns 2/3/4 bug).
  it("REUSES an existing unconsumed pending instruction turn instead of creating a duplicate", async () => {
    const existing = turnView({ trigger: "human_instruction", promptText: "does app/samples exist?" });
    mockFindReusablePendingInstructionTurn.mockResolvedValue(existing);

    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "human_instruction", instructionText: "does app/samples exist?" }),
    );

    // The reusable-turn lookup ran with the session + instruction text; NO new turn was made.
    expect(mockFindReusablePendingInstructionTurn).toHaveBeenCalledWith(
      expect.any(String),
      "does app/samples exist?",
    );
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(result?.uuid).toBe(existing.uuid);
  });

  it("creates a NEW turn when no reusable pending instruction turn exists (default)", async () => {
    mockFindReusablePendingInstructionTurn.mockResolvedValue(null);

    await maybeCreateTurnForWakeNotification(
      ctx({ action: "human_instruction", instructionText: "a fresh instruction" }),
    );

    expect(mockCreatePendingTurn).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: "human_instruction", promptText: "a fresh instruction" }),
    );
  });
});

// ===== Skip conditions (no turn, no error) =====
describe("maybeCreateTurnForWakeNotification — skips without creating a turn", () => {
  it("skips a human recipient (only agents can be daemons)", async () => {
    const result = await maybeCreateTurnForWakeNotification(
      ctx({ recipientType: "user", recipientUuid: "user-1", action: "task_assigned" }),
    );

    expect(result).toBeNull();
    expect(mockListConnectionsForAgent).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
  });

  it("skips a non-wake-triggering action before touching any service", async () => {
    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "comment_added" }),
    );

    expect(result).toBeNull();
    expect(mockListConnectionsForAgent).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
  });

  it("skips when the agent has no online connection (no daemon to wake)", async () => {
    mockListConnectionsForAgent.mockResolvedValue([offlineConn()]);

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(result).toBeNull();
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    // A skip is NOT an error — nothing logged.
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("skips when the agent has no connections at all", async () => {
    mockListConnectionsForAgent.mockResolvedValue([]);

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(result).toBeNull();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
  });
});

// ===== Failure isolation (no silent errors; never aborts the notification) =====
describe("maybeCreateTurnForWakeNotification — failure isolation", () => {
  it("logs visibly and returns null (does not throw) when connection resolution throws", async () => {
    mockListConnectionsForAgent.mockRejectedValue(new Error("db down"));

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(result).toBeNull();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), action: "task_assigned", agentUuid }),
      expect.stringContaining("Failed to create DaemonSessionTurn"),
    );
  });

  it("logs visibly and returns null when lineage resolution throws", async () => {
    mockResolveDirectIdeaUuid.mockRejectedValue(new Error("lineage walk failed"));

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(result).toBeNull();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it("logs visibly and returns null when session resolution throws", async () => {
    mockResolveOrCreateSession.mockRejectedValue(new Error("upsert conflict"));

    const result = await maybeCreateTurnForWakeNotification(ctx({ action: "mentioned" }));

    expect(result).toBeNull();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it("logs visibly and returns null when turn creation itself throws (the failure being isolated)", async () => {
    mockCreatePendingTurn.mockRejectedValue(new Error("turn create failed"));

    const result = await maybeCreateTurnForWakeNotification(
      ctx({ action: "human_instruction", instructionText: "do it" }),
    );

    expect(result).toBeNull();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    // The thrown error never escapes — the caller (notification chokepoint) is unaffected.
  });

  it("does not log on a successful turn creation", async () => {
    await maybeCreateTurnForWakeNotification(ctx({ action: "task_assigned" }));

    expect(mockLoggerError).not.toHaveBeenCalled();
  });
});

// ===== Instance-based pin LINEAGE: HARD pins, same-agent guard, idea inheritance (T11) =====
//
// resolvePinnedTarget resolves the pin from an INSTANCE lineage. ALL pins are HARD now
// (owner choice B, pin-cwd-before-wake), so selectOriginConnection applies the uniform
// offline policy (offline_pin / suppressWake — never a degrade to online-first):
//   1. mention pin (HARD, soft:false)             — covered above (offline_pin / suppressWake)
//   2. task override (HARD, soft:false)           — Task's own agent_instance assignee
//   3. root-idea inheritance (HARD, soft:false)   — root Idea's instance, SAME-AGENT only
//   4. else null → online-first
// This block exercises the lineage priority order, the same-agent guard, the idea-instance
// priority over the elaboration_verified session-origin heuristic, and idea_claimed (which
// now gains pin-reading via the root-idea step).
describe("createTurnAndResolveTarget — instance-based pin lineage (T11)", () => {
  const ideaHost = "idea-host";
  const ideaCwd = "/home/u/dev/idea-pin";
  const ideaConnUuid = "conn-idea-instance";
  const taskHost = "task-host";
  const taskCwd = "/home/u/dev/task-pin";
  const taskConnUuid = "conn-task-instance";
  const otherAgentUuid = "agent-OTHER-0000-0000-000000000099";

  function ideaInstanceConn(overrides: Record<string, unknown> = {}) {
    return onlineConn({ uuid: ideaConnUuid, host: ideaHost, cwd: ideaCwd, ...overrides });
  }
  function taskInstanceConn(overrides: Record<string, unknown> = {}) {
    return onlineConn({ uuid: taskConnUuid, host: taskHost, cwd: taskCwd, ...overrides });
  }

  // ----- (2) task override beats the inherited idea instance -----

  it("task override (agent_instance) beats the root-idea instance: targets the TASK's instance", async () => {
    // Both the Task and the root Idea are pinned to DIFFERENT instances. The task's own
    // override must win — the per-task agent_instance assignee is resolved first and the
    // root-idea step is never consulted for the place.
    mockTaskFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: "task-inst" });
    mockIdeaFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: "idea-inst" });
    // The instance lookup returns the TASK place first (task override), then the idea place
    // (only consulted if task had none — it shouldn't be here).
    mockAgentInstanceFindFirst.mockImplementation(
      async ({ where }: { where: { uuid: string } }) => {
        if (where.uuid === "task-inst") return { host: taskHost, cwd: taskCwd, agentUuid };
        if (where.uuid === "idea-inst") return { host: ideaHost, cwd: ideaCwd, agentUuid };
        return null;
      },
    );
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(),
      taskInstanceConn(),
    ]);

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // Directed to the TASK's instance, not the idea's.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: taskConnUuid }),
    );
    expect(targetConnectionUuid).toBe(taskConnUuid);
  });

  it("falls back from a blank task cwd host to the resolved instance host without rerouting", async () => {
    mockTaskFindFirst.mockResolvedValue({
      assigneeType: "agent_instance",
      assigneeUuid: "task-inst",
      cwdHost: "   ",
      runtimeCwd: "/discovered/task",
    });
    mockAgentInstanceFindFirst.mockResolvedValue({
      host: taskHost,
      cwd: "/materialized/not-a-startup-cwd",
      agentUuid,
    });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "other-host", host: "elsewhere", cwd: "/startup-a" }),
      taskInstanceConn({ cwd: "/startup-b" }),
    ]);

    const result = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(result.targetConnectionUuid).toBe(taskConnUuid);
    expect(result.runtimeCwd).toBe("/discovered/task");
  });

  // ----- (3) root-idea inheritance WITH the same-agent guard -----

  it("inherits the root-idea instance (SAME agent) when the Task has no override → targets the idea's instance", async () => {
    // Task is a plain `agent` (no override) so the root-idea step is reached; the idea is
    // pinned to an instance OWNED BY THE WAKE'S TARGET AGENT → inherit it.
    pinIdeaToInstance(ideaHost, ideaCwd); // instanceAgentUuid defaults to agentUuid (same)
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // The root idea was resolved and its instance inherited (directed there, not online-first).
    expect(mockResolveRootIdea).toHaveBeenCalledWith(companyUuid, "task", taskUuid);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(ideaConnUuid);
  });

  it("inherits a discovered root runtime cwd through any online connection on its fixed host", async () => {
    mockIdeaFindFirst.mockResolvedValue({
      assigneeType: "agent_instance",
      assigneeUuid: "idea-inst",
      cwdHost: "   ",
      runtimeCwd: "/discovered/project",
    });
    mockAgentInstanceFindFirst.mockResolvedValue({
      host: ideaHost,
      cwd: "/materialized/not-a-startup-cwd",
      agentUuid,
    });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "other-host", host: "elsewhere", cwd: "/startup-a" }),
      onlineConn({
        uuid: ideaConnUuid,
        host: ideaHost,
        cwd: "/startup-b",
      }),
    ]);

    const result = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(result.targetConnectionUuid).toBe(ideaConnUuid);
    expect(result.runtimeCwd).toBe("/discovered/project");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        originConnectionUuid: ideaConnUuid,
        runtimeCwd: "/discovered/project",
      }),
    );
  });

  // ----- (3) cross-agent → NO inherit (the same-agent guard blocks it) -----

  it("does NOT inherit the root-idea instance when it belongs to a DIFFERENT agent (same-agent guard) → narrows to online-first, NOT the idea's instance", async () => {
    // The idea is pinned to an instance of ANOTHER agent. The wake's target is `agentUuid`,
    // so the guard blocks inheritance; genuinely un-pinned, Step 4b narrows to the wake's OWN
    // agent's online-first connection — never the other agent's idea-instance connection.
    pinIdeaToInstance(ideaHost, ideaCwd, { instanceAgentUuid: otherAgentUuid });
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      // Even though the idea's instance place is online here, it must NOT be selected.
      ideaInstanceConn(),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // No pin inherited → un-pinned → Step 4b narrows to online-first, NOT the idea's instance.
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    // Narrowed (directed) to online-first — this is NOT a HARD-pin offline_pin (no pin was
    // ever resolved), and NOT the guarded idea instance.
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(targetConnectionUuid).not.toBe(ideaConnUuid);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
  });

  // ----- a stale instance row (assignment points at a deleted instance) → narrows to online-first -----

  it("treats a missing AgentInstance row (stale assignment) as no pin → narrows to online-first (Step 4b)", async () => {
    mockTaskFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: "ghost-inst" });
    mockAgentInstanceFindFirst.mockResolvedValue(null); // instance row no longer exists
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
  });

  // ----- idea_claimed gains pin-reading via the own-idea step (2.5) -----

  it("idea_claimed reads the idea's agent_instance pin and targets that instance (NEW: it had none before)", async () => {
    // An idea_claimed wake on an idea entity: the own-idea step (2.5) reads the idea's
    // OWN assignee via its direct anchor. Pinned to a same-agent instance → directed there.
    pinIdeaToInstance(ideaHost, ideaCwd);
    mockResolveDirectIdeaUuid.mockResolvedValue(ideaUuid);
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "idea_claimed", entityType: "idea", entityUuid: ideaUuid }),
    );

    // The own-idea step resolves the idea's direct anchor (not the lineage root walk).
    expect(mockResolveDirectIdeaUuid).toHaveBeenCalledWith(companyUuid, "idea", ideaUuid);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    expect(targetConnectionUuid).toBe(ideaConnUuid);
    expect(turn?.status).toBe("pending");
  });

  // ----- multi-level lineage: a child idea's OWN pin beats its ancestor's (finding #2) -----

  it("a directly-pinned CHILD idea targets its OWN instance, NOT the root ancestor's (same agent)", async () => {
    // A child idea pinned to instance B; its lineage ROOT is pinned to a DIFFERENT
    // instance A of the SAME agent. The own-idea step (2.5) must win over root inheritance.
    const childIdeaUuid = "idea-child-0000-0000-0000-00000000c1";
    const rootIdeaUuid = "idea-root-0000-0000-0000-00000000a1";
    const childInstanceUuid = "instance-child-B";
    const rootInstanceUuid = "instance-root-A";
    const childHost = "child-host";
    const childCwd = "/home/u/dev/child";
    const childConnUuid = "conn-child-instance";

    // The wake is anchored on the CHILD idea; its direct anchor is itself, its root is the parent.
    mockResolveDirectIdeaUuid.mockResolvedValue(childIdeaUuid);
    mockResolveRootIdea.mockResolvedValue({ rootIdeaUuid });

    // Idea lookups: child → instance B, root → instance A.
    mockIdeaFindFirst.mockImplementation(async ({ where }: { where: { uuid: string } }) => {
      if (where.uuid === childIdeaUuid)
        return { assigneeType: "agent_instance", assigneeUuid: childInstanceUuid };
      if (where.uuid === rootIdeaUuid)
        return { assigneeType: "agent_instance", assigneeUuid: rootInstanceUuid };
      return null;
    });
    // Instance lookups: B = child place, A = root place — both owned by the SAME target agent.
    mockAgentInstanceFindFirst.mockImplementation(
      async ({ where }: { where: { uuid: string } }) => {
        if (where.uuid === childInstanceUuid) return { host: childHost, cwd: childCwd, agentUuid };
        if (where.uuid === rootInstanceUuid) return { host: ideaHost, cwd: ideaCwd, agentUuid };
        return null;
      },
    );
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(), // root A's connection (must NOT be chosen)
      onlineConn({ uuid: childConnUuid, host: childHost, cwd: childCwd }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "idea_claimed", entityType: "idea", entityUuid: childIdeaUuid }),
    );

    // Directed to the CHILD's own instance B, NOT the root ancestor A.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: childConnUuid }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    expect(targetConnectionUuid).toBe(childConnUuid);
    expect(turn?.status).toBe("pending");
  });

  it("a plain-agent CHILD idea (no own pin) INHERITS its root ancestor's instance (same agent)", async () => {
    // The child idea has no instance pin → own-idea step (2.5) yields nothing → falls
    // through to root inheritance, which targets the root's instance A.
    const childIdeaUuid = "idea-child-0000-0000-0000-00000000c2";
    const rootIdeaUuid = "idea-root-0000-0000-0000-00000000a2";
    const rootInstanceUuid = "instance-root-A2";

    mockResolveDirectIdeaUuid.mockResolvedValue(childIdeaUuid);
    mockResolveRootIdea.mockResolvedValue({ rootIdeaUuid });
    mockIdeaFindFirst.mockImplementation(async ({ where }: { where: { uuid: string } }) => {
      if (where.uuid === childIdeaUuid) return { assigneeType: "agent", assigneeUuid: agentUuid };
      if (where.uuid === rootIdeaUuid)
        return { assigneeType: "agent_instance", assigneeUuid: rootInstanceUuid };
      return null;
    });
    mockAgentInstanceFindFirst.mockResolvedValue({ host: ideaHost, cwd: ideaCwd, agentUuid });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(),
    ]);

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "idea_claimed", entityType: "idea", entityUuid: childIdeaUuid }),
    );

    // Inherited the ROOT ancestor's instance A (no own pin to win).
    expect(targetConnectionUuid).toBe(ideaConnUuid);
  });

  // ----- elaboration_verified: idea-instance pin takes PRIORITY over the session-origin heuristic -----

  it("elaboration_verified targets the idea's INSTANCE pin OVER the existing session-origin heuristic", async () => {
    // The idea is pinned to instance A (online). It ALSO has an existing session whose origin
    // is a DIFFERENT online connection. The instance pin must WIN — the session-origin upgrade
    // is skipped because the selection is already `directed` on the instance.
    pinIdeaToInstance(ideaHost, ideaCwd);
    const sessionOrigin = "conn-session-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      onlineConn({ uuid: sessionOrigin, host: "session-host", cwd: "/session" }),
      ideaInstanceConn(),
    ]);
    // The idea's existing session lives on a DIFFERENT connection than the instance pin.
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: sessionOrigin });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    // Directed to the INSTANCE pin, NOT the session origin.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: sessionOrigin }),
    );
    expect(targetConnectionUuid).toBe(ideaConnUuid);
    expect(turn?.status).toBe("pending");
  });

  it("elaboration_verified with NO idea-instance pin falls to the session-origin heuristic (then online-first)", async () => {
    // The idea is a plain `agent` (no instance pin) → the root-idea step yields no pin →
    // selection stays online_first → the LOWER-priority session-origin upgrade applies.
    // (mockIdeaFindFirst default is a plain agent.)
    const sessionOrigin = "conn-session-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      onlineConn({ uuid: sessionOrigin, host: "session-host", cwd: "/session" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: sessionOrigin });

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_verified", entityType: "idea", entityUuid: ideaUuid }),
    );

    // Falls to the session origin (the un-pinned heuristic), NOT online-first.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: sessionOrigin }),
    );
    expect(targetConnectionUuid).toBe(sessionOrigin);
    expect(turn?.status).toBe("pending");
  });

  // ----- a non-lineage entity (e.g. comment) skips the assignment-lineage reads entirely -----

  it("does NOT read Task/Idea/Instance/lineage for a non-lineage entity (mentioned comment) — pin is context-only", async () => {
    mockListConnectionsForAgent.mockResolvedValue([onlineConn()]);

    await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", entityType: "comment", entityUuid: "comment-1" }),
    );

    // task_assigned on a non-lineage entity → no assignment-lineage reads at all.
    expect(mockTaskFindFirst).not.toHaveBeenCalled();
    expect(mockIdeaFindFirst).not.toHaveBeenCalled();
    expect(mockAgentInstanceFindFirst).not.toHaveBeenCalled();
    expect(mockResolveRootIdea).not.toHaveBeenCalled();
  });

  // ----- a task override resolving to a no-info place falls THROUGH to root-idea inherit -----

  it("a Task agent_instance whose place carries no disambiguating info (host '' + cwd null) falls through to root-idea inheritance", async () => {
    // The Task IS pinned to an instance, but that instance resolves to (host '', cwd null) —
    // no disambiguating info → makePinnedTarget returns null → the task override yields no
    // pin and the resolver continues to the root-idea step, which inherits a real instance.
    mockTaskFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: "blank-inst" });
    mockIdeaFindFirst.mockResolvedValue({ assigneeType: "agent_instance", assigneeUuid: "idea-inst" });
    mockAgentInstanceFindFirst.mockImplementation(
      async ({ where }: { where: { uuid: string } }) => {
        if (where.uuid === "blank-inst") return { host: "", cwd: null, agentUuid };
        if (where.uuid === "idea-inst") return { host: ideaHost, cwd: ideaCwd, agentUuid };
        return null;
      },
    );
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      ideaInstanceConn(),
    ]);

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // The blank task override was skipped; the root-idea instance was inherited instead.
    expect(mockResolveRootIdea).toHaveBeenCalledWith(companyUuid, "task", taskUuid);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaConnUuid }),
    );
    expect(targetConnectionUuid).toBe(ideaConnUuid);
  });

  // ----- a HARD idea-inherited pin that is OFFLINE is notify-only, NEVER re-routed -----

  it("an inherited (HARD) idea-instance pin that is OFFLINE is notify-only, suppressWake TRUE, NO re-route", async () => {
    // The inherited idea-instance pin is now HARD (owner choice B): when its instance is
    // offline the wake is offline_pin (notify-only, suppressWake TRUE) even though the agent
    // has another online connection — it is NEVER re-routed to online-first. This INVERTS
    // the former SOFT degrade-to-online-first behavior.
    pinIdeaToInstance(ideaHost, ideaCwd); // same agent → inherited, but offline below
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: ideaConnUuid, host: ideaHost, cwd: ideaCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    // HARD offline pin → notify-only: NO turn, NO re-route to the online-first connection.
    expect(turn).toBeNull();
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    expect(targetConnectionUuid).toBeNull();
    // HARD → notify-only, suppress on every connection.
    expect(suppressWake).toBe(true);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });
});

// ===== Generalized idea-session-origin upgrade (fix-proposal-wake-session-origin) =====
//
// The session-origin upgrade — re-pointing an `online_first` selection to the idea's
// existing DaemonSession origin — used to be gated on `trigger === "elaboration_verified"`
// ONLY, so a proposal_approved / proposal_rejected wake (mapped to task_assigned) fanned out
// to an arbitrary online cwd. It is now generalized to the AUTONOMOUS IDEA-ANCHORED trigger
// family `{ task_assigned, elaboration, elaboration_verified }`, still gated on
// `selection.kind === "online_first"` so it never overrides a hard/soft pin, and STILL
// EXCLUDING `mentioned` (broadcast / no-target contract) and `human_instruction` (owns its
// own directed delivery in daemon-instruction.service).
describe("createTurnAndResolveTarget — generalized idea-session-origin upgrade", () => {
  const ideaOriginConn = "conn-idea-origin";

  // Two online connections; the idea's session lives on the SECOND (not online-first), so a
  // correct upgrade must select it over the first entry.
  function twoOnlineWithIdeaOrigin() {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });
  }

  // ----- proposal_approved / proposal_rejected → directed to the idea session origin -----

  for (const action of ["proposal_approved", "proposal_rejected"]) {
    it(`${action} routes an un-pinned idea's wake to its existing ONLINE session origin (ping + target)`, async () => {
      twoOnlineWithIdeaOrigin();

      const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
        ctx({ action, entityType: "proposal", entityUuid: "proposal-1" }),
      );

      // The session lookup is keyed on the idea anchor derived from the proposal lineage.
      expect(mockDaemonSessionFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyUuid, agentUuid, sessionId: ideaUuid }),
        }),
      );
      // Directed to the idea's existing origin, NOT the online-first entry.
      expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
      );
      expect(mockDeliverTurnPing).toHaveBeenCalledWith(
        expect.objectContaining({ originConnectionUuid: ideaOriginConn, turnUuid: turn?.uuid }),
      );
      expect(targetConnectionUuid).toBe(ideaOriginConn);
      expect(suppressWake).toBe(false);
      expect(mockLoggerError).not.toHaveBeenCalled();
    });
  }

  // ----- idea_claimed (no instance pin) → directed to the idea session origin -----

  it("idea_claimed routes to the idea's existing session origin when the idea has no instance pin", async () => {
    // idea entity, plain-agent assignee (default) → no pin → online_first → upgrade applies.
    twoOnlineWithIdeaOrigin();

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "idea_claimed", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(targetConnectionUuid).toBe(ideaOriginConn);
  });

  // ----- plain idea-anchored task_assigned → directed to the idea session origin -----

  it("a plain idea-anchored task_assigned (task lineage → idea) routes to the idea's session origin", async () => {
    // Task and root idea are both plain agents (defaults) → no pin → online_first → upgrade.
    twoOnlineWithIdeaOrigin();

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", entityType: "task", entityUuid: taskUuid }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(ideaOriginConn);
  });

  // ----- PRIORITY PRESERVED: an instance pin still beats the session-origin upgrade -----

  it("an instance-pinned idea takes the pin over the session origin for proposal_approved (upgrade skipped)", async () => {
    // The root idea is pinned to an ONLINE instance; its existing session lives on a DIFFERENT
    // online connection. The pin must win — selection is already `directed` so the upgrade is
    // skipped (it only runs in the online_first branch).
    const pinnedHost = "pin-host";
    const pinnedCwd = "/home/u/dev/pinned";
    const pinnedConnUuid = "conn-pinned";
    pinIdeaToInstance(pinnedHost, pinnedCwd);
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
      onlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "proposal_approved", entityType: "proposal", entityUuid: "proposal-1" }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
  });

  // ----- FALLBACKS: no session / offline origin → Step 4b narrow to online-first (directed) -----

  it("proposal_approved with NO existing idea session and TWO online connections is notify-only (proposal-review ambiguity suppression, idea 146a7a9b)", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);
    // Default mockDaemonSessionFindFirst → null (no existing idea session) → step 4 declines.
    // The proposal-review carve-out (step 4a-bis) now SUPPRESSES on ≥2 online instead of the
    // step-4b narrow to first-online (the removed cwd picker's arbitrary pick — the owner
    // rejected auto-picking a cwd at the approve/reject gate).

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "proposal_approved", entityType: "proposal", entityUuid: "proposal-1" }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(suppressWake).toBe(true);
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
  });

  it("proposal_approved whose idea session origin is OFFLINE narrows to online-first, NOT the dead origin (Step 4b)", async () => {
    const onlineFirst = "conn-online-first";
    const offlineOrigin = "conn-idea-origin-offline";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: offlineOrigin, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: offlineOrigin });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "proposal_approved", entityType: "proposal", entityUuid: "proposal-1" }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalled();
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(targetConnectionUuid).not.toBe(offlineOrigin);
  });

  // ----- NO-LINEAGE: a standalone task_assigned (directIdeaUuid null) still narrows (Step 4b
  // keys on the entity, not an idea anchor) — the step-4 idea-origin null-guard is unaffected. -----

  it("a standalone task_assigned with NO idea lineage (directIdeaUuid null) narrows to online-first (Step 4b, ad-hoc entity)", async () => {
    // The entity resolves to no idea anchor, so resolveIdeaSessionOriginTarget's null-guard
    // short-circuits step 4; Step 4b still narrows the ad-hoc entity wake to one connection so
    // the same agent's other connections don't each pick up the standalone task.
    mockResolveDirectIdeaUuid.mockResolvedValue(null);
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", entityType: "task", entityUuid: taskUuid }),
    );

    expect(turn?.status).toBe("pending");
    // Ad-hoc session keyed on the entity uuid (directIdeaUuid null → no re-point), narrowed
    // to online-first and directed there.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: taskUuid, directIdeaUuid: null, originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
  });

  // ----- EXCLUSION: human_instruction is NOT upgraded; mentioned IS now upgraded -----

  it("an un-pinned mentioned wake IS redirected to the idea session origin (mention-wake-respect-pinned-cwd)", async () => {
    // mention-wake-respect-pinned-cwd: `mentioned` now joins the residual upgrade family, so an
    // un-pinned mention whose idea has an ONLINE session origin is directed there rather than to
    // the raw online-first connection. (A pinned mention still short-circuits as a HARD pin.)
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalled();
    expect(targetConnectionUuid).toBe(ideaOriginConn);
  });

  it("a human_instruction wake is NOT upgraded to the idea session origin even when one exists", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "human_instruction", entityType: "idea", entityUuid: ideaUuid, instructionText: "do it" }),
    );

    // human_instruction resolves its own delivery elsewhere; the chokepoint must not upgrade it.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    expect(targetConnectionUuid).toBeNull();
  });
});

// ===== Project-owner fixed-cwd fallback (idea 5b8ee573 / project-cwd-anchoring) =====
//
// The autonomous wake path now honors the AGENT OWNER's fixed project cwd as the online-first
// REPLACEMENT — applied in createTurnAndResolveTarget AFTER the idea-session-origin upgrade and
// gated on `selection.kind === "online_first"`. Precedence: instance pin → online session-origin
// (b729713b) → project-owner pin (this) → raw online-first. Strict offline (owner Q3): an offline
// pinned cwd is offline_pin (suppressWake, notify-only), never re-routed.
describe("createTurnAndResolveTarget — project-owner fixed-cwd fallback (idea 5b8ee573)", () => {
  const ownerUuid = "owner-0000-0000-0000-000000000001";
  const projectUuid = "project-0000-0000-0000-000000000001";
  const projHost = "proj-host";
  const projCwd = "/home/u/dev/project-cwd";
  const projConnUuid = "conn-project-pin";

  it("targets the agent-owner's fixed project cwd instead of the first online cwd (project-pin hit)", async () => {
    // Plain-agent task, no idea session → selection stays online_first. The owner pinned a
    // project cwd that is ONLINE (but NOT the online-first entry) → the wake targets it.
    mockAgentFindFirst.mockResolvedValue({ ownerUuid });
    mockPreferenceFindFirst.mockResolvedValue({ host: projHost, cwd: projCwd });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: projConnUuid, host: projHost, cwd: projCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", projectUuid }),
    );

    // The owner's pin is read for (owner, project, agent)...
    expect(mockAgentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ uuid: agentUuid, companyUuid }) }),
    );
    expect(mockPreferenceFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userUuid: ownerUuid, projectUuid, agentUuid, companyUuid }),
      }),
    );
    // ...and the wake is directed to the pinned cwd, NOT the online-first entry.
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: projConnUuid }),
    );
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: "conn-online-first" }),
    );
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: projConnUuid, turnUuid: turn?.uuid }),
    );
    expect(targetConnectionUuid).toBe(projConnUuid);
    expect(suppressWake).toBe(false);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("an ONLINE idea-session-origin OUTRANKS the project pin (live conversation is never rerouted)", async () => {
    // The idea already has an online session-origin on cwd A → the session-origin upgrade fires
    // FIRST (selection becomes directed), so the project pin (cwd B) is never even consulted.
    const ideaOriginConn = "conn-idea-origin";
    mockAgentFindFirst.mockResolvedValue({ ownerUuid });
    mockPreferenceFindFirst.mockResolvedValue({ host: projHost, cwd: projCwd });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-idea", cwd: "/home/u/dev/idea" }),
      onlineConn({ uuid: projConnUuid, host: projHost, cwd: projCwd }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", projectUuid }),
    );

    // Directed to the live session origin (cwd A), NOT the project pin (cwd B).
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
    expect(targetConnectionUuid).toBe(ideaOriginConn);
    // The project pin is never consulted once the session-origin upgrade wins.
    expect(mockPreferenceFindFirst).not.toHaveBeenCalled();
  });

  it("strict offline: an offline project-pinned cwd is notify-only (suppressWake), never re-routed", async () => {
    // The owner's pinned cwd is OFFLINE while the agent is online elsewhere. Per owner Q3 the
    // wake must NOT re-route — it becomes offline_pin (suppressWake TRUE, no turn, no ping).
    mockAgentFindFirst.mockResolvedValue({ ownerUuid });
    mockPreferenceFindFirst.mockResolvedValue({ host: projHost, cwd: projCwd });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-elsewhere", host: "host-A", cwd: "/home/u/dev/a" }),
      offlineConn({ uuid: projConnUuid, host: projHost, cwd: projCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", projectUuid }),
    );

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(suppressWake).toBe(true);
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockDeliverTurnPing).not.toHaveBeenCalled();
    // Crucially, it did NOT re-route to the online-elsewhere connection.
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: "conn-online-elsewhere" }),
    );
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("no owner preference → project pin declines → Step 4b narrows to online-first (directed)", async () => {
    // The owner has NO fixed project cwd for this (project, agent) → makePinnedTarget yields
    // null → selection stays online_first, and Step 4b then narrows it to the single online
    // connection (directed).
    mockAgentFindFirst.mockResolvedValue({ ownerUuid });
    mockPreferenceFindFirst.mockResolvedValue(null);
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", projectUuid }),
    );

    expect(mockPreferenceFindFirst).toHaveBeenCalled();
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    // Project pin declined → Step 4b narrows to the deterministic online-first connection.
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
  });

  it("agent with no owner → project pin skipped → Step 4b narrows to online-first (no preference read)", async () => {
    mockAgentFindFirst.mockResolvedValue({ ownerUuid: null });
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", projectUuid }),
    );

    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
    expect(targetConnectionUuid).toBe(onlineFirst);
    // No owner → the preference is never queried.
    expect(mockPreferenceFindFirst).not.toHaveBeenCalled();
  });
});

// ===== Un-pinned @mention residual cwd upgrades (mention-wake-respect-pinned-cwd) =====
//
// An un-pinned `mentioned` wake for which mention.service resolved NO pin at creation time
// (no explicit (host,cwd) in the markup, not the direct idea's instance assignee, and no
// mentioner-owner project-fixed cwd → nothing threaded onto the context) must now walk the
// SAME residual ladder as `task_assigned`: idea session-origin upgrade → agent-owner project
// pin → online-first. A pinned mention, human_instruction, and the no-session/no-pref case
// are unchanged. These four+ cases are the T1 characterization + the RED target behavior.
describe("createTurnAndResolveTarget — un-pinned @mention residual cwd upgrades", () => {
  it("upgrades an un-pinned mention to the root idea's ONLINE session origin (aligned with task_assigned)", async () => {
    const originConn = "conn-idea-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/a" }),
      onlineConn({ uuid: originConn, host: "host-B", cwd: "/idea-home" }),
    ]);
    // The mention's idea has an existing daemon session whose origin is the 2nd (not-first) conn.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: sessionUuid,
      originConnectionUuid: originConn,
    });

    const result = await createTurnAndResolveTarget(
      ctx({ action: "mentioned", entityType: "idea", entityUuid: ideaUuid }),
    );

    // Directed to the idea's session origin, NOT the raw online-first connection.
    expect(result.targetConnectionUuid).toBe(originConn);
    expect(mockDeliverTurnPing).toHaveBeenCalled();
  });

  it("falls back to the mentioned agent's owner project pin when there is no idea session (step 4a)", async () => {
    const pinnedConn = "conn-owner-pin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/a" }),
      onlineConn({ uuid: pinnedConn, host: "owner-host", cwd: "/owner/cwd" }),
    ]);
    mockDaemonSessionFindFirst.mockResolvedValue(null); // no idea session → step 4a applies
    mockPreferenceFindFirst.mockResolvedValue({ host: "owner-host", cwd: "/owner/cwd" });

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        projectUuid: "project-1",
      }),
    );

    expect(result.targetConnectionUuid).toBe(pinnedConn);
    expect(mockPreferenceFindFirst).toHaveBeenCalled();
  });

  it("narrows to online-first for an un-pinned mention with no idea session and no owner project pin (Step 4b)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/b" }),
    ]);
    // Defaults: no session (mockDaemonSessionFindFirst → null), no preference → steps 4/4a
    // decline, so Step 4b narrows the un-pinned mention to the deterministic online-first
    // connection (a pinned mention would have short-circuited as a HARD pin in step 3).

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        projectUuid: "project-1",
      }),
    );

    expect(result.targetConnectionUuid).toBe(onlineFirst);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: result.turn?.uuid }),
    );
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
  });

  it("an explicit-pin mention still resolves as a HARD pin and SKIPS the residual upgrade", async () => {
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-pin", host: "pin-host", cwd: "/pin/cwd" }),
      onlineConn({ uuid: "conn-idea-origin", host: "host-B", cwd: "/idea-home" }),
    ]);
    // Even with an online idea session origin present, the explicit pin wins.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: sessionUuid,
      originConnectionUuid: "conn-idea-origin",
    });

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        pinnedHost: "pin-host",
        pinnedCwd: "/pin/cwd",
      }),
    );

    expect(result.targetConnectionUuid).toBe("conn-pin");
  });

  it("does NOT apply the residual upgrade to a human_instruction wake (still excluded)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/a" }),
      onlineConn({ uuid: "conn-idea-origin", host: "host-B", cwd: "/idea-home" }),
    ]);
    // An idea session origin AND an owner project pin both exist, but neither must apply.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: sessionUuid,
      originConnectionUuid: "conn-idea-origin",
    });
    mockPreferenceFindFirst.mockResolvedValue({ host: "host-B", cwd: "/idea-home" });

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "human_instruction",
        entityType: "idea",
        entityUuid: ideaUuid,
        instructionText: "do the thing",
        projectUuid: "project-1",
      }),
    );

    // human_instruction owns its own target resolution → stays online-first here.
    expect(result.targetConnectionUuid).toBeNull();
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst }),
    );
  });

  it("regresses an un-pinned mention to the MENTIONER-owner project-fixed pin OVER an existing session-origin (owner regression e40f2b2c / RETEST-C)", async () => {
    // CONTRAST with the step-4a project-owner FALLBACK (see "an ONLINE idea-session-origin
    // OUTRANKS the project pin"), where a live session-origin beats the project pin. HERE
    // mention.service pre-resolved the MENTIONER-owner's project-fixed cwd and threaded it as
    // `resolvedCwdSource: "project_fixed"` — that is a HARD pin resolved at step 1, so it MUST
    // beat the session-origin upgrade. Live repro (RETEST-C): an un-pinned @Codex on a project
    // pinned to ai-pm, while the idea's Codex session-origin was on strands, woke Codex in ai-pm
    // (the project pin), NOT strands.
    const projConn = "conn-project-pin-aipm";
    const sessionOriginConn = "conn-session-strands";
    mockListConnectionsForAgent.mockResolvedValue([
      // The idea's existing session-origin (strands) is listed FIRST — a session-origin
      // upgrade, had it wrongly fired, would have picked this.
      onlineConn({ uuid: sessionOriginConn, host: "host-strands", cwd: "/home/u/dev/strands" }),
      onlineConn({ uuid: projConn, host: "host-aipm", cwd: "/home/u/dev/ai-pm" }),
    ]);
    // Codex's idea session currently lives on the strands connection.
    mockDaemonSessionFindFirst.mockResolvedValue({
      uuid: sessionUuid,
      originConnectionUuid: sessionOriginConn,
    });

    const result = await createTurnAndResolveTarget(
      ctx({
        action: "mentioned",
        entityType: "idea",
        entityUuid: ideaUuid,
        projectUuid: "project-1",
        // mention.service pre-resolved the mentioner-owner's project-fixed cwd (ai-pm).
        resolvedCwdSource: "project_fixed",
        resolvedCwdHost: "host-aipm",
        resolvedRuntimeCwd: "/home/u/dev/ai-pm",
      }),
    );

    // Directed to the PROJECT pin (ai-pm), NOT the strands session-origin.
    expect(result.targetConnectionUuid).toBe(projConn);
    expect(result.runtimeCwd).toBe("/home/u/dev/ai-pm");
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: projConn, runtimeCwd: "/home/u/dev/ai-pm" }),
    );
    // The session-origin upgrade MUST have been skipped (a HARD project_fixed pin resolved first).
    expect(mockResolveOrCreateSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: sessionOriginConn }),
    );
  });
});

// ===== Step 4b — single-active-session narrow (idea 62920792) =====
//
// The load-bearing guarantee: when NO instance pin (step 3), NO online idea session-origin
// (step 4), and NO project-owner cwd pin (step 4a) narrows an autonomous idea-anchored wake,
// Step 4b deterministically narrows it to ONE online connection so the same agent's other
// connections don't each wake and duplicate work. Convergence relies on the connection list
// being stably ordered (listConnectionsForAgent → sortConnectionViews) — these tests assert
// that two wakes for the same (agent, idea) resolve to the SAME connection.
describe("createTurnAndResolveTarget — Step 4b single-active-session narrow", () => {
  it("two wakes for the same (agent, idea) against the same online set converge on the SAME connection", async () => {
    // The exact bug: two concurrent sessions of one agent both advancing one idea. With no
    // pin/origin, both must resolve to the same narrowed target so only one connection wakes.
    const connections = [
      onlineConn({ uuid: "conn-A", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-B", host: "host-B", cwd: "/home/u/dev/b" }),
    ];
    mockListConnectionsForAgent.mockResolvedValue(connections);
    // No idea session yet, no project pin → both wakes fall to Step 4b. (`elaboration_answered`
    // is the notification action that maps to the `elaboration` trigger.)

    const first = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_answered", entityType: "idea", entityUuid: ideaUuid }),
    );
    const second = await createTurnAndResolveTarget(
      ctx({ action: "elaboration_answered", entityType: "idea", entityUuid: ideaUuid }),
    );

    expect(first.targetConnectionUuid).not.toBeNull();
    expect(second.targetConnectionUuid).toBe(first.targetConnectionUuid);
  });

  it("narrows to the first ONLINE connection, skipping an offline connection that sorts earlier", async () => {
    // Determinism is "online-first", not merely "first row": an offline connection at the head
    // of the list must be skipped so the narrow lands on a wakeable connection.
    const onlineTarget = "conn-online";
    mockListConnectionsForAgent.mockResolvedValue([
      offlineConn({ uuid: "conn-offline", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: onlineTarget, host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(targetConnectionUuid).toBe(onlineTarget);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineTarget, turnUuid: turn?.uuid }),
    );
  });

  it("with exactly ONE online connection, narrows to itself (directed, not a broadcast)", async () => {
    const only = "conn-only";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: only, host: "host-A", cwd: "/home/u/dev/a" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned" }),
    );

    expect(targetConnectionUuid).toBe(only);
    expect(suppressWake).toBe(false);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: only, turnUuid: turn?.uuid }),
    );
  });
});

// ===== Step 4a-bis — proposal-review ambiguity suppression (idea 146a7a9b) =====
//
// Approving / rejecting a proposal in the UI must resolve the assignee wake WITHOUT a cwd
// picker (the client dialog is removed). The server carve-out sits BETWEEN step 4a (project-
// owner pin) and step 4b (single-active narrow): for a `proposal_approved` / `proposal_rejected`
// wake that is STILL `online_first` after steps 3/4/4a (no instance/mention pin, no online idea
// session-origin, no agent-owner project cwd pin), it wakes ONLY when the online target is
// unambiguous — exactly one online connection (falls through to step 4b, directed) — and
// SUPPRESSES (notify-only, offline-pin-shaped result) when two-or-more connections are online.
// It NEVER narrows to an arbitrary first-online (the removed dialog's job), NEVER persists a
// durable idea pin, and is gated on `ctx.action` so it carves out ONLY the two proposal actions.
describe("createTurnAndResolveTarget — proposal-review ambiguity suppression (idea 146a7a9b)", () => {
  // A proposal entity: its lineage resolves to the canonical idea anchor (default
  // mockResolveRootIdea / mockResolveDirectIdeaUuid → ideaUuid, a plain-agent idea → no pin).
  const proposalCtx = (overrides: Partial<WakeNotificationContext> = {}) =>
    ctx({ entityType: "proposal", entityUuid: "proposal-1", ...overrides });

  // ----- ≥2 online, no pin → notify-only (SUPPRESS) for approve AND reject -----

  for (const action of ["proposal_approved", "proposal_rejected"]) {
    it(`${action} with no pin and TWO online connections is notify-only (suppressWake, no turn, no pin persisted)`, async () => {
      mockListConnectionsForAgent.mockResolvedValue([
        onlineConn({ uuid: "conn-A", host: "host-A", cwd: "/home/u/dev/a" }),
        onlineConn({ uuid: "conn-B", host: "host-B", cwd: "/home/u/dev/b" }),
      ]);
      // Defaults: proposal lineage → ideaUuid (plain agent, no instance pin), no idea session
      // origin (mockDaemonSessionFindFirst → null), projectUuid unset → step 4a skipped.

      const { turn, targetConnectionUuid, runtimeCwd, suppressWake } =
        await createTurnAndResolveTarget(proposalCtx({ action }));

      // Offline-pin-shaped result: NO turn, NO target, suppressWake TRUE (every connection
      // suppresses its broadcast copy via cli/event-router.mjs). The notification stands.
      expect(turn).toBeNull();
      expect(targetConnectionUuid).toBeNull();
      expect(runtimeCwd).toBeNull();
      expect(suppressWake).toBe(true);
      // Ambiguity suppression, NOT the step-4b narrow: no connection is woken.
      expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
      expect(mockCreatePendingTurn).not.toHaveBeenCalled();
      expect(mockDeliverTurnPing).not.toHaveBeenCalled();
      // The server NEVER writes a durable idea/instance pin (no session re-point either).
      expect(mockDaemonSessionUpdate).not.toHaveBeenCalled();
      // Notify-only is normal, not an error.
      expect(mockLoggerError).not.toHaveBeenCalled();
    });
  }

  // ----- exactly 1 online, no pin → directed to it (falls through to step 4b) -----

  for (const action of ["proposal_approved", "proposal_rejected"]) {
    it(`${action} with no pin and EXACTLY ONE online connection is directed to it (turn created, no pin persisted)`, async () => {
      const only = "conn-only";
      mockListConnectionsForAgent.mockResolvedValue([
        onlineConn({ uuid: only, host: "host-A", cwd: "/home/u/dev/a" }),
      ]);

      const { turn, targetConnectionUuid, suppressWake } =
        await createTurnAndResolveTarget(proposalCtx({ action }));

      // Exactly one online → unambiguous → step 4b promotes online_first → directed on it.
      expect(turn?.status).toBe("pending");
      expect(targetConnectionUuid).toBe(only);
      expect(suppressWake).toBe(false);
      expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({ originConnectionUuid: only }),
      );
      expect(mockDeliverTurnPing).toHaveBeenCalledWith(
        expect.objectContaining({ originConnectionUuid: only, turnUuid: turn?.uuid }),
      );
      // No durable idea pin is persisted for the single-online wake.
      expect(mockDaemonSessionUpdate).not.toHaveBeenCalled();
    });
  }

  // ----- Regression: any resolved pin/origin still directs the wake (block skipped) -----

  it("proposal_approved with an ONLINE idea instance pin is directed to the pin (new block skipped)", async () => {
    const pinnedHost = "pin-host";
    const pinnedCwd = "/home/u/dev/pinned";
    const pinnedConnUuid = "conn-pinned";
    // The root idea is pinned to a same-agent instance → resolvePinnedTarget (step 3) resolves
    // it, selection is `directed` BEFORE the new online_first-gated block.
    pinIdeaToInstance(pinnedHost, pinnedCwd);
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "x", cwd: "/x" }),
      onlineConn({ uuid: pinnedConnUuid, host: pinnedHost, cwd: pinnedCwd }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } =
      await createTurnAndResolveTarget(proposalCtx({ action: "proposal_approved" }));

    // Directed to the pin even though 2 connections are online — the suppression block only
    // fires on `online_first`.
    expect(targetConnectionUuid).toBe(pinnedConnUuid);
    expect(suppressWake).toBe(false);
    expect(turn?.status).toBe("pending");
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: pinnedConnUuid }),
    );
  });

  it("proposal_approved with an ONLINE idea session-origin is directed there (new block skipped)", async () => {
    const ideaOriginConn = "conn-idea-origin";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: ideaOriginConn, host: "host-B", cwd: "/home/u/dev/idea" }),
    ]);
    // The idea already has an online session origin → step 4 upgrades selection to `directed`.
    mockDaemonSessionFindFirst.mockResolvedValue({ originConnectionUuid: ideaOriginConn });

    const { targetConnectionUuid, suppressWake } =
      await createTurnAndResolveTarget(proposalCtx({ action: "proposal_approved" }));

    expect(targetConnectionUuid).toBe(ideaOriginConn);
    expect(suppressWake).toBe(false);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: ideaOriginConn }),
    );
  });

  it("proposal_approved with an agent-owner project-fixed cwd is directed there (new block skipped)", async () => {
    const projHost = "proj-host";
    const projCwd = "/home/u/dev/project-cwd";
    const projConnUuid = "conn-project-pin";
    const projectUuid = "project-x";
    mockAgentFindFirst.mockResolvedValue({ ownerUuid: "owner-1" });
    mockPreferenceFindFirst.mockResolvedValue({ host: projHost, cwd: projCwd });
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: "conn-online-first", host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: projConnUuid, host: projHost, cwd: projCwd }),
    ]);
    // No idea session origin (default null) → step 4 declines; step 4a resolves the project pin
    // to `directed` BEFORE the new block, so it is skipped even with 2 connections online.

    const { targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      proposalCtx({ action: "proposal_approved", projectUuid }),
    );

    expect(targetConnectionUuid).toBe(projConnUuid);
    expect(suppressWake).toBe(false);
    expect(mockResolveOrCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: projConnUuid }),
    );
  });

  it("proposal_approved for a fully-offline agent yields none (no turn, suppressWake FALSE)", async () => {
    // No online connection at all → selection is `none`, not `online_first`, so the new block
    // is skipped and the fully-offline notify-only path runs (suppressWake stays FALSE — nobody
    // is connected to suppress; distinct from the ≥2-online ambiguity suppression).
    mockListConnectionsForAgent.mockResolvedValue([
      offlineConn({ uuid: "conn-offline", host: "host-A", cwd: "/home/u/dev/a" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } =
      await createTurnAndResolveTarget(proposalCtx({ action: "proposal_approved" }));

    expect(turn).toBeNull();
    expect(targetConnectionUuid).toBeNull();
    expect(suppressWake).toBe(false);
    expect(mockResolveOrCreateSession).not.toHaveBeenCalled();
    expect(mockCreatePendingTurn).not.toHaveBeenCalled();
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  // ----- Control: the carve-out is gated on ctx.action — non-proposal wakes still narrow -----

  it("control: a NON-proposal task_assigned with no pin and TWO online connections still narrows to exactly one (single-active intact)", async () => {
    const onlineFirst = "conn-online-first";
    mockListConnectionsForAgent.mockResolvedValue([
      onlineConn({ uuid: onlineFirst, host: "host-A", cwd: "/home/u/dev/a" }),
      onlineConn({ uuid: "conn-second", host: "host-B", cwd: "/home/u/dev/b" }),
    ]);

    const { turn, targetConnectionUuid, suppressWake } = await createTurnAndResolveTarget(
      ctx({ action: "task_assigned", entityType: "task", entityUuid: taskUuid }),
    );

    // task_assigned is NOT a proposal-review action → the carve-out is skipped and Step 4b
    // narrows to the deterministic online-first connection (directed), NOT suppressed.
    expect(turn?.status).toBe("pending");
    expect(targetConnectionUuid).toBe(onlineFirst);
    expect(suppressWake).toBe(false);
    expect(mockDeliverTurnPing).toHaveBeenCalledWith(
      expect.objectContaining({ originConnectionUuid: onlineFirst, turnUuid: turn?.uuid }),
    );
  });
});
