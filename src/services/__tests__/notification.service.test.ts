import { describe, it, expect, vi, beforeEach } from "vitest";

// ===== Prisma mock =====
const mockPrisma = vi.hoisted(() => ({
  agent: { findFirst: vi.fn() },
  comment: { findMany: vi.fn() },
  proposal: { findMany: vi.fn() },
  task: { findMany: vi.fn() },
  elaborationRound: { findMany: vi.fn() },
  notification: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    updateMany: vi.fn(),
  },
  notificationPreference: {
    findUnique: vi.fn(),
    create: vi.fn(),
    upsert: vi.fn(),
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const mockEventBus = vi.hoisted(() => ({
  emit: vi.fn(),
  emitChange: vi.fn(),
}));
vi.mock("@/lib/event-bus", () => ({ eventBus: mockEventBus }));

// Mock the wake-notification → DaemonSessionTurn bridge so this suite stays focused on
// the notification chokepoint itself (the bridge's own action→trigger / instruction /
// directed-delivery / failure-isolation behavior is exhaustively covered in
// notification-turn.test.ts). Mocking it also keeps the daemon-session / connection /
// lineage chains out of this unit test. The chokepoint uses the richer
// `createTurnAndResolveTarget` (returns `{ turn, targetConnectionUuid }`) so the SSE event
// can stamp the directed target; we assert the chokepoint INVOKES it per created
// notification and threads its `targetConnectionUuid` onto the emitted event.
const mockCreateTurnAndResolveTarget = vi.hoisted(() => vi.fn());
vi.mock("@/services/notification-turn", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/notification-turn")>(),
  createTurnAndResolveTarget: mockCreateTurnAndResolveTarget,
}));

// formatNotifications resolves a TASK wake's direct containing idea via the shared lineage
// resolver (a Task has no `ideaUuid` column; the direct idea is the FIRST idea node, which is
// also the idea-anchored DaemonSession's business key). Mocked so this suite stays a focused
// unit test — the resolver itself is covered in daemon-session/lineage suites.
const mockResolveDirectIdeaUuid = vi.hoisted(() => vi.fn());
vi.mock("@/services/daemon-session.service", () => ({
  resolveDirectIdeaUuid: mockResolveDirectIdeaUuid,
}));

const mockResolveResourceOrchestrator = vi.hoisted(() => vi.fn());
const mockResolveWakerSessionAnchor = vi.hoisted(() => vi.fn());
vi.mock("@/services/orchestrator.service", () => ({
  resolveResourceOrchestrator: mockResolveResourceOrchestrator,
  resolveWakerSessionAnchor: mockResolveWakerSessionAnchor,
}));

// Project-access recipient filter (private projects). Identity by default; the
// "project-access choke point" block opts into dropping recipients.
const mockFilterRecipients = vi.hoisted(() => vi.fn());
const mockAccessibleProjectUuids = vi.hoisted(() => vi.fn());
vi.mock("@/services/project-access.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/project-access.service")>();
  return {
    ...actual,
    filterRecipientsByProjectAccess: mockFilterRecipients,
    accessibleProjectUuids: mockAccessibleProjectUuids,
  };
});

import {
  create,
  createBatch,
  createReturningTurn,
  filterNotificationsByProjectAccess,
  list,
  markRead,
  markAllRead,
  getUnreadCount,
  archive,
  emitAgentCheckin,
  resolveStillPending,
  getPreferences,
  updatePreferences,
} from "@/services/notification.service";

// ===== Helpers =====
const now = new Date("2026-03-13T00:00:00Z");
const companyUuid = "company-0000-0000-0000-000000000001";
const recipientUuid = "user-0000-0000-0000-000000000001";
const notifUuid = "notif-0000-0000-0000-000000000001";

function makeNotifParams(overrides: Record<string, unknown> = {}) {
  return {
    companyUuid,
    projectUuid: "project-0000-0000-0000-000000000001",
    recipientType: "user",
    recipientUuid,
    entityType: "task",
    entityUuid: "task-0000-0000-0000-000000000001",
    entityTitle: "Test Task",
    projectName: "Test Project",
    action: "assigned",
    message: "You were assigned to a task",
    actorType: "agent",
    actorUuid: "agent-0000-0000-0000-000000000001",
    actorName: "PM Agent",
    ...overrides,
  };
}

function makeNotifRecord(overrides: Record<string, unknown> = {}) {
  return {
    uuid: notifUuid,
    ...makeNotifParams(),
    readAt: null,
    archivedAt: null,
    createdAt: now,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The bridge resolves to no turn + no directed target by default — its real behavior is
  // tested separately; here we only care that the chokepoint calls it and threads the
  // resolved target onto the SSE event.
  mockCreateTurnAndResolveTarget.mockResolvedValue({
    turn: null,
    targetConnectionUuid: null,
    suppressWake: false,
  });
  mockResolveResourceOrchestrator.mockResolvedValue(null);
  // The waker-session anchor resolver is exercised via its own suite; here default it to no
  // anchor and to a task→idea resolution that resolves, so the wiring path runs without
  // asserting an anchor unless a test opts in.
  mockResolveWakerSessionAnchor.mockResolvedValue(null);
  mockResolveDirectIdeaUuid.mockResolvedValue("idea-from-task");
  mockFilterRecipients.mockImplementation(async (_c: string, _p: string, r: unknown[]) => r);
  mockAccessibleProjectUuids.mockResolvedValue(["project-0000-0000-0000-000000000001"]);
  mockPrisma.agent.findFirst.mockResolvedValue({ ownerUuid: recipientUuid, roles: ["developer_agent"], permissions: [] });
  mockPrisma.notification.findMany.mockResolvedValue([]);
  mockPrisma.comment.findMany.mockResolvedValue([]);
});

// ===== create =====
describe("create", () => {
  it("should create notification and emit SSE event", async () => {
    const record = makeNotifRecord();
    mockPrisma.notification.create.mockResolvedValue(record);
    mockPrisma.notification.count.mockResolvedValue(5);

    const result = await create(makeNotifParams());

    expect(result.uuid).toBe(notifUuid);
    expect(result.readAt).toBeNull();
    expect(result.createdAt).toBe(now.toISOString());
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({ type: "new_notification", unreadCount: 5 })
    );
  });

  it("should persist instructionText (write-once denormalized copy) and pass it to the turn bridge", async () => {
    const params = makeNotifParams({
      recipientType: "agent",
      recipientUuid: "agent-0000-0000-0000-000000000099",
      action: "human_instruction",
      instructionText: "Please refactor the auth module",
    });
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(params));
    mockPrisma.notification.count.mockResolvedValue(1);

    await create(params);

    // The denormalized copy is written onto the notification row.
    expect(mockPrisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          instructionText: "Please refactor the auth module",
        }),
      })
    );
    // The chokepoint invokes the bridge with the full params (incl. instructionText).
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "human_instruction",
        instructionText: "Please refactor the auth module",
      })
    );
  });

  it("should default instructionText to null when absent", async () => {
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);

    await create(makeNotifParams());

    expect(mockPrisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ instructionText: null }),
      })
    );
  });

  it("should invoke the turn bridge once after creating the notification", async () => {
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);

    await create(makeNotifParams());

    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledTimes(1);
  });

  it("threads the resolved directed targetConnectionUuid onto the SSE event (transport-only)", async () => {
    // A pinned/directed wake resolves to a target connection; the chokepoint must stamp it
    // on the `new_notification` event so non-target daemons can suppress their broadcast
    // copy. An un-pinned wake (default mock) stamps null.
    const record = makeNotifRecord();
    mockPrisma.notification.create.mockResolvedValue(record);
    mockPrisma.notification.count.mockResolvedValue(0);
    mockCreateTurnAndResolveTarget.mockResolvedValue({
      turn: { uuid: "turn-1" },
      targetConnectionUuid: "conn-target-1",
      suppressWake: false,
    });

    await create(makeNotifParams());

    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({
        type: "new_notification",
        targetConnectionUuid: "conn-target-1",
        suppressWake: false,
      })
    );
  });

  it("stamps targetConnectionUuid: null on the SSE event for an un-pinned wake", async () => {
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);
    // Default mock → { turn: null, targetConnectionUuid: null, suppressWake: false }.

    await create(makeNotifParams());

    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({
        type: "new_notification",
        targetConnectionUuid: null,
        suppressWake: false,
      })
    );
  });

  it("stamps suppressWake: true (with null target) on the SSE event for an OFFLINE-PIN wake", async () => {
    // The offline-pin discriminator on the transport: a pin matched no online connection →
    // no turn, no target, but suppressWake TRUE so every daemon suppresses (Q2 notify-only)
    // instead of treating it as un-pinned and re-waking online-first.
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);
    mockCreateTurnAndResolveTarget.mockResolvedValue({
      turn: null,
      targetConnectionUuid: null,
      suppressWake: true,
    });

    await create(makeNotifParams());

    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({
        type: "new_notification",
        targetConnectionUuid: null,
        suppressWake: true,
      })
    );
  });

  it("surfaces instructionText in the READ projection so the daemon reads it with no extra fetch (子1)", async () => {
    // The daemon's event-router reads n.instructionText from the chorus_get_notifications
    // result — so the formatted projection MUST carry it through.
    mockPrisma.notification.create.mockResolvedValue(
      makeNotifRecord({ action: "human_instruction", instructionText: "Please rebase onto main" }),
    );
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await create(makeNotifParams());
    expect(result.instructionText).toBe("Please rebase onto main");
  });

  it("defaults the projected instructionText to null for a non-instruction notification", async () => {
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord()); // no instructionText column
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await create(makeNotifParams());
    expect(result.instructionText).toBeNull();
  });

  it("projects direct-resource orchestrator attribution separately from the event actor", async () => {
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);
    mockResolveResourceOrchestrator.mockResolvedValue({
      type: "agent",
      uuid: "agent-orchestrator",
      name: "Coordinator",
    });

    const result = await create(makeNotifParams());

    expect(mockResolveResourceOrchestrator).toHaveBeenCalledWith(
      companyUuid,
      "task",
      "task-0000-0000-0000-000000000001",
    );
    expect(result.actorUuid).toBe("agent-0000-0000-0000-000000000001");
    expect(result.orchestrator).toEqual({
      type: "agent",
      uuid: "agent-orchestrator",
      name: "Coordinator",
    });
  });

  it("should still return the notification when the turn bridge resolves (failure-isolated)", async () => {
    // The bridge never throws (it logs+swallows internally), but assert create() does
    // not depend on the bridge's outcome: the notification is returned regardless.
    mockCreateTurnAndResolveTarget.mockResolvedValue({ turn: null, targetConnectionUuid: null });
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord());
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await create(makeNotifParams());

    expect(result.uuid).toBe(notifUuid);
  });
});

// ===== createBatch =====
describe("createBatch", () => {
  it("persists exact single and batch notification snapshots before publishing recoverable events", async () => {
    const params = makeNotifParams({ recipientType: "agent", recipientUuid: "wake-agent", action: "mentioned" });
    const notifications = ["source-1", "source-2", "source-3"].map((uuid) => makeNotifRecord({ ...params, uuid }));
    mockPrisma.notification.create
      .mockResolvedValueOnce(notifications[0]).mockResolvedValueOnce(notifications[1]).mockResolvedValueOnce(notifications[2]);
    mockPrisma.notification.count.mockResolvedValue(3);
    const persisted = new Set<string>();
    mockCreateTurnAndResolveTarget.mockImplementation(async (context) => {
      const source = context.wakeContext;
      expect(source).toMatchObject({ version: 1, notificationUuid: source.notification.uuid, notification: {
        action: "mentioned", message: params.message, recipientUuid: "wake-agent", entityUuid: params.entityUuid,
      } });
      expect(source.notification).not.toHaveProperty("companyUuid");
      expect(source.notification).not.toHaveProperty("readAt");
      persisted.add(source.notificationUuid);
      return { turn: { uuid: `turn-${source.notificationUuid}` }, wakeContext: source, targetConnectionUuid: "origin", runtimeCwd: null, suppressWake: false };
    });
    mockEventBus.emit.mockImplementation((_channel, event) => {
      expect(persisted.has(event.notificationUuid)).toBe(true);
      expect(event.turnUuid).toBe(`turn-${event.notificationUuid}`);
      expect(event.wakeContext.notificationUuid).toBe(event.notificationUuid);
    });
    try {
      await create(params);
      await createBatch([params, params]);
      expect(mockEventBus.emit).toHaveBeenCalledTimes(3);
      expect(mockEventBus.emit.mock.calls[2][1]).toMatchObject({ wakeRecoveryOnly: true, notificationUuid: "source-3" });
    } finally {
      mockEventBus.emit.mockReset();
    }
  });

  it("gives newly created human instructions a durable recovery-safe context", async () => {
    const params = makeNotifParams({ recipientType: "agent", action: "human_instruction", instructionText: "do the new instruction" });
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(params));
    mockPrisma.notification.count.mockResolvedValue(1);
    await create(params);
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledWith(expect.objectContaining({
      wakeContext: expect.objectContaining({ version: 1, notificationUuid: notifUuid, notification: expect.objectContaining({ instructionText: "do the new instruction" }) }),
    }));
  });

  it("should create multiple notifications and emit per-recipient events", async () => {
    const recipient2 = "user-0000-0000-0000-000000000002";
    const params1 = makeNotifParams();
    const params2 = makeNotifParams({ recipientUuid: recipient2 });

    const record1 = makeNotifRecord();
    const record2 = makeNotifRecord({ uuid: "notif-0000-0000-0000-000000000002", recipientUuid: recipient2 });

    mockPrisma.notification.create
      .mockResolvedValueOnce(record1)
      .mockResolvedValueOnce(record2);
    mockPrisma.notification.count.mockResolvedValue(3);

    const result = await createBatch([params1, params2]);

    expect(result).toHaveLength(2);
    // Two distinct recipients should trigger two emit calls
    expect(mockEventBus.emit).toHaveBeenCalledTimes(2);
  });

  it("should deduplicate recipients and emit once per recipient", async () => {
    const params = makeNotifParams();
    const record = makeNotifRecord();

    mockPrisma.notification.create
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ ...record, uuid: "notif-2" });
    mockPrisma.notification.count.mockResolvedValue(2);

    await createBatch([params, params]);

    // Same recipient => one emit
    expect(mockEventBus.emit).toHaveBeenCalledTimes(1);
  });

  it("resolves orchestrator attribution once for duplicate batch resources", async () => {
    const params = makeNotifParams();
    const record = makeNotifRecord();
    mockPrisma.notification.create
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ ...record, uuid: "notif-2" });
    mockPrisma.notification.count.mockResolvedValue(2);

    await createBatch([params, params]);

    expect(mockResolveResourceOrchestrator).toHaveBeenCalledTimes(1);
    expect(mockResolveResourceOrchestrator).toHaveBeenCalledWith(
      companyUuid,
      "task",
      params.entityUuid,
    );
  });

  it("should invoke the turn bridge once per notification param (not deduped)", async () => {
    const recipient2 = "agent-0000-0000-0000-000000000002";
    const params1 = makeNotifParams({ recipientType: "agent", action: "task_assigned" });
    const params2 = makeNotifParams({
      recipientType: "agent",
      recipientUuid: recipient2,
      action: "mentioned",
    });
    mockPrisma.notification.create
      .mockResolvedValueOnce(makeNotifRecord(params1))
      .mockResolvedValueOnce(makeNotifRecord(params2));
    mockPrisma.notification.count.mockResolvedValue(1);

    await createBatch([params1, params2]);

    // One bridge call per param (the bridge itself decides whether a turn is created).
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledTimes(2);
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({ action: "task_assigned" })
    );
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({ action: "mentioned" })
    );
  });

  it("threads each notification's resolved targetConnectionUuid onto its per-recipient SSE event", async () => {
    // The batch path is what @mentions take, so the directed target must reach the event
    // per recipient. Map each param to its own resolved target by referential identity.
    const recipient2 = "agent-0000-0000-0000-000000000002";
    const params1 = makeNotifParams({ recipientType: "agent", action: "mentioned" });
    const params2 = makeNotifParams({
      recipientType: "agent",
      recipientUuid: recipient2,
      action: "mentioned",
    });
    mockPrisma.notification.create
      .mockResolvedValueOnce(makeNotifRecord(params1))
      .mockResolvedValueOnce(makeNotifRecord(params2));
    mockPrisma.notification.count.mockResolvedValue(1);
    mockCreateTurnAndResolveTarget.mockImplementation(async (p: { recipientUuid: string }) =>
      p.recipientUuid === recipient2
        ? { turn: { uuid: "t2" }, targetConnectionUuid: "conn-for-r2", suppressWake: false }
        : { turn: { uuid: "t1" }, targetConnectionUuid: "conn-for-r1", suppressWake: false },
    );

    await createBatch([params1, params2]);

    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:agent:${recipientUuid}`,
      expect.objectContaining({ targetConnectionUuid: "conn-for-r1", suppressWake: false }),
    );
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:agent:${recipient2}`,
      expect.objectContaining({ targetConnectionUuid: "conn-for-r2", suppressWake: false }),
    );
  });

  it("threads each notification's suppressWake onto its per-recipient SSE event (offline-pin marker)", async () => {
    // The batch path is what @mentions take, so an offline-pin mention must stamp
    // suppressWake:true per recipient so every daemon suppresses (Q2 notify-only).
    const params = makeNotifParams({ recipientType: "agent", action: "mentioned" });
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(params));
    mockPrisma.notification.count.mockResolvedValue(1);
    mockCreateTurnAndResolveTarget.mockResolvedValue({
      turn: null,
      targetConnectionUuid: null,
      suppressWake: true,
    });

    await createBatch([params]);

    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:agent:${recipientUuid}`,
      expect.objectContaining({ targetConnectionUuid: null, suppressWake: true }),
    );
  });

  it("should persist instructionText per notification in the batch", async () => {
    const params = makeNotifParams({
      recipientType: "agent",
      action: "human_instruction",
      instructionText: "do the thing",
    });
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(params));
    mockPrisma.notification.count.mockResolvedValue(1);

    await createBatch([params]);

    expect(mockPrisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ instructionText: "do the thing" }),
      })
    );
  });
});

// ===== waker-session anchor wiring (wake-carry-waker-session-anchor, T1) =====
// ===== project-access choke point =====
describe("project-access choke point", () => {
  const OUTSIDER = "user-outsider";
  beforeEach(() => {
    // Drop the outsider recipient; keep everyone else.
    mockFilterRecipients.mockImplementation(
      async (_c: string, _p: string, r: Array<{ uuid: string }>) => r.filter((x) => x.uuid !== OUTSIDER),
    );
    mockPrisma.notification.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({ ...makeNotifRecord(), ...data }),
    );
    mockPrisma.notification.count.mockResolvedValue(1);
  });

  it("createBatch drops recipients without project access (no row, no wake, no SSE)", async () => {
    const member = makeNotifParams();
    const outsider = makeNotifParams({ recipientUuid: OUTSIDER });
    const result = await createBatch([outsider, member]);

    expect(mockFilterRecipients).toHaveBeenCalledTimes(1);
    expect(mockFilterRecipients).toHaveBeenCalledWith(companyUuid, member.projectUuid, [
      expect.objectContaining({ type: "user", uuid: OUTSIDER }),
      expect.objectContaining({ type: "user", uuid: recipientUuid }),
    ]);
    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.notification.create.mock.calls[0][0].data.recipientUuid).toBe(recipientUuid);
    expect(mockCreateTurnAndResolveTarget).toHaveBeenCalledTimes(1);
    expect(mockEventBus.emit).not.toHaveBeenCalledWith(`notification:user:${OUTSIDER}`, expect.anything());
    expect(result).toHaveLength(1);
  });

  it("createBatch writes nothing when every recipient is filtered out", async () => {
    const result = await createBatch([makeNotifParams({ recipientUuid: OUTSIDER })]);
    expect(result).toEqual([]);
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockCreateTurnAndResolveTarget).not.toHaveBeenCalled();
    expect(mockEventBus.emit).not.toHaveBeenCalled();
  });

  it("filters per project and leaves project-less notifications untouched", async () => {
    const a = makeNotifParams({ projectUuid: "p-a", recipientUuid: OUTSIDER });
    const b = makeNotifParams({ projectUuid: "p-b" });
    const ownerScoped = makeNotifParams({ projectUuid: "", recipientUuid: OUTSIDER });
    const kept = await filterNotificationsByProjectAccess([a, ownerScoped, b]);
    expect(kept).toEqual([ownerScoped, b]);
    expect(mockFilterRecipients).toHaveBeenCalledTimes(2);
    expect(mockFilterRecipients.mock.calls.map((c) => c[1])).toEqual(["p-a", "p-b"]);
  });

  it("create / createReturningTurn reject a project-scoped recipient without access", async () => {
    await expect(create(makeNotifParams({ recipientUuid: OUTSIDER }))).rejects.toMatchObject({
      name: "ProjectAccessDeniedError",
      status: 403,
    });
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockCreateTurnAndResolveTarget).not.toHaveBeenCalled();
  });

  it("createReturningTurn skips the access check for owner-scoped (no project) notifications", async () => {
    const { notification } = await createReturningTurn(
      makeNotifParams({ projectUuid: "", recipientUuid: OUTSIDER }),
    );
    expect(mockFilterRecipients).not.toHaveBeenCalled();
    expect(notification.recipientUuid).toBe(OUTSIDER);
  });
});

describe("wakerSession anchor wiring", () => {
  const waker = "agent-waker-0000-0000-000000000001";

  it("emits the waker-session anchor for an agent-caused idea wake (idea → itself)", async () => {
    const overrides = {
      entityType: "idea",
      entityUuid: "idea-1",
      actorType: "agent",
      actorUuid: waker,
    };
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(overrides));
    mockPrisma.notification.count.mockResolvedValue(0);
    const anchor = { agentUuid: waker, agentName: "Waker", ideaUuid: "idea-1" };
    mockResolveWakerSessionAnchor.mockResolvedValue(anchor);

    const result = await create(makeNotifParams(overrides));

    expect(result.wakerSession).toEqual(anchor);
    expect(mockResolveWakerSessionAnchor).toHaveBeenCalledWith(
      companyUuid,
      waker,
      "idea-1",
    );
    // An idea wake anchors on itself — no lineage resolution at all.
    expect(mockResolveDirectIdeaUuid).not.toHaveBeenCalled();
  });

  it("resolves a task wake's direct containing idea (first idea node, not the root)", async () => {
    const overrides = {
      entityType: "task",
      entityUuid: "task-9",
      actorType: "agent",
      actorUuid: waker,
    };
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(overrides));
    mockPrisma.notification.count.mockResolvedValue(0);
    mockResolveDirectIdeaUuid.mockResolvedValue("idea-of-task");
    const anchor = { agentUuid: waker, agentName: "Waker", ideaUuid: "idea-of-task" };
    mockResolveWakerSessionAnchor.mockResolvedValue(anchor);

    const result = await create(makeNotifParams(overrides));

    // The task's DIRECT idea is resolved once, via the shared resolver that returns the first
    // idea node (never climbing to a parent/container root); the anchor is keyed on it.
    expect(mockResolveDirectIdeaUuid).toHaveBeenCalledTimes(1);
    expect(mockResolveDirectIdeaUuid).toHaveBeenCalledWith(
      companyUuid,
      "task",
      "task-9",
    );
    expect(mockResolveWakerSessionAnchor).toHaveBeenCalledWith(
      companyUuid,
      waker,
      "idea-of-task",
    );
    expect(result.wakerSession).toEqual(anchor);
  });

  it("does not emit a waker anchor for a user-actor wake", async () => {
    const overrides = {
      entityType: "idea",
      entityUuid: "idea-1",
      actorType: "user",
      actorUuid: "user-1",
    };
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(overrides));
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await create(makeNotifParams(overrides));

    expect(result.wakerSession).toBeNull();
    expect(mockResolveWakerSessionAnchor).not.toHaveBeenCalled();
  });

  it("does not emit a waker anchor for a proposal-addressed wake (no idea/task key)", async () => {
    const overrides = {
      entityType: "proposal",
      entityUuid: "proposal-1",
      actorType: "agent",
      actorUuid: waker,
    };
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(overrides));
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await create(makeNotifParams(overrides));

    expect(result.wakerSession).toBeNull();
    expect(mockResolveWakerSessionAnchor).not.toHaveBeenCalled();
    expect(mockResolveDirectIdeaUuid).not.toHaveBeenCalled();
  });

  it("omits the anchor when the waker session is offline or missing (resolver → null)", async () => {
    const overrides = {
      entityType: "idea",
      entityUuid: "idea-1",
      actorType: "agent",
      actorUuid: waker,
    };
    mockPrisma.notification.create.mockResolvedValue(makeNotifRecord(overrides));
    mockPrisma.notification.count.mockResolvedValue(0);
    mockResolveWakerSessionAnchor.mockResolvedValue(null);

    const result = await create(makeNotifParams(overrides));

    expect(mockResolveWakerSessionAnchor).toHaveBeenCalledWith(
      companyUuid,
      waker,
      "idea-1",
    );
    expect(result.wakerSession).toBeNull();
  });

  it("resolves the waker anchor once per distinct (agent, idea) pair across a batch", async () => {
    const params = makeNotifParams({
      recipientType: "agent",
      entityType: "idea",
      entityUuid: "idea-1",
      actorType: "agent",
      actorUuid: waker,
    });
    const record = makeNotifRecord(params);
    mockPrisma.notification.create
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce({ ...record, uuid: "notif-2" });
    mockPrisma.notification.count.mockResolvedValue(1);

    await createBatch([params, params]);

    expect(mockResolveWakerSessionAnchor).toHaveBeenCalledTimes(1);
    expect(mockResolveWakerSessionAnchor).toHaveBeenCalledWith(
      companyUuid,
      waker,
      "idea-1",
    );
  });
});

// ===== list =====
describe("list", () => {
  it("should return paginated notifications with unread count", async () => {
    const record = makeNotifRecord();
    mockPrisma.notification.findMany.mockResolvedValue([record]);
    mockPrisma.notification.count
      .mockResolvedValueOnce(10) // total
      .mockResolvedValueOnce(5); // unreadCount

    const result = await list({
      companyUuid,
      recipientType: "user",
      recipientUuid,
      skip: 0,
      take: 20,
    });

    expect(result.notifications).toHaveLength(1);
    expect(result.total).toBe(10);
    expect(result.unreadCount).toBe(5);
    expect(result.notifications[0].orchestrator).toBeNull();
  });

  it("enriches every listed notification with its directly addressed orchestrator", async () => {
    const taskRecord = makeNotifRecord();
    const duplicateTaskRecord = makeNotifRecord({ uuid: "notif-task-2" });
    const proposalRecord = makeNotifRecord({
      uuid: "notif-proposal",
      entityType: "proposal",
      entityUuid: "proposal-1",
    });
    mockPrisma.notification.findMany.mockResolvedValue([
      taskRecord,
      duplicateTaskRecord,
      proposalRecord,
    ]);
    mockPrisma.notification.count.mockResolvedValue(3);
    mockResolveResourceOrchestrator.mockResolvedValue({
      type: "agent",
      uuid: "agent-orchestrator",
      name: "Coordinator",
    });

    const result = await list({
      companyUuid,
      recipientType: "user",
      recipientUuid,
    });

    expect(result.notifications[0].orchestrator).toEqual({
      type: "agent",
      uuid: "agent-orchestrator",
      name: "Coordinator",
    });
    expect(result.notifications[1].orchestrator).toEqual(
      result.notifications[0].orchestrator,
    );
    expect(result.notifications[2].orchestrator).toBeNull();
    expect(mockResolveResourceOrchestrator).toHaveBeenCalledTimes(1);
    expect(mockResolveResourceOrchestrator).toHaveBeenCalledWith(
      companyUuid,
      "task",
      taskRecord.entityUuid,
    );
  });

  it("should apply unread filter", async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await list({
      companyUuid,
      recipientType: "user",
      recipientUuid,
      readFilter: "unread",
      skip: 0,
      take: 20,
    });

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ readAt: null }),
      })
    );
  });

  it("should apply read filter", async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await list({
      companyUuid,
      recipientType: "user",
      recipientUuid,
      readFilter: "read",
      skip: 0,
      take: 20,
    });

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ readAt: { not: null } }),
      })
    );
  });

  it("should filter by projectUuid when provided", async () => {
    const projectUuid = "project-0000-0000-0000-000000000001";
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await list({
      companyUuid,
      recipientType: "user",
      recipientUuid,
      projectUuid,
      skip: 0,
      take: 20,
    });

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectUuid }),
      })
    );
  });
});

// ===== markRead =====
describe("markRead", () => {
  it("should mark notification as read and emit count update", async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 1 });
    const record = makeNotifRecord({ readAt: now });
    mockPrisma.notification.findFirst.mockResolvedValue(record);
    mockPrisma.notification.count.mockResolvedValue(4);

    const result = await markRead(notifUuid, companyUuid, "user", recipientUuid);

    expect(result.readAt).toBe(now.toISOString());
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({ type: "count_update", unreadCount: 4 })
    );
  });

  it("should throw when notification not found after update", async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.notification.findFirst.mockResolvedValue(null);
    mockPrisma.notification.count.mockResolvedValue(0);

    await expect(markRead(notifUuid, companyUuid, "user", recipientUuid)).rejects.toThrow(
      "Notification not found"
    );
  });
});

// ===== markAllRead =====
describe("markAllRead", () => {
  it("should mark all unread notifications as read", async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 5 });
    mockPrisma.notification.count.mockResolvedValue(0);

    const result = await markAllRead(companyUuid, "user", recipientUuid);

    expect(result.count).toBe(5);
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({ type: "count_update", unreadCount: 0 })
    );
  });

  it("should scope to projectUuid when provided", async () => {
    const projectUuid = "project-0000-0000-0000-000000000001";
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 2 });
    mockPrisma.notification.count.mockResolvedValue(3);

    await markAllRead(companyUuid, "user", recipientUuid, projectUuid);

    expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ projectUuid }),
      })
    );
  });
});

// ===== getUnreadCount =====
describe("getUnreadCount", () => {
  it("should return count of unread non-archived notifications", async () => {
    mockPrisma.notification.count.mockResolvedValue(7);

    const result = await getUnreadCount(companyUuid, "user", recipientUuid);

    expect(result).toBe(7);
    expect(mockPrisma.notification.count).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          readAt: null,
          archivedAt: null,
        }),
      })
    );
  });
});

// ===== archive =====
describe("archive", () => {
  it("should archive notification and emit count update", async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 1 });
    const record = makeNotifRecord({ archivedAt: now });
    mockPrisma.notification.findFirst.mockResolvedValue(record);
    mockPrisma.notification.count.mockResolvedValue(2);

    const result = await archive(notifUuid, companyUuid, "user", recipientUuid);

    expect(result.archivedAt).toBe(now.toISOString());
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${recipientUuid}`,
      expect.objectContaining({ type: "count_update" })
    );
  });

  it("should throw when notification not found after archive", async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.notification.findFirst.mockResolvedValue(null);
    mockPrisma.notification.count.mockResolvedValue(0);

    await expect(archive(notifUuid, companyUuid, "user", recipientUuid)).rejects.toThrow(
      "Notification not found"
    );
  });
});

// ===== emitAgentCheckin =====

describe("emitAgentCheckin", () => {
  const agentUuid = "agent-0000-0000-0000-000000000001";
  const agentName = "Test Agent";
  const ownerUuid = "user-0000-0000-0000-000000000001";

  it("should emit SSE event without creating a DB row", () => {
    emitAgentCheckin({ agentUuid, agentName, ownerUuid });

    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockEventBus.emit).toHaveBeenCalledWith(
      `notification:user:${ownerUuid}`,
      expect.objectContaining({
        type: "new_notification",
        action: "agent_checkin",
        entityUuid: agentUuid,
      })
    );
  });
});

// ===== Staleness badge (add-pending-actions-view D8) =====

describe("resolveStillPending", () => {
  const wait = (uuid: string, action: string, entityType: string, entityUuid: string) => ({
    uuid, action, entityType, entityUuid,
  });

  it("issues no query when no notification is wait-type", async () => {
    const result = await resolveStillPending(companyUuid, [
      wait("n1", "task_assigned", "task", "t1"),
      wait("n2", "comment_added", "comment", "c1"),
    ]);
    expect(result.size).toBe(0);
    expect(mockPrisma.proposal.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.task.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.elaborationRound.findMany).not.toHaveBeenCalled();
  });

  it("proposal_submitted: true while pending, false once it left pending or was deleted", async () => {
    mockPrisma.proposal.findMany.mockResolvedValue([{ uuid: "p-open" }]);
    const result = await resolveStillPending(companyUuid, [
      wait("n-open", "proposal_submitted", "proposal", "p-open"),
      wait("n-approved", "proposal_submitted", "proposal", "p-approved"),
    ]);
    expect(mockPrisma.proposal.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.proposal.findMany).toHaveBeenCalledWith({
      where: { companyUuid, uuid: { in: ["p-open", "p-approved"] }, status: "pending" },
      select: { uuid: true },
    });
    expect(result.get("n-open")).toBe(true);
    expect(result.get("n-approved")).toBe(false);
  });

  it("task_submitted_for_verify: true while to_verify, false after verify/reopen (one batched query)", async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ uuid: "t-open" }]);
    const result = await resolveStillPending(companyUuid, [
      wait("n1", "task_submitted_for_verify", "task", "t-open"),
      wait("n2", "task_submitted_for_verify", "task", "t-done"),
      wait("n3", "task_submitted_for_verify", "task", "t-open"),
    ]);
    expect(mockPrisma.task.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.task.findMany).toHaveBeenCalledWith({
      where: { companyUuid, uuid: { in: ["t-open", "t-done"] }, status: "to_verify" },
      select: { uuid: true },
    });
    expect(result.get("n1")).toBe(true);
    expect(result.get("n2")).toBe(false);
    expect(result.get("n3")).toBe(true);
  });

  it("elaboration_requested: follows the idea's LATEST round status", async () => {
    mockPrisma.elaborationRound.findMany.mockResolvedValue([
      { ideaUuid: "i-open", roundNumber: 1, status: "answered" },
      { ideaUuid: "i-open", roundNumber: 2, status: "pending_answers" },
      { ideaUuid: "i-answered", roundNumber: 2, status: "validated" },
      { ideaUuid: "i-answered", roundNumber: 1, status: "pending_answers" },
    ]);
    const result = await resolveStillPending(companyUuid, [
      wait("n-open", "elaboration_requested", "idea", "i-open"),
      wait("n-answered", "elaboration_requested", "idea", "i-answered"),
      wait("n-none", "elaboration_requested", "idea", "i-no-rounds"),
    ]);
    expect(mockPrisma.elaborationRound.findMany).toHaveBeenCalledTimes(1);
    expect(result.get("n-open")).toBe(true);
    expect(result.get("n-answered")).toBe(false);
    expect(result.get("n-none")).toBe(false);
  });

  it("ignores a wait action whose entityType does not match its source", async () => {
    const result = await resolveStillPending(companyUuid, [
      wait("n1", "task_submitted_for_verify", "idea", "i1"),
    ]);
    expect(result.size).toBe(0);
    expect(mockPrisma.task.findMany).not.toHaveBeenCalled();
  });
});

describe("list stillPending projection", () => {
  it("adds stillPending only to wait-type notifications and never touches read state", async () => {
    const waiting = makeNotifRecord({ uuid: "n-wait", action: "task_submitted_for_verify", entityUuid: "t-1" });
    const stale = makeNotifRecord({ uuid: "n-stale", action: "proposal_submitted", entityType: "proposal", entityUuid: "p-1" });
    const plain = makeNotifRecord({ uuid: "n-plain", action: "task_assigned" });
    mockPrisma.notification.findMany.mockResolvedValue([waiting, stale, plain]);
    mockPrisma.notification.count.mockResolvedValue(3);
    mockPrisma.task.findMany.mockResolvedValue([{ uuid: "t-1" }]);
    mockPrisma.proposal.findMany.mockResolvedValue([]);

    const result = await list({ companyUuid, recipientType: "user", recipientUuid });

    const byUuid = new Map(result.notifications.map((n) => [n.uuid, n]));
    expect(byUuid.get("n-wait")?.stillPending).toBe(true);
    expect(byUuid.get("n-stale")?.stillPending).toBe(false);
    expect(byUuid.get("n-plain")).not.toHaveProperty("stillPending");
    expect(byUuid.get("n-stale")?.readAt).toBeNull();
    expect(mockPrisma.notification.updateMany).not.toHaveBeenCalled();
  });
});

describe("pendingDigest preference", () => {
  const prefRow = {
    uuid: "pref-1", companyUuid, ownerType: "user", ownerUuid: recipientUuid,
    taskAssigned: true, taskStatusChanged: true, taskVerified: true, taskReopened: true,
    proposalSubmitted: true, proposalApproved: true, proposalRejected: true, ideaClaimed: true,
    commentAdded: true, elaborationRequested: true, elaborationAnswered: true, mentioned: true,
    pendingDigest: true,
  };

  it("getPreferences exposes pendingDigest (default on)", async () => {
    mockPrisma.notificationPreference.findUnique.mockResolvedValue(prefRow);
    const prefs = await getPreferences(companyUuid, "user", recipientUuid);
    expect(prefs.pendingDigest).toBe(true);
  });

  it("updatePreferences persists and returns pendingDigest", async () => {
    mockPrisma.notificationPreference.upsert.mockResolvedValue({ ...prefRow, pendingDigest: false });
    const prefs = await updatePreferences(companyUuid, "user", recipientUuid, { pendingDigest: false });
    expect(mockPrisma.notificationPreference.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { pendingDigest: false } }),
    );
    expect(prefs.pendingDigest).toBe(false);
  });
});
