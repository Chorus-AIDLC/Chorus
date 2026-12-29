// add-swarm-run-single-agent §3.3 — swarm worker credentials on a real (PGlite) database:
// issue / validate / revoke, the stale-token audit, the `chw_` auth branch, target-bound
// reads, and the deny-by-default guard end to end through real REST and MCP routes.
import { createHash } from "node:crypto";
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
type Auth = import("@/types/auth").AuthContext;
type WorkerAuth = import("@/lib/swarm-worker-guard").SwarmWorkerAuthContext;

const PLAN = {
  goal: "Investigate the flaky suite",
  mode: "readonly",
  maxWorkers: 2,
  workerTimeoutSec: 600,
  dispatchWaitSec: 300,
  workers: [
    { goal: "shard one", expectedOutput: "findings" },
    { goal: "shard two", expectedOutput: "findings" },
  ],
};

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("swarm-credential.service on a real database", () => {
  let database: PGlite;
  let socket: PGLiteSocketServer;
  let directory: string;
  let pool: pg.Pool;
  let db: typeof import("@/lib/prisma").prisma;
  let svc: Svc;
  let cred: Cred;
  let getAuthContext: typeof import("@/lib/auth").getAuthContext;
  let assertInSwarmScope: typeof import("../swarm-scope.service").assertInSwarmScope;
  let mcpPost: typeof import("@/app/api/mcp/route").POST;

  let companyUuid: string;
  let userUuid: string;
  let agentUuid: string;
  let projectUuid: string;
  let ideaUuid: string;
  let proposalUuid: string;
  let taskUuid: string;
  let documentUuid: string;
  let otherIdeaUuid: string;
  let otherProposalUuid: string;
  let otherTaskUuid: string;
  let otherDocumentUuid: string;
  let connectionUuid: string;
  let user: Auth;
  /** Raw tokens handed out by the test dispatcher, keyed `<workerIndex>:<attempt>`. */
  let tokens: Map<string, string>;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("REDIS_HOST", "");
    database = new PGlite();
    for (const migration of (await readdir("prisma/migrations")).filter((name) => /^\d/.test(name)).sort()) {
      await database.exec(await readFile(join("prisma/migrations", migration, "migration.sql"), "utf8"));
    }
    directory = await mkdtemp(join(tmpdir(), "chorus-swarm-cred-test-"));
    socket = new PGLiteSocketServer({ db: database, path: join(directory, ".s.PGSQL.5432") });
    await socket.start();
    pool = new pg.Pool({ host: directory, port: 5432, database: "postgres", user: "postgres", max: 1 });
    db = new PrismaClient({ adapter: new PrismaPg(pool) }) as unknown as typeof db;
    state.db = db;
    svc = await import("../swarm-run.service");
    cred = await import("../swarm-credential.service");
    ({ getAuthContext } = await import("@/lib/auth"));
    ({ assertInSwarmScope } = await import("../swarm-scope.service"));
    ({ POST: mcpPost } = await import("@/app/api/mcp/route"));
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

  /** Task 3 stand-in: begin an attempt and issue its credential in ONE transaction. */
  async function dispatch(company: string, runUuid: string) {
    await db.$transaction(async (tx) => {
      const run = await svc.lockRun(tx, company, runUuid);
      const workers = await tx.swarmWorker.findMany({ where: { runUuid, status: { in: ["pending", "retrying"] } }, orderBy: { index: "asc" } });
      for (const worker of workers) {
        const attempt = await svc.beginAttempt(tx, run, worker, { connectionUuid });
        await cred.revokeForAttempt(tx, { companyUuid: company, workerUuid: worker.uuid, attempt: attempt.attempt - 1 });
        const { raw } = await cred.issue(tx, { run, worker, attempt: attempt.attempt, agentUuid: run.mainAgentUuid });
        tokens.set(`${worker.index}:${attempt.attempt}`, raw);
      }
    });
  }

  /** Retry worker `index`: running/dispatched → retrying → next attempt (old token revoked). */
  async function retry(runUuid: string, index: number) {
    await db.$transaction(async (tx) => {
      const run = await svc.lockRun(tx, companyUuid, runUuid);
      const worker = await tx.swarmWorker.findFirstOrThrow({ where: { runUuid, index } });
      await svc.transitionWorker(tx, run, worker, "retrying", { actor: svc.SYSTEM_ACTOR });
    });
    await dispatch(companyUuid, runUuid);
  }

  beforeEach(async () => {
    svc.resetSwarmRunHooks();
    svc.setSwarmRunHooks({ dispatchPending: dispatch });
    tokens = new Map();
    companyUuid = (await db.company.create({ data: { name: "swarm co" } })).uuid;
    userUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Ada", email: "ada@x.test" } })).uuid;
    agentUuid = (await db.agent.create({ data: {
      companyUuid, name: "Clay", ownerUuid: userUuid, roles: ["admin_agent"], permissions: [],
    } })).uuid;
    projectUuid = (await db.project.create({ data: { companyUuid, name: "P", visibility: "public" } })).uuid;
    ideaUuid = (await db.idea.create({ data: {
      companyUuid, projectUuid, title: "Idea", createdByUuid: userUuid, assigneeType: "agent", assigneeUuid: agentUuid,
    } })).uuid;
    proposalUuid = (await db.proposal.create({ data: {
      companyUuid, projectUuid, title: "Prop", inputType: "idea", inputUuids: [ideaUuid], createdByUuid: agentUuid, status: "pending",
    } })).uuid;
    taskUuid = (await db.task.create({ data: {
      companyUuid, projectUuid, title: "Task", proposalUuid, createdByUuid: agentUuid,
      status: "to_verify", assigneeType: "agent", assigneeUuid: agentUuid,
    } })).uuid;
    documentUuid = (await db.document.create({ data: {
      companyUuid, projectUuid, type: "prd", title: "PRD", content: "x", proposalUuid, createdByUuid: agentUuid,
    } })).uuid;
    otherIdeaUuid = (await db.idea.create({ data: { companyUuid, projectUuid, title: "Other idea", createdByUuid: userUuid } })).uuid;
    otherProposalUuid = (await db.proposal.create({ data: {
      companyUuid, projectUuid, title: "Other prop", inputType: "idea", inputUuids: [otherIdeaUuid], createdByUuid: agentUuid,
    } })).uuid;
    otherTaskUuid = (await db.task.create({ data: {
      companyUuid, projectUuid, title: "Other task", proposalUuid: otherProposalUuid, createdByUuid: agentUuid,
    } })).uuid;
    otherDocumentUuid = (await db.document.create({ data: {
      companyUuid, projectUuid, type: "prd", title: "Other PRD", proposalUuid: otherProposalUuid, createdByUuid: agentUuid,
    } })).uuid;
    connectionUuid = (await db.daemonConnection.create({ data: {
      companyUuid, agentUuid, clientType: "claude_code", status: "online", host: "box", cwd: "/repo",
      lastSeenAt: new Date(), capabilities: ["swarmWorker"],
    } })).uuid;
    user = { type: "user", companyUuid, actorUuid: userUuid, name: "Ada" } as Auth;
  });

  const key = () => `key-${Math.random().toString(36).slice(2)}`;
  const startRun = () => svc.startPlan({ ...user }, { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: key() });
  const token = (index: number, attempt = 1) => tokens.get(`${index}:${attempt}`)!;
  const okAuth = async (raw: string): Promise<WorkerAuth> => {
    const result = await cred.validateWorkerToken(raw);
    if (!result || !("ok" in result)) throw new Error(`expected a valid token, got ${JSON.stringify(result)}`);
    return result.ok;
  };
  const staleEvents = (runUuid: string) =>
    db.swarmRunEvent.findMany({ where: { runUuid, type: "delivery_rejected_stale" }, orderBy: { seq: "asc" } });
  const rest = (path: string, raw: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    new NextRequest(new URL(path, "http://localhost:3000"), {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${raw}`, "content-type": "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  const mcp = (raw: string, message: unknown) =>
    mcpPost(new NextRequest(new URL("/api/mcp", "http://localhost:3000"), {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${raw}` },
      body: JSON.stringify(message),
    }));
  const callTool = (raw: string, name: string, args: Record<string, unknown> = {}) =>
    mcp(raw, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  async function rpcResult(response: Response): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
    const text = await response.text();
    const data = text.trim().startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(data);
  }

  // ===== Issue / expiry =====

  it("issues a per-attempt chw_ token whose raw value is never stored", async () => {
    const before = Date.now();
    const run = await startRun();
    const raw = token(1);
    expect(raw).toMatch(/^chw_[A-Za-z0-9_-]{43}$/);
    const row = await db.swarmWorkerCredential.findFirstOrThrow({ where: { runUuid: run.uuid, workerUuid: run.workers[0].uuid } });
    expect(row).toMatchObject({ companyUuid, projectUuid, runUuid: run.uuid, attempt: 1, agentUuid, revokedAt: null });
    expect(row.tokenHash).toBe(createHash("sha256").update(raw).digest("hex"));
    expect(row.tokenPrefix).toBe(raw.slice(0, 8));
    expect(JSON.stringify(row)).not.toContain(raw);
    // Provisional expiry: queue allowance + timeout + grace (the deadline is unknown before ack).
    const provisional = (PLAN.dispatchWaitSec + PLAN.workerTimeoutSec) * 1000 + cred.WORKER_TOKEN_GRACE_MS;
    expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(before + provisional);
    expect(row.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + provisional);
    expect(tokens.size).toBe(2);
    expect(token(1)).not.toBe(token(2));

    // Known deadline (issue after ack) and re-alignment at ack: expiry = deadline + grace.
    const deadlineAt = new Date(Date.now() + 120_000);
    const issued = await db.$transaction((tx) => cred.issue(tx, {
      run: { ...run, companyUuid, projectUuid }, worker: run.workers[1], attempt: 9, agentUuid, deadlineAt,
    }));
    expect(issued.row.expiresAt.getTime()).toBe(deadlineAt.getTime() + cred.WORKER_TOKEN_GRACE_MS);
    const aligned = await db.$transaction((tx) => cred.alignExpiryToDeadline(tx, {
      companyUuid, workerUuid: run.workers[0].uuid, attempt: 1, deadlineAt,
    }));
    expect(aligned).toBe(1);
    expect((await db.swarmWorkerCredential.findUniqueOrThrow({ where: { uuid: row.uuid } })).expiresAt.getTime())
      .toBe(deadlineAt.getTime() + cred.WORKER_TOKEN_GRACE_MS);
  });

  // ===== Validation =====

  it("validates a live token into a read-only agent context bound to the attempt", async () => {
    const run = await startRun();
    const auth = await okAuth(token(2));
    const row = await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: run.workers[1].uuid } });
    expect(auth).toMatchObject({
      type: "agent", companyUuid, actorUuid: agentUuid, agentName: "Clay", roles: [], ownerUuid: userUuid,
      swarmWorker: {
        runUuid: run.uuid, workerUuid: run.workers[1].uuid, attempt: 1, workerIndex: 2,
        credentialUuid: row.uuid, rootIdeaUuid: ideaUuid, projectUuid,
      },
    });
    // admin_agent holds every write / admin bit; the worker keeps only the reads.
    expect([...auth.permissions].sort()).toEqual(["document:read", "idea:read", "project:read", "proposal:read", "task:read"]);
    await db.agent.update({ where: { uuid: agentUuid }, data: { roles: [], permissions: ["task:read", "task:admin", "idea:write"] } });
    expect((await okAuth(token(2))).permissions).toEqual(["task:read"]);
    expect(cred.swarmWorkerAudit(auth)).toEqual({
      actorType: "agent", actorUuid: agentUuid, sessionName: "Clay · worker 2", actorLabel: "Clay · worker 2",
      runUuid: run.uuid, workerUuid: run.workers[1].uuid, attempt: 1,
      initiatorAgentUuid: agentUuid, executorAgentUuid: agentUuid,
    });
    expect(cred.swarmWorkerLabel(null, undefined)).toBe("agent · worker ?");
    // add-swarm-cross-agent-delegation §7: a delegated worker names its delegator.
    expect(cred.swarmWorkerLabel("Bolt", 3, "Clay")).toBe("Bolt · worker 3 (delegated by Clay)");
    expect(cred.swarmWorkerAudit(auth, { initiatorAgentUuid: "main-agent", initiatorName: "Ada" })).toMatchObject({
      actorUuid: agentUuid, sessionName: "Clay · worker 2 (delegated by Ada)", actorLabel: "Clay · worker 2 (delegated by Ada)",
      initiatorAgentUuid: "main-agent", executorAgentUuid: agentUuid,
    });
    // The main agent's own worker is never "delegated" (no read either).
    const noRead = { agent: { findFirst: vi.fn() } };
    expect(await cred.resolveSwarmDelegator(noRead as never, { companyUuid: "c", mainAgentUuid: agentUuid }, agentUuid))
      .toEqual({ initiatorAgentUuid: agentUuid, initiatorName: null });
    expect(noRead.agent.findFirst).not.toHaveBeenCalled();
  });

  it("returns null for an unknown or malformed token", async () => {
    await startRun();
    expect(await cred.validateWorkerToken("chw_unknown")).toBeNull();
    expect(await cred.validateWorkerToken("cho_notaworker")).toBeNull();
    expect(await cred.validateWorkerToken(`chw_${"a".repeat(300)}`)).toBeNull();
  });

  it("a superseded attempt's token is stale (revoked at retry, or superseded if never revoked)", async () => {
    const run = await startRun();
    const first = token(1);
    await retry(run.uuid, 1);
    expect(await cred.validateWorkerToken(first)).toMatchObject({ reason: "revoked", stale: { attempt: 1 } });
    expect((await okAuth(token(1, 2))).swarmWorker.attempt).toBe(2);
    // A credential for an earlier attempt that somehow escaped revocation is still refused.
    const raw = `chw_${"s".repeat(43)}`;
    await db.swarmWorkerCredential.create({ data: {
      companyUuid, projectUuid, runUuid: run.uuid, workerUuid: run.workers[0].uuid, attempt: 1, agentUuid,
      tokenHash: cred.hashWorkerToken(raw), tokenPrefix: "chw_ssss", expiresAt: new Date(Date.now() + 60_000),
    } });
    expect(await cred.validateWorkerToken(raw)).toMatchObject({ reason: "superseded" });
  });

  it("an expired token is stale", async () => {
    await startRun();
    const row = await db.swarmWorkerCredential.findFirstOrThrow({ where: { tokenHash: cred.hashWorkerToken(token(1)) } });
    expect(await cred.validateWorkerToken(token(1), new Date(row.expiresAt.getTime() + 1))).toMatchObject({ reason: "expired" });
  });

  it("cancelling the run revokes every token through the default hook (a DB read: next request is 401)", async () => {
    const run = await startRun();
    await okAuth(token(1));
    await svc.cancelRun({ ...user }, run.uuid);
    for (const index of [1, 2]) {
      expect(await cred.validateWorkerToken(token(index))).toMatchObject({ reason: "revoked" });
      expect(await getAuthContext(rest("/api/swarm-worker/context", token(index)))).toBeNull();
    }
    expect(await db.swarmWorkerCredential.count({ where: { runUuid: run.uuid, revokedAt: null } })).toBe(0);
  });

  it("cancelling one worker revokes only that worker's token", async () => {
    const run = await startRun();
    await svc.cancelWorker({ ...user }, run.workers[0].uuid);
    expect(await cred.validateWorkerToken(token(1))).toMatchObject({ reason: "revoked" });
    await okAuth(token(2));
  });

  it("a terminal worker, an ended run, a missing worker or an ineligible agent makes the token stale", async () => {
    const run = await startRun();
    // Delivered → worker terminal. (Delivery does not revoke; validation still refuses.)
    await svc.deliver(await okAuth(token(1)), { outcome: "succeeded", summary: "done", dedupeKey: "d1" });
    expect(await cred.validateWorkerToken(token(1))).toMatchObject({ reason: "worker_terminal" });
    await db.swarmRun.update({ where: { uuid: run.uuid }, data: { status: "aggregating" } });
    expect(await cred.validateWorkerToken(token(2))).toMatchObject({ reason: "run_not_running" });
    await db.swarmRun.update({ where: { uuid: run.uuid }, data: { status: "running" } });
    await okAuth(token(2));
    await db.user.update({ where: { uuid: userUuid }, data: { status: "disabled" } });
    expect(await cred.validateWorkerToken(token(2))).toMatchObject({ reason: "agent_ineligible" });
    await db.user.update({ where: { uuid: userUuid }, data: { status: "active" } });
    await db.agent.delete({ where: { uuid: agentUuid } });
    expect(await cred.validateWorkerToken(token(2))).toMatchObject({ reason: "agent_ineligible" });
    const raw = `chw_${"m".repeat(43)}`;
    await db.swarmWorkerCredential.create({ data: {
      companyUuid, projectUuid, runUuid: run.uuid, workerUuid: "gone", attempt: 1, agentUuid,
      tokenHash: cred.hashWorkerToken(raw), tokenPrefix: "chw_mmmm", expiresAt: new Date(Date.now() + 60_000),
    } });
    expect(await cred.validateWorkerToken(raw)).toMatchObject({ reason: "worker_missing" });
  });

  // ===== Stale-token audit =====

  it("a stale token on a worker REST endpoint is 401 with exactly one metadata-only event; unknown writes nothing", async () => {
    const run = await startRun();
    const first = token(1);
    await retry(run.uuid, 1);
    const workerBefore = await db.swarmWorker.findFirstOrThrow({ where: { uuid: run.workers[0].uuid } });
    const body = { outcome: "succeeded", summary: "SECRET-BODY", dedupeKey: "x" };
    expect(await getAuthContext(rest("/api/swarm-worker/deliver", first, { method: "POST", body }))).toBeNull();
    const events = await staleEvents(run.uuid);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      workerUuid: run.workers[0].uuid, attempt: 1, actorType: "worker", actorUuid: agentUuid, actorLabel: "Clay · worker 1",
    });
    const credential = await db.swarmWorkerCredential.findFirstOrThrow({ where: { tokenHash: cred.hashWorkerToken(first) } });
    expect(events[0].payload).toEqual({
      endpoint: "/api/swarm-worker/deliver", bodyBytes: null, reason: "revoked", credentialUuid: credential.uuid,
    });
    expect(JSON.stringify(events[0])).not.toMatch(/SECRET-BODY|chw_/);
    expect(JSON.stringify(events[0])).not.toContain(credential.tokenHash);
    // Same credential + endpoint within the minute: still one event. Non-worker path: none.
    expect(await getAuthContext(rest("/api/swarm-worker/deliver", first, { method: "POST", body, headers: { "content-length": "57" } }))).toBeNull();
    expect(await getAuthContext(rest("/api/tasks", first))).toBeNull();
    expect(await staleEvents(run.uuid)).toHaveLength(1);
    expect(await getAuthContext(rest("/api/swarm-worker/progress", first, { method: "POST", body, headers: { "content-length": "57" } }))).toBeNull();
    expect((await staleEvents(run.uuid)).map((e) => e.payload)).toMatchObject([{ bodyBytes: null }, { endpoint: "/api/swarm-worker/progress", bodyBytes: 57 }]);
    // Unknown hash: 401 and nothing written.
    const seqBefore = (await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).nextEventSeq;
    expect(await getAuthContext(rest("/api/swarm-worker/deliver", "chw_doesnotexist", { method: "POST", body }))).toBeNull();
    expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).nextEventSeq).toBe(seqBefore);
    // Worker state unchanged by the rejection.
    expect(await db.swarmWorker.findFirstOrThrow({ where: { uuid: run.workers[0].uuid } })).toEqual(workerBefore);
    expect(await db.swarmDelivery.count({ where: { runUuid: run.uuid } })).toBe(0);
  });

  it("recordStaleRejection dedupes per credential + endpoint per minute, serialises concurrent writers and never throws", async () => {
    const run = await startRun();
    const row = await db.swarmWorkerCredential.findFirstOrThrow({ where: { tokenHash: cred.hashWorkerToken(token(2)) } });
    const now = new Date("2026-12-21T10:00:10Z");
    const results = await Promise.all([1, 2, 3].map(() => cred.recordStaleRejection(row, { endpoint: "/api/swarm-worker/deliver", bodyBytes: 12, now })));
    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    expect(await cred.recordStaleRejection(row, { endpoint: "mcp:chorus_swarm_deliver", bodyBytes: Number.NaN, now })).toEqual({ recorded: true });
    expect(await cred.recordStaleRejection(row, { endpoint: "/api/swarm-worker/deliver", now: new Date("2026-12-21T10:01:00Z") }))
      .toEqual({ recorded: true });
    const events = await staleEvents(run.uuid);
    expect(events.map((e) => (e.payload as { endpoint: string }).endpoint)).toEqual([
      "/api/swarm-worker/deliver", "mcp:chorus_swarm_deliver", "/api/swarm-worker/deliver",
    ]);
    expect(events.map((e) => (e.payload as { bodyBytes: unknown }).bodyBytes)).toEqual([12, null, null]);
    // gapless seq under the run lock
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => events[0].seq + i));
    // A run that no longer exists, and a concurrent duplicate surfacing as P2002: no throw.
    expect(await cred.recordStaleRejection({ ...row, runUuid: "gone" }, { endpoint: "/x" })).toEqual({ recorded: false });
    const spy = vi.spyOn(db, "$transaction").mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    expect(await cred.recordStaleRejection(row, { endpoint: "/api/swarm-worker/deliver", now })).toEqual({ recorded: false });
    spy.mockRestore();
  });

  // ===== REST guard (getAuthContext) =====

  it("a valid worker token reaches only /api/swarm-worker/*; every other route is 403 swarm_worker_forbidden", async () => {
    const run = await startRun();
    const raw = token(1);
    const ctx = await getAuthContext(rest("/api/swarm-worker/context", raw));
    expect(ctx).toMatchObject({ actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, attempt: 1 } });
    for (const path of [
      `/api/proposals/${proposalUuid}/approve`, `/api/proposals/${proposalUuid}/reject`, `/api/tasks/${taskUuid}`,
      `/api/tasks/${taskUuid}/claim`, `/api/ideas/${ideaUuid}/claim`, `/api/ideas/${ideaUuid}`,
      `/api/projects/${projectUuid}/ideas`, `/api/projects/${projectUuid}/tasks`, `/api/projects/${projectUuid}/documents`,
      `/api/projects/${projectUuid}/proposals`, "/api/comments", "/api/swarm-runs", `/api/swarm-runs/${run.uuid}/confirm`,
      `/api/swarm-runs/${run.uuid}/cancel`, "/api/swarm-workerx", "/api/swarm-worker/../tasks",
    ]) {
      await expect(getAuthContext(rest(path, raw, { method: "POST" }))).rejects.toMatchObject({
        code: "swarm_worker_forbidden", status: 403,
      });
    }
  });

  it("real REST routes answer 403 swarm_worker_forbidden and change nothing", async () => {
    await startRun();
    const raw = token(1);
    const routes: Array<[string, () => Promise<Response>]> = [
      ["approve proposal", async () => (await import("@/app/api/proposals/[uuid]/approve/route")).POST(
        rest(`/api/proposals/${proposalUuid}/approve`, raw, { method: "POST", body: {} }), { params: Promise.resolve({ uuid: proposalUuid }) })],
      ["verify / submit task", async () => (await import("@/app/api/tasks/[uuid]/route")).PATCH(
        rest(`/api/tasks/${taskUuid}`, raw, { method: "PATCH", body: { status: "done" } }), { params: Promise.resolve({ uuid: taskUuid }) })],
      ["claim task", async () => (await import("@/app/api/tasks/[uuid]/claim/route")).POST(
        rest(`/api/tasks/${taskUuid}/claim`, raw, { method: "POST", body: {} }), { params: Promise.resolve({ uuid: taskUuid }) })],
      ["claim idea (elaboration owner)", async () => (await import("@/app/api/ideas/[uuid]/claim/route")).POST(
        rest(`/api/ideas/${ideaUuid}/claim`, raw, { method: "POST", body: {} }), { params: Promise.resolve({ uuid: ideaUuid }) })],
      ["create idea", async () => (await import("@/app/api/projects/[uuid]/ideas/route")).POST(
        rest(`/api/projects/${projectUuid}/ideas`, raw, { method: "POST", body: { title: "new" } }), { params: Promise.resolve({ uuid: projectUuid }) })],
      ["comment", async () => (await import("@/app/api/comments/route")).POST(
        rest("/api/comments", raw, { method: "POST", body: { targetType: "task", targetUuid: taskUuid, content: "hi" } }), { params: Promise.resolve({}) })],
      ["agent teams", async () => (await import("@/app/api/agent-teams/route")).GET(rest("/api/agent-teams", raw))],
      ["session", async () => (await import("@/app/api/session/route")).GET(rest("/api/session", raw))],
      ["sse", async () => (await import("@/app/api/events/route")).GET(rest("/api/events", raw))],
      ["sse notifications", async () => (await import("@/app/api/events/notifications/route")).GET(rest("/api/events/notifications", raw))],
    ];
    for (const [label, call] of routes) {
      const response = await call();
      expect({ label, status: response.status }).toEqual({ label, status: 403 });
      expect(await response.json()).toMatchObject({ success: false, error: { code: "swarm_worker_forbidden" } });
    }
    expect(await db.proposal.findUniqueOrThrow({ where: { uuid: proposalUuid } })).toMatchObject({ status: "pending" });
    expect(await db.task.findUniqueOrThrow({ where: { uuid: taskUuid } })).toMatchObject({ status: "to_verify" });
    expect(await db.idea.count({ where: { companyUuid } })).toBe(2);
    expect(await db.comment.count({ where: { companyUuid } })).toBe(0);
  });

  // ===== Reads (add-swarm-cross-agent-delegation §6: project-wide, no subtree restriction) =====

  it("assertInSwarmScope no longer restricts a worker to the root Idea subtree", async () => {
    await startRun();
    const auth = await okAuth(token(1));
    for (const [type, uuid] of [
      ["idea", ideaUuid], ["proposal", proposalUuid], ["task", taskUuid], ["document", documentUuid],
      ["idea", otherIdeaUuid], ["proposal", otherProposalUuid], ["task", otherTaskUuid], ["document", otherDocumentUuid],
    ] as const) {
      await expect(assertInSwarmScope(auth, type, uuid)).resolves.toBeUndefined();
    }
    await assertInSwarmScope({ ...user }, "task", otherTaskUuid);
  });

  // ===== MCP end to end =====

  it("MCP: a worker sees only the allow-list, reads anything its executor can read, and gets 403 for everything else", async () => {
    await startRun();
    const raw = token(1);
    const list = await rpcResult(await mcp(raw, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    const names = (list.result!.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(names).toEqual([
      "chorus_get_document", "chorus_get_idea", "chorus_get_proposal", "chorus_get_task",
      "chorus_swarm_deliver", "chorus_swarm_heartbeat", "chorus_swarm_progress", "chorus_swarm_worker_context",
    ]);

    const read = await rpcResult(await callTool(raw, "chorus_get_task", { taskUuid }));
    expect(read.result!.isError).toBeFalsy();
    expect(JSON.parse((read.result!.content as Array<{ text: string }>)[0].text)).toMatchObject({ uuid: taskUuid });
    const doc = await rpcResult(await callTool(raw, "chorus_get_document", { documentUuid }));
    expect(doc.result!.isError).toBeFalsy();
    // Entities outside the run's root Idea are readable too (the executor can read them).
    for (const [name, args, uuid] of [
      ["chorus_get_task", { taskUuid: otherTaskUuid }, otherTaskUuid],
      ["chorus_get_idea", { ideaUuid: otherIdeaUuid }, otherIdeaUuid],
      ["chorus_get_proposal", { proposalUuid: otherProposalUuid }, otherProposalUuid],
      ["chorus_get_document", { documentUuid: otherDocumentUuid }, otherDocumentUuid],
    ] as const) {
      const response = await callTool(raw, name, args);
      expect({ name, status: response.status }).toEqual({ name, status: 200 });
      const body = await rpcResult(response);
      expect({ name, isError: body.result!.isError ?? false }).toEqual({ name, isError: false });
      expect(JSON.parse((body.result!.content as Array<{ text: string }>)[0].text)).toMatchObject({ uuid });
    }
    // A private project the executor's owner is not a member of stays unreadable.
    const hiddenProject = (await db.project.create({ data: { companyUuid, name: "Hidden", visibility: "private" } })).uuid;
    // An explicit Admin ends the first-user fallback: the executor's owner is not a member.
    const stranger = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "S", email: "s@x.test" } })).uuid;
    await db.projectMember.create({ data: { companyUuid, projectUuid: hiddenProject, userUuid: stranger, role: "admin" } });
    const hiddenTask = (await db.task.create({ data: { companyUuid, projectUuid: hiddenProject, title: "Hidden", createdByUuid: agentUuid } })).uuid;
    const hidden = await rpcResult(await callTool(raw, "chorus_get_task", { taskUuid: hiddenTask }));
    expect(hidden.result!.isError).toBe(true);
    expect(JSON.stringify(hidden.result)).not.toContain('"title": "Hidden"');

    for (const [name, args] of [
      ["chorus_admin_verify_task", { taskUuid }],
      ["chorus_admin_approve_proposal", { proposalUuid }],
      ["chorus_submit_for_verify", { taskUuid }],
      ["chorus_claim_task", { taskUuid }],
      ["chorus_answer_elaboration", { ideaUuid }],
      ["chorus_pm_create_idea", { projectUuid, title: "x" }],
      ["chorus_add_comment", { targetType: "task", targetUuid: taskUuid, content: "x" }],
      ["chorus_swarm_propose_plan", {}],
      ["chorus_swarm_launch", {}],
      ["chorus_create_session", {}],
    ] as const) {
      const response = await callTool(raw, name, args);
      expect({ name, status: response.status }).toEqual({ name, status: 403 });
      expect(await response.json()).toMatchObject({ error: { code: "swarm_worker_forbidden" } });
    }
    // A batch hiding one denied call is refused as a whole.
    const batch = await mcp(raw, [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chorus_get_task", arguments: { taskUuid } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chorus_admin_verify_task", arguments: { taskUuid } } },
    ]);
    expect(batch.status).toBe(403);
    expect(await db.task.findUniqueOrThrow({ where: { uuid: taskUuid } })).toMatchObject({ status: "to_verify" });
    expect(await db.idea.count({ where: { companyUuid } })).toBe(2);
    expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(1);
  });

  it("MCP: a stale token calling the deliver tool is 401 with exactly one stale event; unknown writes nothing", async () => {
    const run = await startRun();
    const first = token(2);
    await retry(run.uuid, 2);
    const before = await db.swarmWorker.findFirstOrThrow({ where: { uuid: run.workers[1].uuid } });
    const response = await callTool(first, "chorus_swarm_deliver", { outcome: "succeeded", summary: "BODY", dedupeKey: "k" });
    expect(response.status).toBe(401);
    const events = await staleEvents(run.uuid);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ workerUuid: run.workers[1].uuid, attempt: 1, actorLabel: "Clay · worker 2" });
    expect(events[0].payload).toMatchObject({ endpoint: "mcp:chorus_swarm_deliver", reason: "revoked" });
    expect((events[0].payload as { bodyBytes: number }).bodyBytes).toBeGreaterThan(0);
    expect(JSON.stringify(events[0].payload)).not.toContain("BODY");
    // Non-worker tool with a stale token: 401, no event.
    expect((await callTool(first, "chorus_get_task", { taskUuid })).status).toBe(401);
    expect((await callTool("chw_unknown", "chorus_swarm_deliver", {})).status).toBe(401);
    expect(await staleEvents(run.uuid)).toHaveLength(1);
    expect(await db.swarmWorker.findFirstOrThrow({ where: { uuid: run.workers[1].uuid } })).toEqual(before);
  });

  // ===== Secrecy =====

  it("no raw token or hash appears in run, events, deliveries or activity reads", async () => {
    const run = await startRun();
    await svc.deliver(await okAuth(token(1)), { outcome: "succeeded", summary: `leak ${token(2)}`, dedupeKey: "s" });
    await retry(run.uuid, 2);
    await getAuthContext(rest("/api/swarm-worker/deliver", token(2), { method: "POST", body: {} }));
    const hashes = (await db.swarmWorkerCredential.findMany({ where: { runUuid: run.uuid } })).map((row) => row.tokenHash);
    const surfaces = JSON.stringify([
      await svc.getRun({ ...user }, run.uuid),
      await svc.listEvents({ ...user }, run.uuid, 0, 500),
      await svc.listDeliveries({ ...user }, run.uuid),
      await db.activity.findMany({ where: { companyUuid } }),
      await db.notification.findMany({ where: { companyUuid } }),
    ]);
    expect(surfaces).not.toContain("chw_");
    for (const hash of hashes) expect(surfaces).not.toContain(hash);
  });
});
