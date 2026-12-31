// add-swarm-run-single-agent — swarm-run.service on a real (PGlite) database with every
// migration applied: owner resolution, plan authorisation, state machine, acceptance,
// completion outbox and the run event log.
import crypto from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../generated/prisma/client";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));

type Svc = typeof import("../swarm-run.service");
type Auth = import("@/types/auth").AuthContext;

const PLAN = {
  goal: "Investigate the flaky suite",
  mode: "readonly",
  maxWorkers: 2,
  workerTimeoutSec: 600,
  workers: [
    { goal: "shard one", expectedOutput: "findings", input: { text: "a" } },
    { goal: "shard two", expectedOutput: "findings" },
  ],
};

describe("swarm-run.service on a real database", () => {
  let database: PGlite;
  let socket: PGLiteSocketServer;
  let directory: string;
  let pool: pg.Pool;
  let db: typeof import("@/lib/prisma").prisma;
  let svc: Svc;
  let eventBus: typeof import("@/lib/event-bus").eventBus;

  let companyUuid: string;
  let userUuid: string;
  let agentUuid: string;
  let otherAgentUuid: string;
  let projectUuid: string;
  let ideaUuid: string;
  let proposalUuid: string;
  let taskUuid: string;
  let connectionUuid: string;
  let user: Auth;
  let agent: Auth;
  let dispatchCalls: string[];
  const changes: Array<{ entityType: string; entityUuid: string }> = [];

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("REDIS_HOST", "");
    database = new PGlite();
    for (const migration of (await readdir("prisma/migrations")).filter((name) => /^\d/.test(name)).sort()) {
      await database.exec(await readFile(join("prisma/migrations", migration, "migration.sql"), "utf8"));
    }
    directory = await mkdtemp(join(tmpdir(), "chorus-swarm-test-"));
    socket = new PGLiteSocketServer({ db: database, path: join(directory, ".s.PGSQL.5432") });
    await socket.start();
    pool = new pg.Pool({ host: directory, port: 5432, database: "postgres", user: "postgres", max: 1 });
    db = new PrismaClient({ adapter: new PrismaPg(pool) }) as unknown as typeof db;
    state.db = db;
    svc = await import("../swarm-run.service");
    ({ eventBus } = await import("@/lib/event-bus"));
    eventBus.on("change", (event: { entityType: string; entityUuid: string }) => { changes.push(event); });
  }, 60_000);

  afterAll(async () => {
    try {
      await db?.$disconnect();
      await pool?.end();
      await socket?.stop();
      await database?.close();
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  /** Test dispatcher (Task 3 stand-in): one attempt per pending/retrying worker. */
  async function dispatch(company: string, runUuid: string) {
    dispatchCalls.push(runUuid);
    await db.$transaction(async (tx) => {
      const run = await svc.lockRun(tx, company, runUuid);
      const workers = await tx.swarmWorker.findMany({ where: { runUuid, status: { in: ["pending", "retrying"] } }, orderBy: { index: "asc" } });
      for (const worker of workers) await svc.beginAttempt(tx, run, worker, { connectionUuid });
    });
  }

  beforeEach(async () => {
    svc.resetSwarmRunHooks();
    dispatchCalls = [];
    changes.length = 0;
    svc.setSwarmRunHooks({ dispatchPending: dispatch });
    companyUuid = (await db.company.create({ data: { name: "swarm co" } })).uuid;
    userUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Ada", email: "ada@x.test" } })).uuid;
    agentUuid = (await db.agent.create({ data: { companyUuid, name: "Clay", ownerUuid: userUuid } })).uuid;
    otherAgentUuid = (await db.agent.create({ data: { companyUuid, name: "Other", ownerUuid: userUuid } })).uuid;
    projectUuid = (await db.project.create({ data: { companyUuid, name: "P", visibility: "public" } })).uuid;
    ideaUuid = (await db.idea.create({ data: {
      companyUuid, projectUuid, title: "Idea", createdByUuid: userUuid, assigneeType: "agent", assigneeUuid: agentUuid,
    } })).uuid;
    proposalUuid = (await db.proposal.create({ data: {
      companyUuid, projectUuid, title: "Prop", inputType: "idea", inputUuids: [ideaUuid], createdByUuid: agentUuid,
    } })).uuid;
    taskUuid = (await db.task.create({ data: {
      companyUuid, projectUuid, title: "Task", proposalUuid, createdByUuid: agentUuid,
      status: "in_progress", assigneeType: "agent", assigneeUuid: agentUuid,
    } })).uuid;
    connectionUuid = (await db.daemonConnection.create({ data: {
      companyUuid, agentUuid, clientType: "claude_code", status: "online", host: "box", cwd: "/repo",
      lastSeenAt: new Date(), capabilities: ["swarmWorker"],
    } })).uuid;
    user = { type: "user", companyUuid, actorUuid: userUuid, name: "Ada" } as Auth;
    agent = { type: "agent", companyUuid, actorUuid: agentUuid, ownerUuid: userUuid, roles: [], permissions: [], agentName: "Clay" } as Auth;
  });

  const freshUser = () => ({ ...user });
  const freshAgent = () => ({ ...agent });
  const key = () => `key-${Math.random().toString(36).slice(2)}`;

  async function startTaskRun(plan: Record<string, unknown> = PLAN) {
    return svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan, idempotencyKey: key() });
  }

  async function workerAuth(runUuid: string, index: number) {
    const worker = await db.swarmWorker.findFirstOrThrow({ where: { runUuid, index } });
    return {
      auth: { companyUuid, actorUuid: agentUuid, agentName: "Clay", swarmWorker: { runUuid, workerUuid: worker.uuid, attempt: worker.currentAttempt, workerIndex: index } },
      worker,
    };
  }

  async function events(runUuid: string) {
    return db.swarmRunEvent.findMany({ where: { runUuid }, orderBy: { seq: "asc" } });
  }

  // ===== Schema =====

  it("applies the migration: UUID-first company-scoped rows and DaemonConnection.capabilities default", async () => {
    const plain = await db.daemonConnection.create({ data: { companyUuid, agentUuid: otherAgentUuid, clientType: "codex" } });
    expect(plain.capabilities).toEqual([]);
    const run = await startTaskRun();
    expect(run.uuid).toMatch(/^[0-9a-f-]{36}$/);
    const rows = await Promise.all([
      db.swarmRun.findMany({ where: { companyUuid } }),
      db.swarmWorker.findMany({ where: { companyUuid } }),
      db.swarmAttempt.findMany({ where: { companyUuid } }),
    ]);
    expect(rows.map((r) => r.length)).toEqual([1, 2, 2]);
    expect(run).toMatchObject({ spawnDepth: 0, executionHost: "box", executionCwd: "/repo", lastEventSeq: 4 });
    await db.swarmWorkerCredential.create({ data: {
      companyUuid, projectUuid, runUuid: run.uuid, workerUuid: run.workers[0].uuid, attempt: 1, agentUuid,
      tokenHash: "h", tokenPrefix: "chw_ab", expiresAt: new Date(Date.now() + 60_000),
    } });
    await db.project.delete({ where: { uuid: projectUuid } });
    expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(0);
    expect(await db.swarmWorkerCredential.count({ where: { companyUuid } })).toBe(0);
  });

  // ===== Owner resolution (§3.0) =====

  describe("resolveSwarmOwner", () => {
    it("maps task / idea / proposal targets to agent + anchor + root idea + capable connection", async () => {
      expect(await svc.resolveSwarmOwner(companyUuid, "task", taskUuid)).toMatchObject({
        mainAgentUuid: agentUuid, mainSessionId: `task:${taskUuid}`, rootIdeaUuid: ideaUuid, connection: { uuid: connectionUuid },
      });
      expect(await svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid)).toMatchObject({
        mainAgentUuid: agentUuid, mainSessionId: ideaUuid, rootIdeaUuid: ideaUuid,
      });
      expect(await svc.resolveSwarmOwner(companyUuid, "proposal", proposalUuid)).toMatchObject({
        mainAgentUuid: agentUuid, mainSessionId: ideaUuid, rootIdeaUuid: ideaUuid,
      });
    });

    it("resolves an agent_instance assignee to its agent and pins its place", async () => {
      const instance = await db.agentInstance.create({ data: { companyUuid, agentUuid, host: "box", cwd: "/repo" } });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeType: "agent_instance", assigneeUuid: instance.uuid } });
      expect(await svc.resolveSwarmOwner(companyUuid, "task", taskUuid)).toMatchObject({ mainAgentUuid: agentUuid, connection: { uuid: connectionUuid } });
      // A pin to a place with no capable connection never re-routes.
      const elsewhere = await db.agentInstance.create({ data: { companyUuid, agentUuid, host: "other", cwd: "/x" } });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: elsewhere.uuid } });
      expect((await svc.resolveSwarmOwner(companyUuid, "task", taskUuid)).connection).toBeNull();
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: "missing-instance" } });
      await expect(svc.resolveSwarmOwner(companyUuid, "task", taskUuid)).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
    });

    it("prefers the idea session origin, then the owner's project cwd, among capable connections", async () => {
      const second = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "claude_code", status: "online", host: "box", cwd: "/repo2", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      await db.projectAgentCwdPreference.create({ data: { companyUuid, userUuid, projectUuid, agentUuid, host: "box", cwd: "/repo2" } });
      expect((await svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid)).connection?.uuid).toBe(second.uuid);
      await db.daemonSession.create({ data: { companyUuid, agentUuid, sessionId: ideaUuid, directIdeaUuid: ideaUuid, originConnectionUuid: connectionUuid } });
      expect((await svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid)).connection?.uuid).toBe(connectionUuid);
    });

    it("throws no_agent_owner, not_main_agent, no_root_idea, not_found and (on demand) no_capable_daemon", async () => {
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeType: null, assigneeUuid: null } });
      await expect(svc.resolveSwarmOwner(companyUuid, "task", taskUuid)).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
      await db.idea.update({ where: { uuid: ideaUuid }, data: { assigneeType: "user", assigneeUuid: userUuid } });
      await expect(svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid)).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
      await expect(svc.resolveSwarmOwner(companyUuid, "proposal", proposalUuid)).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
      const docProposal = await db.proposal.create({ data: { companyUuid, projectUuid, title: "D", inputType: "document", inputUuids: ["d"], createdByUuid: agentUuid } });
      await expect(svc.resolveSwarmOwner(companyUuid, "proposal", docProposal.uuid)).rejects.toMatchObject({ swarmCode: "no_agent_owner" });

      const quick = await db.task.create({ data: { companyUuid, projectUuid, title: "Q", createdByUuid: userUuid, assigneeType: "agent", assigneeUuid: agentUuid } });
      await expect(svc.resolveSwarmOwner(companyUuid, "task", quick.uuid)).rejects.toMatchObject({ swarmCode: "no_root_idea" });
      await expect(svc.resolveSwarmOwner(companyUuid, "task", quick.uuid, { actor: { type: "agent", actorUuid: otherAgentUuid } }))
        .rejects.toMatchObject({ swarmCode: "not_main_agent", status: 403 });
      for (const type of ["task", "idea", "proposal"] as const) {
        await expect(svc.resolveSwarmOwner(companyUuid, type, "nope")).rejects.toMatchObject({ swarmCode: "not_found" });
      }
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      await expect(svc.resolveSwarmOwner(companyUuid, "task", quick.uuid, { requireConnection: true })).rejects.toMatchObject({ swarmCode: "no_root_idea" });
      await db.idea.update({ where: { uuid: ideaUuid }, data: { assigneeType: "agent", assigneeUuid: agentUuid } });
      await expect(svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid, { requireConnection: true })).rejects.toMatchObject({ swarmCode: "no_capable_daemon" });
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"], status: "offline" } });
      expect((await svc.resolveSwarmOwner(companyUuid, "idea", ideaUuid)).connection).toBeNull();
    });

    it("ignores client-supplied main agent / session / host fields and rejects a non-owner agent", async () => {
      const run = await svc.proposePlan(freshAgent(), {
        targetType: "task", targetUuid: taskUuid,
        plan: { ...PLAN, mainAgentUuid: otherAgentUuid, mainSessionId: "evil", executionHost: "evil", rootIdeaUuid: "evil" },
      });
      expect(run).toMatchObject({ mainAgentUuid: agentUuid, mainSessionId: `task:${taskUuid}`, rootIdeaUuid: ideaUuid, executionHost: null });
      const other = { ...agent, actorUuid: otherAgentUuid } as Auth;
      await expect(svc.proposePlan(other, { targetType: "task", targetUuid: taskUuid, plan: PLAN })).rejects.toMatchObject({ swarmCode: "not_main_agent" });
      await expect(svc.proposePlan(freshUser(), { targetType: "comment", targetUuid: taskUuid, plan: PLAN })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.proposePlan({ type: "super_admin", companyUuid, actorUuid: "x" } as Auth, { targetType: "task", targetUuid: taskUuid, plan: PLAN }))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      await expect(svc.startPlan(freshUser(), { targetType: "task", targetUuid: (await db.task.create({ data: {
        companyUuid, projectUuid, title: "U", proposalUuid, createdByUuid: userUuid,
      } })).uuid, plan: PLAN, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
      expect(await db.swarmRun.count({ where: { companyUuid, status: "running" } })).toBe(0);
    });
  });

  // ===== Plan validation / authorisation =====

  describe("plan authorisation", () => {
    it("rejects invalid plans and creates no run", async () => {
      await expect(startTaskRun({ ...PLAN, mode: "writable" })).rejects.toMatchObject({ swarmCode: "invalid_plan", status: 400 });
      await expect(startTaskRun({ ...PLAN, mode: "writable", baseSha: "abcdef1" })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(startTaskRun({ ...PLAN, maxWorkers: 1 })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: "x" }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.startPlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "user_only" });
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(0);
    });

    it("keeps an agent-proposed run pending with zero attempts until a user confirms", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      expect(run.status).toBe("pending_confirmation");
      expect(run.workers.every((w) => w.status === "pending" && w.dispatchWaitStartedAt === null)).toBe(true);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect(dispatchCalls).toEqual([]);
      await expect(svc.confirmPlan(freshAgent(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "user_only" });
      const confirmed = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() });
      expect(confirmed).toMatchObject({ status: "running", confirmedVersion: 1, confirmedByUuid: userUuid, executionCwd: "/repo" });
      expect(confirmed.workers.every((w) => w.status === "dispatched" && w.currentAttempt === 1)).toBe(true);
    });

    it("bumps planVersion on escalation and rejects confirming the old version", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, budgetTokens: 1000 } });
      const updated = await svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, budgetTokens: 5000 });
      expect(updated).toMatchObject({ planVersion: 2, status: "pending_confirmation", budgetTokens: 5000 });
      const writable = await svc.updatePlan(freshUser(), run.uuid, {
        ...PLAN, mode: "writable", baseSha: "abcdef1", workers: PLAN.workers.map((w) => ({ ...w, writeScope: ["src/**"] })),
      });
      expect(writable).toMatchObject({ planVersion: 3, mode: "writable", baseSha: "abcdef1" });
      expect(writable.workers[0].writeScope).toEqual(["src/**"]);
      const evs = await events(run.uuid);
      expect(evs.filter((e) => e.type === "plan_updated").map((e) => (e.payload as { escalated: boolean }).escalated)).toEqual([true, true]);
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "stale_plan_version" });
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      const ok = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 3, idempotencyKey: key() });
      expect(ok.status).toBe("running");
      await expect(svc.updatePlan(freshAgent(), run.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 2, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "invalid_transition" });
    });

    it("isPlanEscalation detects every widening and ignores narrowing", () => {
      const base = { mode: "readonly", maxWorkers: 2, workerTimeoutSec: 600, maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: 10, workerBudgetTokens: 10, workerBudgetUsd: 1 };
      const plan = (over: Record<string, unknown>) => svc.parsePlan({ ...PLAN, budgetTokens: 10, workerBudgetTokens: 10, workerBudgetUsd: 1, ...over });
      expect(svc.isPlanEscalation(base, plan({}))).toBe(false);
      expect(svc.isPlanEscalation(base, plan({ budgetTokens: 5, workerBudgetUsd: 0.5 }))).toBe(false);
      expect(svc.isPlanEscalation({ ...base, budgetTokens: null }, plan({}))).toBe(false);
      expect(svc.isPlanEscalation(base, plan({ workerBudgetUsd: null }))).toBe(true);
      expect(svc.isPlanEscalation(base, plan({ workerBudgetTokens: 11 }))).toBe(true);
      expect(svc.isPlanEscalation(base, plan({ maxWorkers: 3 }))).toBe(true);
      expect(svc.isPlanEscalation(base, plan({ workerTimeoutSec: 601 }))).toBe(true);
      expect(svc.isPlanEscalation(base, plan({ maxAttemptsPerWorker: 3 }))).toBe(true);
      expect(svc.isPlanEscalation(base, plan({ dispatchWaitSec: 1900 }))).toBe(true);
      expect(svc.isPlanEscalation({ ...base, workerBudgetUsd: null }, plan({}))).toBe(false);
    });

    it("a double / concurrent confirm with the same key yields one run and one attempt per worker", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      const k = key();
      const results = await Promise.all([
        svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: k }),
        svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: k }),
        svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() }),
      ]);
      expect(results.map((r) => r.uuid)).toEqual([run.uuid, run.uuid, run.uuid]);
      const again = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: k });
      expect(again.status).toBe("running");
      expect(dispatchCalls).toEqual([run.uuid]);
      const attempts = await db.swarmAttempt.findMany({ where: { runUuid: run.uuid } });
      expect(attempts.map((a) => a.attempt)).toEqual([1, 1]);
      expect((await events(run.uuid)).filter((e) => e.type === "confirmed")).toHaveLength(1);
      // A key that belongs to a different run conflicts.
      const other = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await expect(svc.confirmPlan(freshUser(), other.uuid, { planVersion: 1, idempotencyKey: k })).rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
    });

    it("a repeated / concurrent start with the same key creates one run", async () => {
      const k = key();
      const input = { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k };
      const [a, b] = await Promise.all([svc.startPlan(freshUser(), input), svc.startPlan(freshUser(), input)]);
      expect(a.uuid).toBe(b.uuid);
      expect((await svc.startPlan(freshUser(), input)).uuid).toBe(a.uuid);
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(1);
      expect(await db.swarmAttempt.count({ where: { runUuid: a.uuid } })).toBe(2);
      const stranger = (await db.user.create({ data: { companyUuid, oidcSub: "s2" } })).uuid;
      await expect(svc.startPlan({ ...user, actorUuid: stranger } as Auth, input)).rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
    });

    it("cancels with target_not_actionable when the target closes before confirmation", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      await db.task.update({ where: { uuid: taskUuid }, data: { status: "closed" } });
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "target_not_actionable", message: expect.stringContaining("closed") });
      const after = await svc.getRun(freshUser(), run.uuid);
      expect(after).toMatchObject({ status: "cancelled", cancelReason: "target_not_actionable" });
      expect(after.workers.every((w) => w.status === "cancelled" && w.failureReason === "run_cancelled")).toBe(true);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect((await events(run.uuid)).at(-1)).toMatchObject({ type: "cancelled", payload: { reason: "target_not_actionable" } });
      expect(dispatchCalls).toEqual([]);
      await expect(startTaskRun()).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
      await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN })).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
    });

    it("cancels a proposal-targeted pending run whose proposal was deleted", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "proposal", targetUuid: proposalUuid, plan: PLAN });
      await db.proposal.update({ where: { uuid: proposalUuid }, data: { status: "closed" } });
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
      const idea = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await db.idea.update({ where: { uuid: ideaUuid }, data: { assigneeType: "user", assigneeUuid: userUuid } });
      await expect(svc.confirmPlan(freshUser(), idea.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "no_agent_owner" });
      const gone = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      await db.task.delete({ where: { uuid: taskUuid } });
      await expect(svc.confirmPlan(freshUser(), gone.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ message: expect.stringContaining("deleted") });
    });

    it("starts the dispatch-wait clock at confirmation and records no start-time no_capable_daemon (harden D4: the dispatch pass records it)", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      svc.setSwarmRunHooks({ dispatchPending: async () => { throw new Error("dispatch down"); } });
      const confirmed = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() });
      expect(confirmed).toMatchObject({ status: "running", executionHost: null });
      expect(confirmed.workers.every((w) => w.status === "pending" && w.dispatchWaitStartedAt !== null)).toBe(true);
      expect((await events(run.uuid)).map((e) => e.type)).toEqual(["plan_created", "confirmed"]);
      const started = await startTaskRun();
      expect((await events(started.uuid)).map((e) => e.type)).toEqual(["plan_created", "confirmed"]);
    });

    it("Read-only plan keeps baseSha through propose, update and confirm; a malformed one is rejected; none stays valid (harden D8)", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, baseSha: "abc1234" } });
      expect(run.baseSha).toBe("abc1234");
      const updated = await svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, baseSha: "abc1234", goal: "edited" });
      expect(updated.baseSha).toBe("abc1234");
      expect((await events(run.uuid)).find((e) => e.type === "plan_updated")?.payload).toMatchObject({ baseSha: "abc1234" });
      const confirmed = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: updated.planVersion, idempotencyKey: key() });
      expect(confirmed.baseSha).toBe("abc1234");
      await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, baseSha: "XYZ" } }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      expect((await startTaskRun(PLAN)).baseSha).toBeNull();
    });

    it("rejects a writable run whose stored base SHA became invalid", async () => {
      const writablePlan = { ...PLAN, mode: "writable", baseSha: "abcdef1", workers: PLAN.workers.map((w) => ({ ...w, writeScope: ["a"] })) };
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: writablePlan });
      await db.swarmRun.update({ where: { uuid: run.uuid }, data: { baseSha: "NOT-A-SHA" } });
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.confirmPlan(freshUser(), "missing", { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "not_found" });
    });
  });

  // ===== State machine =====

  describe("state machine", () => {
    const RUN = ["pending_confirmation", "running", "aggregating", "completed", "partially_failed", "failed", "cancelled"];
    const WORKER = ["pending", "dispatched", "running", "retrying", "succeeded", "failed", "cancelled"];
    const RUN_OK = new Set(["pending_confirmation>running", "pending_confirmation>cancelled", "running>aggregating", "running>cancelled",
      "aggregating>completed", "aggregating>partially_failed", "aggregating>failed"]);
    const WORKER_OK = new Set(["pending>dispatched", "dispatched>running", "running>succeeded", "running>failed", "running>cancelled",
      "dispatched>retrying", "running>retrying", "retrying>dispatched",
      "pending>failed", "pending>cancelled", "dispatched>failed", "dispatched>cancelled", "retrying>failed", "retrying>cancelled"]);

    it("allows exactly the specified run and worker edges", () => {
      for (const from of RUN) for (const to of RUN) {
        const call = () => svc.assertTransition("run", from, to);
        if (RUN_OK.has(`${from}>${to}`)) expect(call).not.toThrow();
        else expect(call).toThrow(svc.SwarmError);
      }
      for (const from of WORKER) for (const to of WORKER) {
        const call = () => svc.assertTransition("worker", from, to, "reason");
        if (WORKER_OK.has(`${from}>${to}`)) expect(call).not.toThrow();
        else expect(call).toThrow(/Invalid worker transition/);
      }
      for (const from of ["pending", "dispatched", "retrying"]) for (const to of ["failed", "cancelled"]) {
        expect(() => svc.assertTransition("worker", from, to)).toThrow(/requires a reason/);
      }
      expect(() => svc.assertTransition("worker", "running", "failed")).not.toThrow();
      expect(() => svc.assertTransition("run", "bogus", "running")).toThrow(svc.SwarmError);
    });

    it("applies every allowed worker edge on the database and rejects others without a state change", async () => {
      const run = await startTaskRun();
      const [w1, w2] = run.workers;
      const tx = <T,>(fn: (t: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>) =>
        db.$transaction(async (t) => fn(t));
      const move = (uuid: string, to: "running" | "retrying" | "succeeded" | "failed" | "cancelled" | "dispatched", reason?: string) => tx(async (t) => {
        const locked = await svc.lockRun(t, companyUuid, run.uuid);
        const w = await t.swarmWorker.findFirstOrThrow({ where: { uuid } });
        if (to === "dispatched") return svc.beginAttempt(t, locked, w);
        return svc.transitionWorker(t, locked, w, to, { actor: svc.SYSTEM_ACTOR, reason });
      });
      await move(w1.uuid, "running");
      await move(w1.uuid, "retrying");
      await move(w1.uuid, "dispatched");
      await move(w2.uuid, "retrying");
      await move(w2.uuid, "dispatched");
      const before = (await events(run.uuid)).length;
      await expect(move(w2.uuid, "succeeded")).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(move(w2.uuid, "failed")).rejects.toThrow(/requires a reason/);
      expect((await db.swarmWorker.findFirstOrThrow({ where: { uuid: w2.uuid } })).status).toBe("dispatched");
      expect(await events(run.uuid)).toHaveLength(before);
      const attempts = await db.swarmAttempt.findMany({ where: { workerUuid: w1.uuid }, orderBy: { attempt: "asc" } });
      expect(attempts.map((a) => [a.attempt, a.status])).toEqual([[1, "superseded"], [2, "dispatched"]]);
      await expect(move(w1.uuid, "retrying").then(() => move(w1.uuid, "dispatched"))).rejects.toThrow(/no attempts left/);
      await expect(tx(async (t) => svc.transitionWorker(t, { uuid: run.uuid, companyUuid }, { ...w2, status: "pending" }, "dispatched", { actor: svc.SYSTEM_ACTOR })))
        .rejects.toThrow(/no longer pending/);
      // A cancelled run dispatches nothing.
      await svc.cancelRun(freshUser(), run.uuid);
      await expect(move(w2.uuid, "dispatched")).rejects.toThrow(/Only a running/);
      await expect(tx((t) => svc.lockRun(t, companyUuid, "missing"))).rejects.toMatchObject({ swarmCode: "not_found" });
    });

    it("a retrying worker failed for budget creates no new attempt and the run aggregates once", async () => {
      const run = await startTaskRun();
      const w1 = await workerAuth(run.uuid, 1);
      const w2 = run.workers[1];
      await db.$transaction(async (t) => {
        const locked = await svc.lockRun(t, companyUuid, run.uuid);
        await svc.transitionWorker(t, locked, { ...w2, status: "dispatched" }, "retrying", { actor: svc.SYSTEM_ACTOR });
      });
      await svc.deliver(w1.auth, { outcome: "succeeded", summary: "done", dedupeKey: "d1" });
      expect((await svc.getRun(freshUser(), run.uuid)).status).toBe("running");
      expect(await svc.failUndispatchedWorkers(companyUuid, run.uuid, "budget_exhausted")).toEqual({ failed: 1, completed: true });
      expect(await svc.failUndispatchedWorkers(companyUuid, run.uuid, "budget_exhausted")).toEqual({ failed: 0, completed: false });
      const after = await svc.getRun(freshUser(), run.uuid);
      expect(after.status).toBe("aggregating");
      expect(after.workers[1]).toMatchObject({ status: "failed", failureReason: "budget_exhausted", currentAttempt: 1 });
      expect(after.workers[0].acceptedDeliveryUuid).toBe(after.deliveries[0].uuid);
      expect(await db.swarmAttempt.count({ where: { workerUuid: w2.uuid } })).toBe(1);
      expect((await events(run.uuid)).filter((e) => e.type === "completed")).toHaveLength(1);
      expect(dispatchCalls).toEqual([run.uuid]);
    });

    it("failWorker ends a live worker, is a no-op on a terminal one, and completes the run", async () => {
      const run = await startTaskRun();
      const revoked: string[] = [];
      svc.setSwarmRunHooks({ revokeCredentials: async (_t, scope) => { revoked.push(scope.workerUuid ?? "run"); } });
      expect(await svc.failWorker(companyUuid, run.workers[0].uuid, "attempts_exhausted")).toEqual({ changed: true, completed: false });
      expect(await svc.failWorker(companyUuid, run.workers[0].uuid, "attempts_exhausted")).toEqual({ changed: false, completed: false });
      expect(await svc.failWorker(companyUuid, run.workers[1].uuid, "no_capable_daemon_timeout")).toEqual({ changed: true, completed: true });
      expect(revoked).toEqual([run.workers[0].uuid, run.workers[1].uuid]);
      const attempts = await db.swarmAttempt.findMany({ where: { runUuid: run.uuid } });
      expect(attempts.every((a) => a.status === "failed" && a.failureReason)).toBe(true);
      await expect(svc.failWorker(companyUuid, "missing", "x")).rejects.toMatchObject({ swarmCode: "not_found" });
    });
  });

  // ===== Acceptance + completion =====

  describe("acceptance and completion", () => {
    it("stores a delivery to a terminal worker as accepted=false and changes no state", async () => {
      const run = await startTaskRun();
      const interrupted: unknown[] = [];
      svc.setSwarmRunHooks({ interruptAttempts: async (_s, attempts) => { interrupted.push(...attempts); } });
      const w1 = await workerAuth(run.uuid, 1);
      const afterCancel = await svc.cancelWorker(freshAgent(), w1.worker.uuid);
      expect(afterCancel.workers[0]).toMatchObject({ status: "cancelled", failureReason: "worker_cancelled" });
      expect(afterCancel.workers[1].status).toBe("dispatched");
      expect(afterCancel.status).toBe("running");
      expect(interrupted).toHaveLength(1);
      expect((await svc.cancelWorker(freshAgent(), w1.worker.uuid)).workers[0].status).toBe("cancelled");
      const late = await svc.deliver(w1.auth, { outcome: "succeeded", summary: "late result", dedupeKey: "k" });
      expect(late).toMatchObject({ accepted: false, duplicate: false, delivery: { accepted: false } });
      const after = await svc.getRun(freshUser(), run.uuid);
      expect(after.workers[0]).toMatchObject({ status: "cancelled", acceptedDeliveryUuid: null });
      expect((await events(run.uuid)).at(-1)).toMatchObject({ type: "delivery_late", payload: { workerStatus: "cancelled" } });
      await expect(svc.cancelWorker(freshAgent(), "missing")).rejects.toMatchObject({ swarmCode: "not_found" });
      await expect(svc.cancelWorker({ ...agent, actorUuid: otherAgentUuid } as Auth, run.workers[1].uuid)).rejects.toMatchObject({ swarmCode: "not_main_agent" });
    });

    it("counts a duplicate dedupeKey once and redacts credentials", async () => {
      const run = await startTaskRun();
      const w1 = await workerAuth(run.uuid, 1);
      const body = { outcome: "succeeded" as const, summary: "found chw_ABCDEFGHIJKL secret", detail: { k: "cho_1234567890" }, dedupeKey: "same", commitSha: "abcdef12" };
      const first = await svc.deliver(w1.auth, body);
      const second = await svc.deliver(w1.auth, body);
      expect(first.delivery.uuid).toBe(second.delivery.uuid);
      expect(second).toMatchObject({ duplicate: true, accepted: true });
      expect(first.delivery).toMatchObject({ summary: "found [redacted] secret", detail: { k: "[redacted]" } });
      expect(await db.swarmDelivery.count({ where: { runUuid: run.uuid } })).toBe(1);
      expect((await events(run.uuid)).filter((e) => e.type === "delivery_accepted")).toHaveLength(1);
      await expect(svc.deliver(w1.auth, { ...body, outcome: "maybe" as never })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.deliver({ ...w1.auth, swarmWorker: { ...w1.auth.swarmWorker, attempt: 9 } }, { ...body, dedupeKey: "z" }))
        .rejects.toMatchObject({ swarmCode: "attempt_not_found" });
      await expect(svc.deliver({ ...w1.auth, swarmWorker: { ...w1.auth.swarmWorker, workerUuid: "nope" } }, { ...body, dedupeKey: "z" }))
        .rejects.toMatchObject({ swarmCode: "attempt_not_found" });
    });

    it("rejects a delivery whose credential is revoked and marks a superseded attempt late", async () => {
      const run = await startTaskRun();
      const w1 = await workerAuth(run.uuid, 1);
      const cred = await db.swarmWorkerCredential.create({ data: {
        companyUuid, projectUuid, runUuid: run.uuid, workerUuid: w1.worker.uuid, attempt: 1, agentUuid,
        tokenHash: `h-${Math.random()}`, tokenPrefix: "chw_", expiresAt: new Date(Date.now() + 60_000), revokedAt: new Date(),
      } });
      await expect(svc.deliver({ ...w1.auth, swarmWorker: { ...w1.auth.swarmWorker, credentialUuid: cred.uuid } }, { outcome: "succeeded", summary: "s", dedupeKey: "r" }))
        .rejects.toMatchObject({ swarmCode: "credential_revoked", status: 401 });
      await db.swarmWorkerCredential.update({ where: { uuid: cred.uuid }, data: { revokedAt: null } });
      await db.$transaction(async (t) => {
        const locked = await svc.lockRun(t, companyUuid, run.uuid);
        await svc.transitionWorker(t, locked, w1.worker, "retrying", { actor: svc.SYSTEM_ACTOR });
        await svc.beginAttempt(t, locked, { ...w1.worker, status: "retrying" });
      });
      const late = await svc.deliver({ ...w1.auth, swarmWorker: { ...w1.auth.swarmWorker, credentialUuid: cred.uuid } }, { outcome: "succeeded", summary: "s", dedupeKey: "r" });
      expect(late.accepted).toBe(false);
      expect((await db.swarmWorker.findFirstOrThrow({ where: { uuid: w1.worker.uuid } })).status).toBe("dispatched");
    });

    it("one success + one failure completes once with exactly one wake turn and one creator notice", async () => {
      const run = await startTaskRun();
      const [w1, w2] = [await workerAuth(run.uuid, 1), await workerAuth(run.uuid, 2)];
      await db.daemonSession.create({ data: { companyUuid, agentUuid, sessionId: `swarm:${w1.worker.uuid}:1`, originConnectionUuid: connectionUuid } });
      const [r1, r2] = await Promise.all([
        svc.deliver(w1.auth, { outcome: "succeeded", summary: "ok", dedupeKey: "a" }),
        svc.deliver(w2.auth, { outcome: "failed", summary: "broke", dedupeKey: "b" }),
      ]);
      expect([r1.accepted, r2.accepted]).toEqual([true, true]);
      // maybeComplete twice concurrently — only one can transition.
      const again = await Promise.all([0, 1].map(() => db.$transaction((t) => svc.maybeComplete(t, { uuid: run.uuid, companyUuid }))));
      expect(again).toEqual([false, false]);
      const detail = await svc.getRun(freshUser(), run.uuid);
      expect(detail.status).toBe("aggregating");
      expect(detail.workers.map((w) => w.status)).toEqual(["succeeded", "failed"]);
      const completed = (await events(run.uuid)).filter((e) => e.type === "completed");
      expect(completed).toHaveLength(1);
      expect(completed[0].wakeDeliveredAt).not.toBeNull();
      const wakeUuid = svc.deterministicUuid(svc.completionDedupeKey(run.uuid));
      expect(wakeUuid).not.toBe(svc.deterministicUuid(`${svc.completionDedupeKey(run.uuid)}:wake`));
      const wakes = await db.notification.findMany({ where: { companyUuid, action: "swarm_run_completed" } });
      expect(wakes.map((n) => n.recipientType).sort()).toEqual(["agent", "user"]);
      expect(wakes[0].message).toContain("1 succeeded, 1 failed, 0 cancelled");
      expect(wakes.every((n) => n.message.includes(`Swarm run ${run.uuid} finished`))).toBe(true);
      const turns = await db.daemonSessionTurn.findMany({ where: { trigger: "swarm_run_completed", session: { companyUuid } }, include: { session: true } });
      expect(turns).toHaveLength(1);
      expect(turns[0].session.sessionId).toBe(`task:${taskUuid}`);
      expect(await svc.deliverCompletion(companyUuid, run.uuid)).toMatchObject({ delivered: false });
      expect(changes.some((c) => c.entityType === "swarm_run" && c.entityUuid === run.uuid)).toBe(true);
    });

    it("recovers a crash between the aggregating commit and the wake via the outbox re-drive", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() });
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { status: "succeeded" } });
      // The "crash": the aggregating transaction commits, deliverCompletion never runs.
      expect(await db.$transaction((t) => svc.maybeComplete(t, { uuid: run.uuid, companyUuid }))).toBe(true);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed" } })).toBe(0);
      expect(await svc.redriveCompletions({ olderThanMs: 60_000 })).toBe(0);
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: new Date(Date.now() + 1000) })).toBe(1);
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: new Date(Date.now() + 1000) })).toBe(0);
      const turns = await db.daemonSessionTurn.findMany({ where: { trigger: "swarm_run_completed", session: { companyUuid } }, include: { session: true } });
      expect(turns).toHaveLength(1);
      expect(turns[0].session.sessionId).toBe(ideaUuid);
      // A crash after the notification insert but before its turn: only the turn is re-made.
      await db.daemonSessionTurn.deleteMany({ where: { uuid: turns[0].uuid } });
      await db.swarmRunEvent.updateMany({ where: { runUuid: run.uuid, type: "completed" }, data: { wakeDeliveredAt: null } });
      await Promise.all([svc.deliverCompletion(companyUuid, run.uuid), svc.deliverCompletion(companyUuid, run.uuid)]);
      expect(await db.daemonSessionTurn.count({ where: { trigger: "swarm_run_completed", session: { companyUuid } } })).toBe(1);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "agent" } })).toBe(1);
      // The agent (creator) gets no separate summary notice.
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "user" } })).toBe(0);
      expect(await svc.deliverCompletion(companyUuid, "no-such-run")).toMatchObject({ delivered: false });
    });

    it("tolerates a completion recipient that lost project access", async () => {
      const run = await startTaskRun();
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `admin-${Math.random()}` } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: admin, role: "admin" } });
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private", createdByUuid: admin } });
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { status: "failed" } });
      await db.$transaction((t) => svc.maybeComplete(t, { uuid: run.uuid, companyUuid }));
      expect(await svc.deliverCompletion(companyUuid, run.uuid)).toMatchObject({ delivered: true });
      expect(await db.notification.count({ where: { companyUuid } })).toBe(0);
      await db.swarmRunEvent.deleteMany({ where: { runUuid: run.uuid, type: "completed" } });
      await db.swarmRunEvent.create({ data: { companyUuid, runUuid: run.uuid, seq: 99, dedupeKey: svc.completionDedupeKey(run.uuid), type: "completed", actorType: "system", actorUuid: "s", actorLabel: "s", payload: {} } });
      vi.spyOn(db.project, "findFirst").mockRejectedValueOnce(new Error("db down"));
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: new Date(Date.now() + 1000) })).toBe(0);
    });

    it("a late report after cancel never moves the run to success", async () => {
      const run = await startTaskRun();
      const interrupts: unknown[][] = [];
      const revokes: unknown[] = [];
      svc.setSwarmRunHooks({
        interruptAttempts: async (_s, attempts) => { interrupts.push(attempts); throw new Error("control down"); },
        revokeCredentials: async (t, scope) => { revokes.push(scope); expect(typeof t.swarmRun.findFirst).toBe("function"); },
      });
      const cancelled = await svc.cancelRun(freshUser(), run.uuid, { reason: "  changed my mind " });
      expect(cancelled).toMatchObject({ status: "cancelled", cancelReason: "changed my mind" });
      expect(interrupts[0]).toHaveLength(2);
      expect(revokes).toEqual([{ companyUuid, runUuid: run.uuid }]);
      expect((await svc.cancelRun(freshUser(), run.uuid)).status).toBe("cancelled");
      const w1 = await workerAuth(run.uuid, 1);
      expect((await svc.deliver(w1.auth, { outcome: "succeeded", summary: "late", dedupeKey: "x" })).accepted).toBe(false);
      const after = await svc.getRun(freshUser(), run.uuid);
      expect(after.status).toBe("cancelled");
      expect(after.workers.every((w) => w.status === "cancelled")).toBe(true);
      expect((await db.swarmAttempt.findMany({ where: { runUuid: run.uuid } })).every((a) => a.status === "cancelled")).toBe(true);
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [] })).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(svc.cancelWorker(freshAgent(), run.workers[1].uuid)).resolves.toMatchObject({ status: "cancelled" });
      const fresh = await startTaskRun();
      await svc.failUndispatchedWorkers(companyUuid, fresh.uuid, "x");
      await svc.cancelRun(freshAgent(), fresh.uuid);
      await expect(svc.cancelWorker(freshAgent(), (await db.swarmWorker.create({ data: {
        companyUuid, runUuid: fresh.uuid, index: 9, goal: "g", input: {}, expectedOutput: "e", status: "pending", executorAgentUuid: agentUuid,
      } })).uuid)).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(svc.cancelRun({ type: "super_admin", companyUuid, actorUuid: "x" } as Auth, fresh.uuid)).rejects.toMatchObject({ swarmCode: "forbidden" });
    });
  });

  // ===== Finalize =====

  describe("finalizeRun", () => {
    it("lets only the main agent finalize an aggregating run with linked conclusions", async () => {
      const writablePlan = { ...PLAN, mode: "writable", baseSha: "abcdef1", workers: PLAN.workers.map((w) => ({ ...w, writeScope: ["src/**"] })) };
      const run = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: writablePlan, idempotencyKey: key() });
      const [w1, w2] = [await workerAuth(run.uuid, 1), await workerAuth(run.uuid, 2)];
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { worktreePath: "/wt", worktreeState: "active" } });
      const d1 = (await svc.deliver(w1.auth, { outcome: "succeeded", summary: "a", commitSha: "abcdef12", descendsFromStartHead: true, dedupeKey: "1" })).delivery;
      await svc.deliver(w2.auth, { outcome: "succeeded", summary: "b", commitSha: "abcdef99", descendsFromStartHead: true, dedupeKey: "2" });
      await expect(svc.finalizeRun(freshUser(), run.uuid, { status: "completed", summary: [] })).rejects.toMatchObject({ swarmCode: "not_main_agent" });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "done" as never, summary: [] })).rejects.toMatchObject({ swarmCode: "invalid_summary" });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [{ text: "t", deliveryUuid: d1.uuid, attempt: 2 }] }))
        .rejects.toThrow(/accepted delivery/);
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [{ text: "t", deliveryUuid: d1.uuid, attempt: 1 }] }))
        .rejects.toThrow(/commit SHA/);
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [{ text: "t", deliveryUuid: d1.uuid, attempt: 1, sha: "abcdef13" }] }))
        .rejects.toThrow(/commit SHA/);
      // Writable: the deprecated mergedWorkerUuids alias is refused; merged needs the full SHA.
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [], mergedWorkerUuids: [w1.worker.uuid] }))
        .rejects.toMatchObject({ swarmCode: "invalid_summary", message: expect.stringMatching(/deprecated for writable runs/) });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: w1.worker.uuid, sha: "abcdef12" }] }))
        .rejects.toMatchObject({ swarmCode: "invalid_summary", message: expect.stringMatching(/full 40-hex/) });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: "stranger", sha: "a".repeat(40) }] }))
        .rejects.toThrow(/no daemon-verified commit/);
      // still `pending` (the daemon has not checked it): neither citable nor mergeable
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [{ text: "t", deliveryUuid: d1.uuid, attempt: 1, sha: "abcdef12" }] }))
        .rejects.toThrow(/not verified \(pending\)/);
      const verifiedSha = "abcdef12".padEnd(40, "0");
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: w1.worker.uuid, sha: verifiedSha }] }))
        .rejects.toThrow(/no daemon-verified commit/);
      await db.swarmDelivery.update({ where: { uuid: d1.uuid }, data: { shaVerification: "verified", verifiedSha } });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "partially_failed", summary: [], merged: [{ workerUuid: w1.worker.uuid, sha: verifiedSha }], conflicts: [{ workerUuid: w1.worker.uuid }] }))
        .rejects.toThrow(/cannot also be marked merged/);
      // The worker committed again after delivering: its unverified branch tip is never mergeable.
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: w1.worker.uuid, sha: "f".repeat(40) }] }))
        .rejects.toMatchObject({ swarmCode: "invalid_summary", message: expect.stringMatching(/not its verified commit/) });
      await expect(svc.finalizeRun(freshAgent(), run.uuid, {
        status: "completed", summary: [], merged: [{ workerUuid: w1.worker.uuid, sha: verifiedSha }, { workerUuid: w1.worker.uuid, sha: verifiedSha }],
      })).rejects.toThrow(/listed twice/);
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "partially_failed", summary: [], conflicts: [{ workerUuid: "stranger" }] }))
        .rejects.toThrow(/not part of this run/);
      const done = await svc.finalizeRun(freshAgent(), run.uuid, {
        // The SHA is matched case-insensitively against verifiedSha.
        status: "partially_failed", summary: [{ text: "merged w1", deliveryUuid: d1.uuid, attempt: 1, sha: "abcdef12" }], merged: [{ workerUuid: w1.worker.uuid, sha: verifiedSha.toUpperCase() }],
        conflicts: [{ workerUuid: w2.worker.uuid, files: ["src/a.ts"], detail: "merge aborted, branch kept" }],
      });
      expect((await events(run.uuid)).find((e) => e.type === "conflict")).toMatchObject({
        workerUuid: w2.worker.uuid, payload: { files: ["src/a.ts"], detail: "merge aborted, branch kept" },
      });
      expect(done).toMatchObject({ status: "partially_failed", summary: [{ deliveryUuid: d1.uuid, attempt: 1, sha: "abcdef12" }] });
      expect(done.workers.map((w) => w.worktreeState)).toEqual(["merged", "retained"]);
      expect((await events(run.uuid)).at(-1)).toMatchObject({
        type: "finalized",
        payload: { retainedWorkerUuids: [w2.worker.uuid], conflictWorkerUuids: [w2.worker.uuid], merged: [{ workerUuid: w1.worker.uuid, sha: verifiedSha }] },
      });
      const replay = await svc.finalizeRun(freshAgent(), run.uuid, { status: "partially_failed", summary: [] });
      expect(replay.endedAt).toBe(done.endedAt);
      await expect(svc.finalizeRun(freshAgent(), run.uuid, { status: "failed", summary: [] })).rejects.toMatchObject({ swarmCode: "invalid_transition" });
    });

    it("rejects a succeeded writable delivery without a commitSha or the ancestry flag; a failed one may omit both", async () => {
      const writablePlan = { ...PLAN, mode: "writable", baseSha: "abcdef1", workers: PLAN.workers.map((w) => ({ ...w, writeScope: ["src/**"] })) };
      const run = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: writablePlan, idempotencyKey: key() });
      const w1 = await workerAuth(run.uuid, 1);
      await expect(svc.deliver(w1.auth, { outcome: "succeeded", summary: "no sha", dedupeKey: "n1" }))
        .rejects.toMatchObject({ swarmCode: "invalid_delivery", status: 400 });
      await expect(svc.deliver(w1.auth, { outcome: "succeeded", summary: "sha only", commitSha: "abcdef12", dedupeKey: "n3" }))
        .rejects.toThrow(/descendsFromStartHead/);
      await expect(svc.deliver(w1.auth, { outcome: "succeeded", summary: "late commit", commitSha: "abcdef12", descendsFromStartHead: false, dedupeKey: "n4" }))
        .rejects.toMatchObject({ swarmCode: "invalid_delivery" });
      expect(await db.swarmDelivery.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect((await svc.getRun(freshUser(), run.uuid)).workers[0].status).not.toBe("succeeded");
      const ok = await svc.deliver(w1.auth, { outcome: "succeeded", summary: "ok", commitSha: "abcdef12", descendsFromStartHead: true, dedupeKey: "n5" });
      expect(ok).toMatchObject({ accepted: true, delivery: { commitSha: "abcdef12", shaVerification: "pending" } });
      expect((await events(run.uuid)).find((e) => e.type === "delivery_accepted")).toMatchObject({ payload: { commitSha: "abcdef12", workerClaimsDescends: true, shaVerification: "pending" } });
      // A failed writable worker reports its failure without committing anything.
      const w2 = await workerAuth(run.uuid, 2);
      const failed = await svc.deliver(w2.auth, { outcome: "failed", summary: "could not finish", dedupeKey: "f1" });
      expect(failed).toMatchObject({ accepted: true, delivery: { commitSha: null, shaVerification: null } });
    });

    it("finalizes a readonly run without SHAs and without worktrees", async () => {
      const run = await startTaskRun();
      await svc.failUndispatchedWorkers(companyUuid, run.uuid, "budget_exhausted");
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { status: "failed" } });
      await db.$transaction((t) => svc.maybeComplete(t, { uuid: run.uuid, companyUuid }));
      expect((await svc.finalizeRun(freshAgent(), run.uuid, { status: "failed", summary: [] })).status).toBe("failed");
    });
  });

  // ===== Event log + readers =====

  describe("event log and readers", () => {
    it("writes an event per state change with gapless seq under concurrent writes, and replays afterSeq", async () => {
      const run = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, maxWorkers: 4, workers: [...PLAN.workers, ...PLAN.workers] }, idempotencyKey: key() });
      const auths = await Promise.all([1, 2, 3, 4].map((i) => workerAuth(run.uuid, i)));
      await Promise.all([
        svc.deliver(auths[0].auth, { outcome: "succeeded", summary: "1", dedupeKey: "1" }),
        svc.deliver(auths[1].auth, { outcome: "failed", summary: "2", dedupeKey: "2" }),
        svc.cancelWorker(freshUser(), auths[2].worker.uuid),
        svc.failWorker(companyUuid, auths[3].worker.uuid, "attempts_exhausted"),
        svc.deliver(auths[0].auth, { outcome: "succeeded", summary: "1", dedupeKey: "1" }),
      ]);
      const all = await events(run.uuid);
      expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
      const types = all.map((e) => e.type);
      expect(types.filter((t) => t === "dispatched")).toHaveLength(4);
      expect(types.filter((t) => t === "ack")).toHaveLength(2); // implicit start on delivery
      expect(types.filter((t) => t === "completed")).toHaveLength(1);
      const detail = await svc.getRun(freshUser(), run.uuid);
      expect(detail.lastEventSeq).toBe(all.length);

      const page = await svc.listEvents(freshUser(), run.uuid, 7);
      expect(page.map((e) => e.seq)).toEqual(all.slice(7).map((e) => e.seq));
      expect(await svc.listEvents(freshUser(), run.uuid, 7, 3)).toHaveLength(3);
      expect((await svc.listEvents(freshUser(), run.uuid, Number.NaN, Number.NaN)).map((e) => e.seq)).toEqual([1]);
      expect(await svc.listDeliveries(freshAgent(), run.uuid)).toHaveLength(2);
      const outsider = { type: "user", companyUuid: (await db.company.create({ data: { name: "x" } })).uuid, actorUuid: "u" } as Auth;
      await expect(svc.getRun(outsider, run.uuid)).rejects.toMatchObject({ swarmCode: "not_found" });
    });

    it("lists runs on the Idea and its Proposals / Tasks, and rolls up known vs unreported usage", async () => {
      const onTask = await startTaskRun();
      await svc.proposePlan(freshAgent(), { targetType: "proposal", targetUuid: proposalUuid, plan: PLAN });
      await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      const runs = await svc.listRunsForIdea(freshUser(), ideaUuid);
      expect(runs.map((r) => r.targetType).sort()).toEqual(["idea", "proposal", "task"]);
      expect(runs.find((r) => r.targetType === "task")?.workerCounts).toEqual({ dispatched: 2 });

      const [s1, s2] = await Promise.all(onTask.workers.map((w) => db.daemonSession.create({ data: {
        companyUuid, agentUuid, sessionId: `swarm:${w.uuid}:1`, originConnectionUuid: connectionUuid,
      } })));
      const turn = (sessionUuid: string, seq: number, status: string, usage?: unknown) => db.daemonSessionTurn.create({ data: {
        sessionUuid, seq, trigger: "task_assigned", status, ...(usage === undefined ? {} : { usage: usage as object }),
      } });
      await turn(s1.uuid, 1, "ended", { inputTokens: 100, outputTokens: 10, source: "claude" });
      await turn(s1.uuid, 2, "interrupted", { inputTokens: 5, source: "claude" });
      await turn(s1.uuid, 3, "ended");
      await turn(s2.uuid, 1, "ended", { outputTokens: 7 });
      await turn(s2.uuid, 2, "ended", { source: "codex" });
      await turn(s2.uuid, 3, "running", { inputTokens: 1000 });
      await turn(s2.uuid, 4, "merged"); // coalesced away: never runs, never reports
      expect((await svc.getRun(freshUser(), onTask.uuid)).usage).toEqual({
        knownInputTokens: 105, knownOutputTokens: 17, knownCacheReadTokens: 0, knownCacheCreationTokens: 0,
        knownTotalTokens: 122, budgetCountedTokens: 122, reportedTurns: 3, unreportedTurns: 3,
      });
      // Per-worker rollup (modal rows) and the drawer list carry the same figures.
      const detail = await svc.getRun(freshUser(), onTask.uuid);
      expect(detail.workerUsage[onTask.workers[0].uuid]).toEqual({
        knownInputTokens: 105, knownOutputTokens: 10, knownCacheReadTokens: 0, knownCacheCreationTokens: 0,
        knownTotalTokens: 115, budgetCountedTokens: 115, reportedTurns: 2, unreportedTurns: 1,
      });
      expect(detail.workerUsage[onTask.workers[1].uuid]).toEqual({
        knownInputTokens: 0, knownOutputTokens: 7, knownCacheReadTokens: 0, knownCacheCreationTokens: 0,
        knownTotalTokens: 7, budgetCountedTokens: 7, reportedTurns: 1, unreportedTurns: 2,
      });
      const listed = (await svc.listRunsForIdea(freshUser(), ideaUuid)).find((r) => r.uuid === onTask.uuid)!;
      expect(listed.usage).toEqual(detail.usage);
      expect(listed.targetTitle).toEqual(expect.any(String));
      expect((await svc.listRunsForIdea(freshUser(), ideaUuid)).every((r) => typeof r.targetTitle === "string")).toBe(true);
      expect(svc.buildCompletionMessage({ succeeded: 1 }, { knownInputTokens: 0, knownOutputTokens: 0, knownCacheReadTokens: 0, knownCacheCreationTokens: 0, knownTotalTokens: 5, budgetCountedTokens: 5, reportedTurns: 3, unreportedTurns: 2 }))
        .toContain("5 tokens across 3 turns, 2 turns not reported");
      const lonely = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await db.$transaction(async (t) => {
        await t.swarmRun.update({ where: { uuid: lonely.uuid }, data: { status: "running" } });
        await svc.beginAttempt(t, { ...(await svc.lockRun(t, companyUuid, lonely.uuid)) }, lonely.workers[0]);
      });
      expect((await svc.getRun(freshUser(), lonely.uuid)).usage.reportedTurns).toBe(0);
    });

    it("exposes helpers: deterministic uuids, redaction and hooks reset", () => {
      expect(svc.deterministicUuid("a")).toBe(svc.deterministicUuid("a"));
      expect(svc.deterministicUuid("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(svc.redactSecrets(null)).toBeNull();
      expect(svc.redactSecrets(undefined)).toBeUndefined();
      expect(svc.redactSecrets(["cho_abcdefghij"])).toEqual(["[redacted]"]);
    });
  });

  // ===== Goal request (simplify-swarm-goal-entry) =====

  describe("goal request → launch", () => {
    const HOUR = 60 * 60 * 1000;
    const BIG_BUDGET = { budgetTokens: 5_000_000, workerBudgetTokens: 5_000_000, workerBudgetUsd: 500 };
    const requestOn = (targetType: string, targetUuid: string, request: Record<string, unknown>, idempotencyKey = key()) =>
      svc.requestRun(freshUser(), { targetType, targetUuid, request, idempotencyKey });
    const requestTurns = () => db.daemonSessionTurn.findMany({ where: { trigger: "swarm_requested", session: { companyUuid } }, include: { session: true } });
    const cancelNotices = () => db.notification.findMany({ where: { companyUuid, action: "swarm_request_cancelled" } });
    // The expiry / re-drive sweeps are global: retire every earlier test's open requests.
    beforeEach(async () => {
      await db.swarmRun.updateMany({ where: { status: "requested" }, data: { status: "cancelled" } });
    });

    it("a user request creates ONE requested run with no workers and ONE swarm_requested wake in the anchor", async () => {
      const idem = key();
      const [a, b] = await Promise.all([
        requestOn("task", taskUuid, { goal: "review the auth module from three angles" }, idem),
        requestOn("task", taskUuid, { goal: "review the auth module from three angles" }, idem),
      ]);
      expect(b.uuid).toBe(a.uuid);
      expect(a).toMatchObject({
        status: "requested", requestGoal: "review the auth module from three angles", budgetTier: "medium",
        createdByType: "user", createdByUuid: userUuid, mainAgentUuid: agentUuid, mainSessionId: `task:${taskUuid}`,
        workers: [], planVersion: 1, confirmedVersion: null, startedAt: null,
      });
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(1);
      expect((await events(a.uuid)).map((e) => e.type)).toEqual(["request_created"]);
      const turns = await requestTurns();
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ wakeNotificationUuid: svc.requestWakeNotificationUuid(a.uuid), session: { sessionId: `task:${taskUuid}` } });
      const wake = await db.notification.findFirstOrThrow({ where: { companyUuid, action: "swarm_requested" } });
      expect(wake).toMatchObject({ recipientType: "agent", recipientUuid: agentUuid, entityType: "task", entityUuid: taskUuid, actorName: "Ada" });
      expect(wake.message).toContain(`Swarm request ${a.uuid}`);
      expect(wake.message).toContain("medium ($5, 1000000 tokens)");
      expect(wake.message).toContain("Goal: review the auth module from three angles");
      // Re-driving an already-woken request never makes a second turn.
      expect(await svc.deliverRequestWake(companyUuid, a.uuid)).toMatchObject({ delivered: false });
      expect(await svc.redriveRequestWakes({ olderThanMs: 0, now: new Date(Date.now() + 1000) })).toBe(0);
      expect(await requestTurns()).toHaveLength(1);
      expect(changes.some((c) => c.entityType === "swarm_run" && c.entityUuid === a.uuid)).toBe(true);
    });

    it("rejects agents, bad requests and closed targets; an Idea request wakes the Idea session", async () => {
      await expect(svc.requestRun(freshAgent(), { targetType: "task", targetUuid: taskUuid, request: { goal: "x" }, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "user_only" });
      await expect(requestOn("task", taskUuid, { goal: "  " })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(requestOn("task", taskUuid, { goal: "x", budgetTier: "huge" })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "x" }, idempotencyKey: "short" }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await db.task.update({ where: { uuid: taskUuid }, data: { status: "done" } });
      await expect(requestOn("task", taskUuid, { goal: "x" })).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
      const onIdea = await requestOn("idea", ideaUuid, { goal: "explore", budgetTier: "unlimited" });
      expect(onIdea).toMatchObject({ status: "requested", budgetTier: "unlimited", mainSessionId: ideaUuid });
      expect((await requestTurns()).map((t) => t.session.sessionId)).toEqual([ideaUuid]);
      expect((await db.notification.findFirstOrThrow({ where: { companyUuid, action: "swarm_requested" } })).message)
        .toContain("unlimited (no budget beyond the hard limits)");
    });

    it("the main agent launches within the tier: budgets are tier-derived, it dispatches once, a replay is a no-op", async () => {
      const run = await requestOn("task", taskUuid, { goal: "audit", budgetTier: "small" });
      const plan = { ...PLAN, goal: "audit in two shards", ...BIG_BUDGET };
      await expect(svc.launchRequestedRun({ ...agent, actorUuid: otherAgentUuid } as Auth, run.uuid, plan))
        .rejects.toMatchObject({ swarmCode: "not_main_agent" });
      await expect(svc.launchRequestedRun(freshUser(), run.uuid, plan)).rejects.toMatchObject({ swarmCode: "not_main_agent" });
      const tooMany = { ...PLAN, maxWorkers: 9, workers: Array.from({ length: 9 }, (_, i) => ({ goal: `s${i}`, expectedOutput: "o" })) };
      await expect(svc.launchRequestedRun(freshAgent(), run.uuid, tooMany)).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(svc.launchRequestedRun(freshAgent(), run.uuid, { ...PLAN, mode: "writable" })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      expect((await svc.getRun(freshUser(), run.uuid)).status).toBe("requested");

      const launched = await svc.launchRequestedRun(freshAgent(), run.uuid, plan);
      expect(launched).toMatchObject({
        status: "running", goal: "audit in two shards", requestGoal: "audit", budgetTier: "small",
        // $1 / 200k tokens over 2 workers × 2 attempts: the tier stays a real run-level ceiling.
        budgetTokens: 200_000, workerBudgetTokens: 50_000, workerBudgetUsd: 0.25, maxAttemptsPerWorker: 2,
        planVersion: 2, confirmedVersion: 2, confirmedByUuid: userUuid, executionHost: "box", executionCwd: "/repo",
      });
      expect(launched.workers.map((w) => w.status)).toEqual(["dispatched", "dispatched"]);
      const launchEvent = (await events(run.uuid)).find((e) => e.type === "launched")!;
      expect(launchEvent.payload).toMatchObject({
        planVersion: 2, budgetTier: "small", budgetTokens: 200_000, workerBudgetTokens: 50_000,
        derivedBudgets: { budgetTokens: 200_000, workerBudgetTokens: 50_000, workerBudgetUsd: 0.25, maxAttemptsPerWorker: 2 },
      });
      const again = await svc.launchRequestedRun(freshAgent(), run.uuid, { ...PLAN, workers: [PLAN.workers[0]] });
      expect(again.uuid).toBe(run.uuid);
      expect(dispatchCalls).toEqual([run.uuid]);
      expect((await db.swarmAttempt.findMany({ where: { runUuid: run.uuid } })).map((a) => a.attempt)).toEqual([1, 1]);
      // Concurrent replays race the same lock and still create nothing.
      await Promise.all([0, 1].map(() => svc.launchRequestedRun(freshAgent(), run.uuid, plan)));
      expect(await db.swarmWorker.count({ where: { runUuid: run.uuid } })).toBe(2);
      // A launched request can still be cancelled; a cancel after launch is no longer a decline.
      await svc.cancelRun(freshAgent(), run.uuid);
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).cancelReason).toBe("agent_cancelled");
      expect(await cancelNotices()).toHaveLength(0);
    });

    it("unlimited leaves only the hard limits; a launch with no capable daemon waits; a plan-card run cannot be launched", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      const run = await requestOn("idea", ideaUuid, { goal: "explore", budgetTier: "unlimited" });
      const launched = await svc.launchRequestedRun(freshAgent(), run.uuid, { ...PLAN, ...BIG_BUDGET });
      expect(launched).toMatchObject({ status: "running", budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null, executionHost: null });
      expect((await events(run.uuid)).map((e) => e.type).slice(0, 2)).toEqual(["request_created", "launched"]);
      expect((await events(run.uuid)).some((e) => e.type === "no_capable_daemon")).toBe(false);
      const card = await startTaskRun();
      await expect(svc.launchRequestedRun(freshAgent(), card.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(svc.launchRequestedRun(freshAgent(), "no-such-run", PLAN)).rejects.toMatchObject({ swarmCode: "not_found" });
    });

    it("a target closed (or deleted) before launch cancels the request target_not_actionable and tells the requester", async () => {
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      await db.task.update({ where: { uuid: taskUuid }, data: { status: "closed" } });
      await expect(svc.launchRequestedRun(freshAgent(), run.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "cancelled", cancelReason: "target_not_actionable" });
      expect(await db.swarmWorker.count({ where: { runUuid: run.uuid } })).toBe(0);
      const [notice] = await cancelNotices();
      expect(notice).toMatchObject({ recipientType: "user", recipientUuid: userUuid, actorType: "agent", actorUuid: agentUuid });
      expect(notice.message).toContain("target_not_actionable");
      // The cancelled (never launched) request is not replayable.
      await expect(svc.launchRequestedRun(freshAgent(), run.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "invalid_transition" });

      const onIdea = await requestOn("idea", ideaUuid, { goal: "explore" });
      await db.idea.delete({ where: { uuid: ideaUuid } });
      await expect(svc.launchRequestedRun(freshAgent(), onIdea.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "target_not_actionable" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: onIdea.uuid } })).status).toBe("cancelled");
    });

    it("a target reassigned since the request: the old owner's launch cancels it owner_changed; the new owner cannot launch it", async () => {
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      const other = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid: otherAgentUuid, clientType: "claude_code", status: "online", host: "elsewhere", cwd: "/other",
        lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: otherAgentUuid } });
      // The new owner is not the run's main agent (the run was requested for, and woke, A).
      await expect(svc.launchRequestedRun({ ...agent, actorUuid: otherAgentUuid, agentName: "Other" } as Auth, run.uuid, PLAN))
        .rejects.toMatchObject({ swarmCode: "not_main_agent" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).status).toBe("requested");
      // The old owner is no longer the target's owner: the request is cancelled, never launched.
      await expect(svc.launchRequestedRun(freshAgent(), run.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "not_main_agent" });
      const row = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
      expect(row).toMatchObject({ status: "cancelled", cancelReason: "owner_changed", mainAgentUuid: agentUuid, executionHost: null, executionCwd: null, startedAt: null });
      expect(await db.swarmWorker.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect(dispatchCalls).toEqual([]);
      const [notice] = await cancelNotices();
      expect(notice.message).toContain("owner_changed");
      // Unassigned since the request: the same outcome.
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: agentUuid } });
      const again = await requestOn("task", taskUuid, { goal: "audit 2" });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeType: null, assigneeUuid: null } });
      await expect(svc.launchRequestedRun(freshAgent(), again.uuid, PLAN)).rejects.toMatchObject({ swarmCode: "not_main_agent" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: again.uuid } })).cancelReason).toBe("owner_changed");
      await db.daemonConnection.delete({ where: { uuid: other.uuid } });
    });

    it("the main agent declines with a reason and the requester is notified once; the requester's own cancel is silent", async () => {
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      const declined = await svc.cancelRun(freshAgent(), run.uuid, { reason: "the goal is one sequential change" });
      expect(declined).toMatchObject({ status: "cancelled", cancelReason: "the goal is one sequential change" });
      await svc.cancelRun(freshAgent(), run.uuid, { reason: "again" });
      const notices = await cancelNotices();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ recipientType: "user", recipientUuid: userUuid, entityUuid: taskUuid, actorName: "Clay" });
      expect(notices[0].message).toContain("the goal is one sequential change");

      const silent = await requestOn("task", taskUuid, { goal: "audit 2" });
      expect(await svc.cancelRun(freshAgent(), silent.uuid)).toMatchObject({ cancelReason: "declined_by_agent" });
      const mine = await requestOn("task", taskUuid, { goal: "audit 3" });
      expect(await svc.cancelRun(freshUser(), mine.uuid)).toMatchObject({ cancelReason: "user_cancelled" });
      expect(await cancelNotices()).toHaveLength(2);
      // A cancelled request is never woken again.
      expect(await svc.deliverRequestWake(companyUuid, mine.uuid)).toMatchObject({ delivered: false });
    });

    it("the sweeper expires requests older than 24 h with request_expired and notifies the requester", async () => {
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      expect(await svc.expireRequestedRuns({ now: new Date(Date.now() + 23 * HOUR) })).toBe(0);
      expect(await svc.expireRequestedRuns({ now: new Date(Date.now() + 25 * HOUR) })).toBe(1);
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "cancelled", cancelReason: "request_expired" });
      const cancelled = (await events(run.uuid)).find((e) => e.type === "cancelled")!;
      expect(cancelled).toMatchObject({ actorType: "system", payload: { reason: "request_expired", from: "requested" } });
      const [notice] = await cancelNotices();
      expect(notice).toMatchObject({ actorType: "system", actorName: "Chorus" });
      expect(notice.message).toContain("expired");
      expect(await svc.expireRequestedRuns({ now: new Date(Date.now() + 25 * HOUR) })).toBe(0);
      // A run launched in the meantime is skipped under the lock.
      const raced = await requestOn("task", taskUuid, { goal: "raced" });
      vi.spyOn(db.swarmRun, "findMany").mockResolvedValueOnce([{ companyUuid, uuid: raced.uuid }, { companyUuid, uuid: "gone" }] as never);
      await svc.launchRequestedRun(freshAgent(), raced.uuid, PLAN);
      expect(await svc.expireRequestedRuns({ now: new Date(Date.now() + 25 * HOUR) })).toBe(0);
    });

    it("an offline owner's wake waits for a daemon; the sweeper re-drives exactly one turn", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline", lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      expect(await requestTurns()).toHaveLength(0);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_requested" } })).toBe(1);
      const later = () => new Date(Date.now() + 10_000);
      expect(await svc.redriveRequestWakes({ olderThanMs: 0, now: later() })).toBe(0);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      expect(await svc.redriveRequestWakes({ olderThanMs: 0, now: later() })).toBe(1);
      expect(await svc.redriveRequestWakes({ olderThanMs: 0, now: later() })).toBe(0);
      expect((await requestTurns()).map((t) => t.session.sessionId)).toEqual([`task:${taskUuid}`]);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_requested" } })).toBe(1);
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).requestWakeDeliveredAt).not.toBeNull();
      // A failing re-drive is logged, never thrown.
      await db.daemonSessionTurn.deleteMany({ where: { wakeNotificationUuid: svc.requestWakeNotificationUuid(run.uuid) } });
      await db.swarmRun.update({ where: { uuid: run.uuid }, data: { requestWakeDeliveredAt: null } });
      vi.spyOn(db.project, "findFirst").mockRejectedValueOnce(new Error("db down"));
      expect(await svc.redriveRequestWakes({ olderThanMs: 0, now: later() })).toBe(0);
    });

    it("a wake failure never fails the request, and a recipient without access is tolerated", async () => {
      vi.spyOn(db.daemonSessionTurn, "findUnique").mockRejectedValueOnce(new Error("db down"));
      const run = await requestOn("task", taskUuid, { goal: "audit" });
      expect(run.status).toBe("requested");
      expect(await requestTurns()).toHaveLength(0);
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `admin-${Math.random()}` } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: admin, role: "admin" } });
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private", createdByUuid: admin } });
      expect(await svc.deliverRequestWake(companyUuid, run.uuid)).toMatchObject({ delivered: false });
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_requested" } })).toBe(0);
    });

    it("derives tier budgets and validates requests", () => {
      expect(svc.deriveTierBudgets("medium", 3)).toEqual({ budgetTokens: 1_000_000, workerBudgetTokens: 333_333, workerBudgetUsd: 1.66, maxAttemptsPerWorker: 1 });
      expect(svc.deriveTierBudgets("medium", 3, 2)).toMatchObject({ workerBudgetUsd: 0.83, maxAttemptsPerWorker: 2 });
      expect(svc.deriveTierBudgets("large", 8, 5)).toEqual({ budgetTokens: 4_000_000, workerBudgetTokens: 100_000, workerBudgetUsd: 0.5, maxAttemptsPerWorker: 5 });
      // Small, 8 workers × 5 attempts would need $2 at the 0.05 floor: attempts are clamped to 2.
      expect(svc.deriveTierBudgets("small", 8, 5)).toEqual({ budgetTokens: 200_000, workerBudgetTokens: 12_500, workerBudgetUsd: 0.06, maxAttemptsPerWorker: 2 });
      for (const tier of ["small", "medium", "large"]) {
        for (let workers = 1; workers <= 8; workers++) {
          for (let attempts = 1; attempts <= 5; attempts++) {
            const b = svc.deriveTierBudgets(tier, workers, attempts);
            expect(workers * b.maxAttemptsPerWorker * b.workerBudgetUsd!).toBeLessThanOrEqual(svc.SWARM_BUDGET_TIERS[tier as "small"]!.usd + 1e-9);
            // Tokens are a per-attempt cap too: every attempt that can run fits in the tier.
            expect(workers * b.maxAttemptsPerWorker * b.workerBudgetTokens!).toBeLessThanOrEqual(svc.SWARM_BUDGET_TIERS[tier as "small"]!.tokens);
          }
        }
      }
      expect(svc.deriveTierBudgets(null, 1)).toEqual({ budgetTokens: 1_000_000, workerBudgetTokens: 1_000_000, workerBudgetUsd: 5, maxAttemptsPerWorker: 1 });
      expect(svc.deriveTierBudgets("unlimited", 2, 3)).toEqual({ budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null, maxAttemptsPerWorker: 3 });
      expect(svc.deriveTierBudgets("small", 0).budgetTokens).toBeNull();
      expect(svc.parseRequest({ goal: " g " })).toEqual({ goal: "g", budgetTier: "medium" });
      expect(() => svc.parseRequest(null)).toThrow(svc.SwarmError);
      // A null tier means the default (medium) in both the message and the derived budgets.
      expect(svc.buildRequestMessage({ uuid: "r", requestGoal: null, goal: "fallback", budgetTier: null })).toBe(
        "Swarm request r, budget tier medium ($5, 1000000 tokens). Goal: fallback",
      );
      expect(svc.RUN_TRANSITIONS.requested).toEqual(["running", "cancelled"]);
      expect(() => svc.assertTransition("run", "requested", "aggregating")).toThrow(svc.SwarmError);
    });
  });

  // ===== Review fixes (swarm run 4eb5cf33) =====

  describe("stuck-state TTLs, authorisation and idempotency", () => {
    const HOUR = 60 * 60 * 1000;
    // The sweeps are global: retire every earlier test's open plans and aggregations.
    beforeEach(async () => {
      await db.swarmRun.updateMany({ where: { status: { in: ["pending_confirmation", "aggregating"] } }, data: { status: "cancelled" } });
    });

    async function aggregatingRun() {
      const run = await startTaskRun();
      for (const index of [1, 2]) {
        const { auth } = await workerAuth(run.uuid, index);
        await svc.deliver(auth, { outcome: index === 1 ? "succeeded" : "failed", summary: `worker ${index} result`, dedupeKey: `d${index}` });
      }
      expect((await svc.getRun(freshUser(), run.uuid)).status).toBe("aggregating");
      return run;
    }

    it("auto-finalizes an aggregating run after 24 h as partially_failed with a system summary and notifies the creator", async () => {
      const stale = await aggregatingRun();
      const young = await aggregatingRun();
      // The young run entered aggregating 23 h before `now`; the stale one 25 h before.
      const now = new Date(Date.now() + 25 * HOUR);
      await db.swarmRunEvent.updateMany({ where: { runUuid: young.uuid, type: "completed" }, data: { createdAt: new Date(now.getTime() - 23 * HOUR) } });
      await db.swarmWorker.updateMany({ where: { runUuid: stale.uuid }, data: { worktreePath: "/wt", worktreeState: "active" } });
      expect(await svc.autoFinalizeStaleRuns({ now })).toBe(1);
      const done = await svc.getRun(freshUser(), stale.uuid);
      expect(done).toMatchObject({ status: "partially_failed", endedAt: expect.any(String) });
      const accepted = done.deliveries.filter((d) => d.accepted);
      expect(done.summary).toEqual(accepted.map((d) => expect.objectContaining({ deliveryUuid: d.uuid, attempt: d.attempt, text: expect.stringContaining("Auto-finalized") })));
      expect(done.workers.map((w) => w.worktreeState)).toEqual(["retained", "retained"]);
      expect((await events(stale.uuid)).at(-1)).toMatchObject({
        type: "finalized", actorType: "system", payload: { status: "partially_failed", auto: true, reason: "aggregation_timeout", mergedWorkerUuids: [] },
      });
      // The completion outbox is closed (no wake for a run that is already final).
      expect((await db.swarmRunEvent.findFirstOrThrow({ where: { runUuid: stale.uuid, type: "completed" } })).wakeDeliveredAt).not.toBeNull();
      const notices = await db.notification.findMany({ where: { companyUuid, action: "swarm_run_auto_finalized" } });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ recipientType: "user", recipientUuid: userUuid, entityUuid: taskUuid });
      expect(notices[0].message).toContain(stale.uuid);
      // Healthy rows are untouched; a repeat sweep changes nothing.
      expect((await svc.getRun(freshUser(), young.uuid)).status).toBe("aggregating");
      expect(await svc.autoFinalizeStaleRuns({ now })).toBe(0);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_auto_finalized" } })).toBe(1);
      // A late finalize by the main agent fails visibly — even with the same status — instead of
      // replaying against the system finalize and silently dropping its summary.
      for (const status of ["completed", "partially_failed"] as const) {
        await expect(svc.finalizeRun(freshAgent(), stale.uuid, { status, summary: [{ text: "late", deliveryUuid: accepted[0].uuid, attempt: 1 }] }))
          .rejects.toMatchObject({ swarmCode: "invalid_transition", message: expect.stringMatching(/finalized automatically/) });
      }
      expect((await svc.getRun(freshUser(), stale.uuid)).summary).toEqual(done.summary);
      expect((await events(stale.uuid)).filter((e) => e.type === "finalized").map((e) => e.dedupeKey)).toEqual([svc.autoFinalizeDedupeKey(stale.uuid)]);
    });

    it("cancels a plan left pending_confirmation for 7 days with plan_expired", async () => {
      const old = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      const fresh = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      const now = new Date(Date.now() + 7 * 24 * HOUR + HOUR);
      await db.swarmRun.update({ where: { uuid: fresh.uuid }, data: { createdAt: new Date(now.getTime() - 6 * 24 * HOUR) } });
      expect(await svc.expirePendingPlans({ now })).toBe(1);
      expect(await svc.getRun(freshUser(), old.uuid)).toMatchObject({ status: "cancelled", cancelReason: "plan_expired" });
      expect((await svc.getRun(freshUser(), old.uuid)).workers.every((w) => w.status === "cancelled")).toBe(true);
      expect((await svc.getRun(freshUser(), fresh.uuid)).status).toBe("pending_confirmation");
      expect(await svc.expirePendingPlans({ now })).toBe(0);
      expect(dispatchCalls).not.toContain(old.uuid);
    });

    it("checks target access before resolving the owner, and gates cancel / update on the target editor role", async () => {
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `admin-${Math.random()}` } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: admin, role: "admin" } });
      const running = await startTaskRun();
      const pending = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      // Ada becomes a viewer of a private project.
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private", createdByUuid: admin } });
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid, role: "viewer" } });
      const orphan = (await db.task.create({ data: { companyUuid, projectUuid, title: "No owner", proposalUuid, createdByUuid: agentUuid, status: "open" } })).uuid;
      // Access first: a viewer gets 403 — never no_agent_owner, which would reveal the owner state.
      await expect(svc.startPlan(freshUser(), { targetType: "task", targetUuid: orphan, plan: PLAN, idempotencyKey: key() }))
        .rejects.toMatchObject({ status: 403 });
      await expect(svc.requestRun(freshUser(), { targetType: "task", targetUuid: orphan, request: { goal: "g" }, idempotencyKey: key() }))
        .rejects.toMatchObject({ status: 403 });
      await expect(svc.cancelRun(freshUser(), running.uuid)).rejects.toMatchObject({ status: 403 });
      await expect(svc.updatePlan(freshUser(), pending.uuid, PLAN)).rejects.toMatchObject({ status: 403 });
      // An editor of the target may; a target deleted since start still lets the project editor stop the run.
      await db.projectMember.updateMany({ where: { projectUuid, userUuid }, data: { role: "editor" } });
      // A target moved to a project Ada cannot see is NOT "deleted": the entity gate still refuses.
      const hidden = (await db.project.create({ data: { companyUuid, name: "Hidden", visibility: "private", createdByUuid: admin } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid: hidden, userUuid: admin, role: "admin" } });
      await db.task.update({ where: { uuid: taskUuid }, data: { projectUuid: hidden } });
      await expect(svc.cancelRun(freshUser(), running.uuid)).rejects.toMatchObject({ status: 404 });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: running.uuid } })).status).toBe("running");
      await db.task.delete({ where: { uuid: taskUuid } });
      expect((await svc.cancelRun(freshUser(), running.uuid)).status).toBe("cancelled");
    });

    it("an idempotency replay must describe the same target and kind of run", async () => {
      const k = key();
      const first = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k });
      expect((await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k })).uuid).toBe(first.uuid);
      await expect(svc.startPlan(freshUser(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN, idempotencyKey: k }))
        .rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
      await expect(svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "g" }, idempotencyKey: k }))
        .rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
      const kr = key();
      const request = await svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "g" }, idempotencyKey: kr });
      expect((await svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "other" }, idempotencyKey: kr })).uuid).toBe(request.uuid);
      await expect(svc.requestRun(freshUser(), { targetType: "proposal", targetUuid: proposalUuid, request: { goal: "g" }, idempotencyKey: kr }))
        .rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
    });

    it("lists an Idea's runs in a constant number of usage queries, newest first, capped", async () => {
      const runs = [await startTaskRun(), await startTaskRun(), await startTaskRun()];
      const spies = [vi.spyOn(db.swarmAttempt, "findMany"), vi.spyOn(db.daemonSession, "findMany"), vi.spyOn(db.daemonSessionTurn, "findMany")];
      const listed = await svc.listRunsForIdea(freshUser(), ideaUuid);
      expect(listed.slice(0, 3).map((r) => r.uuid)).toEqual(runs.map((r) => r.uuid).reverse());
      for (const spy of spies) expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      spies.forEach((spy) => spy.mockRestore());
      expect(listed.length).toBeLessThanOrEqual(svc.MAX_RUNS_PER_IDEA);
      expect(listed[0].usage).toMatchObject({ knownCacheReadTokens: 0, knownCacheCreationTokens: 0 });
    });
  });

  // ===== Review 2 fixes (swarm run b75bdcb3) =====

  describe("review 2: completion outbox, chorus-mode daemons, idempotency scope", () => {
    const WRITABLE = { ...PLAN, mode: "writable", baseSha: "abcdef1234567", workers: PLAN.workers.map((w, i) => ({ ...w, writeScope: [`src/${i}/**`] })) };
    const later = () => new Date(Date.now() + 10_000);
    const completionTurns = () => db.daemonSessionTurn.count({ where: { trigger: "swarm_run_completed", session: { companyUuid } } });
    beforeEach(async () => {
      // The re-drive passes are global: close every earlier test's open outboxes / requests.
      await db.swarmRunEvent.updateMany({ where: { type: "completed", wakeDeliveredAt: null }, data: { wakeDeliveredAt: new Date() } });
      await db.swarmRun.updateMany({ where: { status: "requested" }, data: { status: "cancelled" } });
    });

    it("a manual finalize closes the completion outbox: a daemon coming online later gets no swarm_run_completed wake", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() });
      // The main agent's daemon goes offline; the run completes; the wake stays undelivered.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline", lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { status: "succeeded" } });
      expect(await db.$transaction((t) => svc.maybeComplete(t, { uuid: run.uuid, companyUuid }))).toBe(true);
      expect(await svc.deliverCompletion(companyUuid, run.uuid)).toMatchObject({ delivered: false, awaitingDaemon: true });
      const open = (await events(run.uuid)).find((e) => e.type === "completed")!;
      expect(open.wakeDeliveredAt).toBeNull();
      // The main agent finalizes anyway (e.g. from another session that read getRun).
      expect((await svc.finalizeRun(freshAgent(), run.uuid, { status: "completed", summary: [] })).status).toBe("completed");
      expect((await db.swarmRunEvent.findUniqueOrThrow({ where: { uuid: open.uuid } })).wakeDeliveredAt).not.toBeNull();
      // The daemon comes online: the re-drive finds nothing; no wake turn is created.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: later() })).toBe(0);
      expect(await completionTurns()).toBe(0);
      // A stray open entry for a finished run (an older finalize, or a race) is closed without a wake.
      await db.swarmRunEvent.update({ where: { uuid: open.uuid }, data: { wakeDeliveredAt: null } });
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: later() })).toBe(0);
      expect(await svc.deliverCompletion(companyUuid, run.uuid)).toMatchObject({ delivered: false });
      expect((await db.swarmRunEvent.findUniqueOrThrow({ where: { uuid: open.uuid } })).wakeDeliveredAt).not.toBeNull();
      expect(await completionTurns()).toBe(0);
      // Only the notification written while the daemon was offline: no second wake notice.
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "agent" } })).toBe(1);
    });

    it("the completion re-drive is served by a partial index on open completed events", async () => {
      const rows = await db.$queryRaw<Array<{ indexdef: string }>>`
        SELECT indexdef FROM pg_indexes WHERE indexname = 'SwarmRunEvent_completed_undelivered_idx'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].indexdef).toMatch(/WHERE .*type.* = 'completed'.*wakeDeliveredAt.* IS NULL/);
    });

    it("a chorus-mode (swarmReadonlyOnly) daemon: writable propose / start / confirm / launch fail writable_requires_yolo; readonly works", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", "swarmReadonlyOnly"] } });
      const yolo = { code: "writable_requires_yolo", status: 409 };
      await expect(svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: WRITABLE, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: yolo.code, status: yolo.status, message: expect.stringContaining("chorus mode") });
      await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: WRITABLE }))
        .rejects.toMatchObject({ swarmCode: yolo.code });
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(0);
      expect((await startTaskRun()).executionHost).toBe("box");
      expect(await svc.getSwarmEligibility(freshUser(), "task", taskUuid)).toMatchObject({
        eligible: true, capableDaemon: true, writableAvailable: false, connection: { uuid: connectionUuid, readonlyOnly: true },
      });
      // Goal request: the wake tells the agent; a writable launch is refused and the request stays requested.
      const request = await svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "fix it" }, idempotencyKey: key() });
      const wake = await db.notification.findFirstOrThrow({ where: { companyUuid, action: "swarm_requested", entityUuid: taskUuid } });
      expect(wake.message).toContain(svc.REQUEST_READONLY_ONLY_NOTE.trim());
      expect(wake.message).toContain("writable_requires_yolo");
      await expect(svc.launchRequestedRun(freshAgent(), request.uuid, WRITABLE)).rejects.toMatchObject({ swarmCode: yolo.code });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: request.uuid } })).status).toBe("requested");
      expect((await svc.launchRequestedRun(freshAgent(), request.uuid, PLAN)).status).toBe("running");
      // A yolo daemon of the same agent makes writable available (the readonly-only one is skipped).
      const other = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "codex", status: "online", host: "box", cwd: "/yolo", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      expect((await svc.getSwarmEligibility(freshUser(), "task", taskUuid)).writableAvailable).toBe(true);
      const pending = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: WRITABLE });
      // It goes away before confirmation: confirm is refused, the plan stays pending.
      await db.daemonConnection.update({ where: { uuid: other.uuid }, data: { status: "offline" } });
      await expect(svc.confirmPlan(freshUser(), pending.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: yolo.code });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: pending.uuid } })).status).toBe("pending_confirmation");
      // No capable daemon at all: writable may still start and wait (unchanged behaviour).
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      expect((await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: WRITABLE, idempotencyKey: key() })).executionHost).toBeNull();
      expect(svc.buildRequestMessage({ uuid: "r", requestGoal: "g", goal: "g", budgetTier: "small" }, { writableUnavailable: true }))
        .toBe(`Swarm request r, budget tier small ($1, 200000 tokens). Goal: g${svc.REQUEST_READONLY_ONLY_NOTE}`);
    });

    it("an idempotency replay re-checks project access", async () => {
      const k = key();
      const first = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k });
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `admin-${Math.random()}` } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: admin, role: "admin" } });
      // Ada loses access to the (now private) project.
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private", createdByUuid: admin } });
      await expect(svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k }))
        .rejects.toMatchObject({ status: 404 });
      const pending = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN }).catch(() => null);
      expect(pending).toBeNull(); // the agent has no access either (private project, not a member)
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid, role: "editor" } });
      expect((await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k })).uuid).toBe(first.uuid);
      // confirmPlan's key replay is re-checked too.
      const kc = key();
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "public" } });
      const proposed = await svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      await svc.confirmPlan(freshUser(), proposed.uuid, { planVersion: 1, idempotencyKey: kc });
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private" } });
      await db.projectMember.deleteMany({ where: { projectUuid, userUuid } });
      await expect(svc.confirmPlan(freshUser(), proposed.uuid, { planVersion: 1, idempotencyKey: kc })).rejects.toMatchObject({ status: 404 });
    });

    it("start idempotency keys are unique per company, not across companies", async () => {
      const k = key();
      const mine = await svc.startPlan(freshUser(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k });
      const otherCompany = (await db.company.create({ data: { name: "other co" } })).uuid;
      const otherUser = (await db.user.create({ data: { companyUuid: otherCompany, oidcSub: `sub-${Math.random()}`, name: "Bo" } })).uuid;
      const otherAgent = (await db.agent.create({ data: { companyUuid: otherCompany, name: "Kim", ownerUuid: otherUser } })).uuid;
      const otherProject = (await db.project.create({ data: { companyUuid: otherCompany, name: "Q", visibility: "public" } })).uuid;
      const otherIdea = (await db.idea.create({ data: {
        companyUuid: otherCompany, projectUuid: otherProject, title: "I", createdByUuid: otherUser, assigneeType: "agent", assigneeUuid: otherAgent,
      } })).uuid;
      const bo = { type: "user", companyUuid: otherCompany, actorUuid: otherUser, name: "Bo" } as Auth;
      // Same key in another company: no idempotency_conflict (no cross-tenant oracle / pre-claim).
      const theirs = await svc.requestRun(bo, { targetType: "idea", targetUuid: otherIdea, request: { goal: "g" }, idempotencyKey: k });
      expect(theirs.uuid).not.toBe(mine.uuid);
      expect(await db.swarmRun.count({ where: { startIdempotencyKey: k } })).toBe(2);
      // Within a company the key is still taken: another user of the same company conflicts.
      const eve = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Eve" } })).uuid;
      await expect(svc.startPlan({ ...user, actorUuid: eve } as Auth, { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k }))
        .rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
      const indexes = await db.$queryRaw<Array<{ indexdef: string }>>`
        SELECT indexdef FROM pg_indexes WHERE indexname = 'SwarmRun_companyUuid_startIdempotencyKey_key'`;
      expect(indexes[0].indexdef).toMatch(/UNIQUE INDEX .*"companyUuid", "startIdempotencyKey"/);
    });

    it("proposePlan accepts an optional idempotency key: a retry returns the same pending run", async () => {
      const k = key();
      const [a, b] = await Promise.all([
        svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k }),
        svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k }),
      ]);
      expect(a.uuid).toBe(b.uuid);
      expect((await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k })).uuid).toBe(a.uuid);
      expect(await db.swarmRun.count({ where: { companyUuid, status: "pending_confirmation" } })).toBe(1);
      await expect(svc.proposePlan(freshAgent(), { targetType: "idea", targetUuid: ideaUuid, plan: PLAN, idempotencyKey: k }))
        .rejects.toMatchObject({ swarmCode: "idempotency_conflict" });
      await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: "short" }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      // Without a key every call is a new plan (unchanged).
      await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: null });
      expect(await db.swarmRun.count({ where: { companyUuid, status: "pending_confirmation" } })).toBe(3);
      // Confirming the keyed plan does not disturb its propose key.
      await svc.confirmPlan(freshUser(), a.uuid, { planVersion: 1, idempotencyKey: key() });
      expect((await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: k })).uuid).toBe(a.uuid);
    });
  });

  // ===== add-swarm-cross-agent-delegation: per-worker executor + candidate pool =====

  describe("delegation: executors and candidate pool", () => {
    let foreignUserUuid: string;
    let foreignAgentUuid: string;
    const onB = (plan: Record<string, unknown> = PLAN, extra: Record<string, unknown> = {}) => ({
      ...plan,
      ...extra,
      workers: [PLAN.workers[0], { ...PLAN.workers[1], executorAgentUuid: otherAgentUuid, kind: "review" }],
    });
    const target = () => ({ companyUuid, projectUuid, mainAgentUuid: agentUuid });

    beforeEach(async () => {
      foreignUserUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Bob", email: "bob@x.test" } })).uuid;
      foreignAgentUuid = (await db.agent.create({ data: { companyUuid, name: "Foreign", ownerUuid: foreignUserUuid } })).uuid;
    });

    it("assertExecutorsValid checks same owner (pool first), then pool membership, then eligibility", async () => {
      const missing = crypto.randomUUID();
      // A foreign pool member fails same-owner even though the executor is also outside the pool.
      await expect(svc.assertExecutorsValid(target(), [agentUuid, foreignAgentUuid], [null, otherAgentUuid]))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner", details: { agentUuid: foreignAgentUuid } });
      // A foreign executor outside the pool: same-owner is reported, not pool membership.
      await expect(svc.assertExecutorsValid(target(), [agentUuid], [foreignAgentUuid]))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner", details: { workerIndex: 1, agentUuid: foreignAgentUuid } });
      // An agent that does not exist cannot share the owner.
      await expect(svc.assertExecutorsValid(target(), [agentUuid, missing], []))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      // Same owner but outside the pool.
      await expect(svc.assertExecutorsValid(target(), [agentUuid], [null, otherAgentUuid]))
        .rejects.toMatchObject({ swarmCode: "executor_not_in_pool", details: { workerIndex: 2, agentUuid: otherAgentUuid } });
      // A pool wider than the authorised (requested) one.
      await expect(svc.assertExecutorsValid(target(), [agentUuid, otherAgentUuid], [], { allowedPool: [agentUuid] }))
        .rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      // Valid: returns the agents' names.
      const names = await svc.assertExecutorsValid(target(), [agentUuid, otherAgentUuid], [null, otherAgentUuid]);
      expect(names.get(otherAgentUuid)).toBe("Other");
      // Same owner and in the pool, but the owner is no longer an active account.
      await db.user.update({ where: { uuid: userUuid }, data: { status: "suspended" } });
      await expect(svc.assertExecutorsValid(target(), [agentUuid, otherAgentUuid], [null, otherAgentUuid]))
        .rejects.toMatchObject({ swarmCode: "executor_ineligible", details: { workerIndex: 2 } });
      // The main agent itself is never re-checked here (phase-1 behaviour).
      await expect(svc.assertExecutorsValid(target(), [agentUuid], [null, null])).resolves.toBeInstanceOf(Map);
      await db.user.update({ where: { uuid: userUuid }, data: { status: "active" } });
      // No project access for the executor.
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Adm", email: "adm@x.test" } })).uuid;
      const hidden = (await db.project.create({ data: { companyUuid, name: "Hidden", visibility: "private", createdByUuid: admin } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid: hidden, userUuid: admin, role: "admin" } });
      await expect(svc.assertExecutorsValid({ ...target(), projectUuid: hidden }, [agentUuid, otherAgentUuid], [otherAgentUuid]))
        .rejects.toMatchObject({ swarmCode: "executor_ineligible" });
      expect(svc.SWARM_ERROR_STATUS).toMatchObject({ executor_not_same_owner: 403, executor_not_in_pool: 422, executor_ineligible: 422 });
    });

    it("a plan without pool or executors behaves as in phase 1: every worker on the main agent", async () => {
      const run = await startTaskRun();
      expect(run.candidateAgentUuids).toEqual([agentUuid]);
      expect(run.workers.map((w) => [w.executorAgentUuid, w.executorSource, w.kind, w.executorName])).toEqual([
        [agentUuid, "default", null, "Clay"], [agentUuid, "default", null, "Clay"],
      ]);
      expect(run.workers.flatMap((w) => w.attempts.map((a) => a.executorAgentUuid))).toEqual([agentUuid, agentUuid]);
      expect(run.workers[0]).toMatchObject({ recommendReason: "no_team", executionHost: null, executionCwd: null, revokedBranch: false });
    });

    it("a user plan card stores its own pool and per-worker executors; the payload and DTOs expose them", async () => {
      const run = await startTaskRun(onB(PLAN, { candidateAgentUuids: [otherAgentUuid.toUpperCase()] }));
      expect(run.candidateAgentUuids).toEqual([agentUuid, otherAgentUuid]);
      expect(run.workers[1]).toMatchObject({ executorAgentUuid: otherAgentUuid, executorName: "Other", executorSource: "plan", kind: "review" });
      expect(run.workers[0]).toMatchObject({ executorAgentUuid: agentUuid, executorSource: "default" });
      const attempts = await db.swarmAttempt.findMany({ where: { runUuid: run.uuid }, orderBy: { workerUuid: "asc" } });
      expect(new Set(attempts.map((a) => a.executorAgentUuid))).toEqual(new Set([agentUuid, otherAgentUuid]));
      const created = (await events(run.uuid)).find((e) => e.type === "plan_created")!;
      expect(created.payload).toMatchObject({
        candidateAgentUuids: [agentUuid, otherAgentUuid],
        workers: [
          { index: 1, executorAgentUuid: agentUuid, executorName: "Clay", executorSource: "default", kind: null, recommendReason: "no_team" },
          { index: 2, executorAgentUuid: otherAgentUuid, executorName: "Other", executorSource: "plan", kind: "review" },
        ],
      });
    });

    it("start rejects a foreign executor, an executor outside the pool and a non-owner's pool, creating nothing", async () => {
      const before = await db.swarmRun.count({ where: { companyUuid } });
      await expect(startTaskRun({ ...PLAN, workers: [{ ...PLAN.workers[0], executorAgentUuid: foreignAgentUuid }] }))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      await expect(startTaskRun({ ...PLAN, candidateAgentUuids: [foreignAgentUuid] }))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      await expect(startTaskRun(onB())).rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      const stranger = { type: "user", companyUuid, actorUuid: foreignUserUuid, name: "Bob" } as Auth;
      await expect(svc.startPlan(stranger, { targetType: "task", targetUuid: taskUuid, plan: onB(PLAN, { candidateAgentUuids: [otherAgentUuid] }), idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      await expect(startTaskRun({ ...PLAN, workers: [{ ...PLAN.workers[0], executorAgentUuid: "not-a-uuid" }] }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(startTaskRun({ ...PLAN, workers: [{ ...PLAN.workers[0], kind: "lead" }] }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(before);
      expect(await db.swarmWorker.count({ where: { companyUuid } })).toBe(0);
    });

    it("an agent propose without a pool uses the main agent plus the owner's Team worker members", async () => {
      const propose = (plan: Record<string, unknown>) => svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan });
      await expect(propose(onB())).rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      const team = await db.agentTeam.create({ data: { companyUuid, ownerUuid: userUuid, name: "T" } });
      await db.agentTeamMember.create({ data: { teamUuid: team.uuid, agentUuid: otherAgentUuid, role: "worker" } });
      await db.agentTeamMember.create({ data: { teamUuid: team.uuid, agentUuid: foreignAgentUuid, role: "worker" } });
      await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: userUuid, templateUuid: team.uuid, templateName: "T" } });
      const run = await propose(onB());
      // The foreign member is not the owner's agent and is dropped; the plan waits for a human.
      expect(run).toMatchObject({ status: "pending_confirmation", candidateAgentUuids: [agentUuid, otherAgentUuid] });
      expect(run.workers[1]).toMatchObject({ executorAgentUuid: otherAgentUuid, executorSource: "plan" });
      // An explicit pool replaces the Team default.
      const explicit = await propose({ ...PLAN, candidateAgentUuids: [] });
      expect(explicit.candidateAgentUuids).toEqual([agentUuid]);
      // Overrides win over the template; a frozen snapshot is read when there is no template.
      await db.projectAgentTeam.updateMany({ where: { projectUuid }, data: { overrides: { worker: [] } } });
      await expect(propose(onB())).rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      await db.projectAgentTeam.updateMany({ where: { projectUuid }, data: { overrides: {}, templateUuid: null, snapshot: { worker: [otherAgentUuid] } } });
      expect((await propose(onB())).candidateAgentUuids).toEqual([agentUuid, otherAgentUuid]);
    });

    it("an executor change or a pool addition is an escalation; confirm re-validates the stored executors", async () => {
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: [otherAgentUuid] } });
      expect(run.workers.map((w) => w.executorAgentUuid)).toEqual([agentUuid, agentUuid]);
      const moved = await svc.updatePlan(freshAgent(), run.uuid, onB());
      expect(moved.workers[1].executorAgentUuid).toBe(otherAgentUuid);
      expect(moved.candidateAgentUuids).toEqual([agentUuid, otherAgentUuid]); // no pool in the edit: kept
      await svc.updatePlan(freshAgent(), run.uuid, onB()); // same executors, same pool
      await svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, candidateAgentUuids: [] }); // back to A, pool narrowed
      await svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, candidateAgentUuids: [otherAgentUuid] }); // pool grows
      const escalations = (await events(run.uuid)).filter((e) => e.type === "plan_updated").map((e) => (e.payload as { escalated: boolean }).escalated);
      // harden-swarm-dispatch-resilience D7: moving a worker BACK to the main agent (a new,
      // unmatched worker on the main agent: the kind changed) with a narrowed pool widens nothing.
      expect(escalations).toEqual([true, false, false, true]);
      await expect(svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, candidateAgentUuids: [foreignAgentUuid] }))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });

      const delegated = await svc.updatePlan(freshAgent(), run.uuid, onB());
      // B changes owner before the human confirms: confirm refuses, nothing dispatches.
      await db.agent.update({ where: { uuid: otherAgentUuid }, data: { ownerUuid: foreignUserUuid } });
      await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: delegated.planVersion, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).status).toBe("pending_confirmation");
      await db.agent.update({ where: { uuid: otherAgentUuid }, data: { ownerUuid: userUuid } });
      const confirmed = await svc.confirmPlan(freshUser(), run.uuid, { planVersion: delegated.planVersion, idempotencyKey: key() });
      expect(confirmed.status).toBe("running");
      expect(confirmed.workers[1].attempts[0].executorAgentUuid).toBe(otherAgentUuid);
    });

    describe("harden-swarm-dispatch-resilience D6: one candidate-pool cap", () => {
      const sameOwnerAgents = async (count: number) => {
        const out: string[] = [];
        for (let i = 0; i < count; i++) out.push((await db.agent.create({ data: { companyUuid, name: `Pool ${i}`, ownerUuid: userUuid } })).uuid);
        return out;
      };

      it("duplicates do not count; the main agent pushes 50 others over the cap; oversized pools are rejected, never truncated", async () => {
        const forty = await sameOwnerAgents(40);
        const sixty = [...forty, ...forty.slice(0, 20)];
        const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: sixty } });
        expect(run.candidateAgentUuids).toHaveLength(41);
        const fifty = [...forty, ...(await sameOwnerAgents(10))];
        await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: fifty } }))
          .rejects.toMatchObject({ swarmCode: "invalid_plan" });
        await expect(svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, candidateAgentUuids: fifty })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
        await expect(startTaskRun({ ...PLAN, candidateAgentUuids: fifty })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
        await expect(svc.requestRun(freshUser(), { targetType: "task", targetUuid: taskUuid, request: { goal: "g", candidateAgentUuids: fifty }, idempotencyKey: key() }))
          .rejects.toMatchObject({ swarmCode: "invalid_plan" });
        // The raw abuse bound is 200.
        await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: new Array(201).fill(forty[0]) } }))
          .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      });

      it("the Team default pool over the cap is rejected", async () => {
        const members = await sameOwnerAgents(50);
        const team = await db.agentTeam.create({ data: { companyUuid, ownerUuid: userUuid, name: "Big" } });
        await db.agentTeamMember.createMany({ data: members.map((agentUuid) => ({ teamUuid: team.uuid, agentUuid, role: "worker" })) });
        await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: userUuid, templateUuid: team.uuid, templateName: "Big" } });
        await expect(svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      });

      it("a confirm whose main-agent change pushes the pool over the cap is rejected", async () => {
        const others = await sameOwnerAgents(49);
        const run = await svc.proposePlan(freshAgent(), {
          targetType: "task", targetUuid: taskUuid,
          plan: { ...PLAN, candidateAgentUuids: others, workers: [PLAN.workers[0], { ...PLAN.workers[1], executorAgentUuid: others[0] }] },
        });
        expect(run.candidateAgentUuids).toHaveLength(50);
        const newMain = (await db.agent.create({ data: { companyUuid, name: "New main", ownerUuid: userUuid } })).uuid;
        await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: newMain } });
        await expect(svc.confirmPlan(freshUser(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
        expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).status).toBe("pending_confirmation");
      });
    });

    describe("harden-swarm-dispatch-resilience D7: identity-based escalation and plan keys", () => {
      const THREE = {
        ...PLAN, maxWorkers: 3,
        workers: [...PLAN.workers, { goal: "shard three", expectedOutput: "findings" }],
      };
      const planUpdates = async (runUuid: string) => (await events(runUuid)).filter((e) => e.type === "plan_updated").map((e) => e.payload as {
        escalated: boolean; executorChanges: Array<{ workerKey: string; workerIndex: number; from: string; to: string }>;
        poolAdded: string[]; escalationKeys: string[];
      });
      const keysOf = async (runUuid: string) => (await db.swarmWorker.findMany({ where: { runUuid }, orderBy: { index: "asc" } }))
        .map((w) => ({ goal: w.goal, planKey: w.planKey, executor: w.executorAgentUuid }));

      it("the changed worker keeps its plan key across a reorder + text edit, and the change resolves to it", async () => {
        const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...THREE, candidateAgentUuids: [otherAgentUuid] } });
        const initial = await keysOf(run.uuid);
        expect(initial.every((w) => typeof w.planKey === "string")).toBe(true);
        expect(new Set(initial.map((w) => w.planKey)).size).toBe(3);
        // Move "shard two" from A to B.
        const moved = { ...THREE, workers: [THREE.workers[0], { ...THREE.workers[1], executorAgentUuid: otherAgentUuid }, THREE.workers[2]] };
        await svc.updatePlan(freshAgent(), run.uuid, moved);
        const auditKey = initial[1].planKey;
        let [first] = await planUpdates(run.uuid);
        expect(first).toMatchObject({ escalated: true, escalationKeys: ["executor_changed"], poolAdded: [] });
        expect(first.executorChanges).toEqual([expect.objectContaining({ workerKey: auditKey, workerIndex: 2, from: agentUuid, to: otherAgentUuid })]);
        // Reorder (shard two first) and edit another worker's text: not an escalation; keys follow the workers.
        await svc.updatePlan(freshAgent(), run.uuid, {
          ...THREE,
          workers: [moved.workers[1], { ...moved.workers[0], expectedOutput: "edited" }, moved.workers[2]],
        });
        const after = await keysOf(run.uuid);
        expect(after[0]).toMatchObject({ goal: "shard two", planKey: auditKey, executor: otherAgentUuid });
        expect(after[1].planKey).toBe(initial[0].planKey);
        [first] = await planUpdates(run.uuid);
        const second = (await planUpdates(run.uuid))[1];
        expect(second).toMatchObject({ escalated: false, executorChanges: [], escalationKeys: [] });
        // The detail exposes the key, so the prompt resolves "shard two" at its new position 1.
        const detail = await svc.getRun(freshUser(), run.uuid);
        expect(detail.workers.find((w) => w.planKey === auditKey)?.index).toBe(1);
        // Confirm clears the confirmation requirement: the run starts.
        expect((await svc.confirmPlan(freshUser(), run.uuid, { planVersion: detail.planVersion, idempotencyKey: key() })).status).toBe("running");
      });

      it("a pure reorder is not an escalation; a removed then re-added worker gets a NEW key", async () => {
        const run = await svc.proposePlan(freshAgent(), {
          targetType: "task", targetUuid: taskUuid,
          plan: { ...THREE, candidateAgentUuids: [otherAgentUuid], workers: [THREE.workers[0], { ...THREE.workers[1], executorAgentUuid: otherAgentUuid }, THREE.workers[2]] },
        });
        const initial = await keysOf(run.uuid);
        await svc.updatePlan(freshAgent(), run.uuid, {
          ...THREE, workers: [{ ...THREE.workers[1], executorAgentUuid: otherAgentUuid }, THREE.workers[0], THREE.workers[2]],
        });
        expect((await planUpdates(run.uuid))[0]).toMatchObject({ escalated: false });
        // Remove "shard three", then add a different worker at the same position.
        await svc.updatePlan(freshAgent(), run.uuid, { ...THREE, workers: [{ ...THREE.workers[1], executorAgentUuid: otherAgentUuid }, THREE.workers[0]] });
        await svc.updatePlan(freshAgent(), run.uuid, {
          ...THREE, workers: [{ ...THREE.workers[1], executorAgentUuid: otherAgentUuid }, THREE.workers[0], { goal: "shard four", expectedOutput: "x" }],
        });
        const now = await keysOf(run.uuid);
        const used = new Set(initial.map((w) => w.planKey));
        expect(used.has(now[2].planKey)).toBe(false);
        const changes = (await planUpdates(run.uuid)).flatMap((u) => u.executorChanges);
        expect(changes.some((c) => c.workerKey === now[2].planKey)).toBe(false);
      });

      it("a new delegated worker and a pool-only addition escalate", async () => {
        const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: [] } });
        await svc.updatePlan(freshAgent(), run.uuid, { ...PLAN, candidateAgentUuids: [otherAgentUuid] });
        await svc.updatePlan(freshAgent(), run.uuid, {
          ...THREE, workers: [...PLAN.workers, { goal: "shard three", expectedOutput: "x", executorAgentUuid: otherAgentUuid }],
        });
        const [pool, added] = await planUpdates(run.uuid);
        expect(pool).toMatchObject({ escalated: true, executorChanges: [], poolAdded: [otherAgentUuid], escalationKeys: ["pool_added"] });
        expect(added.escalated).toBe(true);
        expect(added.escalationKeys).toContain("delegate_added");
        expect(added.executorChanges).toEqual([expect.objectContaining({ workerIndex: 3, from: agentUuid, to: otherAgentUuid })]);
      });
    });

    it("a non-delegating plan stays confirmable after its target moves to another owner's agent; a delegating one does not", async () => {
      const plain = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      const delegating = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: onB(PLAN, { candidateAgentUuids: [otherAgentUuid] }) });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: foreignAgentUuid } });
      // Phase 1: the plan follows the new main agent; the pool is the new main agent only.
      const confirmed = await svc.confirmPlan(freshUser(), plain.uuid, { planVersion: 1, idempotencyKey: key() });
      expect(confirmed).toMatchObject({ status: "running", mainAgentUuid: foreignAgentUuid, candidateAgentUuids: [foreignAgentUuid] });
      expect(confirmed.workers.map((w) => w.executorAgentUuid)).toEqual([foreignAgentUuid, foreignAgentUuid]);
      expect(confirmed.workers.flatMap((w) => w.attempts.map((a) => a.executorAgentUuid))).toEqual([foreignAgentUuid, foreignAgentUuid]);
      // A plan that delegates to the old owner's agent is never silently re-pointed.
      await expect(svc.confirmPlan(freshUser(), delegating.uuid, { planVersion: 1, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: delegating.uuid } })).status).toBe("pending_confirmation");
    });

    it("only the owner may widen a plan through updatePlan or confirm a delegating plan", async () => {
      const stranger = { type: "user", companyUuid, actorUuid: foreignUserUuid, name: "Bob" } as Auth;
      const run = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      // A project editor who is not the owner cannot widen the pool or delegate a worker.
      await expect(svc.updatePlan(stranger, run.uuid, { ...PLAN, candidateAgentUuids: [otherAgentUuid] }))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      await expect(svc.updatePlan(stranger, run.uuid, onB(PLAN, { candidateAgentUuids: [otherAgentUuid] })))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).planVersion).toBe(1);
      // A non-delegating edit stays open to them (phase 1).
      expect((await svc.updatePlan(stranger, run.uuid, { ...PLAN, goal: "narrower" })).planVersion).toBe(2);
      // The main agent may widen its own pending plan; the owner may too.
      const widened = await svc.updatePlan(freshAgent(), run.uuid, onB(PLAN, { candidateAgentUuids: [otherAgentUuid] }));
      expect(widened.workers[1].executorAgentUuid).toBe(otherAgentUuid);
      // The stored pool would otherwise let a stranger's edit delegate: still refused.
      await expect(svc.updatePlan(stranger, run.uuid, onB())).rejects.toMatchObject({ swarmCode: "forbidden" });
      // Confirming a delegating plan is the owner's decision.
      await expect(svc.confirmPlan(stranger, run.uuid, { planVersion: widened.planVersion, idempotencyKey: key() }))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect((await svc.confirmPlan(freshUser(), run.uuid, { planVersion: widened.planVersion, idempotencyKey: key() })).status).toBe("running");
      // A plan whose pool is wider but whose workers all run on the main agent delegates nothing.
      const pooled = await svc.proposePlan(freshAgent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, candidateAgentUuids: [otherAgentUuid] } });
      expect((await svc.confirmPlan(stranger, pooled.uuid, { planVersion: 1, idempotencyKey: key() })).status).toBe("running");
    });

    it("isPlanEscalation: executor change and pool growth widen the plan; same / narrower never do", () => {
      const base = { mode: "readonly", maxWorkers: 2, workerTimeoutSec: 600, maxAttemptsPerWorker: 2, dispatchWaitSec: 1800, budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null };
      const plan = svc.parsePlan(PLAN);
      const before = { mainAgentUuid: "a", pool: ["a", "b"], executors: ["a", "a"] };
      const after = (pool: string[], executors: string[]) => ({ before, after: { pool, executors } });
      expect(svc.isPlanEscalation(base, plan)).toBe(false);
      expect(svc.isPlanEscalation(base, plan, after(["a", "b"], ["a", "a"]))).toBe(false);
      expect(svc.isPlanEscalation(base, plan, after(["a"], ["a", "a"]))).toBe(false);
      expect(svc.isPlanEscalation(base, plan, after(["a", "b"], ["a", "b"]))).toBe(true);
      expect(svc.isPlanEscalation(base, plan, after(["a", "b", "c"], ["a", "a"]))).toBe(true);
      // A new worker index defaults to the main agent before the edit.
      expect(svc.isPlanEscalation(base, plan, after(["a", "b"], ["a", "a", "a"]))).toBe(false);
      expect(svc.isPlanEscalation(base, plan, after(["a", "b"], ["a", "a", "b"]))).toBe(true);
      expect(svc.normalizePool("a", ["b", "a", "b"])).toEqual(["a", "b"]);
      expect(svc.normalizePool("a", null)).toEqual(["a"]);
    });

    it("requestRun stores the owner-selected pool plus the main agent; launch may narrow it, never widen it", async () => {
      const request = (auth: Auth, candidateAgentUuids?: string[]) =>
        svc.requestRun(auth, { targetType: "task", targetUuid: taskUuid, request: { goal: "audit", candidateAgentUuids }, idempotencyKey: key() });
      const stranger = { type: "user", companyUuid, actorUuid: foreignUserUuid, name: "Bob" } as Auth;
      await expect(request(stranger, [otherAgentUuid])).rejects.toMatchObject({ swarmCode: "forbidden" });
      await expect(request(freshUser(), [foreignAgentUuid])).rejects.toMatchObject({ swarmCode: "executor_not_same_owner" });
      // A non-owner may still request without a pool (phase 1).
      const plain = await request(stranger);
      expect(plain.candidateAgentUuids).toEqual([agentUuid]);
      await expect(svc.launchRequestedRun(freshAgent(), plain.uuid, onB())).rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      await expect(svc.launchRequestedRun(freshAgent(), plain.uuid, { ...PLAN, candidateAgentUuids: [otherAgentUuid] }))
        .rejects.toMatchObject({ swarmCode: "executor_not_in_pool" });
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: plain.uuid } })).status).toBe("requested");

      const pooled = await request(freshUser(), [otherAgentUuid]);
      expect(pooled.candidateAgentUuids).toEqual([agentUuid, otherAgentUuid]);
      expect((await events(pooled.uuid))[0].payload).toMatchObject({ candidateAgentUuids: [agentUuid, otherAgentUuid] });
      // No pool in the launch plan: the request's pool applies.
      const launched = await svc.launchRequestedRun(freshAgent(), pooled.uuid, onB());
      expect(launched).toMatchObject({ status: "running", candidateAgentUuids: [agentUuid, otherAgentUuid] });
      expect(launched.workers[1]).toMatchObject({ executorAgentUuid: otherAgentUuid, executorSource: "plan" });
      const launchEvent = (await events(pooled.uuid)).find((e) => e.type === "launched")!;
      expect(launchEvent.payload).toMatchObject({ workers: [{ executorAgentUuid: agentUuid }, { executorAgentUuid: otherAgentUuid }] });

      // Narrowing at launch is allowed.
      const narrowed = await request(freshUser(), [otherAgentUuid]);
      expect((await svc.launchRequestedRun(freshAgent(), narrowed.uuid, { ...PLAN, candidateAgentUuids: [] })).candidateAgentUuids).toEqual([agentUuid]);
    });
  });
});
