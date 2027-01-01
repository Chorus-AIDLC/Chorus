// add-swarm-cross-agent-delegation §6 — per-request project-access check and executor
// revocation on a real (PGlite) database: `project_access_lost`, `revokeForExecutor` from
// every source (project access, agent deletion, owner ineligibility, API key revocation),
// the retained `revokedBranch` merge guard, and a running run surviving an assignee change.
import { openSwarmTestDatabase } from "./swarm-test-database";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { PrismaPg } from "@prisma/adapter-pg";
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
  let fixture: Awaited<ReturnType<typeof openSwarmTestDatabase>>;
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
    fixture = await openSwarmTestDatabase();
    db = new PrismaClient({ adapter: new PrismaPg(fixture.pool) }) as unknown as typeof db;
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
      await fixture?.close();
    } finally {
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

  const delegatedPlan = () => ({ goal: "Review", mode: "readonly", maxWorkers: 2, workerTimeoutSec: 600,
    candidateAgentUuids: [agentB], workers: [{ goal: "one", expectedOutput: "report" }, { goal: "two", expectedOutput: "review", executorAgentUuid: agentB }] });
  const propose = () => svc.proposePlan(mainAgent(), { targetType: "task", targetUuid: taskUuid, plan: delegatedPlan() });
  const request = () => svc.requestRun(owner(), { targetType: "task", targetUuid: taskUuid, idempotencyKey: key(), request: { goal: "review", candidateAgentUuids: [agentB] } });

  it("uses the credential's attempt snapshot for the same REST and MCP identity", async () => {
    await startRun();
    const { GET } = await import("@/app/api/swarm-worker/context/route");
    const response = await GET(rest("/api/swarm-worker/context", token(2)), { params: Promise.resolve({}) });
    const identity = (await response.json()).data.identity;
    expect(identity).toEqual({ mainAgentUuid: agentA, mainAgentName: "Clay", executorAgentUuid: agentB, executorAgentName: "Bo", delegated: true, kind: null,
      effectiveKind: "research", executorSource: "plan", recommendReason: null });
    const text = await (await callTool(token(2), "chorus_swarm_worker_context")).text();
    const envelope = JSON.parse(text.startsWith("{") ? text : text.split("\n").find(line => line.startsWith("data: "))!.slice(6));
    expect(JSON.parse(envelope.result.content[0].text).identity).toEqual(identity);
    const auth = await okAuth(1);
    expect((await svc.getWorkerContext(auth)).identity).toMatchObject({ delegated: false, executorSource: "default" });
    for (const invalid of [{ ...auth, actorUuid: agentB }, { ...auth, companyUuid: "another-company" }, { ...auth, swarmWorker: { ...auth.swarmWorker, attempt: 99 } }]) {
      await expect(svc.getWorkerContext(invalid)).rejects.toMatchObject({ swarmCode: "attempt_not_found" });
    }
  });

  it("keeps the key revoked and stops B authenticating while cleanup fails; sweep recovers without affecting later runs", async () => {
    const run = await startRun();
    const issued = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "old" });
    const fault = vi.spyOn(svc, "transitionWorker").mockRejectedValue(new Error("injected cleanup failure"));
    try {
      await agents.revokeApiKey(issued.uuid);
      await agents.revokeApiKey(issued.uuid);
      expect(await getAuthContext(rest("/api/swarm-runs", issued.key))).toBeNull();
      const rows = await db.swarmExecutorRevocation.findMany({ where: { companyUuid } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ processedAt: null, processAttempts: 1, scopeKind: "agent", lastError: "injected cleanup failure" });
      expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
      const [, pending] = await workers(run.uuid);
      await db.swarmWorker.update({ where: { uuid: pending.uuid }, data: { status: "retrying" } });
      expect((await (await import("../swarm-dispatch.service")).dispatchPending(companyUuid, run.uuid)).dispatched).toEqual([]);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(2);
      for (const endpoint of ["heartbeat", "deliver"]) expect(await getAuthContext(rest(`/api/swarm-worker/${endpoint}`, token(2), {}))).toBeNull();
      expect(await revocation.isRevokedForRun({ companyUuid: "another-company", agentUuid: agentA, runCreatedAt: new Date(0) })).toBe(false);
      await revocation.sweepRevocations(new Date(rows[0].lastAttemptAt!.getTime() + 1000));
      expect((await db.swarmExecutorRevocation.findUniqueOrThrow({ where: { uuid: rows[0].uuid } })).processAttempts).toBe(1);
    } finally { fault.mockRestore(); }
    const oldToken = token(2);
    const newer = await startRun();
    await revocation.sweepRevocations(new Date(Date.now() + 60_000));
    expect(await cred.validateWorkerToken(oldToken)).toMatchObject({ reason: "executor_revoked" });
    expect((await workers(run.uuid))[1]).toMatchObject({ failureReason: "executor_revoked" });
    expect((await workers(newer.uuid)).map(worker => worker.status)).toEqual(["dispatched", "dispatched"]);
    await okAuth(2);
  });

  it("receipts survive a retry and a superseded credential cannot terminate the new attempt", async () => {
    const requested = await request();
    const launched = await svc.launchRequestedRun(mainAgent(), requested.uuid, { ...delegatedPlan(), maxAttemptsPerWorker: 2 });
    const [, worker] = await workers(launched.uuid);
    const stale = await okAuth(2);
    const oldToken = token(2);
    await db.swarmWorker.update({ where: { uuid: worker.uuid }, data: { status: "retrying", executorSource: "recommended", kind: "review", recommendReason: "role_minimum_load" } });
    await dispatch(companyUuid, launched.uuid);
    const auth = await okAuth(2);
    expect(auth.swarmWorker.attempt).toBe(2);
    expect((await svc.getWorkerContext(auth)).identity).toMatchObject({ executorAgentUuid: agentB, executorSource: "recommended", kind: "review", effectiveKind: "review", recommendReason: "role_minimum_load" });
    await expect(svc.getWorkerContext(stale)).rejects.toMatchObject({ swarmCode: "attempt_not_found" });
    expect(await cred.validateWorkerToken(oldToken)).toMatchObject({ reason: "superseded" });
    await db.$transaction(async tx => {
      const run = await svc.lockRun(tx, companyUuid, launched.uuid);
      const current = await tx.swarmWorker.findUniqueOrThrow({ where: { uuid: worker.uuid } });
      expect(await revocation.terminateWorkerForRevocation(tx, { run, worker: current, attempt: 1, source: "project_access" })).toBeNull();
    });
    await okAuth(2);
  });

  it("rejects a retry in a pre-cutoff run even if phase two never started", async () => {
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    await db.swarmWorker.update({ where: { uuid: worker.uuid }, data: { status: "retrying" } });
    await db.swarmAttempt.updateMany({ where: { workerUuid: worker.uuid }, data: { status: "lost", exitConfirmedAt: new Date() } });
    await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    const { dispatchPending } = await import("../swarm-dispatch.service");
    expect((await dispatchPending(companyUuid, run.uuid)).dispatched).toEqual([]);
    expect(await db.swarmAttempt.count({ where: { workerUuid: worker.uuid } })).toBe(1);
    expect(await db.swarmWorkerCredential.count({ where: { workerUuid: worker.uuid } })).toBe(1);
    expect((await workers(run.uuid))[1]).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
  });

  it("invalidates requested and pending candidates without reassigning a worker", async () => {
    const goal = await request();
    const plan = await propose();
    const revoke = await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    await revoke.afterCommit();
    expect((await events(goal.uuid, "candidate_revoked"))[0].payload).toMatchObject({ executorAgentName: "Bo" });
    expect((await events(plan.uuid, "executor_revoked"))[0].payload).toMatchObject({ workerIndexes: [2] });
    expect((await workers(plan.uuid))[1].executorAgentUuid).toBe(agentB);
    const expected = { swarmCode: "executor_ineligible", details: { workerIndex: 2, agentUuid: agentB } };
    await expect(svc.confirmPlan(owner(), plan.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject(expected);
    await expect(svc.updatePlan(mainAgent(), plan.uuid, delegatedPlan())).rejects.toMatchObject(expected);
    await expect(svc.launchRequestedRun(mainAgent(), goal.uuid, delegatedPlan())).rejects.toMatchObject(expected);
    const fixed = { ...delegatedPlan(), candidateAgentUuids: [agentA], workers: [{ goal: "two", expectedOutput: "report", executorAgentUuid: agentA }] };
    expect(await svc.updatePlan(mainAgent(), plan.uuid, fixed)).toMatchObject({ planVersion: 2, status: "pending_confirmation", confirmedVersion: null });
  });

  it("checks the main agent inside confirm and launch even without the cleanup callback", async () => {
    const goal = await request();
    const plan = await propose();
    await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, ownerUuid, source: "owner_ineligible" }));
    await expect(svc.updatePlan(mainAgent(), plan.uuid, delegatedPlan())).rejects.toMatchObject({ code: "main_agent_revoked", status: 409 });
    await expect(svc.confirmPlan(owner(), plan.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ code: "main_agent_revoked" });
    await expect(svc.launchRequestedRun(mainAgent(), goal.uuid, delegatedPlan())).rejects.toMatchObject({ code: "main_agent_revoked" });
    expect(await db.swarmRun.count({ where: { companyUuid, status: "cancelled", cancelReason: "main_agent_revoked" } })).toBe(2);
  });

  it("a pending project-specific access change does not revoke the token in an unrelated project", async () => {
    await startRun();
    await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, ownerUuid, projectUuid: "unrelated", source: "project_access" }));
    await okAuth(2);
  });

  it.each(["main-key", "delegate-key", "main-access", "delegate-access"])("handles %s across all four stages", async scenario => {
    const main = scenario.startsWith("main");
    const revoked = main ? agentA : agentB;
    const requested = await request();
    const pending = await propose();
    const aggregating = await startRun({ mode: "writable", baseSha: "abcdef1", workers: [{ goal: "edit", expectedOutput: "commit", writeScope: ["test/**"], executorAgentUuid: agentB }] });
    const { delivery } = await svc.deliver(await okAuth(1), { outcome: "succeeded", summary: "edited", dedupeKey: key(), commitSha: "b".repeat(40), descendsFromStartHead: true });
    const running = await startRun();
    if (scenario.endsWith("key")) {
      const keyRow = await agents.createApiKey({ companyUuid, agentUuid: revoked, name: "revoked" });
      await agents.createApiKey({ companyUuid, agentUuid: revoked, name: "still active" });
      if (main) await agents.revokeApiKey(keyRow.uuid);
      else {
        const fault = vi.spyOn(svc, "transitionWorker").mockRejectedValueOnce(new Error("one cleanup failure"));
        try { await agents.revokeApiKey(keyRow.uuid); } finally { fault.mockRestore(); }
        const row = await db.swarmExecutorRevocation.findFirstOrThrow({ where: { companyUuid } });
        expect(row).toMatchObject({ processedAt: null, processAttempts: 1 });
        expect(await getAuthContext(rest("/api/swarm-runs", keyRow.key))).toBeNull();
        expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
        await revocation.sweepRevocations(new Date(row.lastAttemptAt!.getTime() + 30_000));
        await expect(svc.confirmPlan(owner(), pending.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ swarmCode: "executor_ineligible" });
        const [retained] = await workers(aggregating.uuid);
        await expect(svc.finalizeRun(mainAgent(), aggregating.uuid, { status: "completed", summary: [], merged: [{ workerUuid: retained.uuid, sha: "b".repeat(40) }] })).rejects.toMatchObject({ swarmCode: "revoked_merge_unconfirmed" });
      }
    } else {
      await db.agent.update({ where: { uuid: main ? agentB : agentA }, data: { ownerUuid: adminUuid } });
      await members.removeMember(projectAdmin(), projectUuid, ownerUuid);
    }
    for (const run of [requested, pending]) {
      const stored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
      if (main) expect(stored).toMatchObject({ status: "cancelled", cancelReason: "main_agent_revoked" });
      else expect(stored.candidateAgentUuids).not.toContain(agentB);
    }
    expect((await workers(pending.uuid))[1].executorAgentUuid).toBe(agentB);
    expect((await workers(running.uuid)).map(worker => worker.status)).toEqual([main ? "failed" : "dispatched", "failed"]);
    expect((await workers(aggregating.uuid))[0]).toMatchObject({ status: "succeeded", revokedBranch: true, acceptedDeliveryUuid: delivery.uuid });
    expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: aggregating.uuid } })).status === "aggregating").toBe(!main);
  }, 20_000);

  it("cancels the request after its main agent loses project access without exposing the project", async () => {
    const run = await request();
    await db.projectMember.deleteMany({ where: { companyUuid, projectUuid, userUuid: ownerUuid } });
    await expect(svc.launchRequestedRun(mainAgent(), run.uuid, delegatedPlan())).rejects.toMatchObject({ status: 404 });
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "cancelled", cancelReason: "main_agent_revoked" });
  });

  it("does not confirm a newly resolved main agent revoked since the proposal", async () => {
    const run = await propose();
    await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: agentB } });
    await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    await expect(svc.confirmPlan(owner(), run.uuid, { planVersion: 1, idempotencyKey: key() })).rejects.toMatchObject({ code: "main_agent_revoked" });
    expect((await workers(run.uuid)).every(worker => worker.currentAttempt === 0)).toBe(true);
  });

  it("caps retries at thirty minutes and prunes only when no older non-terminal run remains", async () => {
    const running = await startRun();
    await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    const record = await db.swarmExecutorRevocation.findFirstOrThrow({ where: { companyUuid } });
    const now = new Date();
    await db.swarmExecutorRevocation.update({ where: { uuid: record.uuid }, data: { processAttempts: 10, lastAttemptAt: now } });
    await revocation.sweepRevocations(new Date(now.getTime() + 1_799_999));
    expect((await db.swarmExecutorRevocation.findUniqueOrThrow({ where: { uuid: record.uuid } })).processedAt).toBeNull();
    await revocation.sweepRevocations(new Date(now.getTime() + 1_800_000));
    expect((await db.swarmExecutorRevocation.findUniqueOrThrow({ where: { uuid: record.uuid } })).processAttempts).toBe(11);
    const later = new Date(now.getTime() + 32 * 86400_000);
    await revocation.sweepRevocations(later);
    expect(await db.swarmExecutorRevocation.count({ where: { uuid: record.uuid } })).toBe(1);
    await db.swarmRun.update({ where: { uuid: running.uuid }, data: { status: "cancelled" } });
    await revocation.sweepRevocations(later);
    expect(await db.swarmExecutorRevocation.count({ where: { uuid: record.uuid } })).toBe(0);
  });

  it.each([false, true])("queues dispatched but unexited attempts before a project cascade (group=%s), replays only on the original connection and ACKs once", async (group) => {
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    const connection = await db.daemonConnection.findFirstOrThrow({ where: { companyUuid, agentUuid: agentB } });
    await db.swarmAttempt.updateMany({ where: { workerUuid: worker.uuid }, data: { connectionUuid: connection.uuid } });
    await db.swarmAttempt.updateMany({ where: { executorAgentUuid: agentA, runUuid: run.uuid }, data: { connectionUuid: connection.uuid, exitConfirmedAt: new Date() } });
    await expect(db.$transaction(async tx => {
      expect(await revocation.enqueueStopRequests(tx, { companyUuid, projectUuids: [projectUuid], reason: "project_deleted" })).toHaveLength(1);
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    expect(await db.swarmStopRequest.count({ where: { companyUuid } })).toBe(0);
    if (group) {
      const row = await db.projectGroup.create({ data: { companyUuid, name: "G", createdByUuid: adminUuid } });
      await db.projectGroupMember.create({ data: { companyUuid, groupUuid: row.uuid, userUuid: adminUuid, role: "admin" } });
      await db.project.update({ where: { uuid: projectUuid }, data: { groupUuid: row.uuid } });
      await (await import("../project-group.service")).deleteProjectGroup(companyUuid, row.uuid, true, projectAdmin());
    } else {
      await (await import("../project.service")).deleteProject(companyUuid, projectUuid, projectAdmin());
    }
    const requests = await db.swarmStopRequest.findMany({ where: { companyUuid } });
    expect(requests).toHaveLength(1);
    const stop = requests[0];
    expect(stop).toMatchObject({ connectionUuid: connection.uuid, workerUuid: worker.uuid, executorAgentUuid: agentB, reason: group ? "group_deleted" : "project_deleted", sendCount: 1, ackedAt: null });
    expect(await db.swarmRun.count({ where: { uuid: run.uuid } })).toBe(0);
    const { eventBus, controlEventName } = await import("@/lib/event-bus");
    const channel = controlEventName(connection.uuid);
    const received = vi.fn();
    eventBus.on(channel, received);
    try {
      await revocation.resendPendingStops("unrelated");
      await revocation.resendPendingStops(undefined, stop.lastSentAt!);
      expect(received).not.toHaveBeenCalled();
      await revocation.resendPendingStops(connection.uuid);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ command: "interrupt", targetConnectionUuid: connection.uuid, entityUuid: worker.uuid, sessionId: stop.sessionId, stopRequestUuid: stop.uuid }));
      await expect(revocation.acknowledgeStop(companyUuid, agentA, stop.uuid, "not_running")).rejects.toMatchObject({ status: 404 });
      await expect(revocation.acknowledgeStop("another-tenant", agentB, stop.uuid, "interrupted")).rejects.toMatchObject({ status: 404 });
      const { POST } = await import("@/app/api/swarm-runs/stop-requests/[uuid]/ack/route");
      const daemon = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "daemon" });
      expect((await POST(rest(`/api/swarm-runs/stop-requests/${stop.uuid}/ack`, daemon.key, { outcome: "not_running" }), { params: Promise.resolve({ uuid: stop.uuid }) })).status).toBe(200);
      const acked = await db.swarmStopRequest.findUniqueOrThrow({ where: { uuid: stop.uuid } });
      await revocation.acknowledgeStop(companyUuid, agentB, stop.uuid, "interrupted");
      expect((await db.swarmStopRequest.findUniqueOrThrow({ where: { uuid: stop.uuid } })).ackedAt).toEqual(acked.ackedAt);
      await revocation.resendPendingStops(connection.uuid);
      expect(received).toHaveBeenCalledTimes(1);
    } finally { eventBus.off(channel, received); }
  });

  it.skipIf(!process.env.SWARM_TEST_DATABASE_URL)("does not dispatch after a deleting transaction wins the run lock", async () => {
    svc.setSwarmRunHooks({ dispatchPending: async () => {} });
    const run = await startRun();
    const { dispatchPending } = await import("../swarm-dispatch.service");
    const locked = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const deleting = db.$transaction(async tx => {
      await revocation.enqueueStopRequests(tx, { companyUuid, projectUuids: [projectUuid], reason: "project_deleted" });
      locked.resolve();
      await finish.promise;
      await tx.project.delete({ where: { uuid: projectUuid } });
    });
    await locked.promise;
    const entering = vi.spyOn(svc, "lockRun");
    try {
      const attempt = dispatchPending(companyUuid, run.uuid);
      await vi.waitFor(() => expect(entering).toHaveBeenCalled());
      finish.resolve();
      await deleting;
      expect((await attempt).dispatched).toEqual([]);
      expect(await db.swarmStopRequest.count({ where: { companyUuid } })).toBe(0);
    } finally { finish.resolve(); entering.mockRestore(); }
  });

  it.skipIf(!process.env.SWARM_TEST_DATABASE_URL)("snapshots an in-flight dispatch that holds the lock before a project delete", async () => {
    svc.setSwarmRunHooks({ dispatchPending: async () => {} });
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    const conn = await db.daemonConnection.findFirstOrThrow({ where: { companyUuid, agentUuid: agentB } });
    const locked = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const dispatching = db.$transaction(async tx => {
      const current = await svc.lockRun(tx, companyUuid, run.uuid);
      await svc.beginAttempt(tx, current, worker, { connectionUuid: conn.uuid });
      locked.resolve();
      await finish.promise;
    }, { timeout: 15_000 });
    await locked.promise;
    const deleting = (await import("../project.service")).deleteProject(companyUuid, projectUuid, projectAdmin());
    try {
      await vi.waitFor(async () => {
        const waiting = await fixture.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%SwarmRun%'");
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 4000 });
    } finally { finish.resolve(); await dispatching; await deleting; }
    expect(await db.swarmStopRequest.findFirstOrThrow({ where: { companyUuid, workerUuid: worker.uuid } })).toMatchObject({ attempt: 1, connectionUuid: conn.uuid, sendCount: 1 });
  }, 20_000);

  it.skipIf(!process.env.SWARM_TEST_DATABASE_URL).each(["confirm", "dispatch", "finalize"])("%s observes a revocation committed while it waits on the run lock", async operation => {
    const writablePlan = { mode: "writable", baseSha: "abcdef1", workers: [{ goal: "edit", expectedOutput: "commit", writeScope: ["test/**"], executorAgentUuid: agentB }] };
    if (operation === "dispatch") svc.setSwarmRunHooks({ dispatchPending: async () => {} });
    const run = operation === "confirm" ? await propose() : await startRun(writablePlan);
    const [worker] = await workers(run.uuid);
    const sha = "c".repeat(40);
    if (operation === "finalize") await svc.deliver(await okAuth(1), { outcome: "succeeded", summary: "edited", dedupeKey: key(), commitSha: sha, descendsFromStartHead: true });
    const locked = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const revoke = db.$transaction(async tx => {
      await svc.lockRun(tx, companyUuid, run.uuid);
      await revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" });
      locked.resolve();
      await finish.promise;
    }, { timeout: 15_000 });
    await locked.promise;
    try {
      const action = operation === "confirm" ? svc.confirmPlan(owner(), run.uuid, { planVersion: 1, idempotencyKey: key() }) : operation === "dispatch"
        ? (await import("../swarm-dispatch.service")).dispatchPending(companyUuid, run.uuid)
        : svc.finalizeRun(mainAgent(), run.uuid, { status: "partially_failed", summary: [], merged: [{ workerUuid: worker.uuid, sha }] });
      const result = action.catch(error => error);
      await vi.waitFor(async () => {
        const waiting = await fixture.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%SwarmRun%'");
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 4000 });
      finish.resolve();
      await revoke;
      if (operation === "dispatch") {
        expect(await result).toMatchObject({ dispatched: [] });
        expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      } else expect(await result).toMatchObject({ swarmCode: operation === "confirm" ? "executor_ineligible" : "revoked_merge_unconfirmed" });
    } finally { finish.resolve(); await revoke; }
  }, 20_000);

  it.skipIf(!process.env.SWARM_TEST_DATABASE_URL)("reconnect replays a deleted project's stop, kills the original child and ACKs using the executor key", async () => {
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    const attempt = await db.swarmAttempt.findFirstOrThrow({ where: { workerUuid: worker.uuid } });
    const conn = await db.daemonConnection.findFirstOrThrow({ where: { companyUuid, agentUuid: agentB } });
    const daemon = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "daemon" });
    await db.swarmAttempt.update({ where: { uuid: attempt.uuid }, data: { connectionUuid: conn.uuid } });
    const { eventBus, controlEventName } = await import("@/lib/event-bus");
    const { startSwarmSweeper, stopSwarmSweeper } = await import("../swarm-dispatch.service");
    const { createControlHandler } = await import("../../../cli/control-handler.mjs");
    const { killProcessTree } = await import("../../../cli/process-killer.mjs");
    const { executionKey } = await import("../../../cli/session-anchor.mjs");
    const { POST } = await import("@/app/api/swarm-runs/stop-requests/[uuid]/ack/route");
    const { createSwarmRestClient } = await import("../../../cli/swarm-worker.mjs");
    const restClient = createSwarmRestClient({ url: "http://localhost", apiKey: daemon.key, getConnectionUuid: () => conn.uuid, fetchImpl: async (input, init) => {
      const req = new NextRequest(String(input), { method: "POST", headers: init!.headers, body: String(init!.body) });
      return POST(req, { params: Promise.resolve({ uuid: req.nextUrl.pathname.split("/").at(-2)! }) });
    } });
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    const waker = { executions: new Map([[executionKey("swarm_worker", worker.uuid, attempt.sessionId), { child }]]), markInterrupting: vi.fn(), swarm: { rest: restClient } };
    const control = createControlHandler({ waker, getConnectionUuid: () => conn.uuid, sigintTimeoutMs: 300,
      killer: (target: typeof child, options: object) => killProcessTree(target, { ...options, killImpl: (pid: number, signal: NodeJS.Signals) => {
        expect(pid).toBe(-child.pid!);
        child.kill(signal);
      } }),
    });
    try {
      await (await import("../project.service")).deleteProject(companyUuid, projectUuid, projectAdmin());
      expect(child.exitCode).toBeNull();
      expect(waker.markInterrupting).not.toHaveBeenCalled();
      startSwarmSweeper();
      eventBus.on(controlEventName(conn.uuid), control);
      await vi.waitFor(() => expect(waker.markInterrupting).toHaveBeenCalled());
      await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true));
      await vi.waitFor(async () => expect(await db.swarmStopRequest.count({ where: { companyUuid, workerUuid: worker.uuid, ackedAt: { not: null } } })).toBe(1));
    } finally {
      eventBus.off(controlEventName(conn.uuid), control);
      stopSwarmSweeper();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  });

  it("records the actual ACK capability and start HEAD via daemon REST without changing the authenticated identity", async () => {
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    const attempt = await db.swarmAttempt.findFirstOrThrow({ where: { workerUuid: worker.uuid } });
    const conn = await db.daemonConnection.findFirstOrThrow({ where: { companyUuid, agentUuid: agentB } });
    await db.swarmAttempt.update({ where: { uuid: attempt.uuid }, data: { connectionUuid: conn.uuid } });
    const daemon = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "daemon" });
    const { POST } = await import("@/app/api/swarm-runs/attempts/[uuid]/ack/route");
    const response = await POST(rest(`/api/swarm-runs/attempts/${attempt.uuid}/ack`, daemon.key, { connectionUuid: conn.uuid, executionCapability: "restricted", startHead: "a".repeat(40) }), { params: Promise.resolve({ uuid: attempt.uuid }) });
    expect(response.status).toBe(200);
    expect((await response.json()).data.attempt).toMatchObject({ executionCapability: "restricted", startHead: "a".repeat(40) });
    expect((await svc.getWorkerContext(await okAuth(2))).identity).toMatchObject({ delegated: true, mainAgentUuid: agentA, executorAgentUuid: agentB });
  });

  it("keeps a succeeded writable delivery during aggregation and interrupts only unexited attempts", async () => {
    const run = await startRun({ mode: "writable", baseSha: "abcdef1", workers: [{ goal: "edit", expectedOutput: "commit", writeScope: ["test/**"], executorAgentUuid: agentB }] });
    const { delivery } = await svc.deliver(await okAuth(1), { outcome: "succeeded", summary: "edited", dedupeKey: key(), commitSha: "a".repeat(40), descendsFromStartHead: true });
    const result = await db.$transaction(tx => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    await result.afterCommit();
    expect((await workers(run.uuid))[0]).toMatchObject({ status: "succeeded", revokedBranch: true, acceptedDeliveryUuid: delivery.uuid });
    expect(interrupted.map(attempt => attempt.workerUuid)).toEqual([delivery.workerUuid]);
  });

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
    expect(await validate(1)).toMatchObject({ reason: "project_access_lost" });
    expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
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
    for (const event of stale) expect((event.payload as { reason: string }).reason).toBe("executor_revoked");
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
    expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
    expect(await getAuthContext(rest("/api/swarm-worker/context", token(2)))).toBeNull();
    expect((await callTool(token(2), "chorus_swarm_deliver", { outcome: "succeeded", summary: "x", dedupeKey: "m" })).status).toBe(401);
  });

  // ===== Review fixes: permanence under a failing termination, owner at issue, clock skew, sweep isolation =====

  it("a project-access removal whose termination fails, then a re-grant, keeps the old worker tokens rejected (ledger path)", async () => {
    const run = await startRun();
    await okAuth(1);
    await okAuth(2);
    const fault = vi.spyOn(svc, "transitionWorker").mockRejectedValue(new Error("injected termination failure"));
    try {
      await members.removeMember(projectAdmin(), projectUuid, ownerUuid);
      const row = await db.swarmExecutorRevocation.findFirstOrThrow({ where: { companyUuid } });
      expect(row).toMatchObject({ scopeKind: "project_recompute", processedAt: null, lastError: "injected termination failure" });
      // The termination failed: nobody was failed, yet the credentials are already revoked.
      expect((await workers(run.uuid)).map((worker) => worker.status)).toEqual(["dispatched", "dispatched"]);
      expect(await db.swarmWorkerCredential.count({ where: { runUuid: run.uuid, revokedAt: null } })).toBe(0);
    } finally { fault.mockRestore(); }
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: ownerUuid, role: "editor" } });
    await revocation.sweepRevocations(new Date(Date.now() + 3_600_000));
    for (const index of [1, 2]) expect(await validate(index)).toMatchObject({ reason: "revoked" });
    expect(await getAuthContext(rest("/api/swarm-worker/context", token(2)))).toBeNull();
    expect((await callTool(token(2), "chorus_swarm_deliver", { outcome: "succeeded", summary: "x", dedupeKey: "m" })).status).toBe(401);
  });

  it("a confirmed loss at token validation whose termination fails, then a re-grant, keeps the token rejected (token path)", async () => {
    const run = await startRun();
    // Only the delegate's owner loses access (the main agent moves to an owner who keeps it).
    await db.agent.update({ where: { uuid: agentA }, data: { ownerUuid: adminUuid } });
    await db.projectMember.deleteMany({ where: { companyUuid, projectUuid, userUuid: ownerUuid } });
    const fault = vi.spyOn(svc, "transitionWorker").mockRejectedValue(new Error("injected termination failure"));
    try {
      expect(await validate(2)).toMatchObject({ reason: "project_access_lost" });
    } finally { fault.mockRestore(); }
    expect((await workers(run.uuid))[1].status).toBe("dispatched");
    await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: ownerUuid, role: "editor" } });
    expect(await validate(2)).toMatchObject({ reason: "revoked" });
    expect(await getAuthContext(rest("/api/swarm-worker/context", token(2)))).toBeNull();
    await okAuth(1);
  });

  it("an owner-scope revocation still matches after the agents are reassigned to a new owner (owner at issue)", async () => {
    const run = await startRun();
    const credentials = await db.swarmWorkerCredential.findMany({ where: { runUuid: run.uuid } });
    expect(credentials.map((row) => [row.agentOwnerUuid, row.mainAgentOwnerUuid])).toEqual([[ownerUuid, ownerUuid], [ownerUuid, ownerUuid]]);
    for (const uuid of [agentA, agentB]) await db.agent.update({ where: { uuid }, data: { ownerUuid: adminUuid } });
    // A processed owner-scope row (its termination is not what rejects here: the predicate is).
    await db.swarmExecutorRevocation.create({ data: { companyUuid, scopeKind: "owner", ownerUuid, source: "owner_ineligible", processedAt: new Date() } });
    const stored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
    // The current owner alone no longer matches; the owner recorded at issue does.
    expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: stored.createdAt })).toBe(false);
    expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: stored.createdAt, runUuid: run.uuid })).toBe(true);
    expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentA, runCreatedAt: stored.createdAt, runUuid: run.uuid })).toBe(true);
    for (const index of [1, 2]) expect(await validate(index)).toMatchObject({ reason: "executor_revoked" });
  });

  // Real Postgres only: PGlite's clock_timestamp() follows the (stubbed) JS clock, so there is no skew to observe.
  it.skipIf(!process.env.SWARM_TEST_DATABASE_URL)("run creation and the cutoff share the DB clock: the result does not depend on which app clock creates or checks the run", async () => {
    // Two app instances with different, running clocks: one ten minutes ahead of the DB clock,
    // one ten minutes behind (fake timers would freeze them).
    const RealDate = Date;
    let skewMs = 0;
    class SkewedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(RealDate.now() + skewMs);
        else super(...(args as [string]));
      }
      static now() { return RealDate.now() + skewMs; }
    }
    const AHEAD = 10 * 60_000;
    const BEHIND = -10 * 60_000;
    const dbNow = async () => (await db.$queryRaw<Array<{ now: Date }>>`SELECT timezone('UTC'::text, clock_timestamp()) AS "now"`)[0].now.getTime();
    vi.stubGlobal("Date", SkewedDate);
    try {
      // Created on the instance ahead: the DB stamps createdAt, not that instance's clock.
      skewMs = AHEAD;
      const run = await startRun();
      const stored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
      expect(Math.abs(stored.createdAt.getTime() - await dbNow())).toBeLessThan(60_000);
      const out = await db.$transaction((tx) => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
      const [row] = await db.swarmExecutorRevocation.findMany({ where: { companyUuid } });
      expect(row.cutoffAt.getTime()).toBeGreaterThanOrEqual(stored.createdAt.getTime());
      // Checked on either instance, the pre-cutoff run matches.
      for (const offset of [AHEAD, BEHIND]) {
        skewMs = offset;
        expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: stored.createdAt, runUuid: run.uuid })).toBe(true);
      }
      // Processed on the instance behind: the run created ahead is still terminated.
      skewMs = BEHIND;
      await out.afterCommit();
      expect((await workers(run.uuid))[1]).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
      skewMs = AHEAD;
      expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
      // A run created after the revocation on the instance behind is not matched, checked on either instance.
      skewMs = BEHIND;
      const later = await startRun();
      const laterStored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: later.uuid } });
      expect(laterStored.createdAt.getTime()).toBeGreaterThan(row.cutoffAt.getTime());
      for (const offset of [AHEAD, BEHIND]) {
        skewMs = offset;
        expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: laterStored.createdAt, runUuid: later.uuid })).toBe(false);
        expect((await workers(later.uuid)).map((worker) => worker.status)).toEqual(["dispatched", "dispatched"]);
      }
      await okAuth(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it("a run created after a revocation is not matched (DB-stamped createdAt)", async () => {
    const run = await startRun();
    const out = await db.$transaction((tx) => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    await out.afterCommit();
    expect((await workers(run.uuid))[1]).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
    const later = await startRun();
    const laterStored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: later.uuid } });
    expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: laterStored.createdAt, runUuid: later.uuid })).toBe(false);
    await okAuth(2);
  });

  // Cross-migration acceptance for 20270101080000: a run that was live across the upgrade and
  // whose app-clock createdAt ran ahead of the DB clock must not escape a later revocation.
  it("a legacy run (fast app-clock createdAt, before the clockCreatedAt migration) is revoked by a post-upgrade revocation; later runs are not", async () => {
    const MIGRATION = "20270101080000_swarm_run_clock_created_at";
    const upgrade = await readFile(join("prisma/migrations", MIGRATION, "migration.sql"), "utf8");
    const dbNow = async () => (await db.$queryRaw<Array<{ now: Date }>>`SELECT timezone('UTC'::text, clock_timestamp()) AS "now"`)[0].now.getTime();
    const run = await startRun();
    // Back to the pre-upgrade SwarmRun shape (20270101070000 applied, no clockCreatedAt), with
    // the run's createdAt written by an old instance whose clock ran 10 minutes fast.
    await fixture.exec(`ALTER TABLE "SwarmRun" DROP COLUMN "clockCreatedAt"`);
    let upgradedFrom = 0;
    let upgradedTo = 0;
    try {
      await fixture.exec(`UPDATE "SwarmRun" SET "createdAt" = timezone('UTC'::text, clock_timestamp()) + interval '10 minutes' WHERE "uuid" = '${run.uuid}'`);
      upgradedFrom = await dbNow();
      await fixture.exec(upgrade);
      upgradedTo = await dbNow();
    } finally {
      await fixture.exec(`ALTER TABLE "SwarmRun" ADD COLUMN IF NOT EXISTS "clockCreatedAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp())`);
    }
    const stored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
    // The legacy row got the migration-time DB clock; its createdAt stays in the future.
    expect(stored.clockCreatedAt.getTime()).toBeGreaterThanOrEqual(upgradedFrom);
    expect(stored.clockCreatedAt.getTime()).toBeLessThanOrEqual(upgradedTo);
    expect(stored.createdAt.getTime()).toBeGreaterThan(await dbNow() + 9 * 60_000);

    const out = await db.$transaction((tx) => revocation.revokeForExecutor(tx, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }));
    const [row] = await db.swarmExecutorRevocation.findMany({ where: { companyUuid } });
    // The direct createdAt comparison alone would let the run escape (fail open).
    expect(row.cutoffAt.getTime()).toBeLessThan(stored.createdAt.getTime());
    expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: stored.createdAt, runUuid: run.uuid })).toBe(true);
    expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
    await out.afterCommit();
    expect((await workers(run.uuid))[1]).toMatchObject({ status: "failed", failureReason: "executor_revoked" });
    const [credential] = await db.swarmWorkerCredential.findMany({ where: { runUuid: run.uuid, agentUuid: agentB } });
    expect(credential.revokedAt).not.toBeNull();
    expect(await validate(2)).toMatchObject({ reason: "executor_revoked" });
    await okAuth(1);

    // A run created after the revocation is not matched. On real Postgres, create and check it
    // from app clocks 10 minutes ahead and behind (PGlite's clock follows the stubbed JS clock).
    const offsets = process.env.SWARM_TEST_DATABASE_URL ? [10 * 60_000, -10 * 60_000] : [0];
    const RealDate = Date;
    let skewMs = 0;
    class SkewedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(RealDate.now() + skewMs);
        else super(...(args as [string]));
      }
      static now() { return RealDate.now() + skewMs; }
    }
    vi.stubGlobal("Date", SkewedDate);
    try {
      for (const createdOn of offsets) {
        skewMs = createdOn;
        const later = await startRun();
        const laterStored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: later.uuid } });
        expect(laterStored.clockCreatedAt.getTime()).toBe(laterStored.createdAt.getTime());
        expect(laterStored.createdAt.getTime()).toBeGreaterThan(row.cutoffAt.getTime());
        for (const checkedOn of offsets) {
          skewMs = checkedOn;
          expect(await revocation.isRevokedForRun({ companyUuid, agentUuid: agentB, runCreatedAt: laterStored.createdAt, runUuid: later.uuid })).toBe(false);
          // Re-running phase one with the recorded cutoff (the Prisma candidate filter) spares it.
          expect(await revocation.revokeScopeCredentials(db, { companyUuid, agentUuid: agentB, source: "api_key_revoked" }, row.cutoffAt)).toBe(0);
          expect((await workers(later.uuid)).map((worker) => worker.status)).toEqual(["dispatched", "dispatched"]);
          await okAuth(2);
        }
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it("the sweep continues past a row whose processing throws", async () => {
    const run = await startRun();
    const first = await db.swarmExecutorRevocation.create({ data: { companyUuid, scopeKind: "agent", agentUuid: agentB, source: "api_key_revoked" } });
    const second = await db.swarmExecutorRevocation.create({ data: { companyUuid, scopeKind: "agent", agentUuid: agentA, source: "api_key_revoked" } });
    const fault = vi.spyOn(svc, "afterCommit").mockRejectedValueOnce(new Error("injected effect failure"));
    try {
      await revocation.sweepRevocations(new Date(Date.now() + 60_000));
      expect(fault).toHaveBeenCalled();
      await expect(fault.mock.results[0].value).rejects.toThrow("injected effect failure");
    } finally { fault.mockRestore(); }
    for (const uuid of [first.uuid, second.uuid]) {
      expect((await db.swarmExecutorRevocation.findUniqueOrThrow({ where: { uuid } })).processedAt).not.toBeNull();
    }
    expect((await workers(run.uuid)).map((worker) => worker.failureReason)).toEqual(["executor_revoked", "executor_revoked"]);
  });

  it("JS and SQL agree on the retry backoff: the sweep picks a row exactly when processExecutorRevocation would run it", async () => {
    const now = new Date(Date.now() + 60_000);
    const rows: Array<{ uuid: string; due: boolean; attempts: number }> = [];
    for (let attempts = 0; attempts <= 10; attempts++) {
      const backoff = revocation.revocationBackoffMs(attempts);
      for (const due of [true, false]) {
        const row = await db.swarmExecutorRevocation.create({ data: {
          companyUuid, scopeKind: "agent", agentUuid: `nobody-${attempts}-${due}`, source: "api_key_revoked",
          processAttempts: attempts, lastAttemptAt: new Date(now.getTime() - backoff + (due ? 0 : 1)),
        } });
        rows.push({ uuid: row.uuid, due, attempts });
      }
    }
    expect(revocation.revocationBackoffMs(0)).toBe(30_000);
    expect(revocation.revocationBackoffMs(7)).toBe(1_800_000);
    expect(revocation.revocationBackoffMs(12)).toBe(1_800_000);
    await revocation.sweepRevocations(now);
    for (const row of rows) {
      const stored = await db.swarmExecutorRevocation.findUniqueOrThrow({ where: { uuid: row.uuid } });
      expect({ attempts: row.attempts, due: row.due, processed: stored.processedAt !== null }).toEqual({ attempts: row.attempts, due: row.due, processed: row.due });
    }
  });

  // ===== Conditional cancel ("Cancel plan" never interrupts a run another editor confirmed) =====

  it("cancel with expected pending_confirmation + planVersion conflicts and cancels nothing once the run is running (service + route)", async () => {
    const { POST: cancelPost } = await import("@/app/api/swarm-runs/[uuid]/cancel/route");
    const issued = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "main" });
    const post = (runUuid: string, body: unknown) => cancelPost(rest(`/api/swarm-runs/${runUuid}/cancel`, issued.key, body), { params: Promise.resolve({ uuid: runUuid }) });
    const expected = { expectedStatus: "pending_confirmation", expectedPlanVersion: 1 };

    const confirmedMeanwhile = await propose();
    await svc.confirmPlan(owner(), confirmedMeanwhile.uuid, { planVersion: 1, idempotencyKey: key() });
    await expect(svc.cancelRun(owner(), confirmedMeanwhile.uuid, expected)).rejects.toMatchObject({ swarmCode: "stale_plan_version", status: 409 });
    const response = await post(confirmedMeanwhile.uuid, expected);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({ code: "stale_plan_version" });
    const stored = await db.swarmRun.findUniqueOrThrow({ where: { uuid: confirmedMeanwhile.uuid } });
    expect(stored).toMatchObject({ status: "running", cancelReason: null });
    expect((await workers(confirmedMeanwhile.uuid)).map((worker) => worker.status)).toEqual(["dispatched", "dispatched"]);
    expect(await events(confirmedMeanwhile.uuid, "cancelled")).toHaveLength(0);
    expect(await db.swarmWorkerCredential.count({ where: { runUuid: confirmedMeanwhile.uuid, revokedAt: null } })).toBe(2);

    // A newer plan version than the one shown also conflicts; the matching one cancels.
    const edited = await propose();
    await db.swarmRun.update({ where: { uuid: edited.uuid }, data: { planVersion: 2 } });
    expect((await post(edited.uuid, expected)).status).toBe(409);
    expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: edited.uuid } })).status).toBe("pending_confirmation");
    expect((await post(edited.uuid, { ...expected, expectedPlanVersion: "2" })).status).toBe(400);
    const cancelled = await post(edited.uuid, { ...expected, expectedPlanVersion: 2 });
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).data).toMatchObject({ status: "cancelled" });
    // Already cancelled: an idempotent success.
    expect((await post(edited.uuid, { ...expected, expectedPlanVersion: 2 })).status).toBe(200);
    // No precondition: the unconditional run cancel is unchanged.
    expect((await post(confirmedMeanwhile.uuid, {})).status).toBe(200);
    expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: confirmedMeanwhile.uuid } })).status).toBe("cancelled");
  });

  it("concurrent requests after a delegate loses access terminate and interrupt its attempt only once", async () => {
    const run = await startRun();
    const [, worker] = await workers(run.uuid);
    await db.agent.update({ where: { uuid: agentA }, data: { ownerUuid: adminUuid } });
    await db.projectMember.deleteMany({ where: { companyUuid, projectUuid, userUuid: ownerUuid } });
    const rejected = await Promise.all([validate(2), validate(2), validate(2)]);
    expect(rejected).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ reason: expect.stringMatching(/^(project_access_lost|executor_revoked)$/) })));
    expect((await events(run.uuid, "executor_revoked")).filter(event => event.workerUuid === worker.uuid)).toHaveLength(1);
    expect(interrupted.filter(attempt => attempt.workerUuid === worker.uuid)).toHaveLength(1);
    await okAuth(1);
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
    expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ status: "partially_failed" });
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
        candidateAgentUuids: [agentB],
        workers: [
          { goal: "one", executorAgentUuid: agentB, expectedOutput: "commit", writeScope: ["src/a/**"] },
          { goal: "two", executorAgentUuid: agentB, expectedOutput: "commit", writeScope: ["src/b/**"] },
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
    const revokedKey = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "k" });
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
    const daemonKey = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "daemon" });
    const report = async (workerUuid: string, body: Record<string, unknown>) => {
      const response = await retainedHeadPost(
        rest(`/api/daemon/swarm-workers/${workerUuid}/retained-head`, daemonKey.key, body),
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
        candidateAgentUuids: [agentB],
        workers: [
          { goal: "one", executorAgentUuid: agentB, expectedOutput: "commit", writeScope: ["src/a/**"] },
          { goal: "two", executorAgentUuid: agentB, expectedOutput: "commit", writeScope: ["src/b/**"] },
        ],
      },
    });
    const [w1] = await workers(run.uuid);
    // w1 was acked (started) but has no worktree path recorded; w2's attempt never reached a daemon.
    await db.swarmAttempt.updateMany({ where: { workerUuid: w1.uuid }, data: { ackAt: new Date() } });
    const live = await agents.createApiKey({ companyUuid, agentUuid: agentA, name: "live" });
    const revokedKey = await agents.createApiKey({ companyUuid, agentUuid: agentB, name: "k" });
    await agents.revokeApiKey(revokedKey.uuid);
    const after = await workers(run.uuid);
    expect(after[0]).toMatchObject({ failureReason: "executor_revoked", revokedBranch: true, worktreeState: "retained" });
    expect(after[1]).toMatchObject({ failureReason: "executor_revoked", revokedBranch: false });
    const first = "3".repeat(40);
    const second = "4".repeat(40);
    await merges.reportRetainedHead({ ...mainAgent(), actorUuid: agentB }, w1.uuid, { headSha: first, descendsFromBase: true, hasCommits: true });
    await merges.confirmRevokedMerge(owner(), run.uuid, w1.uuid, first);
    await merges.reportRetainedHead({ ...mainAgent(), actorUuid: agentB }, w1.uuid, { headSha: second, descendsFromBase: true, hasCommits: true });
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
