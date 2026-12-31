// add-swarm-cross-agent-delegation §6 "Merge" / §9 — the owner's "Allow merge" of a revoked
// executor's retained branch: owner + editor only (GET and POST share the predicate), revoked
// branches with a daemon-verified SHA only, while the run can still finalize; records a
// `revoked_merge_authorized` event bound to that SHA plus a comment, never merges. Also the
// executor daemon's retained-head report.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Ev = { type: string; workerUuid: string | null; actorType: string; actorUuid: string; payload: unknown; seq: number };

const m = vi.hoisted(() => ({
  run: null as Record<string, unknown> | null,
  worker: null as Record<string, unknown> | null,
  workers: [] as Array<{ uuid: string }>,
  ownerUuid: "u1" as string | null,
  level: "editor" as string,
  events: [] as Ev[],
  deliveries: [] as Array<{ workerUuid: string; verifiedSha: string | null }>,
  duplicate: false,
  appendEvent: vi.fn(),
  emitRunChanged: vi.fn(),
  createComment: vi.fn(),
  requireProjectAccess: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const reads = {
    swarmRunEvent: { findMany: vi.fn(async () => m.events) },
    swarmDelivery: { findMany: vi.fn(async () => m.deliveries) },
  };
  const tx = {
    ...reads,
    swarmWorker: { findFirst: vi.fn(async () => m.worker), findFirstOrThrow: vi.fn(async () => m.worker) },
  };
  return {
    prisma: {
      ...reads,
      swarmRun: { findFirst: vi.fn(async () => m.run) },
      swarmWorker: { findFirst: vi.fn(async () => m.worker), findMany: vi.fn(async () => m.workers) },
      agent: { findFirst: vi.fn(async () => ({ ownerUuid: m.ownerUuid })) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn() } }));
vi.mock("@/services/project-access.service", () => ({
  requireProjectAccess: m.requireProjectAccess,
  getProjectAccess: vi.fn(async () => ({ level: m.level })),
  levelAtLeast: (level: string, min: string) => ["none", "viewer", "editor", "admin"].indexOf(level) >= ["none", "viewer", "editor", "admin"].indexOf(min),
}));
vi.mock("@/services/comment.service", () => ({ createComment: m.createComment }));
vi.mock("@/services/swarm-run.service", () => ({
  appendEvent: m.appendEvent,
  emitRunChanged: m.emitRunChanged,
  lockRun: vi.fn(async () => m.run),
}));

import {
  confirmRevokedMerge, getRevokedMergeAccess, reportRetainedHead, retainedHeadDedupeKey, revokedMergeDedupeKey,
} from "../swarm-revoked-merge.service";

const user = { type: "user" as const, companyUuid: "c1", actorUuid: "u1" };
const daemon = { type: "agent" as const, companyUuid: "c1", actorUuid: "b1" } as never;
const SHA = "a".repeat(40);
const head = (sha: string, seq = 1, extra: Record<string, unknown> = {}): Ev => ({
  type: "revoked_branch_head", workerUuid: "w1", actorType: "agent", actorUuid: "b1", payload: { sha, ...extra }, seq,
});
const allow = (sha: string, actorUuid = "u1", seq = 2): Ev => ({
  type: "revoked_merge_authorized", workerUuid: "w1", actorType: "user", actorUuid, payload: { sha }, seq,
});

beforeEach(() => {
  m.run = { uuid: "r1", companyUuid: "c1", projectUuid: "p1", mainAgentUuid: "a1", status: "aggregating", targetType: "task", targetUuid: "t1", mode: "writable" };
  m.worker = {
    uuid: "w1", index: 2, revokedBranch: true, worktreeState: "retained", branch: "chorus/swarm/r1/w1", currentAttempt: 1,
    executorAgentUuid: "b1", runUuid: "r1",
  };
  m.workers = [{ uuid: "w1" }];
  m.ownerUuid = "u1";
  m.level = "editor";
  m.events = [head(SHA)];
  m.deliveries = [];
  m.duplicate = false;
  m.appendEvent.mockReset().mockImplementation(async () => ({ event: {}, duplicate: m.duplicate }));
  m.emitRunChanged.mockReset();
  m.createComment.mockReset().mockResolvedValue({});
  m.requireProjectAccess.mockReset().mockResolvedValue(undefined);
});

describe("confirmRevokedMerge", () => {
  it("records an event bound to the daemon-verified SHA as the owner and comments on the target", async () => {
    const result = await confirmRevokedMerge(user, "r1", "w1", SHA);
    expect(result).toEqual({ runUuid: "r1", workerUuid: "w1", confirmed: true, sha: SHA, created: true });
    expect(m.appendEvent).toHaveBeenCalledWith(expect.anything(), m.run, expect.objectContaining({
      type: "revoked_merge_authorized", dedupeKey: revokedMergeDedupeKey("w1", SHA), workerUuid: "w1",
      payload: { branch: "chorus/swarm/r1/w1", sha: SHA, source: "daemon_head" },
      actor: expect.objectContaining({ actorType: "user", actorUuid: "u1" }),
    }));
    expect(m.requireProjectAccess).toHaveBeenCalledWith(user, "p1", "editor");
    expect(m.createComment).toHaveBeenCalledWith(expect.objectContaining({ targetType: "task", targetUuid: "t1", authorType: "user", authorUuid: "u1" }));
    expect(m.createComment.mock.calls[0][0].content).toContain(SHA);
    expect(m.createComment.mock.calls[0][0].content).toContain("confirmRevokedMerge: true");
    expect(m.emitRunChanged).toHaveBeenCalled();
  });

  it("falls back to the newest daemon-verified delivery when no head was reported", async () => {
    m.events = [];
    m.deliveries = [{ workerUuid: "w1", verifiedSha: "B".repeat(40) }];
    expect((await confirmRevokedMerge(user, "r1", "w1")).sha).toBe("b".repeat(40));
  });

  it("refuses a branch pending verification, one without commits, or a SHA the owner did not see", async () => {
    m.events = [];
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "revoked_branch_unverified" });
    m.events = [head(SHA, 1, { hasCommits: false })];
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "revoked_branch_unverified" });
    m.events = [head(SHA)];
    await expect(confirmRevokedMerge(user, "r1", "w1", "c".repeat(40))).rejects.toMatchObject({ swarmCode: "revoked_branch_unverified" });
    expect(m.appendEvent).not.toHaveBeenCalled();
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

  it("refuses agents, non-owners, non-editors, non-revoked / merged workers and finished runs", async () => {
    await expect(confirmRevokedMerge({ type: "agent", companyUuid: "c1", actorUuid: "a1" } as never, "r1", "w1")).rejects.toMatchObject({ swarmCode: "user_only" });
    m.ownerUuid = "someone-else";
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "forbidden" });
    m.ownerUuid = "u1";
    m.level = "viewer";
    await expect(confirmRevokedMerge(user, "r1", "w1")).rejects.toMatchObject({ swarmCode: "forbidden" });
    m.level = "editor";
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
  it("tells the owner-editor they can confirm and lists branches authorised at their current SHA", async () => {
    m.events = [allow(SHA), head(SHA)];
    expect(await getRevokedMergeAccess(user, "r1")).toEqual({
      canConfirm: true,
      confirmedWorkerUuids: ["w1"],
      branches: [{ workerUuid: "w1", verifiedSha: SHA, source: "daemon_head", hasCommits: true, authorized: true }],
    });
  });

  it("an authorisation of an older SHA, or by someone other than the owner, does not count", async () => {
    m.events = [head("d".repeat(40), 3), allow(SHA, "u1", 2), head(SHA, 1)];
    expect((await getRevokedMergeAccess(user, "r1")).confirmedWorkerUuids).toEqual([]);
    m.events = [allow(SHA, "intruder"), head(SHA)];
    expect((await getRevokedMergeAccess(user, "r1")).confirmedWorkerUuids).toEqual([]);
  });

  it("canConfirm uses the POST predicate: not for a viewer owner, another user, or an agent", async () => {
    m.level = "viewer";
    expect((await getRevokedMergeAccess(user, "r1")).canConfirm).toBe(false);
    m.level = "editor";
    m.ownerUuid = "other";
    expect((await getRevokedMergeAccess(user, "r1")).canConfirm).toBe(false);
    m.ownerUuid = "u1";
    expect((await getRevokedMergeAccess({ type: "agent", companyUuid: "c1", actorUuid: "u1" } as never, "r1")).canConfirm).toBe(false);
  });
});

describe("reportRetainedHead", () => {
  it("records the executor daemon's verified final HEAD (deduped per SHA)", async () => {
    const out = await reportRetainedHead(daemon, "w1", { headSha: SHA.toUpperCase(), descendsFromBase: true, hasCommits: true });
    expect(out).toEqual({ workerUuid: "w1", recorded: true, reason: null, sha: SHA });
    expect(m.appendEvent).toHaveBeenCalledWith(expect.anything(), m.run, expect.objectContaining({
      type: "revoked_branch_head", dedupeKey: retainedHeadDedupeKey("w1", SHA), payload: { branch: "chorus/swarm/r1/w1", sha: SHA, hasCommits: true },
    }));
    expect(m.emitRunChanged).toHaveBeenCalled();
  });

  it("rejects a HEAD that is not a full SHA descending from the base", async () => {
    expect(await reportRetainedHead(daemon, "w1", { headSha: SHA, descendsFromBase: false })).toMatchObject({ recorded: false, reason: "rejected" });
    expect(m.appendEvent).toHaveBeenCalledWith(expect.anything(), m.run, expect.objectContaining({
      type: "revoked_branch_unverified", payload: expect.objectContaining({ reasons: ["not_descendant_of_base"] }),
    }));
    expect(await reportRetainedHead(daemon, "w1", { headSha: "abc", descendsFromBase: true })).toMatchObject({ recorded: false, reason: "rejected" });
  });

  it("ignores a worker without a retained revoked branch, and refuses anyone but the executor", async () => {
    m.worker = { ...m.worker!, revokedBranch: false };
    expect(await reportRetainedHead(daemon, "w1", { headSha: SHA, descendsFromBase: true })).toMatchObject({ recorded: false, reason: "not_retained" });
    expect(m.appendEvent).not.toHaveBeenCalled();
    await expect(reportRetainedHead({ type: "agent", companyUuid: "c1", actorUuid: "a1" } as never, "w1", { headSha: SHA }))
      .rejects.toMatchObject({ swarmCode: "not_found" });
    await expect(reportRetainedHead(user, "w1", { headSha: SHA })).rejects.toMatchObject({ swarmCode: "forbidden" });
  });
});
