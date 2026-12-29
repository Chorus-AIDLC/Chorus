// add-swarm-cross-agent-delegation §6 — per-request project-access check and executor
// revocation on a real (PGlite) database: `project_access_lost`, `revokeForExecutor` from
// every source (project access, agent deletion, owner ineligibility, API key revocation),
// the retained `revokedBranch` merge guard, and a running run surviving an assignee change.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../generated/prisma/client";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));

type Svc = typeof import("../swarm-run.service");
type Cred = typeof import("../swarm-credential.service");
type Revocation = typeof import("../swarm-revocation.service");
type Auth = import("@/types/auth").AuthContext;
type WorkerAuth = import("@/lib/swarm-worker-guard").SwarmWorkerAuthContext;
type AttemptRef = import("../swarm-run.service").SwarmAttemptRef;

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("swarm executor revocation on a real database", () => {
  let database: PGlite;
  let socket: PGLiteSocketServer;
  let directory: string;
  let pool: pg.Pool;
  let db: typeof import("@/lib/prisma").prisma;
  let svc: Svc;
  let cred: Cred;
  let revocation: Revocation;
  let members: typeof import("../project-member.service");
  let agents: typeof import("../agent.service");
  let getAuthContext: typeof import("@/lib/auth").getAuthContext;
  let mcpPost: typeof import("@/app/api/mcp/route").POST;
  let merges: typeof import("../swarm-revoked-merge.service");
  let retainedHeadPost: typeof import("@/app/api/daemon/swarm-workers/[uuid]/retained-head/route").POST;

  let companyUuid: string;
  let ownerUuid: string;
  let adminUuid: string;
  let agentA: string;
  let agentB: string;
  let projectUuid: string;
  let ideaUuid: string;
  let taskUuid: string;
  let otherTaskUuid: string;
  let tokens: Map<string, string>;
  let interrupted: AttemptRef[];

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("REDIS_HOST", "");
    database = new PGlite();
    for (const migration of (await readdir("prisma/migrations")).filter((name) => /^\d/.test(name)).sort()) {
      await database.exec(await readFile(join("prisma/migrations", migration, "migration.sql"), "utf8"));
    }
    directory = await mkdtemp(join(tmpdir(), "chorus-swarm-revoke-test-"));
    socket = new PGLiteSocketServer({ db: database, path: join(directory, ".s.PGSQL.5432") });
    await socket.start();
    pool = new pg.Pool({ host: directory, port: 5432, database: "postgres", user: "postgres", max: 1 });
    db = new PrismaClient({ adapter: new PrismaPg(pool) }) as unknown as typeof db;
    state.db = db;
    svc = await import("../swarm-run.service");
    cred = await import("../swarm-credential.service");
    revocation = await import("../swarm-revocation.service");
    members = await import("../project-member.service");
    agents = await import("../agent.service");
    ({ getAuthContext } = await import("@/lib/auth"));
    ({ POST: mcpPost } = await import("@/app/api/mcp/route"));
    merges = await import("../swarm-revoked-merge.service");
    ({ POST: retainedHeadPost } = await import("@/app/api/daemon/swarm-workers/[uuid]/retained-head/route"));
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

  /** Dispatcher stand-in: one attempt per waiting worker, its credential bound to the worker's executor. */
  async function dispatch(company: string, runUuid: string) {
    await db.$transaction(async (tx) => {
      const run = await svc.lockRun(tx, company, runUuid);
      const workers = await tx.swarmWorker.findMany({ where: { runUuid, status: { in: ["pending", "retrying"] } }, orderBy: { index: "asc" } });
      for (const worker of workers) {
        const attempt = await svc.beginAttempt(tx, run, worker);
        const { raw } = await cred.issue(tx, { run, worker, attempt: attempt.attempt, agentUuid: worker.executorAgentUuid });
        tokens.set(`${worker.index}`, raw);
      }
    });
  }

  beforeEach(async () => {
    svc.resetSwarmRunHooks();
    tokens = new Map();
    interrupted = [];
    svc.setSwarmRunHooks({
      dispatchPending: dispatch,
      interruptAttempts: async (_scope, attempts) => { interrupted.push(...attempts); },
    });
    companyUuid = (await db.company.create({ data: { name: "swarm co" } })).uuid;
    ownerUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Ada", email: "ada@x.test" } })).uuid;
    adminUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Max", email: "max@x.test" } })).uuid;
    agentA = (await db.agent.create({ data: { companyUuid, name: "Clay", ownerUuid, roles: ["admin_agent"], permissions: [] } })).uuid;
    agentB = (await db.agent.create({ data: { companyUuid, name: "Bo", ownerUuid, roles: ["developer_agent"], permissions: [] } })).uuid;
    projectUuid = (await db.project.create({ data: { companyUuid, name: "P", visibility: "private", createdByUuid: adminUuid } })).uuid;
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: adminUuid, role: "admin" } });
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: ownerUuid, role: "editor" } });
    ideaUuid = (await db.idea.create({ data: {
      companyUuid, projectUuid, title: "Idea", createdByUuid: ownerUuid, assigneeType: "agent", assigneeUuid: agentA,
    } })).uuid;
    const proposalUuid = (await db.proposal.create({ data: {
      companyUuid, projectUuid, title: "Prop", inputType: "idea", inputUuids: [ideaUuid], createdByUuid: agentA, status: "pending",
    } })).uuid;
    taskUuid = (await db.task.create({ data: {
      companyUuid, projectUuid, title: "Task", proposalUuid, createdByUuid: agentA, assigneeType: "agent", assigneeUuid: agentA,
    } })).uuid;
    otherTaskUuid = (await db.task.create({ data: { companyUuid, projectUuid, title: "Unrelated task", createdByUuid: agentA } })).uuid;
    for (const agentUuid of [agentA, agentB]) {
      await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "claude_code", status: "online", host: "box", cwd: "/repo",
        lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
    }
  });

  const owner = (): Auth => ({ type: "user", companyUuid, actorUuid: ownerUuid, name: "Ada" } as Auth);
  const projectAdmin = (): Auth => ({ type: "user", companyUuid, actorUuid: adminUuid, name: "Max" } as Auth);
  const mainAgent = (): Auth => ({
    type: "agent", companyUuid, actorUuid: agentA, roles: ["admin_agent"], permissions: [], ownerUuid, agentName: "Clay",
  } as unknown as Auth);
  const key = () => `key-${Math.random().toString(36).slice(2)}`;
  /** Worker 1 on A (the main agent), worker 2 delegated to B. */
  const startRun = (extra: Record<string, unknown> = {}) => svc.startPlan(owner(), {
    targetType: "task", targetUuid: taskUuid, idempotencyKey: key(),
    plan: {
      goal: "Investigate", mode: "readonly", maxWorkers: 2, workerTimeoutSec: 600, dispatchWaitSec: 300,
      candidateAgentUuids: [agentB],
      workers: [
        { goal: "shard one", expectedOutput: "findings" },
        { goal: "shard two", expectedOutput: "findings", executorAgentUuid: agentB },
      ],
      ...extra,
    },
  });
  const token = (index: number) => tokens.get(`${index}`)!;
  const validate = (index: number) => cred.validateWorkerToken(token(index));
  const okAuth = async (index: number): Promise<WorkerAuth> => {
    const result = await validate(index);
    if (!result || !("ok" in result)) throw new Error(`expected a valid token, got ${JSON.stringify(result)}`);
    return result.ok;
  };
  const workers = (runUuid: string) => db.swarmWorker.findMany({ where: { runUuid }, orderBy: { index: "asc" } });
  const events = (runUuid: string, type: string) => db.swarmRunEvent.findMany({ where: { runUuid, type }, orderBy: { seq: "asc" } });
  const rest = (path: string, raw: string, body?: unknown) =>
    new NextRequest(new URL(path, "http://localhost:3000"), {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const callTool = (raw: string, name: string, args: Record<string, unknown> = {}) =>
    mcpPost(new NextRequest(new URL("/api/mcp", "http://localhost:3000"), {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${raw}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));

  // ===== Widened reads =====

  it("a delegated worker reads entities outside the run's root Idea with its executor's identity", async () => {
    await startRun();
    const auth = await okAuth(2);
    expect(auth).toMatchObject({ actorUuid: agentB, ownerUuid, agentName: "Bo" });
    const response = await callTool(token(2), "chorus_get_task", { taskUuid: otherTaskUuid });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(otherTaskUuid);
    // Writes stay forbidden.
    for (const name of ["chorus_update_task", "chorus_add_comment", "chorus_admin_approve_proposal"]) {
      const denied = await callTool(token(2), name, { taskUuid });
      expect({ name, status: denied.status }).toEqual({ name, status: 403 });
    }
  });

  // ===== Per-request project access =====

  it("project_access_lost: every worker endpoint rejects the token once the owner lost access, with a stale event", async () => {
    const run = await startRun();
    await okAuth(1);
    await okAuth(2);
    // The membership row disappears without the hook (e.g. a missed path): the per-request check still holds.
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    for (const index of [1, 2]) expect(await validate(index)).toMatchObject({ reason: "project_access_lost" });
    for (const endpoint of ["context", "heartbeat", "progress", "deliver"]) {
      const body = endpoint === "context" ? undefined : { outcome: "succeeded", summary: "late", dedupeKey: endpoint, note: "n" };
      expect(await getAuthContext(rest(`/api/swarm-worker/${endpoint}`, token(2), body))).toBeNull();
    }
    expect((await callTool(token(2), "chorus_swarm_deliver", { outcome: "succeeded", summary: "x", dedupeKey: "m" })).status).toBe(401);
    const stale = await events(run.uuid, "delivery_rejected_stale");
    expect(stale.map((e) => (e.payload as { endpoint: string }).endpoint).sort()).toEqual([
      "/api/swarm-worker/context", "/api/swarm-worker/deliver", "/api/swarm-worker/heartbeat", "/api/swarm-worker/progress",
      "mcp:chorus_swarm_deliver",
    ]);
    // The first rejection revoked the credentials: later requests are rejected as revoked.
    for (const event of stale) expect((event.payload as { reason: string }).reason).toMatch(/^(project_access_lost|revoked)$/);
    expect(await db.swarmDelivery.count({ where: { runUuid: run.uuid } })).toBe(0);
    expect(await db.swarmWorkerCredential.count({ where: { runUuid: run.uuid, revokedAt: null } })).toBe(0);
  });

  it("project_access_lost is permanent: re-granting access does not revive the old token (loss → re-grant → still 401)", async () => {
    await startRun();
    await okAuth(2);
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    expect(await validate(2)).toMatchObject({ reason: "project_access_lost" });
    // Access restored within the token's lifetime while the attempt is still running.
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: ownerUuid, role: "viewer" } });
    expect(await validate(2)).toMatchObject({ reason: "revoked" });
    expect(await getAuthContext(rest("/api/swarm-worker/context", token(2)))).toBeNull();
    expect((await callTool(token(2), "chorus_swarm_deliver", { outcome: "succeeded", summary: "x", dedupeKey: "m" })).status).toBe(401);
  });

  it("project_access_lost also applies when only the main agent's owner lost access", async () => {
    await startRun();
    const outsider = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Out", email: "o@x.test" } })).uuid;
    await db.agent.update({ where: { uuid: agentA }, data: { ownerUuid: outsider } });
    // B's own owner still has access, but A's does not.
    expect(await validate(2)).toMatchObject({ reason: "project_access_lost" });
  });

  // ===== Revocation sources =====

  async function expectRevoked(runUuid: string, index: number, source: string) {
    const worker = (await workers(runUuid))[index - 1];
    expect(worker).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
    expect(await validate(index)).toMatchObject({ reason: "executor_revoked" });
    expect(await getAuthContext(rest("/api/swarm-worker/context", token(index)))).toBeNull();
    expect(await db.swarmWorkerCredential.count({ where: { workerUuid: worker.uuid, revokedAt: null } })).toBe(0);
    const attempt = await db.swarmAttempt.findFirstOrThrow({ where: { workerUuid: worker.uuid } });
    expect(attempt).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
    expect(interrupted.map((a) => a.workerUuid)).toContain(worker.uuid);
    const [event] = await events(runUuid, "executor_revoked").then((rows) => rows.filter((e) => e.workerUuid === worker.uuid));
    expect(event.payload).toMatchObject({ source, executorAgentUuid: worker.executorAgentUuid, revokedBranch: false });
  }

  it("project_access: removing the owner from a private project revokes every worker of their agents and completes the run", async () => {
    const run = await startRun();
    await members.removeMember(projectAdmin(), projectUuid, ownerUuid);
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "aggregating" });
    expect(await events(run.uuid, "completed")).toHaveLength(1);
    // The worker is never reassigned and no new attempt is made.
    expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(2);
  });

  it("project_access: a removal that leaves viewer access (public project) or a role change is not a revocation", async () => {
    const run = await startRun();
    await members.updateMemberRole(projectAdmin(), projectUuid, ownerUuid, "viewer");
    await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "public" } });
    await members.removeMember(projectAdmin(), projectUuid, ownerUuid);
    expect((await workers(run.uuid)).map((w) => w.status)).toEqual(["dispatched", "dispatched"]);
    await okAuth(1);
    await okAuth(2);
    expect(await events(run.uuid, "executor_revoked")).toHaveLength(0);
  });

  it("agent_deleted: deleting the executor fails only its worker; workers on other executors keep running", async () => {
    const run = await startRun();
    await agents.deleteAgent(companyUuid, agentB, ownerUuid);
    await expectRevoked(run.uuid, 2, "agent_deleted");
    expect((await workers(run.uuid))[0].status).toBe("dispatched");
    await okAuth(1);
    expect(interrupted.map((a) => a.workerUuid)).toEqual([(await workers(run.uuid))[1].uuid]);
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "running" });
  });

  it("api_key_revoked: revoking any API key of the executor stops its worker", async () => {
    const run = await startRun();
    const { uuid } = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "k" });
    await agents.revokeApiKey(uuid);
    await expectRevoked(run.uuid, 2, "api_key_revoked");
    await okAuth(1);
  });

  it("owner_ineligible: an owner-wide revocation stops every agent's workers; accepted deliveries are kept", async () => {
    const run = await startRun();
    const delivered = await svc.deliver(await okAuth(1), { outcome: "succeeded", summary: "kept", dedupeKey: "d" });
    const out = await db.$transaction((tx) => revocation.revokeForExecutor(tx, { companyUuid, ownerUuid, source: "owner_ineligible" }));
    expect(interrupted).toEqual([]); // nothing is interrupted before commit
    await out.afterCommit();
    expect(out.workerUuids).toEqual([(await workers(run.uuid))[1].uuid]);
    await expectRevoked(run.uuid, 2, "owner_ineligible");
    expect(await db.swarmDelivery.findUniqueOrThrow({ where: { uuid: delivered.delivery.uuid } })).toMatchObject({ accepted: true });
    expect((await workers(run.uuid))[0].status).toBe("succeeded");
    // Idempotent: nothing left to revoke.
    const again = await db.$transaction((tx) => revocation.revokeForExecutor(tx, { companyUuid, ownerUuid, source: "owner_ineligible" }));
    expect(again.workerUuids).toEqual([]);
  });

  it("removal from a Chorus Team is not a revocation source", async () => {
    const teams = await import("../agent-team.service");
    const team = await teams.createAgentTeam(owner(), { name: "T", members: [{ role: "development", agentUuid: agentB }] });
    const run = await startRun();
    await teams.updateAgentTeam(owner(), team.uuid, { members: [] });
    await teams.deleteAgentTeam(owner(), team.uuid);
    await okAuth(2);
    expect((await workers(run.uuid))[1].status).toBe("dispatched");
    expect(await events(run.uuid, "executor_revoked")).toHaveLength(0);
  });

  it("a revocation with an empty or unmatched scope is a no-op", async () => {
    await startRun();
    for (const scope of [
      { companyUuid, source: "agent_deleted" as const },
      { companyUuid, agentUuid: "nobody", source: "agent_deleted" as const },
      { companyUuid, ownerUuid, projectUuid: [], source: "project_access" as const },
      { companyUuid, agentUuid: agentB, projectUuid, source: "project_access" as const },
    ]) {
      const out = await db.$transaction((tx) => revocation.revokeForExecutor(tx, scope));
      expect(out.workerUuids).toEqual([]);
      await out.afterCommit();
    }
    await okAuth(1);
    await okAuth(2);
  });

  // ===== Retained branch merge guard =====

  it("a started revoked writable worker is retained pending verification; finalize merges it only with the owner authorisation of the daemon-verified SHA", async () => {
    const run = await svc.startPlan(owner(), {
      targetType: "task", targetUuid: taskUuid, idempotencyKey: key(),
      plan: {
        goal: "Edit", mode: "writable", baseSha: "abcdef1", maxWorkers: 2, workerTimeoutSec: 600, dispatchWaitSec: 300,
        workers: [
          { goal: "one", expectedOutput: "commit", writeScope: ["src/a/**"] },
          { goal: "two", expectedOutput: "commit", writeScope: ["src/b/**"] },
        ],
      },
    });
    const [w1, w2] = await workers(run.uuid);
    // w1 committed (its attempt started on a HEAD beyond the base); w2 has a worktree on the base, no commit.
    for (const [worker, n] of [[w1, 1], [w2, 2]] as const) {
      await db.swarmWorker.update({ where: { uuid: worker.uuid }, data: { branch: `chorus/swarm/x/w${n}`, worktreePath: `/wt/${n}`, worktreeState: "active" } });
    }
    await db.swarmAttempt.updateMany({ where: { workerUuid: w1.uuid }, data: { startHead: "f".repeat(40) } });
    await db.swarmAttempt.updateMany({ where: { workerUuid: w2.uuid }, data: { startHead: "abcdef1".padEnd(40, "0") } });
    // A second key of A stays live for the finalize call below.
    const live = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "live" });
    const revokedKey = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "k" });
    await agents.revokeApiKey(revokedKey.uuid);
    const after = await workers(run.uuid);
    // Both started (worktree + start HEAD) with no delivery: conservatively retained pending verification.
    expect(after[0]).toMatchObject({ status: "failed", failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" });
    expect(after[1]).toMatchObject({ status: "failed", failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" });
    const revokedEvent = (await events(run.uuid, "executor_revoked")).find((e) => e.workerUuid === w1.uuid)!;
    expect(revokedEvent.payload).toMatchObject({
      source: "api_key_revoked", revokedBranch: true, branch: "chorus/swarm/x/w1", path: "/wt/1", pendingVerification: true,
    });
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "aggregating" });

    const sha = "1".repeat(40);
    const finalize = async (args: Record<string, unknown>) => {
      const response = await callTool(live.key, "chorus_swarm_finalize", { runUuid: run.uuid, status: "partially_failed", summary: [], ...args });
      expect(response.status).toBe(200);
      const text = await response.text();
      const data = text.trim().startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
      const result = JSON.parse(data).result as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: !!result.isError, body: JSON.parse(result.content[0].text) };
    };
    const stillRetained = async () => {
      expect((await workers(run.uuid))[0]).toMatchObject({ worktreeState: "retained" });
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "aggregating" });
    };
    // Through the real MCP tool: refused without the flag.
    expect(await finalize({ merged: [{ workerUuid: w1.uuid, sha }] })).toMatchObject({
      isError: true, body: { error: "revoked_merge_unconfirmed", status: 409 },
    });
    await stillRetained();
    // The flag alone: no daemon-verified SHA yet (committed, never delivered) → refused.
    expect(await finalize({ confirmRevokedMerge: true, merged: [{ workerUuid: w1.uuid, sha }] })).toMatchObject({
      isError: true, body: { error: "revoked_branch_unverified", status: 409 },
    });
    await expect(merges.confirmRevokedMerge(owner(), run.uuid, w1.uuid)).rejects.toMatchObject({ swarmCode: "revoked_branch_unverified" });
    await stillRetained();

    // The executor's daemon reports the final HEAD through the real daemon route (its own live key).
    const report = async (workerUuid: string, body: Record<string, unknown>) => {
      const response = await retainedHeadPost(
        rest(`/api/daemon/swarm-workers/${workerUuid}/retained-head`, live.key, body),
        { params: Promise.resolve({ uuid: workerUuid }) },
      );
      return { status: response.status, body: await response.json() };
    };
    expect(await report(w1.uuid, { headSha: sha, descendsFromBase: true, hasCommits: true })).toMatchObject({
      status: 200, body: { data: { recorded: true, sha } },
    });
    // w2's HEAD is the base: nothing to merge.
    expect(await report(w2.uuid, { headSha: "abcdef1".padEnd(40, "0"), descendsFromBase: true, hasCommits: false })).toMatchObject({
      status: 200, body: { data: { recorded: true } },
    });
    expect(await events(run.uuid, "revoked_branch_head")).toHaveLength(2);

    // A verified SHA but no owner authorisation event → refused (the flag is not sufficient).
    expect(await finalize({ confirmRevokedMerge: true, merged: [{ workerUuid: w1.uuid, sha }] })).toMatchObject({
      isError: true, body: { error: "revoked_merge_unauthorized", status: 409 },
    });
    await stillRetained();
    // Only the main agent's owner may authorise; GET canConfirm agrees with POST.
    await expect(merges.confirmRevokedMerge(projectAdmin(), run.uuid, w1.uuid)).rejects.toMatchObject({ swarmCode: "forbidden" });
    expect((await merges.getRevokedMergeAccess(projectAdmin(), run.uuid)).canConfirm).toBe(false);
    const access = await merges.getRevokedMergeAccess(owner(), run.uuid);
    expect(access).toMatchObject({ canConfirm: true, confirmedWorkerUuids: [] });
    expect(access.branches.find((b) => b.workerUuid === w1.uuid)).toMatchObject({ verifiedSha: sha, source: "daemon_head", authorized: false });
    await expect(merges.confirmRevokedMerge(owner(), run.uuid, w2.uuid)).rejects.toMatchObject({ swarmCode: "revoked_branch_unverified" });
    expect(await merges.confirmRevokedMerge(owner(), run.uuid, w1.uuid, sha)).toMatchObject({ confirmed: true, sha, created: true });
    expect((await merges.getRevokedMergeAccess(owner(), run.uuid)).confirmedWorkerUuids).toEqual([w1.uuid]);

    // Authorised, but the main agent names a different SHA → refused.
    expect(await finalize({ confirmRevokedMerge: true, merged: [{ workerUuid: w1.uuid, sha: "2".repeat(40) }] })).toMatchObject({
      isError: true, body: { error: "revoked_merge_unauthorized", status: 409 },
    });
    await stillRetained();
    // Event + SHA → accepted.
    const done = await finalize({ confirmRevokedMerge: true, merged: [{ workerUuid: w1.uuid, sha }] });
    expect(done.isError).toBe(false);
    expect(done.body).toMatchObject({ status: "partially_failed" });
    expect((await workers(run.uuid))[0]).toMatchObject({ worktreeState: "merged", revokedBranch: true });
    expect((await workers(run.uuid))[1]).toMatchObject({ worktreeState: "retained", revokedBranch: true });
    expect((await events(run.uuid, "finalized"))[0].payload).toMatchObject({
      merged: [{ workerUuid: w1.uuid, sha }], revokedMergeConfirmed: [w1.uuid],
    });
  });

  it("a newer retained HEAD voids the earlier authorisation; a writable worker that never started is not retained", async () => {
    const run = await svc.startPlan(owner(), {
      targetType: "task", targetUuid: taskUuid, idempotencyKey: key(),
      plan: {
        goal: "Edit", mode: "writable", baseSha: "abcdef1", maxWorkers: 2, workerTimeoutSec: 600, dispatchWaitSec: 300,
        workers: [
          { goal: "one", expectedOutput: "commit", writeScope: ["src/a/**"] },
          { goal: "two", expectedOutput: "commit", writeScope: ["src/b/**"] },
        ],
      },
    });
    const [w1] = await workers(run.uuid);
    // w1 was acked (started) but has no worktree path recorded; w2's attempt never reached a daemon.
    await db.swarmAttempt.updateMany({ where: { workerUuid: w1.uuid }, data: { ackAt: new Date() } });
    const live = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "live" });
    const revokedKey = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "k" });
    await agents.revokeApiKey(revokedKey.uuid);
    const after = await workers(run.uuid);
    expect(after[0]).toMatchObject({ failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" });
    expect(after[1]).toMatchObject({ failureReason: "executor_revoked", revokedBranch: false });
    const first = "3".repeat(40);
    const second = "4".repeat(40);
    await merges.reportRetainedHead(mainAgent(), w1.uuid, { headSha: first, descendsFromBase: true, hasCommits: true });
    await merges.confirmRevokedMerge(owner(), run.uuid, w1.uuid, first);
    await merges.reportRetainedHead(mainAgent(), w1.uuid, { headSha: second, descendsFromBase: true, hasCommits: true });
    const access = await merges.getRevokedMergeAccess(owner(), run.uuid);
    expect(access.confirmedWorkerUuids).toEqual([]);
    expect(access.branches[0]).toMatchObject({ verifiedSha: second, authorized: false });
    const finalize = await callTool(live.key, "chorus_swarm_finalize", {
      runUuid: run.uuid, status: "partially_failed", summary: [], confirmRevokedMerge: true, merged: [{ workerUuid: w1.uuid, sha: first }],
    });
    expect(await finalize.text()).toContain("revoked_merge_unauthorized");
    expect((await workers(run.uuid))[0]).toMatchObject({ worktreeState: "retained" });
  });

  it("a delivered commit (even a late, unaccepted one) also marks the revoked branch", async () => {
    const run = await svc.startPlan(owner(), {
      targetType: "task", targetUuid: taskUuid, idempotencyKey: key(),
      plan: {
        goal: "Edit", mode: "writable", baseSha: "abcdef1", maxWorkers: 1, workerTimeoutSec: 600, dispatchWaitSec: 300,
        workers: [{ goal: "one", expectedOutput: "commit", writeScope: ["src/a/**"] }],
      },
    });
    const [w1] = await workers(run.uuid);
    await db.swarmWorker.update({ where: { uuid: w1.uuid }, data: { worktreePath: "/wt/1", worktreeState: "active" } });
    await db.swarmDelivery.create({ data: {
      companyUuid, runUuid: run.uuid, workerUuid: w1.uuid, attempt: 1, dedupeKey: `late-${key()}`, accepted: false,
      outcome: "succeeded", summary: "late", commitSha: "abcdef99",
    } });
    await agents.deleteAgent(companyUuid, agentA, ownerUuid);
    expect((await workers(run.uuid))[0]).toMatchObject({ failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" });
  });

  it("project_access via a project group: removing the owner's group role revokes on the child project (real DB)", async () => {
    const group = await db.projectGroup.create({ data: { companyUuid, name: "G", visibility: "private" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: group.uuid, userUuid: adminUuid, role: "admin" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: group.uuid, userUuid: ownerUuid, role: "editor" } });
    await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: group.uuid } });
    // The owner's only access to the project is now the group role.
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    const run = await startRun();
    await okAuth(2);
    const groupMembers = await import("../project-group-member.service");
    await groupMembers.removeGroupMember(projectAdmin(), group.uuid, ownerUuid);
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  // ===== Authorization of the agent / API key sources =====

  it("a same-company non-owner cannot revoke the executor's key or delete it (403, no swarm revocation); a workspace admin can, and the owner can", async () => {
    const run = await startRun();
    const { uuid } = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "k" });
    // adminUuid (project admin, not the agent's owner, not a workspace admin).
    await expect(agents.revokeApiKey(uuid, { companyUuid, userUuid: adminUuid })).rejects.toMatchObject({ status: 403 });
    await expect(agents.deleteAgent(companyUuid, agentB, adminUuid, { userUuid: adminUuid })).rejects.toMatchObject({ status: 403 });
    expect(await db.apiKey.findUniqueOrThrow({ where: { uuid } })).toMatchObject({ revokedAt: null });
    expect(await db.agent.count({ where: { uuid: agentB } })).toBe(1);
    expect((await workers(run.uuid)).map((w) => w.status)).toEqual(["dispatched", "dispatched"]);
    expect(await events(run.uuid, "executor_revoked")).toHaveLength(0);
    expect(interrupted).toEqual([]);
    await okAuth(2);
    // Another company's manager does not even see the key.
    const foreign = (await db.company.create({ data: { name: "other" } })).uuid;
    expect(await agents.revokeApiKey(uuid, { companyUuid: foreign, userUuid: ownerUuid })).toBeNull();

    // The explicit admin path: an active local workspace admin of the company.
    await db.user.update({ where: { uuid: adminUuid }, data: {
      authType: "local", workspaceAdmin: true, status: "active", passwordHash: "x", username: `max-${key()}`,
    } });
    await agents.revokeApiKey(uuid, { companyUuid, userUuid: adminUuid });
    await expectRevoked(run.uuid, 2, "api_key_revoked");
    // The owner deletes their own agent.
    expect(await agents.deleteAgent(companyUuid, agentA, ownerUuid, { userUuid: ownerUuid })).toMatchObject({ uuid: agentA });
  });

  // ===== Every effective-access change =====

  it("project_access: public → private revokes the workers of an owner whose only access was the public floor", async () => {
    await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "public" } });
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    const run = await startRun();
    await okAuth(2);
    const previews = await import("../project-access-preview.service");
    const preview = await previews.getProjectVisibilityPreview(projectAdmin(), projectUuid, "private");
    await members.setVisibility(projectAdmin(), projectUuid, "private", preview.confirmationToken);
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  it("project_access: the first explicit Admin ending the owner's implicit project Admin revokes their workers", async () => {
    // No explicit Admin, no group: the first company user (the owner) is the implicit Admin.
    await db.projectMember.deleteMany({ where: { projectUuid } });
    const run = await startRun();
    await okAuth(2);
    await members.addMember(owner(), projectUuid, adminUuid, "admin");
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  it("project_access: moving the project out of the owner's group into another private group revokes", async () => {
    const groups = await import("../project-group.service");
    const source = await db.projectGroup.create({ data: { companyUuid, name: "S", visibility: "private" } });
    const target = await db.projectGroup.create({ data: { companyUuid, name: "T", visibility: "private" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: source.uuid, userUuid: adminUuid, role: "admin" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: source.uuid, userUuid: ownerUuid, role: "editor" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: target.uuid, userUuid: adminUuid, role: "admin" } });
    await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: source.uuid } });
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    const run = await startRun();
    await okAuth(2);
    const preview = await groups.getProjectGroupMovePreview(projectAdmin(), projectUuid, target.uuid);
    await groups.moveProjectToGroup(companyUuid, projectUuid, target.uuid, projectAdmin(), preview.confirmationToken);
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  it("project_access: a group turning private revokes owners who only had the public floor on its projects", async () => {
    const groups = await import("../project-group.service");
    const group = await db.projectGroup.create({ data: { companyUuid, name: "G", visibility: "public" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: group.uuid, userUuid: adminUuid, role: "admin" } });
    await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: group.uuid, visibility: "public" } });
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    const run = await startRun();
    await okAuth(2);
    const preview = await groups.getGroupVisibilityPreview(projectAdmin(), group.uuid, "private");
    await groups.updateProjectGroup({
      companyUuid, groupUuid: group.uuid, visibility: "private", confirmationToken: preview.confirmationToken,
    }, projectAdmin());
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  it("project_access: the first explicit group Admin ending the owner's implicit group Admin revokes on the child project", async () => {
    const groupMembers = await import("../project-group-member.service");
    const group = await db.projectGroup.create({ data: { companyUuid, name: "G", visibility: "private" } });
    await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: group.uuid } });
    // No group Admin: the first company user (the owner) is the implicit group Admin.
    await db.projectMember.deleteMany({ where: { projectUuid } });
    const run = await startRun();
    await okAuth(2);
    await groupMembers.addGroupMember(owner(), group.uuid, adminUuid, "admin");
    await expectRevoked(run.uuid, 1, "project_access");
    await expectRevoked(run.uuid, 2, "project_access");
  });

  it("project_access: deleting a group but keeping its project re-checks owners; materialized grants keep access", async () => {
    const groups = await import("../project-group.service");
    const group = await db.projectGroup.create({ data: { companyUuid, name: "G", visibility: "private" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: group.uuid, userUuid: adminUuid, role: "admin" } });
    await db.projectGroupMember.create({ data: { companyUuid, groupUuid: group.uuid, userUuid: ownerUuid, role: "editor" } });
    await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: group.uuid } });
    await db.projectMember.deleteMany({ where: { projectUuid, userUuid: ownerUuid } });
    const run = await startRun();
    await groups.deleteProjectGroup(companyUuid, group.uuid, false, projectAdmin());
    // The owner's group role was materialized on the kept project: nothing is revoked.
    expect((await workers(run.uuid)).map((w) => w.status)).toEqual(["dispatched", "dispatched"]);
    await okAuth(2);
    // A later ACL change on the kept project is still covered.
    await members.removeMember(projectAdmin(), projectUuid, ownerUuid);
    await expectRevoked(run.uuid, 2, "project_access");
  });

  // ===== Assignee change =====

  it("a running run continues after the target's assignee changes and its completion wakes the recorded main agent", async () => {
    const run = await startRun();
    await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: agentB } });
    await db.idea.update({ where: { uuid: ideaUuid }, data: { assigneeUuid: agentB } });
    await svc.deliver(await okAuth(1), { outcome: "succeeded", summary: "one", dedupeKey: "1" });
    await svc.deliver(await okAuth(2), { outcome: "succeeded", summary: "two", dedupeKey: "2" });
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "aggregating", mainAgentUuid: agentA });
    const wake = await db.notification.findFirst({ where: { uuid: svc.deterministicUuid(`${svc.completionDedupeKey(run.uuid)}:wake`) } });
    expect(wake).toMatchObject({ recipientType: "agent", recipientUuid: agentA, action: "swarm_run_completed" });
    // Only the recorded main agent may finalize.
    await expect(svc.finalizeRun({ ...mainAgent(), actorUuid: agentB } as Auth, run.uuid, { status: "completed", summary: [] }))
      .rejects.toMatchObject({ swarmCode: "not_main_agent" });
  });
});
