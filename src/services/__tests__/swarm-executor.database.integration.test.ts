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

  async function connect(agentUuid: string, options: { host?: string; capabilities?: string[]; online?: boolean } = {}) {
    await db.daemonConnection.create({ data: {
      companyUuid, agentUuid, clientType: "claude_code", status: options.online === false ? "offline" : "online",
      host: options.host ?? "box", cwd: `/repo-${agentUuid.slice(0, 4)}`, lastSeenAt: new Date(),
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
    expect(updated.workers.every((w) => w.executorSource === "default" && w.recommendReason === null)).toBe(true);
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
