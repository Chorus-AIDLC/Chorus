import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ===== Mocks =====
const mockPrisma = vi.hoisted(() => ({
  user: { findMany: vi.fn() },
  notificationPreference: { findMany: vi.fn() },
  notification: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const mockBuildPendingItems = vi.hoisted(() => vi.fn());
vi.mock("@/services/pending-actions.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/services/pending-actions.service")>(),
  buildPendingItems: mockBuildPendingItems,
}));

const mockAccessible = vi.hoisted(() => vi.fn());
vi.mock("@/services/project-access.service", () => ({
  accessibleProjectUuids: mockAccessible,
}));

const mockCreateBatch = vi.hoisted(() => vi.fn());
vi.mock("@/services/notification.service", () => ({
  createBatch: mockCreateBatch,
}));

import {
  runPendingDigest,
  withPendingDigestLock,
  pendingDigestHour,
  startOfLocalDay,
  buildDigestMessage,
  startPendingDigestScheduler,
  stopPendingDigestScheduler,
  PENDING_DIGEST_ACTION,
  type LockOutcome,
} from "@/services/pending-digest.service";
import { triggerForAction } from "@/services/notification-turn";
import type { PendingItem, PendingItemType } from "@/services/pending-actions.service";

// ===== Fixtures =====
const COMPANY = "company-1";
const ALICE = "user-alice";
const BOB = "user-bob";
const P1 = "project-1";
const P2 = "project-2";
const TEN_AM = new Date(2026, 10, 28, 10, 0, 0);

function item(type: PendingItemType, projectUuid: string, projectName = `Name ${projectUuid}`): PendingItem {
  return {
    key: `${type}:${Math.random()}`,
    type,
    category: "human_wait",
    projectUuid,
    projectName,
    entity: { type: "task", uuid: "e", title: "t", href: "/x" },
    reason: "pending.reason.x",
    waitingSince: TEN_AM.toISOString(),
    version: TEN_AM.toISOString(),
    evidence: [],
    impact: {},
    actions: [],
  };
}

const passLock = async <T,>(fn: () => Promise<T>): Promise<LockOutcome<T>> => ({ acquired: true, value: await fn() });

/** In-memory notification store so a second run sees the first run's digests. */
let store: Array<{ companyUuid: string; recipientUuid: string; projectUuid: string; action: string; createdAt: Date }>;

beforeEach(() => {
  vi.clearAllMocks();
  store = [];
  mockPrisma.user.findMany.mockResolvedValue([
    { uuid: ALICE, companyUuid: COMPANY },
    { uuid: BOB, companyUuid: COMPANY },
  ]);
  mockPrisma.notificationPreference.findMany.mockResolvedValue([]);
  mockPrisma.notification.findMany.mockImplementation(async ({ where }) =>
    store
      .filter((n) =>
        n.companyUuid === where.companyUuid
        && n.recipientUuid === where.recipientUuid
        && n.action === where.action
        && where.projectUuid.in.includes(n.projectUuid)
        && n.createdAt >= where.createdAt.gte)
      .map((n) => ({ projectUuid: n.projectUuid })),
  );
  mockCreateBatch.mockImplementation(async (params: Array<{ companyUuid: string; recipientUuid: string; projectUuid: string; action: string }>) => {
    for (const p of params) store.push({ ...p, createdAt: TEN_AM });
    return params.map((p, i) => ({ uuid: `n-${store.length}-${i}`, ...p }));
  });
  mockAccessible.mockResolvedValue([P1, P2]);
  mockBuildPendingItems.mockImplementation(async (auth: { actorUuid: string }, opts?: { projectUuids?: string[] }) =>
    (auth.actorUuid === ALICE
      ? [item("proposal_pending", P1), item("task_to_verify", P1), item("task_to_verify", P2)]
      : []
    ).filter((i) => !opts?.projectUuids || opts.projectUuids.includes(i.projectUuid)),
  );
});

afterEach(() => {
  delete process.env.CHORUS_USE_PGLITE;
  delete process.env.PENDING_DIGEST_HOUR;
});

// ===== Job =====

describe("runPendingDigest", () => {
  it("creates one pending_digest per (user, project) with items, for users only", async () => {
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });

    expect(result.status).toBe("ran");
    expect(result.created).toBe(2);
    expect(mockCreateBatch).toHaveBeenCalledTimes(1);
    const params = mockCreateBatch.mock.calls[0][0];
    expect(params).toHaveLength(2);
    for (const p of params) {
      expect(p).toMatchObject({
        companyUuid: COMPANY,
        recipientType: "user",
        recipientUuid: ALICE,
        action: PENDING_DIGEST_ACTION,
        entityType: "project",
        actorType: "system",
      });
      expect(p.entityUuid).toBe(p.projectUuid);
    }
    const p1 = params.find((p: { projectUuid: string }) => p.projectUuid === P1);
    expect(p1.message).toBe('2 items waiting on you in "Name project-1": 1 proposal awaiting approval, 1 task to verify');
    expect(mockBuildPendingItems).toHaveBeenCalledWith(
      { type: "user", companyUuid: COMPANY, actorUuid: ALICE },
      { projectUuids: [P1, P2] },
    );
    // Only active, non-deleted users are considered.
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "active", deletedAt: null },
    }));
  });

  it("is idempotent: a second run on the same day creates nothing", async () => {
    const first = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    const second = await runPendingDigest({ now: new Date(2026, 10, 28, 11, 0, 0), hour: 9, lock: passLock });

    expect(first.created).toBe(2);
    expect(second.created).toBe(0);
    expect(second.skippedAlreadySent).toBe(2);
    expect(store).toHaveLength(2);
    expect(mockCreateBatch).toHaveBeenCalledTimes(1);
    // Dedup window starts at local midnight.
    const where = mockPrisma.notification.findMany.mock.calls[1][0].where;
    expect(where.createdAt.gte).toEqual(new Date(2026, 10, 28, 0, 0, 0, 0));
  });

  it("sends only the missing project when one project already got today's digest", async () => {
    store.push({ companyUuid: COMPANY, recipientUuid: ALICE, projectUuid: P1, action: PENDING_DIGEST_ACTION, createdAt: TEN_AM });
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(result.created).toBe(1);
    expect(mockCreateBatch.mock.calls[0][0].map((p: { projectUuid: string }) => p.projectUuid)).toEqual([P2]);
    // The already-digested project is excluded before the list is built.
    expect(mockBuildPendingItems).toHaveBeenCalledWith(expect.objectContaining({ actorUuid: ALICE }), { projectUuids: [P2] });
  });

  it("looks up today's digests before building and skips the build when every project was digested", async () => {
    for (const projectUuid of [P1, P2]) {
      store.push({ companyUuid: COMPANY, recipientUuid: ALICE, projectUuid, action: PENDING_DIGEST_ACTION, createdAt: TEN_AM });
    }
    const result = await runPendingDigest({ now: new Date(2026, 10, 28, 11, 0, 0), hour: 9, lock: passLock });
    expect(result.created).toBe(0);
    expect(result.skippedAlreadySent).toBe(2);
    expect(mockBuildPendingItems).not.toHaveBeenCalledWith(expect.objectContaining({ actorUuid: ALICE }), expect.anything());
    // Dedup query is keyed by user + accessible projects + local day.
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith({
      where: {
        companyUuid: COMPANY, recipientType: "user", recipientUuid: ALICE, action: PENDING_DIGEST_ACTION,
        projectUuid: { in: [P1, P2] }, createdAt: { gte: new Date(2026, 10, 28, 0, 0, 0, 0) },
      },
      select: { projectUuid: true },
    });
    const aliceLookup = mockPrisma.notification.findMany.mock.invocationCallOrder[0];
    expect(aliceLookup).toBeLessThan(mockBuildPendingItems.mock.invocationCallOrder[0]);
    expect(mockCreateBatch).not.toHaveBeenCalled();
  });

  it("still sends project B later the same day after project A's digest went out", async () => {
    // 10:00 — only project A has items for Alice.
    mockBuildPendingItems.mockImplementation(async (auth: { actorUuid: string }, opts?: { projectUuids?: string[] }) =>
      (auth.actorUuid === ALICE ? [item("task_to_verify", P1)] : [])
        .filter((i) => !opts?.projectUuids || opts.projectUuids.includes(i.projectUuid)));
    const first = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(first.created).toBe(1);

    // 14:00 — project B now has an item too; A must not repeat, B must be sent.
    mockBuildPendingItems.mockClear();
    mockBuildPendingItems.mockImplementation(async (auth: { actorUuid: string }, opts?: { projectUuids?: string[] }) =>
      (auth.actorUuid === ALICE ? [item("task_to_verify", P1), item("proposal_pending", P2)] : [])
        .filter((i) => !opts?.projectUuids || opts.projectUuids.includes(i.projectUuid)));
    const later = await runPendingDigest({ now: new Date(2026, 10, 28, 14, 0, 0), hour: 9, lock: passLock });
    expect(later.created).toBe(1);
    expect(mockBuildPendingItems).toHaveBeenCalledWith(expect.objectContaining({ actorUuid: ALICE }), { projectUuids: [P2] });
    expect(mockCreateBatch.mock.calls[1][0].map((p: { projectUuid: string }) => p.projectUuid)).toEqual([P2]);
    expect(store.filter((n) => n.recipientUuid === ALICE).map((n) => n.projectUuid).sort()).toEqual([P1, P2]);
  });

  it("skips users with no accessible projects without building", async () => {
    mockAccessible.mockResolvedValue([]);
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(result.skippedNoItems).toBe(2);
    expect(mockBuildPendingItems).not.toHaveBeenCalled();
    expect(mockPrisma.notification.findMany).not.toHaveBeenCalled();
  });

  it("sends again on the next day", async () => {
    await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    const next = await runPendingDigest({ now: new Date(2026, 10, 29, 9, 5, 0), hour: 9, lock: passLock });
    expect(next.created).toBe(2);
  });

  it("skips users who opted out", async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ ownerUuid: ALICE }]);
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(mockPrisma.notificationPreference.findMany).toHaveBeenCalledWith({
      where: { ownerType: "user", pendingDigest: false },
      select: { ownerUuid: true },
    });
    expect(result.skippedOptOut).toBe(1);
    expect(result.created).toBe(0);
    expect(mockBuildPendingItems).not.toHaveBeenCalledWith(expect.objectContaining({ actorUuid: ALICE }));
    expect(mockCreateBatch).not.toHaveBeenCalled();
  });

  it("skips users with zero open items", async () => {
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(result.skippedNoItems).toBe(1); // Bob
    expect(mockCreateBatch.mock.calls.every(([params]) =>
      params.every((p: { recipientUuid: string }) => p.recipientUuid !== BOB))).toBe(true);
  });

  it("does nothing when the lock is not acquired", async () => {
    const lock = vi.fn(async () => ({ acquired: false as const }));
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock });
    expect(result.status).toBe("lock_not_acquired");
    expect(lock).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
    expect(mockCreateBatch).not.toHaveBeenCalled();
  });

  it("does nothing before the configured hour", async () => {
    const lockSpy = vi.fn();
    const lock = async <T,>(fn: () => Promise<T>): Promise<LockOutcome<T>> => {
      lockSpy();
      return passLock(fn);
    };
    const result = await runPendingDigest({ now: new Date(2026, 10, 28, 8, 59, 0), hour: 9, lock });
    expect(result.status).toBe("too_early");
    expect(lockSpy).not.toHaveBeenCalled();
  });

  it("refuses to overlap an in-flight pass", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slowLock = async <T,>(fn: () => Promise<T>): Promise<LockOutcome<T>> => {
      await gate;
      return { acquired: true, value: await fn() };
    };
    const first = runPendingDigest({ now: TEN_AM, hour: 9, lock: slowLock });
    const second = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(second.status).toBe("already_running");
    release();
    expect((await first).status).toBe("ran");
  });

  it("isolates a per-user failure", async () => {
    mockBuildPendingItems.mockImplementation(async (auth: { actorUuid: string }) => {
      if (auth.actorUuid === BOB) throw new Error("boom");
      return [item("task_to_verify", P1)];
    });
    mockPrisma.user.findMany.mockResolvedValue([
      { uuid: BOB, companyUuid: COMPANY },
      { uuid: ALICE, companyUuid: COMPANY },
    ]);
    const result = await runPendingDigest({ now: TEN_AM, hour: 9, lock: passLock });
    expect(result.created).toBe(1);
  });

  it("pending_digest is not a wake trigger (digests never wake agents)", () => {
    expect(triggerForAction(PENDING_DIGEST_ACTION)).toBeNull();
  });
});

// ===== Lock =====

describe("withPendingDigestLock", () => {
  function fakeTx(rows: unknown, fail = false) {
    const tx = { $queryRaw: vi.fn(async () => { if (fail) throw new Error("function pg_try_advisory_xact_lock does not exist"); return rows; }) };
    mockPrisma.$transaction.mockImplementation(async (fn: (t: typeof tx) => unknown) => fn(tx));
    return tx;
  }

  it("runs fn inside the advisory-locked transaction when acquired", async () => {
    const tx = fakeTx([{ locked: true }]);
    const fn = vi.fn(async () => "done");
    const outcome = await withPendingDigestLock(fn);
    expect(outcome).toEqual({ acquired: true, value: "done" });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = (tx.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join("?");
    expect(sql).toContain("pg_try_advisory_xact_lock");
    expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it("skips fn when another instance holds the lock", async () => {
    fakeTx([{ locked: false }]);
    const fn = vi.fn(async () => "done");
    expect(await withPendingDigestLock(fn)).toEqual({ acquired: false });
    expect(fn).not.toHaveBeenCalled();
  });

  it("falls back to running unlocked when advisory locks are unsupported", async () => {
    fakeTx(null, true);
    const fn = vi.fn(async () => "done");
    expect(await withPendingDigestLock(fn)).toEqual({ acquired: true, value: "done" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("propagates errors thrown by fn itself", async () => {
    fakeTx([{ locked: true }]);
    await expect(withPendingDigestLock(async () => { throw new Error("work failed"); })).rejects.toThrow("work failed");
  });

  it("is a no-op lock in embedded PGlite mode (single instance, pool max=1)", async () => {
    process.env.CHORUS_USE_PGLITE = "1";
    const fn = vi.fn(async () => 42);
    expect(await withPendingDigestLock(fn)).toEqual({ acquired: true, value: 42 });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

// ===== Helpers & scheduler =====

describe("helpers", () => {
  it("pendingDigestHour defaults to 9 and validates the env value", () => {
    expect(pendingDigestHour(undefined)).toBe(9);
    expect(pendingDigestHour("")).toBe(9);
    expect(pendingDigestHour("7")).toBe(7);
    expect(pendingDigestHour("0")).toBe(0);
    expect(pendingDigestHour("24")).toBe(9);
    expect(pendingDigestHour("abc")).toBe(9);
    expect(pendingDigestHour("8.5")).toBe(9);
  });

  it("runPendingDigest reads PENDING_DIGEST_HOUR from the environment", async () => {
    process.env.PENDING_DIGEST_HOUR = "11";
    const result = await runPendingDigest({ now: TEN_AM, lock: passLock });
    expect(result.status).toBe("too_early");
  });

  it("startOfLocalDay truncates to local midnight", () => {
    expect(startOfLocalDay(new Date(2026, 10, 28, 15, 30, 12))).toEqual(new Date(2026, 10, 28, 0, 0, 0, 0));
  });

  it("buildDigestMessage pluralizes and orders by type", () => {
    expect(buildDigestMessage("P", [item("agent_offline", P1)])).toBe('1 item waiting on you in "P": 1 offline agent with work');
    expect(buildDigestMessage("P", [
      item("elaboration_pending", P1), item("exec_failed_turn", P1), item("exec_failed_turn", P1), item("exec_interrupted", P1),
    ])).toBe('4 items waiting on you in "P": 1 elaboration awaiting answers, 1 interrupted execution, 2 failed agent turns');
  });
});

describe("scheduler", () => {
  afterEach(() => {
    stopPendingDigestScheduler();
    vi.useRealTimers();
  });

  it("registers an hourly tick once and runs a catch-up tick after startup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(TEN_AM);
    process.env.CHORUS_USE_PGLITE = "1"; // no-op lock
    startPendingDigestScheduler();
    startPendingDigestScheduler(); // idempotent

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockCreateBatch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    // Second tick dedups against the first run's rows.
    expect(mockCreateBatch).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(2);
  });
});
