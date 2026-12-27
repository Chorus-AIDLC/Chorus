// add-swarm-cross-agent-delegation §6 "Merge" / §9 — the owner's "Merge retained branch"
// confirmation: owner-only, revoked branches only, while the run can still finalize; records a
// deduped `revoked_merge_authorized` event plus a comment on the target, never merges.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  worker: null as Record<string, unknown> | null,
  ownerUuid: "u1" as string | null,
  events: [] as Array<{ workerUuid: string | null }>,
  duplicate: false,
  appendEvent: vi.fn(),
  emitRunChanged: vi.fn(),
  createComment: vi.fn(),
  requireProjectAccess: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const tx = { swarmWorker: { findFirst: vi.fn(async () => m.worker) } };
  return {
    prisma: {
      swarmRun: { findFirst: vi.fn(async () => m.run) },
      agent: { findFirst: vi.fn(async () => ({ ownerUuid: m.ownerUuid })) },
      swarmRunEvent: { findMany: vi.fn(async () => m.events) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn() } }));
vi.mock("@/services/project-access.service", () => ({ requireProjectAccess: m.requireProjectAccess }));
vi.mock("@/services/comment.service", () => ({ createComment: m.createComment }));
vi.mock("@/services/swarm-run.service", () => ({
  appendEvent: m.appendEvent,
  emitRunChanged: m.emitRunChanged,
  lockRun: vi.fn(async () => m.run),
}));

import { confirmRevokedMerge, getRevokedMergeAccess, revokedMergeDedupeKey } from "../swarm-revoked-merge.service";

const user = { type: "user" as const, companyUuid: "c1", actorUuid: "u1" };

beforeEach(() => {
  m.run = { uuid: "r1", companyUuid: "c1", projectUuid: "p1", mainAgentUuid: "a1", status: "aggregating", targetType: "task", targetUuid: "t1" };
  m.worker = { uuid: "w1", index: 2, revokedBranch: true, worktreeState: "retained", branch: "swarm/r1/w1", currentAttempt: 1 };
  m.ownerUuid = "u1";
  m.events = [];
  m.duplicate = false;
  m.appendEvent.mockReset().mockImplementation(async () => ({ event: {}, duplicate: m.duplicate }));
  m.emitRunChanged.mockReset();
  m.createComment.mockReset().mockResolvedValue({});
  m.requireProjectAccess.mockReset().mockResolvedValue(undefined);
});

describe("confirmRevokedMerge", () => {
  it("records a deduped event as the owner and comments on the target", async () => {
    const result = await confirmRevokedMerge(user, "r1", "w1");
    expect(result).toEqual({ runUuid: "r1", workerUuid: "w1", confirmed: true, created: true });
    expect(m.appendEvent).toHaveBeenCalledWith(expect.anything(), m.run, expect.objectContaining({
      type: "revoked_merge_authorized", dedupeKey: revokedMergeDedupeKey("w1"), workerUuid: "w1",
      payload: { branch: "swarm/r1/w1", confirmRevokedMerge: true },
      actor: expect.objectContaining({ actorType: "user", actorUuid: "u1" }),
    }));
    expect(m.requireProjectAccess).toHaveBeenCalledWith(user, "p1", "editor");
    expect(m.createComment).toHaveBeenCalledWith(expect.objectContaining({ targetType: "task", targetUuid: "t1", authorType: "user", authorUuid: "u1" }));
    expect(m.createComment.mock.calls[0][0].content).toContain("confirmRevokedMerge: true");
    expect(m.emitRunChanged).toHaveBeenCalled();
  });

  it("a replay is idempotent: no second comment", async () => {
    m.duplicate = true;
    expect((await confirmRevokedMerge(user, "r1", "w1")).created).toBe(false);
    expect(m.createComment).not.toHaveBeenCalled();
  });

  it("a lost comment never undoes the confirmation", async () => {
    m.createComment.mockRejectedValue(new Error("boom"));
    expect((await confirmRevokedMerge(user, "r1", "w1")).confirmed).toBe(true);
  });

  it("refuses agents, non-owners, non-revoked / merged workers and finished runs", async () => {
    await expect(confirmRevokedMerge({ type: "agent", companyUuid: "c1", actorUuid: "a1" } as never, "r1", "w1")).rejects.toMatchObject({ swarmCode: "user_only" });
    m.ownerUuid = "someone-else";
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "forbidden" });
    m.ownerUuid = "u1";
    m.worker = { ...m.worker!, revokedBranch: false };
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "invalid_transition" });
    m.worker = { ...m.worker!, revokedBranch: true, worktreeState: "merged" };
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "invalid_transition" });
    m.worker = { ...m.worker!, worktreeState: "retained" };
    m.run = { ...m.run!, status: "completed" };
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "invalid_transition" });
    m.worker = null;
    m.run = { ...m.run!, status: "aggregating" };
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "not_found" });
    m.run = null;
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "not_found" });
    expect(m.appendEvent).not.toHaveBeenCalled();
  });
});

describe("getRevokedMergeAccess", () => {
  it("tells the owner they can confirm and lists confirmed workers", async () => {
    m.events = [{ workerUuid: "w1" }, { workerUuid: "w1" }, { workerUuid: null }];
    expect(await getRevokedMergeAccess(user, "r1")).toEqual({ canConfirm: true, confirmedWorkerUuids: ["w1"] });
  });

  it("anyone else (or an agent) cannot confirm", async () => {
    m.ownerUuid = "other";
    expect((await getRevokedMergeAccess(user, "r1")).canConfirm).toBe(false);
    m.ownerUuid = "u1";
    expect((await getRevokedMergeAccess({ type: "agent", companyUuid: "c1", actorUuid: "u1" } as never, "r1")).canConfirm).toBe(false);
  });
});
