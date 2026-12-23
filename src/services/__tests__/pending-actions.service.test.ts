import { describe, it, expect, vi, beforeEach } from "vitest";

// ===== In-memory fixture backing a mocked Prisma client =====

type Row = Record<string, unknown>;
type Db = Record<string, Row[]>;

const state = vi.hoisted(() => ({ db: {} as Record<string, Record<string, unknown>[]> }));

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === "OR") {
      if (!(cond as Row[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
      const c = cond as Row;
      if ("in" in c) {
        if (!(c.in as unknown[]).includes(row[key])) return false;
        continue;
      }
      if ("not" in c) {
        if (row[key] === c.not) return false;
        continue;
      }
      // Relation filter (task: {...}, turns: { some }) — handled per model.
      continue;
    }
    if (row[key] !== cond) return false;
  }
  return true;
}

const tableFind = vi.hoisted(() => (name: string) => async (args: { where?: Row; orderBy?: Row } = {}) => {
  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  return findIn(name, args);
});

function findIn(name: string, args: { where?: Row; orderBy?: Row }): Row[] {
  const db = state.db as Db;
  let rows = (db[name] ?? []).filter((r) => matches(r, args.where));
  if (name === "taskDependency") {
    const statusOf = (uuid: unknown) => (db.task ?? []).find((t) => t.uuid === uuid)?.status as string;
    rows = rows.map((r) => ({ ...r, task: { status: statusOf(r.taskUuid) }, dependsOn: { status: statusOf(r.dependsOnUuid) } }));
  }
  if (name === "daemonSession") {
    rows = rows
      .map((s) => ({
        ...s,
        turns: (db.daemonSessionTurn ?? [])
          .filter((t) => t.sessionUuid === s.uuid)
          .sort((a, b) => (b.seq as number) - (a.seq as number)),
      }))
      .filter((s) => (s.turns as Row[]).some((t) => t.wakeError != null))
      .map((s) => ({ ...s, turns: (s.turns as Row[]).slice(0, 1) }));
  }
  if (name === "activity") {
    rows = [...rows].sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime());
  }
  return rows;
}

const MODELS = vi.hoisted(() => [
  "proposal", "task", "elaborationRound", "agent", "daemonExecution", "daemonSession",
  "daemonConnection", "agentInstance", "idea", "document", "taskDependency", "activity",
  "acceptanceCriterion", "user", "project", "swarmRun",
]);

const mockPrisma = vi.hoisted(() => {
  const p: Record<string, { findMany: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> }> = {};
  for (const m of MODELS) {
    const findMany = tableFind(m);
    p[m] = { findMany: vi.fn(findMany), findFirst: vi.fn(async (args: { where?: Record<string, unknown> }) => (await findMany(args))[0] ?? null) };
  }
  return p;
});
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));

const mockAccessible = vi.hoisted(() => vi.fn());
const mockGetProjectAccess = vi.hoisted(() => vi.fn());
vi.mock("@/services/project-access.service", () => ({
  accessibleProjectUuids: (...a: unknown[]) => mockAccessible(...a),
  getProjectAccess: (...a: unknown[]) => mockGetProjectAccess(...a),
  levelAtLeast: (level: string, min: string) => {
    const rank: Record<string, number> = { none: 0, viewer: 1, editor: 2, admin: 3 };
    return rank[level] >= rank[min];
  },
}));

vi.mock("@/services/daemon-connection.service", () => ({
  isEffectivelyOnline: (status: string, lastSeenAt: Date, now: number) =>
    status === "online" && now - lastSeenAt.getTime() <= 60_000,
}));

const mockLoadContexts = vi.hoisted(() => vi.fn());
vi.mock("@/services/idea-task-context.service", () => ({
  loadIdeaTaskContexts: (...a: unknown[]) => mockLoadContexts(...a),
}));
vi.mock("@/services/idea.service", () => ({
  computeIdeaDerivedStatus: (_idea: unknown, ctx: { done?: boolean } | undefined) => ({
    derivedStatus: ctx?.done ? "done" : "in_progress",
  }),
}));

import {
  resolveProposalHandlerUserUuids,
  buildPendingItems,
  getPendingActions,
  parsePendingTypes,
  sortPendingItems,
  countPendingItems,
  isPendingItemType,
  type PendingItem,
} from "@/services/pending-actions.service";

// ===== Fixture helpers =====

const C = "company-1";
const P1 = "project-1";
const P2 = "project-2";
const U = "user-me";
const OTHER = "user-other";
const AGENT = "agent-1";
const NOW = Date.parse("2026-11-28T12:00:00Z");
const auth = { type: "user" as const, companyUuid: C, actorUuid: U };
const t = (iso: string) => new Date(iso);

function setDb(db: Db) {
  state.db = {
    user: [
      { uuid: U, companyUuid: C, name: "Me", email: "me@x" },
      { uuid: OTHER, companyUuid: C, name: "Other", email: "o@x" },
    ],
    agent: [{ uuid: AGENT, companyUuid: C, name: "Clay", ownerUuid: U }],
    project: [
      { uuid: P1, companyUuid: C, name: "Alpha" },
      { uuid: P2, companyUuid: C, name: "Beta" },
    ],
    ...db,
  };
}

function idea(uuid: string, extra: Row = {}): Row {
  return {
    uuid, companyUuid: C, projectUuid: P1, title: `Idea ${uuid}`, createdByUuid: U,
    assignedByType: null, assignedByUuid: null, status: "elaborated", elaborationStatus: null,
    assigneeType: null, assigneeUuid: null, ...extra,
  };
}

function proposal(uuid: string, extra: Row = {}): Row {
  return {
    uuid, companyUuid: C, projectUuid: P1, title: `Proposal ${uuid}`, inputType: "idea", inputUuids: ["idea-1"],
    documentDrafts: [{}, {}], taskDrafts: [{}, {}, {}], createdByUuid: AGENT, createdByType: "agent",
    status: "pending", updatedAt: t("2026-11-20T00:00:00Z"), ...extra,
  };
}

function task(uuid: string, extra: Row = {}): Row {
  return {
    uuid, companyUuid: C, projectUuid: P1, title: `Task ${uuid}`, proposalUuid: null, ideaUuid: null,
    createdByUuid: U, assignedByType: null, assignedByUuid: null, assigneeType: "agent", assigneeUuid: AGENT,
    status: "to_verify", updatedAt: t("2026-11-21T00:00:00Z"), ...extra,
  };
}

const types = (items: PendingItem[]) => items.map((i) => i.type);

beforeEach(() => {
  vi.clearAllMocks();
  for (const m of MODELS) mockPrisma[m].findMany.mockImplementation(tableFind(m));
  mockAccessible.mockResolvedValue([P1, P2]);
  mockGetProjectAccess.mockResolvedValue({ project: { uuid: P1 }, level: "editor" });
  mockLoadContexts.mockResolvedValue(new Map());
  setDb({});
});

// ===== proposal_pending =====

describe("proposal_pending", () => {
  it("is shown to the idea creator with the full D3 contract and draft impact", async () => {
    setDb({
      idea: [idea("idea-1")],
      proposal: [proposal("prop-1")],
      activity: [
        { companyUuid: C, targetType: "proposal", targetUuid: "prop-1", action: "submitted", value: null, createdAt: t("2026-11-10T00:00:00Z") },
        { companyUuid: C, targetType: "proposal", targetUuid: "prop-1", action: "submitted", value: null, createdAt: t("2026-11-15T00:00:00Z") },
      ],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toEqual({
      key: "proposal_pending:prop-1",
      type: "proposal_pending",
      category: "human_wait",
      projectUuid: P1,
      projectName: "Alpha",
      entity: { type: "proposal", uuid: "prop-1", title: "Proposal prop-1", href: `/projects/${P1}/proposals/prop-1` },
      reason: "pending.reason.proposalPending",
      waitingSince: "2026-11-15T00:00:00.000Z",
      version: "2026-11-20T00:00:00.000Z",
      actor: { type: "agent", uuid: AGENT, name: "Clay" },
      evidence: [
        { label: "pending.evidence.drafts", href: `/projects/${P1}/proposals/prop-1` },
        { label: "pending.evidence.sourceIdea", href: `/projects/${P1}/dashboard/idea-1` },
      ],
      impact: { tasks: 3, documents: 2 },
      actions: ["approve_proposal", "reject_proposal", "open"],
    });
  });

  it("falls back to updatedAt when no submitted activity exists, handles non-array drafts", async () => {
    setDb({ idea: [idea("idea-1")], proposal: [proposal("prop-1", { taskDrafts: null, documentDrafts: null })] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.waitingSince).toBe("2026-11-20T00:00:00.000Z");
    expect(item.impact).toEqual({ tasks: 0, documents: 0 });
  });

  it("is shown to the user assigner even when an agent created the idea", async () => {
    setDb({
      idea: [idea("idea-1", { createdByUuid: AGENT, assignedByType: "user", assignedByUuid: U })],
      proposal: [proposal("prop-1")],
    });
    expect(types(await buildPendingItems(auth, { now: NOW }))).toEqual(["proposal_pending"]);
  });

  it("is hidden when the idea creator is an agent and no user assigned it", async () => {
    setDb({
      idea: [idea("idea-1", { createdByUuid: AGENT, assignedByType: "agent", assignedByUuid: AGENT })],
      proposal: [proposal("prop-1")],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("is hidden from other project members who are not requesters", async () => {
    setDb({ idea: [idea("idea-1", { createdByUuid: OTHER })], proposal: [proposal("prop-1")] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it.each(["approved", "rejected", "revised", "draft", "closed"])("vanishes once the proposal is %s", async (status) => {
    setDb({ idea: [idea("idea-1")], proposal: [proposal("prop-1", { status })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("uses the document creator for document-input proposals (users only)", async () => {
    setDb({
      document: [
        { uuid: "doc-1", companyUuid: C, projectUuid: P1, title: "PRD", createdByUuid: U },
        { uuid: "doc-2", companyUuid: C, projectUuid: P1, title: "PRD2", createdByUuid: AGENT },
      ],
      proposal: [
        proposal("prop-1", { inputType: "document", inputUuids: ["doc-1"] }),
        proposal("prop-2", { inputType: "document", inputUuids: ["doc-2"] }),
        proposal("prop-3", { inputType: "idea", inputUuids: "not-an-array" }),
      ],
    });
    const items = await buildPendingItems(auth, { now: NOW });
    expect(items.map((i) => i.key)).toEqual(["proposal_pending:prop-1"]);
    expect(items[0].evidence).toHaveLength(1);
  });

  it("names a user proposal creator as the actor", async () => {
    setDb({ idea: [idea("idea-1")], proposal: [proposal("prop-1", { createdByType: "user", createdByUuid: OTHER })] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.actor).toEqual({ type: "user", uuid: OTHER, name: "Other" });
  });

  it("omits mutating actions for viewers without the project editor role", async () => {
    mockGetProjectAccess.mockResolvedValue({ project: { uuid: P1 }, level: "viewer" });
    setDb({ idea: [idea("idea-1")], proposal: [proposal("prop-1")] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.actions).toEqual(["open"]);
  });
});

// ===== task_to_verify =====

describe("task_to_verify", () => {
  it("resolves handlers via the task's proposal input ideas and counts AC + unblocked dependents", async () => {
    setDb({
      idea: [idea("idea-1")],
      proposal: [proposal("prop-src", { status: "approved" })],
      task: [
        task("T", { proposalUuid: "prop-src" }),
        task("D", { status: "open" }),
        task("E", { status: "open" }),
        task("X", { status: "in_progress" }),
        task("F", { status: "done" }),
        task("G", { status: "open" }),
        task("Y", { status: "closed" }),
      ],
      taskDependency: [
        { taskUuid: "D", dependsOnUuid: "T" },
        { taskUuid: "E", dependsOnUuid: "T" },
        { taskUuid: "E", dependsOnUuid: "X" },
        { taskUuid: "F", dependsOnUuid: "T" }, // already done → not counted
        { taskUuid: "G", dependsOnUuid: "T" },
        { taskUuid: "G", dependsOnUuid: "Y" }, // other dep closed → counted
      ],
      acceptanceCriterion: [
        { taskUuid: "T", required: true, status: "passed", devStatus: "passed" },
        { taskUuid: "T", required: true, status: "pending", devStatus: "passed" },
        { taskUuid: "T", required: false, status: "pending", devStatus: "pending" },
      ],
      activity: [
        { companyUuid: C, targetType: "task", targetUuid: "T", action: "status_changed", value: { status: "in_progress" }, createdAt: t("2026-11-19T00:00:00Z") },
        { companyUuid: C, targetType: "task", targetUuid: "T", action: "status_changed", value: { status: "to_verify" }, createdAt: t("2026-11-18T00:00:00Z") },
        { companyUuid: C, targetType: "task", targetUuid: "T", action: "submitted", value: null, createdAt: t("2026-11-17T00:00:00Z") },
      ],
    });
    const items = await buildPendingItems(auth, { now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.key).toBe("task_to_verify:T");
    expect(item.category).toBe("human_wait");
    expect(item.impact).toEqual({ unblockedTasks: 2 });
    expect(item.reasonParams).toEqual({ acTotal: 3, acPassed: 1, acDevPassed: 2, acRequiredUnmet: 1 });
    expect(item.waitingSince).toBe("2026-11-18T00:00:00.000Z");
    expect(item.version).toBe("2026-11-21T00:00:00.000Z");
    expect(item.actor).toEqual({ type: "agent", uuid: AGENT, name: "Clay" });
    expect(item.actions).toEqual(["verify_task", "reopen_task", "open"]);
    expect(item.evidence.map((e) => e.label)).toEqual(["pending.evidence.acceptanceCriteria", "pending.evidence.proposal"]);
  });

  it("matches the spec scenario: D depends only on T, E on T and unfinished X → unblockedTasks = 1", async () => {
    setDb({
      task: [task("T"), task("D", { status: "open" }), task("E", { status: "open" }), task("X", { status: "in_progress" })],
      taskDependency: [
        { taskUuid: "D", dependsOnUuid: "T" },
        { taskUuid: "E", dependsOnUuid: "T" },
        { taskUuid: "E", dependsOnUuid: "X" },
      ],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.impact.unblockedTasks).toBe(1);
    expect(item.waitingSince).toBe("2026-11-21T00:00:00.000Z");
  });

  it("uses the linked idea's requesters for a Quick Task with ideaUuid", async () => {
    setDb({
      idea: [idea("idea-q", { createdByUuid: OTHER, assignedByType: "user", assignedByUuid: U })],
      task: [task("T", { ideaUuid: "idea-q", createdByUuid: OTHER })],
    });
    expect(types(await buildPendingItems(auth, { now: NOW }))).toEqual(["task_to_verify"]);
  });

  it("does not fall back to the task creator when the linked idea has no user requester", async () => {
    setDb({ idea: [idea("idea-q", { createdByUuid: AGENT })], task: [task("T", { ideaUuid: "idea-q" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("falls back to the creator / user assigner for standalone Quick Tasks", async () => {
    setDb({
      task: [
        task("T1"), // created by me
        task("T2", { createdByUuid: AGENT, assignedByType: "user", assignedByUuid: U }),
        task("T3", { createdByUuid: AGENT, assignedByType: "agent", assignedByUuid: AGENT }),
        task("T4", { createdByUuid: OTHER }),
      ],
    });
    const keys = (await buildPendingItems(auth, { now: NOW })).map((i) => i.key).sort();
    expect(keys).toEqual(["task_to_verify:T1", "task_to_verify:T2"]);
  });

  it("hides a task whose source proposal is missing", async () => {
    setDb({ task: [task("T", { proposalUuid: "gone" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("resolves an instance-pinned assignee to its agent as actor", async () => {
    setDb({
      task: [task("T", { assigneeType: "agent_instance", assigneeUuid: "inst-1" })],
      agentInstance: [{ uuid: "inst-1", companyUuid: C, agentUuid: "agent-2" }],
      agent: [
        { uuid: AGENT, companyUuid: C, name: "Clay", ownerUuid: U },
        { uuid: "agent-2", companyUuid: C, name: "Other bot", ownerUuid: OTHER },
      ],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.actor).toEqual({ type: "agent", uuid: "agent-2", name: "Other bot" });
  });

  it("drops the actor when the assignee cannot be resolved", async () => {
    setDb({ task: [task("T", { assigneeType: "agent_instance", assigneeUuid: "inst-missing" })] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.actor).toBeUndefined();
  });

  it.each(["done", "in_progress", "closed"])("vanishes once the task is %s", async (status) => {
    setDb({ task: [task("T", { status })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });
});

// ===== elaboration_pending =====

describe("elaboration_pending", () => {
  const round = (uuid: string, roundNumber: number, status: string, extra: Row = {}): Row => ({
    uuid, companyUuid: C, ideaUuid: "idea-e", roundNumber, status, createdByType: "agent", createdByUuid: AGENT,
    createdAt: t(`2026-11-0${roundNumber}T00:00:00Z`), updatedAt: t(`2026-11-0${roundNumber}T06:00:00Z`), ...extra,
  });

  it("emits one item for the latest pending round with ideaCanProceed when it is the only open one", async () => {
    setDb({ idea: [idea("idea-e")], elaborationRound: [round("r1", 1, "validated"), round("r2", 2, "pending_answers")] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toMatchObject({
      key: "elaboration_pending:idea-e",
      type: "elaboration_pending",
      category: "human_wait",
      entity: { type: "idea", uuid: "idea-e", href: `/projects/${P1}/dashboard/idea-e` },
      reasonParams: { roundNumber: 2 },
      waitingSince: "2026-11-02T00:00:00.000Z",
      version: "2026-11-02T06:00:00.000Z",
      impact: { ideaCanProceed: true },
      actions: ["answer_elaboration", "open"],
      actor: { type: "agent", uuid: AGENT, name: "Clay" },
    });
  });

  it("reports ideaCanProceed=false when another round is also unanswered", async () => {
    setDb({ idea: [idea("idea-e")], elaborationRound: [round("r1", 1, "pending_answers"), round("r2", 2, "pending_answers")] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.impact.ideaCanProceed).toBe(false);
  });

  it("vanishes once the latest round is answered", async () => {
    setDb({ idea: [idea("idea-e")], elaborationRound: [round("r1", 1, "pending_answers"), round("r2", 2, "answered")] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("is hidden from non-requesters and from ideas outside the accessible projects", async () => {
    setDb({
      idea: [idea("idea-e", { createdByUuid: OTHER }), idea("idea-f", { projectUuid: "project-hidden" })],
      elaborationRound: [round("r1", 1, "pending_answers"), round("r9", 1, "pending_answers", { ideaUuid: "idea-f" })],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("hides rounds whose idea no longer exists", async () => {
    setDb({ elaborationRound: [round("r1", 1, "pending_answers")] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });
});

// ===== execution items =====

describe("exec_interrupted", () => {
  const exec = (uuid: string, extra: Row = {}): Row => ({
    uuid, companyUuid: C, agentUuid: AGENT, entityType: "task", entityUuid: "T", directIdeaUuid: "idea-1",
    interruptedReason: "user", status: "interrupted", updatedAt: t("2026-11-22T00:00:00Z"), ...extra,
  });

  it("skips an interrupted swarm attempt execution but keeps a normal task execution", async () => {
    setDb({
      idea: [idea("idea-1")],
      task: [task("T", { status: "in_progress" })],
      daemonExecution: [
        exec("ex-swarm", { entityType: "swarm_worker", entityUuid: "worker-1", sessionId: "swarm:worker-1:2" }),
        exec("ex-task", { sessionId: "task:T" }),
      ],
    });
    const keys = (await buildPendingItems(auth, { now: NOW, types: ["exec_interrupted"] })).map((i) => i.key);
    expect(keys).toEqual(["exec_interrupted:ex-task"]);
  });

  it("is shown to the agent owner with stalledItems = 1 + open dependents", async () => {
    setDb({
      idea: [idea("idea-1")],
      task: [task("T", { status: "in_progress" }), task("D", { status: "open" }), task("Z", { status: "done" })],
      taskDependency: [{ taskUuid: "D", dependsOnUuid: "T" }, { taskUuid: "Z", dependsOnUuid: "T" }],
      daemonExecution: [exec("ex-1")],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toMatchObject({
      key: "exec_interrupted:ex-1",
      type: "exec_interrupted",
      category: "execution",
      entity: { type: "task", uuid: "T", href: `/projects/${P1}/tasks/T` },
      reason: "pending.reason.execInterrupted",
      reasonParams: { interruptedReason: "user", agentName: "Clay" },
      waitingSince: "2026-11-22T00:00:00.000Z",
      impact: { stalledItems: 2 },
      actions: ["open_session", "open"],
    });
    expect(item.evidence.map((e) => e.label)).toEqual(["pending.evidence.execution", "pending.evidence.session"]);
    // Execution items carry no mutating actions → no editor lookup needed.
    expect(mockGetProjectAccess).not.toHaveBeenCalled();
  });

  it("resolves proposal / idea entities and falls back to the direct idea for documents", async () => {
    setDb({
      idea: [idea("idea-1"), idea("idea-2")],
      proposal: [proposal("prop-x", { status: "draft" })],
      document: [{ uuid: "doc-x", companyUuid: C, projectUuid: P1, title: "Doc", createdByUuid: U }],
      daemonExecution: [
        exec("ex-p", { entityType: "proposal", entityUuid: "prop-x", directIdeaUuid: null, interruptedReason: null }),
        exec("ex-i", { entityType: "idea", entityUuid: "idea-2" }),
        exec("ex-d", { entityType: "document", entityUuid: "doc-x", directIdeaUuid: "idea-1" }),
        exec("ex-orphan", { entityType: "document", entityUuid: "doc-x", directIdeaUuid: null }),
      ],
    });
    const items = await buildPendingItems(auth, { now: NOW });
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
    expect(Object.keys(byKey).sort()).toEqual(["exec_interrupted:ex-d", "exec_interrupted:ex-i", "exec_interrupted:ex-p"]);
    expect(byKey["exec_interrupted:ex-p"].entity.type).toBe("proposal");
    expect(byKey["exec_interrupted:ex-p"].actions).toEqual(["open"]);
    expect(byKey["exec_interrupted:ex-p"].reasonParams?.interruptedReason).toBe("unknown");
    expect(byKey["exec_interrupted:ex-p"].impact).toEqual({ stalledItems: 1 });
    expect(byKey["exec_interrupted:ex-i"].entity.uuid).toBe("idea-2");
    expect(byKey["exec_interrupted:ex-d"].entity).toMatchObject({ type: "idea", uuid: "idea-1" });
  });

  it("disappears once the target task / proposal / idea is terminal", async () => {
    setDb({
      idea: [idea("idea-closed", { status: "closed" }), idea("idea-done"), idea("idea-1")],
      task: [task("T-done", { status: "done" }), task("T-closed", { status: "closed" })],
      proposal: ["approved", "rejected", "closed", "revised"].map((s) => proposal(`prop-${s}`, { status: s })),
      daemonExecution: [
        exec("ex-t-done", { entityUuid: "T-done" }),
        exec("ex-t-closed", { entityUuid: "T-closed" }),
        ...["approved", "rejected", "closed", "revised"].map((s) =>
          exec(`ex-p-${s}`, { entityType: "proposal", entityUuid: `prop-${s}` })),
        exec("ex-i-closed", { entityType: "idea", entityUuid: "idea-closed" }),
        exec("ex-i-done", { entityType: "idea", entityUuid: "idea-done" }),
      ],
    });
    mockLoadContexts.mockResolvedValue(new Map([["idea-done", { done: true }]]));
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
    // The closed idea short-circuits; only the open target idea needs a derived-status context.
    const contextIdeas = (mockLoadContexts.mock.calls[0][2] as Array<{ uuid: string }>).map((i) => i.uuid);
    expect(contextIdeas).toContain("idea-done");
    expect(contextIdeas).not.toContain("idea-closed");
  });

  it("stays while the target is unfinished (elaborated idea, open task, draft/pending proposal, document)", async () => {
    setDb({
      idea: [idea("idea-1"), idea("idea-2", { status: "elaborated" })],
      task: [task("T-open", { status: "in_progress" }), task("T-verify", { status: "to_verify", createdByUuid: OTHER })],
      proposal: [proposal("prop-draft", { status: "draft" }), proposal("prop-pending", { status: "pending", inputUuids: [] })],
      document: [{ uuid: "doc-x", companyUuid: C, projectUuid: P1, title: "Doc", createdByUuid: U }],
      daemonExecution: [
        exec("ex-t-open", { entityUuid: "T-open" }),
        exec("ex-t-verify", { entityUuid: "T-verify" }),
        exec("ex-p-draft", { entityType: "proposal", entityUuid: "prop-draft" }),
        exec("ex-p-pending", { entityType: "proposal", entityUuid: "prop-pending" }),
        exec("ex-i-elaborated", { entityType: "idea", entityUuid: "idea-2" }),
        exec("ex-d", { entityType: "document", entityUuid: "doc-x", directIdeaUuid: "idea-1" }),
      ],
    });
    // Even with idea-1 delivered, a document execution has no lifecycle and stays.
    mockLoadContexts.mockResolvedValue(new Map([["idea-1", { done: true }]]));
    const keys = (await buildPendingItems(auth, { now: NOW, types: ["exec_interrupted"] })).map((i) => i.key).sort();
    expect(keys).toEqual([
      "exec_interrupted:ex-d", "exec_interrupted:ex-i-elaborated", "exec_interrupted:ex-p-draft",
      "exec_interrupted:ex-p-pending", "exec_interrupted:ex-t-open", "exec_interrupted:ex-t-verify",
    ]);
  });

  it("vanishes once the execution resumes", async () => {
    setDb({ task: [task("T", { status: "in_progress" })], daemonExecution: [exec("ex-1", { status: "running" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("is only shown to the agent owner", async () => {
    setDb({
      agent: [{ uuid: AGENT, companyUuid: C, name: "Clay", ownerUuid: OTHER }],
      task: [task("T", { status: "in_progress" })],
      daemonExecution: [exec("ex-1")],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
    expect(mockPrisma.daemonExecution.findMany).not.toHaveBeenCalled();
  });

  it("is hidden when the entity's project is not accessible", async () => {
    setDb({ task: [task("T", { status: "in_progress", projectUuid: "project-hidden" })], daemonExecution: [exec("ex-1")] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });
});

describe("exec_failed_turn", () => {
  const session = (uuid: string, extra: Row = {}): Row => ({
    uuid, companyUuid: C, agentUuid: AGENT, directIdeaUuid: "idea-1", title: "Chat", ...extra,
  });
  const turn = (uuid: string, sessionUuid: string, seq: number, wakeError: unknown, extra: Row = {}): Row => ({
    uuid, sessionUuid, seq, wakeError, endedAt: null, createdAt: t(`2026-11-1${seq}T00:00:00Z`), ...extra,
  });

  it("is produced for a session whose latest turn carries a wakeError", async () => {
    setDb({
      idea: [idea("idea-1")],
      daemonSession: [session("s1")],
      daemonSessionTurn: [
        turn("turn-1", "s1", 1, null),
        turn("turn-2", "s1", 2, { code: "invalid_path" }, { endedAt: t("2026-11-12T05:00:00Z") }),
      ],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toMatchObject({
      key: "exec_failed_turn:turn-2",
      type: "exec_failed_turn",
      category: "execution",
      entity: { type: "idea", uuid: "idea-1", title: "Chat" },
      reasonParams: { agentName: "Clay", errorCode: "invalid_path" },
      waitingSince: "2026-11-12T05:00:00.000Z",
      impact: { stalledItems: 1 },
      actions: ["open_session", "open"],
    });
  });

  it("skips swarm attempt sessions but keeps a normal task session with a wakeError", async () => {
    setDb({
      idea: [idea("idea-1")],
      daemonSession: [
        session("s-swarm", { sessionId: "swarm:worker-1:1" }),
        session("s-task", { sessionId: "task:T" }),
      ],
      daemonSessionTurn: [
        turn("turn-swarm", "s-swarm", 1, { code: "spawn_failed" }),
        turn("turn-task", "s-task", 1, { code: "invalid_path" }),
      ],
    });
    const keys = (await buildPendingItems(auth, { now: NOW, types: ["exec_failed_turn"] })).map((i) => i.key);
    expect(keys).toEqual(["exec_failed_turn:turn-task"]);
  });

  it("uses createdAt and the idea title when endedAt/title/code are absent", async () => {
    setDb({
      idea: [idea("idea-1")],
      daemonSession: [session("s1", { title: null })],
      daemonSessionTurn: [turn("turn-1", "s1", 1, { message: "boom" })],
    });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.waitingSince).toBe("2026-11-11T00:00:00.000Z");
    expect(item.entity.title).toBe("Idea idea-1");
    expect(item.reasonParams).toEqual({ agentName: "Clay" });
  });

  it("is superseded by a later turn in the same session", async () => {
    setDb({
      idea: [idea("idea-1")],
      daemonSession: [session("s1")],
      daemonSessionTurn: [turn("turn-1", "s1", 1, { code: "crash" }), turn("turn-2", "s1", 2, null)],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("disappears once the session's idea is closed or delivered, stays while merely elaborated", async () => {
    setDb({
      idea: [idea("idea-closed", { status: "closed" }), idea("idea-done"), idea("idea-open", { status: "elaborated" })],
      daemonSession: [
        session("s-closed", { directIdeaUuid: "idea-closed" }),
        session("s-done", { directIdeaUuid: "idea-done" }),
        session("s-open", { directIdeaUuid: "idea-open" }),
      ],
      daemonSessionTurn: [
        turn("turn-c", "s-closed", 1, { code: "x" }),
        turn("turn-d", "s-done", 1, { code: "x" }),
        turn("turn-o", "s-open", 1, { code: "x" }),
      ],
    });
    mockLoadContexts.mockResolvedValue(new Map([["idea-done", { done: true }]]));
    const keys = (await buildPendingItems(auth, { now: NOW })).map((i) => i.key);
    expect(keys).toEqual(["exec_failed_turn:turn-o"]);
  });

  it("skips ad-hoc sessions with no idea (no project to scope by)", async () => {
    setDb({ daemonSession: [session("s1", { directIdeaUuid: null })], daemonSessionTurn: [turn("turn-1", "s1", 1, { code: "x" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });
});

describe("agent_offline", () => {
  const conn = (extra: Row = {}): Row => ({
    companyUuid: C, agentUuid: AGENT, status: "offline", lastSeenAt: t("2026-11-25T00:00:00Z"), ...extra,
  });

  it("counts both agent and agent_instance assignments across tasks and ideas", async () => {
    setDb({
      daemonConnection: [conn(), conn({ status: "online", lastSeenAt: t("2026-11-26T00:00:00Z") })], // second is stale
      agentInstance: [{ uuid: "inst-1", companyUuid: C, agentUuid: AGENT }],
      task: [
        task("A1", { status: "assigned" }),
        task("A2", { status: "in_progress", assigneeType: "agent_instance", assigneeUuid: "inst-1", projectUuid: P2 }),
        task("A3", { status: "in_progress", assigneeType: "agent_instance", assigneeUuid: "inst-1", projectUuid: P2 }),
        task("A4", { status: "done" }),
      ],
      idea: [
        idea("I1", { assigneeType: "agent_instance", assigneeUuid: "inst-1", projectUuid: P2 }),
        idea("I2", { assigneeType: "agent", assigneeUuid: AGENT, status: "closed" }),
        idea("I3", { assigneeType: "agent", assigneeUuid: AGENT }), // derived done
      ],
    });
    mockLoadContexts.mockResolvedValue(new Map([["I3", { done: true }]]));
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toMatchObject({
      key: "agent_offline:agent-1",
      type: "agent_offline",
      category: "execution",
      projectUuid: P2,
      projectName: "Beta",
      entity: { type: "agent", uuid: AGENT, title: "Clay", href: "/settings" },
      reason: "pending.reason.agentOffline",
      reasonParams: { agentName: "Clay", stalledItems: 4 },
      waitingSince: "2026-11-26T00:00:00.000Z",
      impact: { stalledItems: 4 },
      actions: ["open"],
    });
  });

  it("detects an offline agent whose only stalled work is instance-pinned", async () => {
    setDb({
      daemonConnection: [conn()],
      agentInstance: [{ uuid: "inst-1", companyUuid: C, agentUuid: AGENT }],
      task: [task("A1", { status: "in_progress", assigneeType: "agent_instance", assigneeUuid: "inst-1" })],
    });
    const items = await buildPendingItems(auth, { now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0].impact).toEqual({ stalledItems: 1 });
  });

  it("produces nothing when any connection is effectively online", async () => {
    setDb({
      daemonConnection: [conn(), conn({ status: "online", lastSeenAt: new Date(NOW - 1000) })],
      task: [task("A1", { status: "assigned" })],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("produces nothing for an agent that never registered a connection", async () => {
    setDb({ task: [task("A1", { status: "assigned" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
    expect(mockPrisma.task.findMany.mock.calls.some(([a]) => a.where.OR)).toBe(false);
  });

  it("produces nothing when the offline agent has no unfinished work", async () => {
    setDb({ daemonConnection: [conn()], task: [task("A1", { status: "done" })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
  });

  it("uses Date.now when no clock is injected", async () => {
    setDb({ daemonConnection: [conn()], task: [task("A1", { status: "assigned" })] });
    expect(types(await buildPendingItems(auth))).toEqual(["agent_offline"]);
  });
});

// ===== cross-cutting =====

describe("scoping, filtering and ordering", () => {
  function mixedDb() {
    setDb({
      idea: [idea("idea-1"), idea("idea-2", { projectUuid: P2 })],
      proposal: [
        proposal("prop-old", { updatedAt: t("2026-11-01T00:00:00Z") }),
        proposal("prop-tie-small", { updatedAt: t("2026-11-05T00:00:00Z"), taskDrafts: [], documentDrafts: [] }),
        proposal("prop-tie-big", { updatedAt: t("2026-11-05T00:00:00Z") }),
        proposal("prop-p2", { projectUuid: P2, inputUuids: ["idea-2"], updatedAt: t("2026-11-03T00:00:00Z") }),
      ],
      task: [task("T", { updatedAt: t("2026-11-04T00:00:00Z") })],
    });
  }

  it("sorts oldest-first with impact tie-break", async () => {
    mixedDb();
    const keys = (await buildPendingItems(auth, { now: NOW })).map((i) => i.key);
    expect(keys).toEqual([
      "proposal_pending:prop-old",
      "proposal_pending:prop-p2",
      "task_to_verify:T",
      "proposal_pending:prop-tie-big",
      "proposal_pending:prop-tie-small",
    ]);
  });

  it("filters by project and type without querying unrequested sources", async () => {
    mixedDb();
    const items = await buildPendingItems(auth, { now: NOW, projectUuids: [P2] });
    expect(items.map((i) => i.key)).toEqual(["proposal_pending:prop-p2"]);

    vi.clearAllMocks();
    mockAccessible.mockResolvedValue([P1, P2]);
    mockGetProjectAccess.mockResolvedValue({ project: { uuid: P1 }, level: "editor" });
    const onlyTasks = await buildPendingItems(auth, { now: NOW, types: ["task_to_verify"] });
    expect(types(onlyTasks)).toEqual(["task_to_verify"]);
    expect(mockPrisma.proposal.findMany).not.toHaveBeenCalled();
    // Only the actor-name lookup hits Agent; the owned-agent (execution) query is skipped.
    expect(mockPrisma.agent.findMany.mock.calls.some(([a]) => "ownerUuid" in a.where)).toBe(false);
    expect(mockPrisma.daemonExecution.findMany).not.toHaveBeenCalled();
    expect(mockPrisma.elaborationRound.findMany).not.toHaveBeenCalled();
  });

  it("returns nothing for users without project access, empty type sets and non-user actors", async () => {
    mixedDb();
    mockAccessible.mockResolvedValue([]);
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
    mockAccessible.mockResolvedValue([P1]);
    expect(await buildPendingItems(auth, { now: NOW, projectUuids: ["project-hidden"] })).toEqual([]);
    expect(await buildPendingItems(auth, { now: NOW, types: [] })).toEqual([]);
    expect(await buildPendingItems({ type: "agent", companyUuid: C, actorUuid: AGENT })).toEqual([]);
  });

  it("scopes every query by companyUuid", async () => {
    mixedDb();
    await buildPendingItems(auth, { now: NOW });
    for (const m of MODELS) {
      for (const [args] of mockPrisma[m].findMany.mock.calls) {
        if (m === "taskDependency" || m === "acceptanceCriterion") continue; // keyed by company-scoped task uuids
        expect(args.where.companyUuid).toBe(C);
      }
    }
  });

  it("denies mutating actions when the project access lookup returns no project", async () => {
    mixedDb();
    mockGetProjectAccess.mockResolvedValue({ project: null, level: "none" });
    const items = await buildPendingItems(auth, { now: NOW });
    expect(items.every((i) => i.actions.join() === "open")).toBe(true);
  });

  it("falls back to empty names when a project row is missing", async () => {
    setDb({ project: [], idea: [idea("idea-1")], proposal: [proposal("prop-1")] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item.projectName).toBe("");
  });

  it("stays within a fixed query budget regardless of item count", async () => {
    const big = (n: number) => {
      const ideas = Array.from({ length: n }, (_, i) => idea(`idea-${i}`));
      setDb({
        idea: ideas,
        proposal: ideas.map((_, i) => proposal(`prop-${i}`, { inputUuids: [`idea-${i}`] })),
        task: Array.from({ length: n }, (_, i) => task(`T${i}`, { proposalUuid: `prop-${i}` })),
        elaborationRound: ideas.map((_, i) => ({
          uuid: `r${i}`, companyUuid: C, ideaUuid: `idea-${i}`, roundNumber: 1, status: "pending_answers",
          createdByType: "agent", createdByUuid: AGENT, createdAt: t("2026-11-01T00:00:00Z"), updatedAt: t("2026-11-01T00:00:00Z"),
        })),
        daemonExecution: Array.from({ length: n }, (_, i) => ({
          uuid: `ex-${i}`, companyUuid: C, agentUuid: AGENT, entityType: "task", entityUuid: `T${i}`, directIdeaUuid: `idea-${i}`,
          interruptedReason: "crash", status: "interrupted", updatedAt: t("2026-11-02T00:00:00Z"),
        })),
        daemonConnection: [{ companyUuid: C, agentUuid: AGENT, status: "offline", lastSeenAt: t("2026-11-01T00:00:00Z") }],
      });
    };
    const totalCalls = () => MODELS.reduce((sum, m) => sum + mockPrisma[m].findMany.mock.calls.length, 0);

    big(2);
    const small = await buildPendingItems(auth, { now: NOW });
    const smallCalls = totalCalls();
    vi.clearAllMocks();
    mockAccessible.mockResolvedValue([P1, P2]);
    mockGetProjectAccess.mockResolvedValue({ project: { uuid: P1 }, level: "editor" });
    mockLoadContexts.mockResolvedValue(new Map());
    big(25);
    const large = await buildPendingItems(auth, { now: NOW });
    expect(large.length).toBeGreaterThan(small.length);
    expect(totalCalls()).toBe(smallCalls);
    expect(totalCalls()).toBeLessThanOrEqual(20);
    // One access lookup per distinct project with mutating actions.
    expect(mockGetProjectAccess).toHaveBeenCalledTimes(1);
  });
});

describe("resolveProposalHandlerUserUuids (proposal_submitted audience)", () => {
  it("returns the same users who see the proposal_pending item", async () => {
    setDb({
      idea: [idea("idea-1", { createdByUuid: AGENT, assignedByType: "user", assignedByUuid: OTHER }), idea("idea-2")],
      proposal: [proposal("prop-1", { inputUuids: ["idea-1", "idea-2"] })],
    });
    expect((await resolveProposalHandlerUserUuids(C, "prop-1")).sort()).toEqual([OTHER, U].sort());
  });

  it("uses user document creators for document-input proposals", async () => {
    setDb({
      document: [
        { uuid: "doc-u", companyUuid: C, projectUuid: P1, title: "D", createdByUuid: U },
        { uuid: "doc-a", companyUuid: C, projectUuid: P1, title: "D", createdByUuid: AGENT },
      ],
      proposal: [proposal("prop-d", { inputType: "document", inputUuids: ["doc-u", "doc-a"] })],
    });
    expect(await resolveProposalHandlerUserUuids(C, "prop-d")).toEqual([U]);
  });

  it("drops a user-typed assigner that has no user row, and returns [] for missing/empty/unknown inputs", async () => {
    setDb({
      idea: [idea("idea-1", { createdByUuid: AGENT, assignedByType: "user", assignedByUuid: "ghost" })],
      proposal: [
        proposal("prop-1"),
        proposal("prop-empty", { inputUuids: [] }),
        proposal("prop-other", { inputType: "manual", inputUuids: ["x"] }),
        proposal("prop-gone", { inputUuids: ["idea-missing"] }),
      ],
    });
    expect(await resolveProposalHandlerUserUuids(C, "prop-1")).toEqual([]);
    expect(await resolveProposalHandlerUserUuids(C, "prop-missing")).toEqual([]);
    expect(await resolveProposalHandlerUserUuids(C, "prop-empty")).toEqual([]);
    expect(await resolveProposalHandlerUserUuids(C, "prop-other")).toEqual([]);
    expect(await resolveProposalHandlerUserUuids(C, "prop-gone")).toEqual([]);
    expect(mockPrisma.proposal.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { companyUuid: C, uuid: "prop-1" } }));
  });
});

describe("helpers", () => {
  it("parsePendingTypes handles empty, groups, explicit types and invalid tokens", () => {
    expect(parsePendingTypes(undefined)).toBeUndefined();
    expect(parsePendingTypes("")).toBeUndefined();
    expect(parsePendingTypes("all")).toBeUndefined();
    expect(parsePendingTypes("approvals")).toEqual(["proposal_pending", "task_to_verify", "swarm_plan_pending"]);
    expect(parsePendingTypes("execution, elaboration_pending")).toEqual([
      "exec_interrupted", "exec_failed_turn", "agent_offline", "elaboration_pending",
    ]);
    expect(parsePendingTypes("nope")).toBeNull();
    expect(isPendingItemType("agent_offline")).toBe(true);
    expect(isPendingItemType("x")).toBe(false);
  });

  it("countPendingItems groups by type and project; sortPendingItems breaks full ties by key", () => {
    const base = { waitingSince: "2026-11-01T00:00:00.000Z", impact: {} } as PendingItem;
    const items = [
      { ...base, key: "b", type: "agent_offline", projectUuid: P1, impact: { ideaCanProceed: false } },
      { ...base, key: "a", type: "agent_offline", projectUuid: P2, impact: { ideaCanProceed: false } },
      { ...base, key: "c", type: "elaboration_pending", projectUuid: P1, impact: { ideaCanProceed: true } },
      { ...base, key: "a", type: "task_to_verify", projectUuid: P1 },
    ] as PendingItem[];
    expect(sortPendingItems(items).map((i) => i.key)).toEqual(["c", "a", "a", "b"]);
    const counts = countPendingItems(items);
    expect(counts.total).toBe(4);
    expect(counts.byType.agent_offline).toBe(2);
    expect(counts.byType.proposal_pending).toBe(0);
    expect(counts.byProject).toEqual({ [P1]: 3, [P2]: 1 });
  });

  it("getPendingActions returns items with counts", async () => {
    setDb({ idea: [idea("idea-1")], proposal: [proposal("prop-1")] });
    const result = await getPendingActions(auth, { now: NOW });
    expect(result.items).toHaveLength(1);
    expect(result.counts.total).toBe(1);
    expect(result.counts.byType.proposal_pending).toBe(1);
  });

  it("getPendingActions works with default options", async () => {
    const result = await getPendingActions(auth);
    expect(result).toEqual({ items: [], counts: expect.objectContaining({ total: 0 }) });
  });
});

// ===== swarm_plan_pending (add-swarm-run-single-agent §4) =====

describe("swarm_plan_pending", () => {
  function swarmRun(uuid: string, extra: Row = {}): Row {
    return {
      uuid, companyUuid: C, projectUuid: P1, targetType: "task", targetUuid: "task-x", rootIdeaUuid: "idea-1",
      mainAgentUuid: AGENT, mode: "readonly", goal: "Split the audit", planVersion: 2, status: "pending_confirmation",
      createdAt: t("2026-11-25T00:00:00Z"), updatedAt: t("2026-11-26T00:00:00Z"), workers: [{ uuid: "w1" }, { uuid: "w2" }],
      ...extra,
    };
  }

  it("is shown to the main agent's owner with confirm / cancel and the plan version", async () => {
    setDb({ idea: [idea("idea-1", { createdByUuid: OTHER })], swarmRun: [swarmRun("run-1")] });
    const [item] = await buildPendingItems(auth, { now: NOW });
    expect(item).toMatchObject({
      key: "swarm_plan_pending:run-1",
      type: "swarm_plan_pending",
      category: "human_wait",
      entity: { type: "idea", uuid: "idea-1", href: `/projects/${P1}/dashboard/idea-1` },
      reason: "pending.reason.swarmPlanPending",
      reasonParams: { agentName: "Clay", mode: "readonly", workers: 2, goal: "Split the audit" },
      waitingSince: "2026-11-25T00:00:00.000Z",
      version: "2",
      actor: { type: "agent", uuid: AGENT, name: "Clay" },
      impact: { workers: 2 },
      actions: ["confirm_swarm_plan", "cancel_swarm_plan", "open"],
      swarmRun: { uuid: "run-1", planVersion: 2, mode: "readonly", goal: "Split the audit" },
    });
  });

  it("is shown to the root Idea's requester even when the agent is someone else's", async () => {
    setDb({
      agent: [{ uuid: "agent-2", companyUuid: C, name: "Other bot", ownerUuid: OTHER }],
      idea: [idea("idea-1")],
      swarmRun: [swarmRun("run-1", { mainAgentUuid: "agent-2" })],
    });
    const items = await buildPendingItems(auth, { now: NOW });
    expect(items.map((i) => i.key)).toEqual(["swarm_plan_pending:run-1"]);
    expect(items[0].actor).toEqual({ type: "agent", uuid: "agent-2", name: "Other bot" });
  });

  it("is hidden from unrelated users, viewers lose the mutating actions, and the approvals group includes it", async () => {
    setDb({
      agent: [{ uuid: "agent-2", companyUuid: C, name: "Other bot", ownerUuid: OTHER }],
      idea: [idea("idea-1", { createdByUuid: OTHER })],
      swarmRun: [swarmRun("run-1", { mainAgentUuid: "agent-2" })],
    });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);

    setDb({ idea: [idea("idea-1")], swarmRun: [swarmRun("run-1")] });
    mockGetProjectAccess.mockResolvedValue({ project: { uuid: P1 }, level: "viewer" });
    const [item] = await buildPendingItems(auth, { now: NOW, types: parsePendingTypes("approvals")! });
    expect(item.actions).toEqual(["open"]);
    const { counts } = await getPendingActions(auth, { now: NOW });
    expect(counts.byType.swarm_plan_pending).toBe(1);
  });

  it("never surfaces a requested goal request (the agent, not a human, acts next)", async () => {
    setDb({ idea: [idea("idea-1")], swarmRun: [swarmRun("run-1", { status: "requested", workers: [] })] });
    expect(await buildPendingItems(auth, { now: NOW })).toEqual([]);
    expect((await getPendingActions(auth, { now: NOW })).counts.total).toBe(0);
  });

  it("skips the swarm query when the type is filtered out", async () => {
    setDb({ idea: [idea("idea-1")], swarmRun: [swarmRun("run-1")] });
    expect(types(await buildPendingItems(auth, { now: NOW, types: ["proposal_pending"] }))).toEqual([]);
    expect(mockPrisma.swarmRun.findMany).not.toHaveBeenCalled();
  });
});
