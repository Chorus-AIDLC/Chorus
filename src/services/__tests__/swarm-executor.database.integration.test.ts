// add-swarm-cross-agent-delegation §4 / §8 — swarm-executor.service on a real (PGlite)
// database: the owner's Team drives recommendations at propose / start (managed or not),
// a paused Team and no Team default to the main agent, swarm attempts count toward load,
// the worker role is never routed for review, and list_executors access control.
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

type Auth = import("@/types/auth").AuthContext;

const PLAN = {
  goal: "Investigate",
  mode: "readonly",
  maxWorkers: 2,
  workerTimeoutSec: 600,
  workers: [
    { goal: "shard one", expectedOutput: "findings" },
    { goal: "shard two", expectedOutput: "findings" },
  ],
};

/** A valid writable plan card with `count` workers. */
function writable(extra: Record<string, unknown> = {}, count = 2) {
  return {
    ...PLAN, mode: "writable", baseSha: "abcdef1",
    workers: PLAN.workers.slice(0, count).map((worker, i) => ({ ...worker, writeScope: [`src/part-${i}`] })),
    ...extra,
  };
}

describe("swarm executor recommendation on a real database", () => {
  let database: PGlite;
  let socket: PGLiteSocketServer;
  let directory: string;
  let pool: pg.Pool;
  let db: typeof import("@/lib/prisma").prisma;
  let run: typeof import("../swarm-run.service");
  let executors: typeof import("../swarm-executor.service");
  let mention: typeof import("../mention.service");
  let ideaTeam: typeof import("../idea-team.service");

  let companyUuid: string;
  let userUuid: string;
  let strangerUuid: string;
  let mainUuid: string;
  let leoUuid: string;
  let tomUuid: string;
  let wesUuid: string;
  let projectUuid: string;
  let ideaUuid: string;
  let taskUuid: string;
  let user: Auth;
  let main: Auth;
  let seq = 0;
  const key = () => `idem-key-${++seq}-${Math.random()}`;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("REDIS_HOST", "");
    database = new PGlite();
    for (const migration of (await readdir("prisma/migrations")).filter((name) => /^\d/.test(name)).sort()) {
      await database.exec(await readFile(join("prisma/migrations", migration, "migration.sql"), "utf8"));
    }
    directory = await mkdtemp(join(tmpdir(), "chorus-swarm-exec-test-"));
    socket = new PGLiteSocketServer({ db: database, path: join(directory, ".s.PGSQL.5432") });
    await socket.start();
    pool = new pg.Pool({ host: directory, port: 5432, database: "postgres", user: "postgres", max: 1 });
    db = new PrismaClient({ adapter: new PrismaPg(pool) }) as unknown as typeof db;
    state.db = db;
    run = await import("../swarm-run.service");
    executors = await import("../swarm-executor.service");
    mention = await import("../mention.service");
    ideaTeam = await import("../idea-team.service");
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

  // The git common dir every connection serves unless a test says otherwise.
  const REPO = "gitCommonDir=/repo/.git";

  async function connect(agentUuid: string, options: { host?: string; cwd?: string; capabilities?: string[]; online?: boolean } = {}) {
    await db.daemonConnection.create({ data: {
      companyUuid, agentUuid, clientType: "claude_code", status: options.online === false ? "offline" : "online",
      host: options.host ?? "box", cwd: options.cwd ?? `/repo-${agentUuid.slice(0, 4)}`, lastSeenAt: new Date(),
      capabilities: options.capabilities ?? ["swarmWorker", REPO],
    } });
  }

  async function bindTeam(roles: Record<string, string[]>) {
    await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: userUuid, templateName: "T", snapshot: roles, overrides: {} } });
  }

  async function addLiveAttempts(executorAgentUuid: string, count: number) {
    const swarm = await db.swarmRun.create({ data: {
      companyUuid, projectUuid, targetType: "task", targetUuid: taskUuid, mainAgentUuid: mainUuid, mainSessionId: "s",
      createdByType: "user", createdByUuid: userUuid, status: "running", goal: "g", mode: "readonly", rootIdeaUuid: ideaUuid,
      maxWorkers: count, workerTimeoutSec: 600,
    } });
    for (let i = 1; i <= count; i++) {
      const worker = await db.swarmWorker.create({ data: {
        companyUuid, runUuid: swarm.uuid, index: i, goal: "g", input: {}, expectedOutput: "o", status: "running", executorAgentUuid,
      } });
      await db.swarmAttempt.create({ data: {
        companyUuid, runUuid: swarm.uuid, workerUuid: worker.uuid, attempt: 1, sessionId: `swarm:${worker.uuid}:1`,
        status: "running", executorAgentUuid,
      } });
    }
  }

  const proposeOnTask = (plan: Record<string, unknown> = PLAN) =>
    run.proposePlan(main, { targetType: "task", targetUuid: taskUuid, plan, idempotencyKey: key() });
  const startOnTask = (plan: Record<string, unknown> = PLAN) =>
    run.startPlan(user, { targetType: "task", targetUuid: taskUuid, plan, idempotencyKey: key() });
  const picks = (detail: { workers: Array<{ executorAgentUuid: string; executorSource: string; recommendReason: string | null }> }) =>
    detail.workers.map((w) => [w.executorAgentUuid, w.executorSource, w.recommendReason]);

  beforeEach(async () => {
    run.resetSwarmRunHooks();
    run.setSwarmRunHooks({ dispatchPending: async () => {} });
    companyUuid = (await db.company.create({ data: { name: "exec co" } })).uuid;
    userUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Ada", email: "ada@x.test" } })).uuid;
    strangerUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Bob", email: "bob@x.test" } })).uuid;
    const agent = async (name: string, roles = ["developer"]) =>
      (await db.agent.create({ data: { companyUuid, name, ownerUuid: userUuid, roles } })).uuid;
    mainUuid = await agent("Clay");
    leoUuid = await agent("Leo", ["pm", "developer"]);
    tomUuid = await agent("Tom");
    wesUuid = await agent("Wes");
    projectUuid = (await db.project.create({ data: { companyUuid, name: "P", visibility: "public" } })).uuid;
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid, role: "admin" } });
    ideaUuid = (await db.idea.create({ data: {
      companyUuid, projectUuid, title: "Idea", createdByUuid: userUuid, assigneeType: "agent", assigneeUuid: mainUuid,
    } })).uuid;
    const proposalUuid = (await db.proposal.create({ data: {
      companyUuid, projectUuid, title: "Prop", inputType: "idea", inputUuids: [ideaUuid], createdByUuid: mainUuid,
    } })).uuid;
    taskUuid = (await db.task.create({ data: {
      companyUuid, projectUuid, title: "Task", proposalUuid, createdByUuid: mainUuid,
      status: "in_progress", assigneeType: "agent", assigneeUuid: mainUuid,
    } })).uuid;
    await connect(mainUuid);
    user = { type: "user", companyUuid, actorUuid: userUuid, name: "Ada" } as Auth;
    main = { type: "agent", companyUuid, actorUuid: mainUuid, ownerUuid: userUuid, roles: ["developer"], permissions: [], agentName: "Clay" } as Auth;
  });

  it("propose without pool: Team worker members join the pool and are recommended (unmanaged Idea)", async () => {
    await bindTeam({ worker: [wesUuid] });
    await connect(wesUuid);
    const detail = await proposeOnTask();
    expect(detail.candidateAgentUuids).toEqual([mainUuid, wesUuid]);
    // Only Wes is in the role pool (Clay is not a Team member), so both workers go to Wes.
    expect(picks(detail)).toEqual([
      [wesUuid, "recommended", "role_minimum_load"],
      [wesUuid, "recommended", "role_minimum_load"],
    ]);
    const created = (await db.swarmRunEvent.findMany({ where: { runUuid: detail.uuid, type: "plan_created" } }))[0];
    expect(created.payload).toMatchObject({ workers: [{ executorAgentUuid: wesUuid, executorName: "Wes", executorSource: "recommended", recommendReason: "role_minimum_load" }, {}] });
  });

  it("run detail carries each executor's Team roles to the owner and the owner's agents only", async () => {
    await bindTeam({ worker: [wesUuid], development: [wesUuid] });
    await connect(wesUuid);
    const detail = await proposeOnTask({ ...PLAN, workers: [{ ...PLAN.workers[0], executorAgentUuid: mainUuid }, PLAN.workers[1]] });
    // The main agent (no Team role) gets [], Wes gets his roles in AGENT_TEAM_ROLES order.
    expect(detail.workers.map((w) => [w.executorAgentUuid, w.executorTeamRoles])).toEqual([[mainUuid, []], [wesUuid, ["development", "worker"]]]);
    expect((await run.getRun(user, detail.uuid)).workers.map((w) => w.executorTeamRoles)).toEqual([[], ["development", "worker"]]);
    // Another project viewer (not the main agent's owner) never sees the owner-private roster.
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: strangerUuid, role: "viewer" } });
    const stranger = { type: "user", companyUuid, actorUuid: strangerUuid, name: "Bob" } as Auth;
    expect((await run.getRun(stranger, detail.uuid)).workers.map((w) => w.executorTeamRoles)).toEqual([null, null]);
  });

  it("start (user plan card): writable in-plan load accounting over development members", async () => {
    await bindTeam({ development: [leoUuid, tomUuid] });
    await connect(leoUuid);
    await connect(tomUuid);
    await addLiveAttempts(tomUuid, 1);
    await addLiveAttempts(mainUuid, 5);
    const detail = await startOnTask(writable({ candidateAgentUuids: [leoUuid, tomUuid] }));
    expect(picks(detail)).toEqual([
      [leoUuid, "recommended", "role_minimum_load"],
      [mainUuid, "default", "tie_main_agent"],
    ]);
  });

  it("plan-assigned executors are kept; the recommendation never touches them", async () => {
    await bindTeam({ product: [leoUuid] });
    await connect(leoUuid);
    const detail = await startOnTask({
      ...PLAN, candidateAgentUuids: [leoUuid, tomUuid],
      workers: [{ ...PLAN.workers[0], executorAgentUuid: tomUuid }, PLAN.workers[1]],
    });
    expect(picks(detail)).toEqual([[tomUuid, "plan", null], [leoUuid, "recommended", "role_minimum_load"]]);
  });

  it("writable: a delegate on another host, or a readonly-only daemon, is never recommended", async () => {
    await bindTeam({ development: [leoUuid, tomUuid] });
    await connect(leoUuid, { host: "elsewhere" });
    await connect(tomUuid, { capabilities: ["swarmWorker", "swarmReadonlyOnly"] });
    const detail = await startOnTask(writable({ candidateAgentUuids: [leoUuid, tomUuid], maxWorkers: 1 }, 1));
    expect(picks(detail)).toEqual([[mainUuid, "default", "main_agent_minimum_load"]]);
  });

  it("writable: a delegate in another repository, or reporting none, is never recommended", async () => {
    await bindTeam({ development: [leoUuid, tomUuid] });
    await connect(leoUuid, { capabilities: ["swarmWorker", "gitCommonDir=/other-clone/.git"] });
    await connect(tomUuid, { capabilities: ["swarmWorker"] });
    const listed = await executors.listSwarmExecutors(main, { targetType: "task", targetUuid: taskUuid, mode: "writable" });
    const byUuid = new Map(listed.candidates.map((c) => [c.agentUuid, c]));
    expect(byUuid.get(leoUuid)).toMatchObject({ swarmCapable: true, writableCapable: false });
    expect(byUuid.get(tomUuid)).toMatchObject({ swarmCapable: true, writableCapable: false });
    const detail = await startOnTask(writable({ candidateAgentUuids: [leoUuid, tomUuid], maxWorkers: 1 }, 1));
    expect(picks(detail)).toEqual([[mainUuid, "default", "main_agent_minimum_load"]]);
  });

  it("no Team: every worker defaults to the main agent", async () => {
    await connect(leoUuid);
    const detail = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
    expect(picks(detail)).toEqual([[mainUuid, "default", "no_team"], [mainUuid, "default", "no_team"]]);
  });

  it("a managed Idea with a paused Team defaults to the main agent; an active one recommends", async () => {
    await bindTeam({ product: [leoUuid] });
    await connect(leoUuid);
    await db.idea.update({ where: { uuid: ideaUuid }, data: { assignedAt: new Date(Date.now() + 1000), assignedByType: "user", assignedByUuid: userUuid } });
    // Clay (developer preset) lacks idea:write → orchestrator_ineligible → paused.
    expect((await ideaTeam.getIdeaTeamContext(user, ideaUuid)).state).toBe("paused");
    const paused = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
    expect(picks(paused)).toEqual([[mainUuid, "default", "team_paused"], [mainUuid, "default", "team_paused"]]);
    await db.agent.update({ where: { uuid: mainUuid }, data: { roles: ["pm", "developer"] } });
    expect((await ideaTeam.getIdeaTeamContext(user, ideaUuid)).state).toBe("active");
    const active = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
    expect(picks(active)[0]).toEqual([leoUuid, "recommended", "role_minimum_load"]);
  });

  it("update and confirm never re-run the recommendation", async () => {
    await bindTeam({ worker: [wesUuid] });
    const proposed = await proposeOnTask();
    expect(picks(proposed)[0]).toEqual([mainUuid, "default", "main_agent_minimum_load"]); // Wes offline → fallback pool = Clay
    await connect(wesUuid);
    const updated = await run.updatePlan(main, proposed.uuid, PLAN);
    expect(updated.workers.map((w) => w.executorAgentUuid)).toEqual([mainUuid, mainUuid]);
    // Not re-run: the stored default (and its reason) is kept, Wes is not picked now.
    expect(picks(updated)).toEqual([[mainUuid, "default", "main_agent_minimum_load"], [mainUuid, "default", "main_agent_minimum_load"]]);
  });

  it("update keeps an untouched worker's recommended executor, source and reason; moving to the main agent is explicit", async () => {
    await bindTeam({ worker: [wesUuid] });
    await connect(wesUuid);
    const proposed = await proposeOnTask();
    expect(picks(proposed)).toEqual([[wesUuid, "recommended", "role_minimum_load"], [wesUuid, "recommended", "role_minimum_load"]]);
    // A goal-only edit that re-sends the workers without executors keeps both on Wes.
    const goalEdit = await run.updatePlan(main, proposed.uuid, { ...PLAN, goal: "Investigate harder" });
    expect(picks(goalEdit)).toEqual([[wesUuid, "recommended", "role_minimum_load"], [wesUuid, "recommended", "role_minimum_load"]]);
    const event = await db.swarmRunEvent.findFirst({ where: { runUuid: proposed.uuid, type: "plan_updated" }, orderBy: { seq: "desc" } });
    expect(event?.payload).toMatchObject({ escalated: false });
    // Echoing the same executor back is "untouched" too.
    const echoed = await run.updatePlan(main, proposed.uuid, { ...PLAN, workers: [{ ...PLAN.workers[0], executorAgentUuid: wesUuid }, PLAN.workers[1]] });
    expect(picks(echoed)[0]).toEqual([wesUuid, "recommended", "role_minimum_load"]);
    // null → back to the main agent (default); the main agent's UUID → a plan assignment.
    const moved = await run.updatePlan(main, proposed.uuid, {
      ...PLAN, workers: [{ ...PLAN.workers[0], executorAgentUuid: null }, { ...PLAN.workers[1], executorAgentUuid: mainUuid }],
    });
    expect(picks(moved)).toEqual([[mainUuid, "default", null], [mainUuid, "plan", null]]);
    // A narrowed pool that drops the kept executor falls back to the main agent.
    const again = await proposeOnTask();
    const narrowed = await run.updatePlan(main, again.uuid, { ...PLAN, candidateAgentUuids: [] });
    expect(picks(narrowed)).toEqual([[mainUuid, "default", null], [mainUuid, "default", null]]);
  });

  it("update matches workers by goal + kind: reorder follows the worker; kind change or shortening drops the kept executor", async () => {
    await bindTeam({ worker: [wesUuid], development: [leoUuid] });
    await connect(wesUuid);
    await connect(leoUuid);
    // Worker 1 on Leo (plan), worker 2 recommended to Wes (research → worker role only).
    const proposed = await proposeOnTask({ ...PLAN, candidateAgentUuids: [leoUuid, wesUuid], workers: [
      { ...PLAN.workers[0], executorAgentUuid: leoUuid }, { ...PLAN.workers[1], kind: "research" },
    ] });
    expect(picks(proposed)).toEqual([[leoUuid, "plan", null], [wesUuid, "recommended", "role_minimum_load"]]);
    // Reordered: each executor follows its worker (matched by goal + kind).
    const reordered = await run.updatePlan(main, proposed.uuid, { ...PLAN, workers: [{ ...PLAN.workers[1], kind: "research" }, PLAN.workers[0]] });
    expect(picks(reordered)).toEqual([[wesUuid, "recommended", "role_minimum_load"], [leoUuid, "plan", null]]);
    // Kind changed on the Wes worker: nothing kept for it (default main agent).
    const rekinded = await run.updatePlan(main, proposed.uuid, { ...PLAN, workers: [{ ...PLAN.workers[1], kind: "review" }, PLAN.workers[0]] });
    expect(picks(rekinded)).toEqual([[mainUuid, "default", null], [leoUuid, "plan", null]]);
    // Shortened with a rewritten goal: no goal match, list length changed → nothing kept.
    const shortened = await run.updatePlan(main, proposed.uuid, { ...PLAN, maxWorkers: 1, workers: [{ ...PLAN.workers[0], goal: "new shard" }] });
    expect(picks(shortened)).toEqual([[mainUuid, "default", null]]);
  });

  it("writable: A serving two repositories on one host — only the run's repository counts", async () => {
    await bindTeam({ development: [leoUuid, tomUuid] });
    await db.daemonConnection.deleteMany({ where: { companyUuid, agentUuid: mainUuid } });
    await connect(mainUuid, { cwd: "/x", capabilities: ["swarmWorker", "gitCommonDir=/x/.git"] });
    await connect(mainUuid, { cwd: "/y", capabilities: ["swarmWorker", "gitCommonDir=/y/.git"] });
    await connect(leoUuid, { capabilities: ["swarmWorker", "gitCommonDir=/x/.git"] });
    await connect(tomUuid, { capabilities: ["swarmWorker", "gitCommonDir=/y/.git"] });
    // A pending plan whose place is fixed on /y (as dispatch's reference would be).
    const swarm = await db.swarmRun.create({ data: {
      companyUuid, projectUuid, targetType: "task", targetUuid: taskUuid, mainAgentUuid: mainUuid, mainSessionId: "s",
      createdByType: "agent", createdByUuid: mainUuid, status: "pending_confirmation", goal: "g", mode: "writable",
      rootIdeaUuid: ideaUuid, maxWorkers: 2, workerTimeoutSec: 600, executionHost: "box", executionCwd: "/y",
      candidateAgentUuids: [mainUuid, leoUuid, tomUuid],
    } });
    const listed = await executors.listSwarmExecutors(main, { runUuid: swarm.uuid });
    expect(listed).toMatchObject({ mode: "writable", runUuid: swarm.uuid, targetUuid: taskUuid });
    const byUuid = new Map(listed.candidates.map((c) => [c.agentUuid, c]));
    expect(byUuid.get(mainUuid)?.writableCapable).toBe(true);
    // Leo serves /x — a repository A also serves on this host, but not the run's.
    expect(byUuid.get(leoUuid)?.writableCapable).toBe(false);
    expect(byUuid.get(tomUuid)?.writableCapable).toBe(true);
    expect(listed.recommendation!.development).toMatchObject({ executorAgentUuid: tomUuid, recommendReason: "role_minimum_load" });
    // The server-side recommendation uses the same reference.
    const recommended = await executors.recommendSwarmExecutors({
      companyUuid, projectUuid, mainAgentUuid: mainUuid, rootIdeaUuid: ideaUuid, mode: "writable",
      pool: [mainUuid, leoUuid, tomUuid], mainPlace: { host: "box", cwd: "/x" }, workers: [{ kind: "development" }],
    });
    expect(recommended.workers[0]).toMatchObject({ executorAgentUuid: leoUuid });
  });

  it("list within a pool: per-worker preview with in-plan load; a requested run's pool can only narrow", async () => {
    await bindTeam({ development: [leoUuid, tomUuid] });
    await connect(leoUuid);
    await connect(tomUuid);
    await addLiveAttempts(tomUuid, 1);
    const all = await executors.listSwarmExecutors(main, { targetType: "task", targetUuid: taskUuid, mode: "writable" });
    expect(all).toMatchObject({ pool: null, workers: null });
    const scoped = await executors.listSwarmExecutors(main, {
      targetType: "task", targetUuid: taskUuid, mode: "writable", candidateAgentUuids: [tomUuid], kinds: ["development", null],
    });
    expect(scoped.pool).toEqual([mainUuid, tomUuid]);
    // Leo (load 0) is outside the pool: Tom is the only role member, then stays the unique minimum.
    expect(scoped.recommendation!.development).toMatchObject({ executorAgentUuid: tomUuid });
    expect(scoped.workers!.map((w) => [w.executorAgentUuid, w.effectiveKind, w.recommendReason])).toEqual([
      [tomUuid, "development", "role_minimum_load"],
      [tomUuid, "development", "role_minimum_load"],
    ]);
    const both = await executors.listSwarmExecutors(main, {
      targetType: "task", targetUuid: taskUuid, mode: "writable", candidateAgentUuids: [leoUuid, tomUuid], kinds: [null, null, null],
    });
    // Leo 0 → Leo; then Leo 1 = Tom 1 → tie → main agent (twice).
    expect(both.workers!.map((w) => [w.executorAgentUuid, w.recommendReason])).toEqual([
      [leoUuid, "role_minimum_load"], [mainUuid, "tie_main_agent"], [mainUuid, "tie_main_agent"],
    ]);
    const requested = await db.swarmRun.create({ data: {
      companyUuid, projectUuid, targetType: "task", targetUuid: taskUuid, mainAgentUuid: mainUuid, mainSessionId: "s",
      createdByType: "user", createdByUuid: userUuid, status: "requested", goal: "g", mode: "readonly",
      rootIdeaUuid: ideaUuid, maxWorkers: 2, workerTimeoutSec: 600, candidateAgentUuids: [mainUuid, leoUuid],
    } });
    const narrowed = await executors.listSwarmExecutors(main, { runUuid: requested.uuid, candidateAgentUuids: [leoUuid, tomUuid] });
    expect(narrowed.pool).toEqual([mainUuid, leoUuid]);
    expect((await executors.listSwarmExecutors(main, { runUuid: requested.uuid })).pool).toEqual([mainUuid, leoUuid]);
    await expect(executors.listSwarmExecutors(main, { runUuid: requested.uuid, targetType: "idea", targetUuid: ideaUuid }))
      .rejects.toMatchObject({ swarmCode: "invalid_plan" });
  });

  it("only a root Idea governed by the main agent's owner pauses the Team", async () => {
    await bindTeam({ product: [leoUuid] });
    await connect(leoUuid);
    // Bob manages the root Idea with his own Team; his orchestrator lacks idea:write → paused for Bob.
    const bobby = (await db.agent.create({ data: { companyUuid, name: "Bobby", ownerUuid: strangerUuid, roles: ["developer"] } })).uuid;
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: strangerUuid, role: "admin" } });
    await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: strangerUuid, templateName: "B", snapshot: {}, overrides: {} } });
    await db.idea.update({ where: { uuid: ideaUuid }, data: {
      assigneeUuid: bobby, assignedAt: new Date(Date.now() + 1000), assignedByType: "user", assignedByUuid: strangerUuid,
    } });
    const bob = { type: "user", companyUuid, actorUuid: strangerUuid, name: "Bob" } as Auth;
    expect((await ideaTeam.getIdeaTeamContext(bob, ideaUuid)).state).toBe("paused");
    // Ada's Team on the Task (main agent Clay) is not paused by Bob's Idea.
    const detail = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
    expect(picks(detail)[0]).toEqual([leoUuid, "recommended", "role_minimum_load"]);
  });

  it("another owner's root Idea never fails the call, even after that owner lost access to a private project", async () => {
    await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private" } });
    await bindTeam({ product: [leoUuid] });
    await connect(leoUuid);
    const bobby = (await db.agent.create({ data: { companyUuid, name: "Bobby", ownerUuid: strangerUuid, roles: ["developer"] } })).uuid;
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: strangerUuid, role: "admin" } });
    await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: strangerUuid, templateName: "B", snapshot: {}, overrides: {} } });
    await db.idea.update({ where: { uuid: ideaUuid }, data: {
      assigneeUuid: bobby, assignedAt: new Date(Date.now() + 1000), assignedByType: "user", assignedByUuid: strangerUuid,
    } });
    // Bob is removed from the private project: reading his Team state would now throw.
    await db.projectMember.deleteMany({ where: { companyUuid, projectUuid, userUuid: strangerUuid } });
    expect(await ideaTeam.isIdeaTeamPausedForOwner(companyUuid, ideaUuid, userUuid)).toBe(false);
    const detail = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
    expect(picks(detail)[0]).toEqual([leoUuid, "recommended", "role_minimum_load"]);
    await expect(executors.listSwarmExecutors(main, { targetType: "task", targetUuid: taskUuid })).resolves.toMatchObject({ teamState: "active" });
  });

  for (const depth of ["parent", "grandparent"] as const) {
    it(`a ${depth} Idea managed by another owner who lost access never fails the call nor is read`, async () => {
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private" } });
      await bindTeam({ product: [leoUuid] });
      await connect(leoUuid);
      const bobby = (await db.agent.create({ data: { companyUuid, name: "Bobby", ownerUuid: strangerUuid, roles: ["developer"] } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: strangerUuid, role: "admin" } });
      await db.projectAgentTeam.create({ data: { companyUuid, projectUuid, ownerUuid: strangerUuid, templateName: "B", snapshot: {}, overrides: {} } });
      const later = new Date(Date.now() + 1000);
      // Bob's managed Idea at the top of the lineage.
      const bobIdea = (await db.idea.create({ data: {
        companyUuid, projectUuid, title: "Bob root", createdByUuid: strangerUuid, assigneeType: "agent", assigneeUuid: bobby,
        assignedAt: later, assignedByType: "user", assignedByUuid: strangerUuid,
      } })).uuid;
      // Ada's agent-assigned Ideas below it (the agent assigner shares Ada as owner → the lineage is followed).
      let parentUuid = bobIdea;
      if (depth === "grandparent") {
        parentUuid = (await db.idea.create({ data: {
          companyUuid, projectUuid, title: "Middle", createdByUuid: userUuid, assigneeType: "agent", assigneeUuid: mainUuid,
          assignedAt: later, assignedByType: "agent", assignedByUuid: mainUuid, parentUuid: bobIdea,
        } })).uuid;
      }
      await db.idea.update({ where: { uuid: ideaUuid }, data: {
        parentUuid, assignedAt: later, assignedByType: "agent", assignedByUuid: mainUuid,
      } });
      await db.projectMember.deleteMany({ where: { companyUuid, projectUuid, userUuid: strangerUuid } });
      const teamReads = vi.spyOn(db.projectAgentTeam, "findFirst");
      try {
        expect(await ideaTeam.isIdeaTeamPausedForOwner(companyUuid, ideaUuid, userUuid)).toBe(false);
        // No binding / Team read ever targets Bob.
        expect(teamReads.mock.calls.some(([args]) => (args as { where?: { ownerUuid?: string } })?.where?.ownerUuid === strangerUuid)).toBe(false);
      } finally {
        teamReads.mockRestore();
      }
      const detail = await startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] });
      expect(picks(detail)[0]).toEqual([leoUuid, "recommended", "role_minimum_load"]);
      await expect(executors.listSwarmExecutors(main, { targetType: "task", targetUuid: taskUuid })).resolves.toMatchObject({ teamState: "active" });
    });
  }

  it("a mode change on update resets recommended executors and reasons; plan executors stay", async () => {
    await bindTeam({ worker: [wesUuid] });
    await connect(wesUuid);
    const proposed = await proposeOnTask({ ...PLAN, candidateAgentUuids: [leoUuid, wesUuid], workers: [
      { ...PLAN.workers[0], executorAgentUuid: leoUuid }, PLAN.workers[1],
    ] });
    expect(picks(proposed)).toEqual([[leoUuid, "plan", null], [wesUuid, "recommended", "role_minimum_load"]]);
    const switched = await run.updatePlan(main, proposed.uuid, writable({ candidateAgentUuids: [leoUuid, wesUuid] }));
    expect(switched.mode).toBe("writable");
    expect(picks(switched)).toEqual([[leoUuid, "plan", null], [mainUuid, "default", null]]);
  });

  it("a Team read error is logged and never persisted as no_team", async () => {
    await bindTeam({ product: [leoUuid] });
    await connect(leoUuid);
    const spy = vi.spyOn(db.projectAgentTeam, "findFirst").mockRejectedValue(new Error("db down"));
    const before = await db.swarmRun.count({ where: { companyUuid } });
    try {
      await expect(startOnTask({ ...PLAN, candidateAgentUuids: [leoUuid] })).rejects.toThrow("db down");
    } finally {
      spy.mockRestore();
    }
    expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(before);
  });

  it("enrichAgentLiveness adds live swarm attempts as executor to activeCount; offline stays 0", async () => {
    await connect(leoUuid);
    await connect(tomUuid, { online: false });
    await addLiveAttempts(leoUuid, 2);
    await addLiveAttempts(tomUuid, 3);
    const entries: import("../mention.service").Mentionable[] = [leoUuid, tomUuid, wesUuid].map((uuid) => ({ uuid, name: uuid, type: "agent" }));
    await mention.enrichAgentLiveness(companyUuid, entries);
    expect(entries.map((entry) => [entry.online, entry.activeCount])).toEqual([[true, 2], [false, 0], [false, 0]]);
    await db.swarmAttempt.updateMany({ where: { executorAgentUuid: leoUuid }, data: { status: "succeeded" } });
    await mention.enrichAgentLiveness(companyUuid, entries);
    expect(entries[0].activeCount).toBe(0);
  });

  it("a worker-only Team member is never returned by review routing", async () => {
    await db.agent.update({ where: { uuid: mainUuid }, data: { roles: ["pm", "developer"] } });
    await bindTeam({ worker: [wesUuid] });
    await connect(wesUuid);
    await db.idea.update({ where: { uuid: ideaUuid }, data: { assignedAt: new Date(Date.now() + 1000), assignedByType: "user", assignedByUuid: userUuid } });
    const review = await ideaTeam.recommendIdeaTeamRole(user, ideaUuid, "review");
    expect(review).toMatchObject({ reason: "review_orchestrator_subagent_fallback", agentUuid: mainUuid });
    expect(review.candidates.some((member) => member.agentUuid === wesUuid)).toBe(false);
    const development = await ideaTeam.recommendIdeaTeamRole(user, ideaUuid, "development");
    expect(development).toMatchObject({ decision: "manual", reason: "role_empty_or_ineligible" });
    const team = await (await import("../project-agent-team.service")).getProjectAgentTeam(user, projectUuid);
    expect(team?.roles.worker.map((member) => [member.agentUuid, member.eligible])).toEqual([[wesUuid, true]]);
  });

  describe("listSwarmExecutors", () => {
    it("returns the owner's agents with roles, capability, load and a per-kind recommendation", async () => {
      await bindTeam({ development: [leoUuid], review: [tomUuid], worker: [wesUuid] });
      await connect(leoUuid);
      await connect(tomUuid, { capabilities: [] });
      await addLiveAttempts(leoUuid, 1);
      const other = (await db.agent.create({ data: { companyUuid, name: "Foreign", ownerUuid: strangerUuid } })).uuid;
      const result = await executors.listSwarmExecutors(main, { targetType: "task", targetUuid: taskUuid, mode: "writable" });
      expect(result.teamState).toBe("active");
      expect(result.candidates[0]).toMatchObject({ agentUuid: mainUuid, isMainAgent: true, inDefaultPool: true, writableCapable: true });
      expect(result.candidates.map((c) => c.agentUuid)).not.toContain(other);
      const byUuid = new Map(result.candidates.map((c) => [c.agentUuid, c]));
      expect(byUuid.get(leoUuid)).toMatchObject({ teamRoles: ["development"], online: true, swarmCapable: true, writableCapable: true, load: 1, inDefaultPool: false, eligible: true });
      expect(byUuid.get(tomUuid)).toMatchObject({ teamRoles: ["review"], online: true, swarmCapable: false, load: 0 });
      expect(byUuid.get(wesUuid)).toMatchObject({ teamRoles: ["worker"], online: false, inDefaultPool: true });
      // development: Leo is the only usable role member (load 1 does not matter without a rival).
      expect(result.recommendation!.development).toMatchObject({ executorAgentUuid: leoUuid, executorSource: "recommended", recommendReason: "role_minimum_load" });
      // review: Tom is not swarm-capable → fallback over the pool: Clay (0) beats Leo (1).
      expect(result.recommendation!.review).toMatchObject({ executorAgentUuid: mainUuid, executorSource: "default", recommendReason: "main_agent_minimum_load" });
      await db.swarmAttempt.updateMany({ where: { executorAgentUuid: leoUuid }, data: { status: "succeeded" } });
      const again = await executors.listSwarmExecutors(user, { targetType: "task", targetUuid: taskUuid, mode: "writable" });
      // research: product empty, Wes offline → fallback Clay (0) vs Leo (0) → tie → main agent.
      expect(again.recommendation!.research).toMatchObject({ executorAgentUuid: mainUuid, recommendReason: "tie_main_agent" });
      expect(Object.keys(again.recommendation!)).toEqual(["research", "development", "review"]);
    });

    it("no Team: teamState none and a null recommendation", async () => {
      const result = await executors.listSwarmExecutors(main, { targetType: "idea", targetUuid: ideaUuid });
      expect(result).toMatchObject({ teamState: "none", recommendation: null, mode: "readonly", mainAgentUuid: mainUuid });
      expect(result.candidates.map((c) => c.name)).toEqual(["Clay", "Leo", "Tom", "Wes"]);
    });

    it("rejects any caller other than the main agent or its owner", async () => {
      const leo = { ...main, actorUuid: leoUuid, agentName: "Leo" } as Auth;
      await expect(executors.listSwarmExecutors(leo, { targetType: "task", targetUuid: taskUuid }))
        .rejects.toMatchObject({ swarmCode: "not_main_agent" });
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: strangerUuid, role: "admin" } });
      const stranger = { type: "user", companyUuid, actorUuid: strangerUuid, name: "Bob" } as Auth;
      await expect(executors.listSwarmExecutors(stranger, { targetType: "task", targetUuid: taskUuid }))
        .rejects.toMatchObject({ swarmCode: "forbidden" });
      await expect(executors.listSwarmExecutors(main, { targetType: "document", targetUuid: taskUuid }))
        .rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(executors.listSwarmExecutors(user, { targetType: "task", targetUuid: taskUuid })).resolves.toMatchObject({ teamState: "none" });
    });
  });
});
