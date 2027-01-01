// add-swarm-run-single-agent §3.2 / §3.4 / §3.5 / §3.6 — swarm dispatch, daemon attempt
// reports, the sweeper, and the REST + MCP surface, on a real (PGlite) database with every
// migration applied. The real dispatcher is wired through swarm-run's default hooks.
import { openSwarmTestDatabase } from "./swarm-test-database";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../generated/prisma/client";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
// Users authenticate with an OIDC cookie in production; here an `x-test-user` header
// carries the user context. Every other credential (cho_, chw_) uses the real path.
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    getAuthContext: async (request: NextRequest) => {
      const user = request.headers.get("x-test-user");
      return user ? JSON.parse(user) : actual.getAuthContext(request);
    },
  };
});

type Svc = typeof import("../swarm-run.service");
type Dispatch = typeof import("../swarm-dispatch.service");
type Cred = typeof import("../swarm-credential.service");
type Auth = import("@/types/auth").AuthContext;

const PLAN = {
  goal: "Investigate the flaky suite",
  mode: "readonly",
  maxWorkers: 2,
  workerTimeoutSec: 600,
  maxAttemptsPerWorker: 2,
  dispatchWaitSec: 1800,
  workers: [
    { goal: "shard one", expectedOutput: "findings", input: { text: "look at a.ts" } },
    { goal: "shard two", expectedOutput: "findings" },
  ],
};
const WRITABLE = {
  ...PLAN,
  mode: "writable",
  baseSha: "abcdef1234567",
  workers: PLAN.workers.map((w, i) => ({ ...w, writeScope: [`src/${i}/**`] })),
};
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const MIN = 60_000;

describe("swarm dispatch + sweeper + routes on a real database", () => {
  let fixture: Awaited<ReturnType<typeof openSwarmTestDatabase>>;
  let db: typeof import("@/lib/prisma").prisma;
  let svc: Svc;
  let dsp: Dispatch;
  let cred: Cred;
  let eventBus: typeof import("@/lib/event-bus").eventBus;
  let routes: {
    runs: typeof import("@/app/api/swarm-runs/route");
    eligibility: typeof import("@/app/api/swarm-runs/eligibility/route");
    run: typeof import("@/app/api/swarm-runs/[uuid]/route");
    events: typeof import("@/app/api/swarm-runs/[uuid]/events/route");
    confirm: typeof import("@/app/api/swarm-runs/[uuid]/confirm/route");
    cancel: typeof import("@/app/api/swarm-runs/[uuid]/cancel/route");
    received: typeof import("@/app/api/daemon/swarm-attempts/[uuid]/received/route");
    ack: typeof import("@/app/api/daemon/swarm-attempts/[uuid]/ack/route");
    exit: typeof import("@/app/api/daemon/swarm-attempts/[uuid]/exit/route");
    worktree: typeof import("@/app/api/daemon/swarm-workers/[uuid]/worktree/route");
    verify: typeof import("@/app/api/daemon/swarm-attempts/[uuid]/verify/route");
    wContext: typeof import("@/app/api/swarm-worker/context/route");
    wHeartbeat: typeof import("@/app/api/swarm-worker/heartbeat/route");
    wProgress: typeof import("@/app/api/swarm-worker/progress/route");
    wDeliver: typeof import("@/app/api/swarm-worker/deliver/route");
    mcp: typeof import("@/app/api/mcp/route");
    turnAdvance: typeof import("@/app/api/daemon/turn-advance/route");
  };

  let companyUuid: string;
  let userUuid: string;
  let agentUuid: string;
  let projectUuid: string;
  let ideaUuid: string;
  let proposalUuid: string;
  let taskUuid: string;
  let connectionUuid: string;
  let apiKey: string;
  let user: Auth;
  let controls: Array<Record<string, unknown>>;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("REDIS_HOST", "");
    fixture = await openSwarmTestDatabase();
    db = new PrismaClient({ adapter: new PrismaPg(fixture.pool) }) as unknown as typeof db;
    state.db = db;
    svc = await import("../swarm-run.service");
    dsp = await import("../swarm-dispatch.service");
    cred = await import("../swarm-credential.service");
    ({ eventBus } = await import("@/lib/event-bus"));
    routes = {
      runs: await import("@/app/api/swarm-runs/route"),
      eligibility: await import("@/app/api/swarm-runs/eligibility/route"),
      run: await import("@/app/api/swarm-runs/[uuid]/route"),
      events: await import("@/app/api/swarm-runs/[uuid]/events/route"),
      confirm: await import("@/app/api/swarm-runs/[uuid]/confirm/route"),
      cancel: await import("@/app/api/swarm-runs/[uuid]/cancel/route"),
      received: await import("@/app/api/daemon/swarm-attempts/[uuid]/received/route"),
      ack: await import("@/app/api/daemon/swarm-attempts/[uuid]/ack/route"),
      exit: await import("@/app/api/daemon/swarm-attempts/[uuid]/exit/route"),
      worktree: await import("@/app/api/daemon/swarm-workers/[uuid]/worktree/route"),
      verify: await import("@/app/api/daemon/swarm-attempts/[uuid]/verify/route"),
      wContext: await import("@/app/api/swarm-worker/context/route"),
      wHeartbeat: await import("@/app/api/swarm-worker/heartbeat/route"),
      wProgress: await import("@/app/api/swarm-worker/progress/route"),
      wDeliver: await import("@/app/api/swarm-worker/deliver/route"),
      mcp: await import("@/app/api/mcp/route"),
      turnAdvance: await import("@/app/api/daemon/turn-advance/route"),
    };
  }, 60_000);

  afterAll(async () => {
    try {
      await db?.$disconnect();
      await fixture?.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  let controlListener: ((event: Record<string, unknown>) => void) | null = null;

  beforeEach(async () => {
    svc.resetSwarmRunHooks();
    controls = [];
    // The sweeper is global: retire every earlier test's live runs and open outboxes.
    await db.swarmRun.updateMany({ where: { status: { in: ["running", "pending_confirmation", "requested"] } }, data: { status: "cancelled" } });
    await db.swarmRunEvent.updateMany({ where: { type: "completed", wakeDeliveredAt: null }, data: { wakeDeliveredAt: new Date() } });
    companyUuid = (await db.company.create({ data: { name: "swarm co" } })).uuid;
    userUuid = (await db.user.create({ data: { companyUuid, oidcSub: `sub-${Math.random()}`, name: "Ada", email: "ada@x.test" } })).uuid;
    agentUuid = (await db.agent.create({ data: {
      companyUuid, name: "Clay", ownerUuid: userUuid, roles: ["developer_agent"], permissions: [],
    } })).uuid;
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
    const { generateApiKey } = await import("@/lib/api-key");
    const generated = generateApiKey();
    apiKey = generated.key;
    await db.apiKey.create({ data: { companyUuid, agentUuid, keyHash: generated.hash, keyPrefix: generated.prefix } });
    user = { type: "user", companyUuid, actorUuid: userUuid, name: "Ada" } as Auth;
    if (controlListener) eventBus.off(`control:${connectionUuid}`, controlListener);
    controlListener = (event) => { controls.push(event); };
    eventBus.on(`control:${connectionUuid}`, controlListener);
  });

  const key = () => `key-${Math.random().toString(36).slice(2)}`;
  const agent = (): Auth => ({ type: "agent", companyUuid, actorUuid: agentUuid, agentName: "Clay", roles: [], permissions: ["task:read", "task:write"] } as unknown as Auth);
  const startRun = (plan: Record<string, unknown> = PLAN, target: { targetType: string; targetUuid: string } = { targetType: "task", targetUuid: taskUuid }) =>
    svc.startPlan({ ...user }, { ...target, plan, idempotencyKey: key() });
  const events = (runUuid: string) => db.swarmRunEvent.findMany({ where: { runUuid }, orderBy: { seq: "asc" } });
  const attemptsOf = (runUuid: string) => db.swarmAttempt.findMany({ where: { runUuid }, orderBy: [{ workerUuid: "asc" }, { attempt: "asc" }] });
  const attemptOf = async (runUuid: string, index: number, attempt?: number) => {
    const worker = await db.swarmWorker.findFirstOrThrow({ where: { runUuid, index } });
    return db.swarmAttempt.findFirstOrThrow({ where: { workerUuid: worker.uuid, attempt: attempt ?? worker.currentAttempt } });
  };
  const tokenOf = async (attempt: { daemonSessionUuid: string | null }) => {
    const turn = await db.daemonSessionTurn.findFirstOrThrow({ where: { sessionUuid: attempt.daemonSessionUuid! } });
    return (turn.operationPayload as { swarm: { token: string | null } }).swarm.token;
  };
  const touch = (at: Date) => db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { lastSeenAt: at } });
  const req = (path: string, init: { method?: string; body?: unknown; bearer?: string; asUser?: boolean } = {}) =>
    new NextRequest(new URL(path, "http://localhost:3000"), {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
        ...(init.asUser ? { "x-test-user": JSON.stringify(user) } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  const params = (uuid: string) => ({ params: Promise.resolve({ uuid }) });
  async function json(response: Response) {
    return { status: response.status, body: await response.json() as { success: boolean; data?: any; error?: any } };
  }
  async function rpc(bearer: string, name: string, args: Record<string, unknown> = {}) {
    const response = await routes.mcp.POST(new NextRequest(new URL("/api/mcp", "http://localhost:3000"), {
      method: "POST",
      headers: { ...MCP_HEADERS, authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    const text = await response.text();
    const data = text.trim().startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    const parsed = JSON.parse(data) as { result?: { content: Array<{ text: string }>; isError?: boolean } };
    return { isError: !!parsed.result?.isError, value: JSON.parse(parsed.result!.content[0].text) };
  }
  const ack = (attemptUuid: string, extra: Record<string, unknown> = {}) =>
    dsp.ackAttempt(agent(), attemptUuid, { connectionUuid, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "advisory", credentialIsolation: "full", ...extra });

  // ===== Dispatch =====

  describe("dispatch", () => {
    it("starts one attempt per worker as a swarm_worker turn in its own swarm anchor session", async () => {
      const run = await startRun();
      expect(run.workers.map((w) => [w.status, w.currentAttempt])).toEqual([["dispatched", 1], ["dispatched", 1]]);
      expect(run.workers.every((w) => w.dispatchWaitStartedAt === null)).toBe(true);
      const attempts = await attemptsOf(run.uuid);
      expect(attempts).toHaveLength(2);
      for (const attempt of attempts) {
        expect(attempt).toMatchObject({ status: "dispatched", connectionUuid, deadlineAt: null, sessionId: `swarm:${attempt.workerUuid}:1` });
        const session = await db.daemonSession.findUniqueOrThrow({ where: { uuid: attempt.daemonSessionUuid! } });
        expect(session).toMatchObject({ sessionId: attempt.sessionId, directIdeaUuid: ideaUuid, originConnectionUuid: connectionUuid, agentUuid });
        expect(session.title).toMatch(/^Swarm worker [12] · attempt 1$/);
        const turns = await db.daemonSessionTurn.findMany({ where: { sessionUuid: session.uuid } });
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({ trigger: "swarm_worker", status: "pending", wakeTargetConnectionUuid: connectionUuid, wakeRuntimeCwd: "/repo" });
        const payload = (turns[0].operationPayload as { swarm: Record<string, unknown> }).swarm;
        expect(payload).toMatchObject({ runUuid: run.uuid, workerUuid: attempt.workerUuid, attempt: 1, attemptUuid: attempt.uuid, mode: "readonly", rootIdeaUuid: ideaUuid });
        expect(payload.token).toMatch(/^chw_/);
        // The token lives ONLY in the payload: never in the prompt or any read DTO.
        expect(turns[0].promptText).toContain("[Chorus swarm worker]");
        expect(turns[0].promptText).not.toContain("chw_");
        const live = await cred.validateWorkerToken(payload.token as string);
        expect(live && "ok" in live).toBe(true);
      }
      const detail = await svc.getRun({ ...user }, run.uuid);
      expect(JSON.stringify(detail)).not.toContain("chw_");
      expect(JSON.stringify(await svc.listEvents({ ...user }, run.uuid))).not.toContain("chw_");
      // A redelivery / second dispatch never creates another attempt.
      expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(2);
      expect((await events(run.uuid)).filter((e) => e.type === "dispatched")).toHaveLength(2);
    });

    it("run detail projects executorOnline from an effectively-online swarm-capable connection only (unify-swarm-ux)", async () => {
      const run = await startRun();
      const online = async () => (await svc.getRun({ ...user }, run.uuid)).workers.map((w) => w.executorOnline);
      // Online + swarmWorker → true.
      expect(await online()).toEqual([true, true]);
      // Online but NOT swarm-capable → false (a non-swarm daemon never reads as Online).
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      expect(await online()).toEqual([false, false]);
      // Swarm-capable but stale (past the presence threshold) → false.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"], lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
      expect(await online()).toEqual([false, false]);
      // Explicitly offline → false; back online and fresh → true.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline", lastSeenAt: new Date() } });
      expect(await online()).toEqual([false, false]);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      expect(await online()).toEqual([true, true]);
    });

    it("an agy-only agent keeps workers pending with exactly one no_capable_daemon event, then dispatches on the fixed place", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { clientType: "agy", capabilities: [] } });
      const run = await startRun();
      expect(run.executionHost).toBeNull();
      for (let i = 0; i < 3; i++) {
        expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
        expect((await db.swarmWorker.findMany({ where: { runUuid: run.uuid } })).map((w) => w.waitReason)).toEqual(["executor_offline", "executor_offline"]);
        await dsp.sweepSwarm();
      }
      expect((await svc.getRun({ ...user }, run.uuid)).workers.every((w) => w.status === "pending")).toBe(true);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
      expect((await events(run.uuid)).filter((e) => e.type === "no_capable_daemon")).toHaveLength(1);
      // A capable connection appears: the run's place is fixed at the first dispatch.
      await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "codex", status: "online", host: "box2", cwd: "/other", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(2);
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ executionHost: "box2", executionCwd: "/other" });
    });

    it("uses only the fixed host + cwd connection, never another capable one of the same agent", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      const other = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "codex", status: "online", host: "box", cwd: "/elsewhere", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      const run = await startRun();
      expect(run.executionCwd).toBe("/elsewhere");
      await db.daemonConnection.update({ where: { uuid: other.uuid }, data: { status: "offline" } });
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      await db.swarmAttempt.deleteMany({ where: { runUuid: run.uuid } });
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { status: "pending", currentAttempt: 0 } });
      expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
      expect((await db.swarmWorker.findMany({ where: { runUuid: run.uuid } })).every((w) => w.waitReason === "executor_offline")).toBe(true);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(0);
    });

    it("never has more active attempts than maxWorkers", async () => {
      const run = await startRun({ ...PLAN, maxWorkers: 3, workers: [...PLAN.workers, { goal: "three", expectedOutput: "x" }] });
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(3);
      const capped = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, maxWorkers: 3, workers: [...PLAN.workers, { goal: "three", expectedOutput: "x" }] } });
      await db.swarmRun.update({ where: { uuid: capped.uuid }, data: { maxWorkers: 1 } });
      await svc.confirmPlan({ ...user }, capped.uuid, { planVersion: 1, idempotencyKey: key() });
      expect(await db.swarmAttempt.count({ where: { runUuid: capped.uuid, status: { in: ["dispatched", "received", "running"] } } })).toBe(1);
      await Promise.all([dsp.dispatchPending(companyUuid, capped.uuid), dsp.dispatchPending(companyUuid, capped.uuid)]);
      expect(await db.swarmAttempt.count({ where: { runUuid: capped.uuid } })).toBe(1);
      // The slot frees: the next pending worker is dispatched.
      const first = await attemptOf(capped.uuid, 1);
      await ack(first.uuid);
      const w1 = await db.swarmWorker.findFirstOrThrow({ where: { runUuid: capped.uuid, index: 1 } });
      await svc.deliver({ companyUuid, actorUuid: agentUuid, agentName: "Clay", swarmWorker: { runUuid: capped.uuid, workerUuid: w1.uuid, attempt: 1, workerIndex: 1 } },
        { outcome: "succeeded", summary: "ok", dedupeKey: "d" });
      await dsp.dispatchPending(companyUuid, capped.uuid);
      expect(await db.swarmAttempt.count({ where: { runUuid: capped.uuid } })).toBe(2);
      expect(await dsp.dispatchPending(companyUuid, "missing")).toEqual({ dispatched: [] });
    });
  });

  // ===== Daemon reports =====

  describe("daemon received / ack / exit", () => {
    it("only the owning agent + connection can report; ack sets the deadline, aligns expiry and scrubs the token", async () => {
      const run = await startRun();
      const attempt = await attemptOf(run.uuid, 1);
      const raw = await tokenOf(attempt);
      const strangerConn = await db.daemonConnection.create({ data: { companyUuid, agentUuid, clientType: "codex", status: "online", host: "x", cwd: "/x", lastSeenAt: new Date() } });
      await expect(dsp.receivedAttempt(agent(), attempt.uuid, { connectionUuid: strangerConn.uuid })).rejects.toMatchObject({ swarmCode: "attempt_not_found" });
      await expect(dsp.receivedAttempt({ ...user }, attempt.uuid, { connectionUuid })).rejects.toMatchObject({ swarmCode: "forbidden" });
      const otherAgent = (await db.agent.create({ data: { companyUuid, name: "Other", ownerUuid: userUuid } })).uuid;
      await expect(dsp.receivedAttempt({ ...agent(), actorUuid: otherAgent } as Auth, attempt.uuid, { connectionUuid })).rejects.toMatchObject({ swarmCode: "attempt_not_found" });

      const received = await dsp.receivedAttempt(agent(), attempt.uuid, { connectionUuid });
      expect(received).toMatchObject({ current: true, attempt: { status: "received" } });
      expect((await dsp.receivedAttempt(agent(), attempt.uuid, { connectionUuid })).attempt.status).toBe("received");
      await expect(ack(attempt.uuid, { readonlyEnforcement: "bogus" })).rejects.toMatchObject({ swarmCode: "invalid_plan" });

      const before = Date.now();
      const acked = await ack(attempt.uuid, { executionCapability: "none", startHead: "abc1234", worktree: { branch: "b", path: "/wt" }, cliVersion: "2.1.323" });
      expect(acked.current).toBe(true);
      const row = await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: attempt.uuid } });
      expect(row).toMatchObject({ status: "running", readonlyEnforcement: "harness_sandbox", budgetEnforcement: "advisory", credentialIsolation: "full", executionCapability: "none", startHead: "abc1234", cliVersion: "2.1.323" });
      expect(acked.attempt.cliVersion).toBe("2.1.323");
      expect(row.deadlineAt!.getTime() - row.ackAt!.getTime()).toBe(PLAN.workerTimeoutSec * 1000);
      expect(row.ackAt!.getTime()).toBeGreaterThanOrEqual(before);
      const credential = await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: attempt.workerUuid, attempt: 1 } });
      expect(credential.expiresAt.getTime()).toBe(row.deadlineAt!.getTime() + cred.WORKER_TOKEN_GRACE_MS);
      expect(await tokenOf(attempt)).toBeNull();
      // The token itself keeps working until the deadline (only the copy is scrubbed).
      expect(await cred.validateWorkerToken(raw!)).toHaveProperty("ok");
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: attempt.workerUuid } })).toMatchObject({ status: "running", worktreePath: "/wt", branch: "b", worktreeState: "active" });
      // Idempotent.
      expect((await ack(attempt.uuid)).attempt.ackAt).toBe(row.ackAt!.toISOString());
      expect((await events(run.uuid)).filter((e) => e.type === "ack")).toHaveLength(1);
      expect((await events(run.uuid)).filter((e) => e.type === "received")).toHaveLength(1);
    });

    it("an exit without delivery retries; a superseded attempt's exit is late_exit; budget_exceeded fails the worker", async () => {
      const run = await startRun();
      const a1 = await attemptOf(run.uuid, 1);
      const raw1 = await tokenOf(a1);
      await ack(a1.uuid);
      const exit = await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "daemon_restart" });
      expect(exit.outcome).toBe("retrying");
      const a2 = await attemptOf(run.uuid, 1);
      expect(a2.attempt).toBe(2);
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).toMatchObject({ status: "failed", failureReason: "daemon_restart" });
      expect(await cred.validateWorkerToken(raw1!)).toMatchObject({ reason: "revoked" });
      // The old attempt's exit again → late_exit, once.
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "killed" })).outcome).toBe("late_exit");
      await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "killed" });
      expect((await events(run.uuid)).filter((e) => e.type === "late_exit")).toHaveLength(1);
      // Second worker exits over budget: no retry.
      const b1 = await attemptOf(run.uuid, 2);
      await ack(b1.uuid);
      expect((await dsp.reportAttemptExit(agent(), b1.uuid, { connectionUuid, exitReason: "budget_exceeded", detail: { costUsd: 0.0058, usageTokens: -1 } })).outcome).toBe("failed");
      // The daemon-reported cost is logged on the end event; invalid numbers are dropped.
      const budgetEnd = (await events(run.uuid)).find((e) => e.type === "attempt_exited" && e.workerUuid === b1.workerUuid);
      expect(budgetEnd?.payload).toMatchObject({ costUsd: 0.0058, reason: "budget_exceeded" });
      expect(budgetEnd?.payload).not.toHaveProperty("usageTokens");
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: b1.workerUuid } })).toMatchObject({ status: "failed", failureReason: "budget_exceeded" });
      // A delivered attempt's exit is a plain attempt_exited.
      await ack(a2.uuid);
      const w1 = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a2.workerUuid } });
      await svc.deliver({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: w1.uuid, attempt: 2 } }, { outcome: "succeeded", summary: "ok", dedupeKey: "k" });
      expect((await dsp.reportAttemptExit(agent(), a2.uuid, { connectionUuid, exitReason: "exited", pidGone: true })).outcome).toBe("exited");
      expect((await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).status).toBe("aggregating");
      // Ack of an attempt that is no longer current tells the daemon to stop.
      expect((await ack(a1.uuid)).current).toBe(false);
    });

    it("a writable retry waits for the previous attempt's confirmed exit", async () => {
      const run = await startRun(WRITABLE);
      const a1 = await attemptOf(run.uuid, 1);
      expect(run.workers[0].branch).toMatch(/^chorus\/swarm\/[0-9a-f]{8}\/w1$/);
      await ack(a1.uuid);
      const later = new Date(Date.now() + 2 * MIN);
      await touch(later);
      await db.swarmAttempt.updateMany({ where: { runUuid: run.uuid }, data: { lastHeartbeatAt: new Date(Date.now() - 1000) } });
      // Worker 1's heartbeat stalls; worker 2 keeps heartbeating.
      await db.swarmAttempt.updateMany({ where: { uuid: { not: a1.uuid }, runUuid: run.uuid }, data: { lastHeartbeatAt: later } });
      const swept = await dsp.sweepSwarm({ now: later });
      expect(swept.timedOut).toBe(1);
      const w1 = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } });
      expect(w1).toMatchObject({ status: "retrying", currentAttempt: 1 });
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).toMatchObject({ status: "timed_out", failureReason: "heartbeat_stalled", exitConfirmedAt: null });
      expect(controls.some((c) => c.command === "interrupt" && c.entityType === "swarm_worker" && c.entityUuid === a1.workerUuid && c.sessionId === a1.sessionId)).toBe(true);
      expect((await events(run.uuid)).some((e) => e.type === "heartbeat_stalled")).toBe(true);
      // Not dispatched while the old writer may still be alive.
      await dsp.dispatchPending(companyUuid, run.uuid, { now: later });
      await dsp.sweepSwarm({ now: later });
      expect(await db.swarmAttempt.count({ where: { workerUuid: a1.workerUuid } })).toBe(1);
      // The daemon confirms the exit: attempt 2 is dispatched at once.
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "killed", pidGone: true })).outcome).toBe("late_exit");
      expect(await db.swarmAttempt.count({ where: { workerUuid: a1.workerUuid } })).toBe(2);
      expect((await attemptOf(run.uuid, 1)).attempt).toBe(2);
    });
  });

  describe("read-only HEAD drift (harden-swarm-dispatch-resilience D8)", () => {
    const FULL_A = "abc1234".padEnd(40, "0");
    const FULL_B = "def5678".padEnd(40, "0");
    const drift = async (runUuid: string) => (await events(runUuid)).filter((e) => e.type.startsWith("readonly_head_"));

    it("with baseSha: one readonly_head_mismatch per attempt that read another commit; a prefix match or no HEAD records nothing", async () => {
      const run = await startRun({ ...PLAN, baseSha: "abc1234" });
      expect(run.baseSha).toBe("abc1234");
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      await ack(a1.uuid, { startHead: FULL_A });
      await ack(b1.uuid, { startHead: FULL_B });
      const events1 = await drift(run.uuid);
      expect(events1).toHaveLength(1);
      expect(events1[0]).toMatchObject({ type: "readonly_head_mismatch", workerUuid: b1.workerUuid, attempt: 1 });
      expect(events1[0].payload).toMatchObject({ expected: "abc1234", actual: FULL_B, executorAgentUuid: agentUuid, attempt: 1 });
      // The worker is never failed; the detail carries the per-worker hint.
      const detail = await svc.getRun({ ...user }, run.uuid);
      expect(detail.workers.map((w) => w.status)).toEqual(["running", "running"]);
      expect(detail.workers[1].headMismatch).toEqual({ expected: "abc1234", actual: FULL_B });
      expect(detail.workers[0].headMismatch).toBeUndefined();
    });

    it("without baseSha: one readonly_head_divergence listing each HEAD with its workers, in either ack order; no mismatch", async () => {
      for (const order of [[1, 2], [2, 1]]) {
        const run = await startRun();
        const attempts = { 1: await attemptOf(run.uuid, 1), 2: await attemptOf(run.uuid, 2) } as Record<number, { uuid: string; workerUuid: string }>;
        const heads: Record<number, string> = { 1: FULL_A, 2: FULL_B };
        await ack(attempts[order[0]].uuid, { startHead: heads[order[0]] });
        expect(await drift(run.uuid)).toHaveLength(0);
        await ack(attempts[order[1]].uuid, { startHead: heads[order[1]] });
        const found = await drift(run.uuid);
        expect(found.map((e) => e.type)).toEqual(["readonly_head_divergence"]);
        const listed = (found[0].payload as { heads: Array<{ head: string; workerUuids: string[] }> }).heads;
        expect(Object.fromEntries(listed.map((h) => [h.head, h.workerUuids]))).toEqual({
          [FULL_A]: [attempts[1].workerUuid], [FULL_B]: [attempts[2].workerUuid],
        });
        expect((await svc.getRun({ ...user }, run.uuid)).headDivergence).toHaveLength(2);
      }
    });

    it("an attempt reporting no HEAD (older daemon / not a git repo) is skipped", async () => {
      const run = await startRun({ ...PLAN, baseSha: "abc1234" });
      await ack((await attemptOf(run.uuid, 1)).uuid);
      await ack((await attemptOf(run.uuid, 2)).uuid, { startHead: "not-a-sha" });
      expect(await drift(run.uuid)).toHaveLength(0);
    });
  });

  describe("writable worktrees", () => {
    it("ack records worker, base SHA, branch, path and startHead; worktree_busy is an event and retries", async () => {
      const run = await startRun(WRITABLE);
      const a1 = await attemptOf(run.uuid, 1);
      const branch = run.workers[0].branch!;
      const path = `/repo/.chorus/swarm-worktrees/${run.uuid.slice(0, 8)}/1`;
      await ack(a1.uuid, { startHead: "abcdef1234567", worktree: { workerUuid: a1.workerUuid, baseSha: "abcdef1234567", branch, path } });
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).toMatchObject({ startHead: "abcdef1234567" });
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).toMatchObject({ branch, worktreePath: path, worktreeState: "active" });
      const ackEvent = (await events(run.uuid)).find((e) => e.type === "ack" && e.workerUuid === a1.workerUuid);
      expect(ackEvent?.payload).toMatchObject({ worktree: { workerUuid: a1.workerUuid, baseSha: "abcdef1234567", branch, path, startHead: "abcdef1234567" } });
      // An exit without a delivery has nothing to verify.
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "crashed", pidGone: true })).verify).toBeNull();
      const a2 = await attemptOf(run.uuid, 1);
      expect(a2.attempt).toBe(2);
      const busy = await dsp.reportAttemptExit(agent(), a2.uuid, { connectionUuid, exitReason: "worktree_busy", pidGone: true });
      expect(busy.outcome).toBe("failed"); // maxAttemptsPerWorker = 2: attempts exhausted
      expect((await events(run.uuid)).filter((e) => e.type === "worktree_busy")).toHaveLength(1);
    });

    it("delivered SHAs are verified by the daemon after exit; finalize cites / merges only verified ones", async () => {
      const run = await startRun(WRITABLE);
      const [w1, w2] = run.workers;
      const start = "abcdef1234567";
      const full = (c: string) => c.repeat(40).slice(0, 40);
      const workerAuth = (w: { uuid: string; index: number }) =>
        ({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: w.uuid, attempt: 1, workerIndex: w.index } });
      const [a1, a2] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      await ack(a1.uuid, { startHead: start });
      await ack(a2.uuid, { startHead: start });
      // W1: a bogus commitSha with the worker's flag set to true.
      const d1 = (await svc.deliver(workerAuth(w1), { outcome: "succeeded", summary: "a", commitSha: "deadbee1", descendsFromStartHead: true, dedupeKey: "1" })).delivery;
      // W2: a real commit that is NOT the HEAD at exit (the worker committed more afterwards).
      const d2 = (await svc.deliver(workerAuth(w2), { outcome: "succeeded", summary: "b", commitSha: "bbbbbbb", descendsFromStartHead: true, dedupeKey: "2" })).delivery;
      expect([d1.shaVerification, d2.shaVerification]).toEqual(["pending", "pending"]);
      const exit1 = await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "exited", pidGone: true });
      expect(exit1.verify).toEqual({ deliveryUuid: d1.uuid, commitSha: "deadbee1", startHead: start, branch: w1.branch });
      // Idempotent: a repeated exit (the daemon's verify POST was lost; its restart reconcile
      // re-sends the exit) names the still-pending verify again.
      const exit1Again = await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "daemon_restart", pidGone: true });
      expect(exit1Again).toMatchObject({ outcome: "exited", verify: exit1.verify });
      // REST: the daemon could not resolve the SHA in the worktree → unverified.
      const post = (attemptUuid: string, body: unknown) => routes.verify.POST(
        req(`/api/daemon/swarm-attempts/${attemptUuid}/verify`, { method: "POST", bearer: apiKey, body }), params(attemptUuid));
      const v1 = await json(await post(a1.uuid, { connectionUuid, deliveryUuid: d1.uuid, resolvedSha: null, descendsFromStartHead: false, onBranch: false, reason: "sha_not_found" }));
      expect(v1.body.data).toMatchObject({ shaVerification: "unverified", changed: true });
      // decided once: a later contradicting report changes nothing
      expect((await dsp.verifyDeliverySha(agent(), a1.uuid, { connectionUuid, deliveryUuid: d1.uuid, resolvedSha: full("deadbee1"), descendsFromStartHead: true, onBranch: true })))
        .toMatchObject({ shaVerification: "unverified", changed: false });
      // once decided, a further exit has nothing left to verify
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "daemon_restart", pidGone: true })).verify).toBeNull();
      expect((await post(a1.uuid, { connectionUuid })).status).toBe(400);
      expect((await post(a1.uuid, { connectionUuid: "other", deliveryUuid: d1.uuid })).status).toBe(404);
      const exit2 = await dsp.reportAttemptExit(agent(), a2.uuid, { connectionUuid, exitReason: "exited", pidGone: true });
      expect(exit2.verify?.commitSha).toBe("bbbbbbb");
      // A resolved SHA that is not the delivered one (e.g. the HEAD at exit) never verifies it.
      await expect(dsp.verifyDeliverySha(agent(), a2.uuid, { connectionUuid, deliveryUuid: "nope", resolvedSha: full("b") }))
        .rejects.toMatchObject({ swarmCode: "not_found" });
      expect(await dsp.verifyDeliverySha(agent(), a2.uuid, { connectionUuid, deliveryUuid: d2.uuid, resolvedSha: full("b"), descendsFromStartHead: true, onBranch: true }))
        .toMatchObject({ shaVerification: "verified" });
      const evs = await events(run.uuid);
      expect(evs.find((e) => e.type === "delivery_unverified")).toMatchObject({ workerUuid: w1.uuid, payload: { reasons: expect.arrayContaining(["sha_not_found"]) } });
      expect(evs.find((e) => e.type === "delivery_verified")).toMatchObject({ workerUuid: w2.uuid, payload: { resolvedSha: full("b") } });
      const deliveries = await svc.listDeliveries(user, run.uuid);
      expect(deliveries.map((d) => [d.shaVerification, d.verifiedSha])).toEqual([["unverified", null], ["verified", full("b")]]);
      // finalize: the unverified delivery is neither citable nor mergeable.
      await expect(svc.finalizeRun(agent(), run.uuid, { status: "completed", summary: [{ text: "t", deliveryUuid: d1.uuid, attempt: 1, sha: "deadbee1" }] }))
        .rejects.toThrow(/not verified/);
      await expect(svc.finalizeRun(agent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: w1.uuid, sha: full("deadbee1") }] }))
        .rejects.toThrow(/no daemon-verified commit/);
      // W2 committed again after delivering: the branch tip is not the verified commit.
      await expect(svc.finalizeRun(agent(), run.uuid, { status: "completed", summary: [], merged: [{ workerUuid: w2.uuid, sha: full("c") }] }))
        .rejects.toThrow(/not its verified commit/);
      const done = await svc.finalizeRun(agent(), run.uuid, {
        status: "partially_failed", summary: [{ text: "w2", deliveryUuid: d2.uuid, attempt: 1, sha: "bbbbbbb" }], merged: [{ workerUuid: w2.uuid, sha: full("b") }],
      });
      expect(done.status).toBe("partially_failed");
      expect(done.workers.find((w) => w.uuid === w2.uuid)?.worktreeState).toBe("merged");
    });

    it("a mismatched resolved SHA, a non-descendant or an off-branch commit is unverified", async () => {
      const run = await startRun(WRITABLE);
      const cases = [
        { resolvedSha: "c".repeat(40), descendsFromStartHead: true, onBranch: true, reason: "sha_not_found" },
        { resolvedSha: "a".repeat(40), descendsFromStartHead: false, onBranch: true, reason: "not_descendant_of_start_head" },
        { resolvedSha: "a".repeat(40), descendsFromStartHead: true, onBranch: false, reason: "not_on_worker_branch" },
      ];
      for (const [i, w] of run.workers.entries()) {
        const a = await attemptOf(run.uuid, w.index);
        await ack(a.uuid, { startHead: "abcdef1234567" });
        const { delivery } = await svc.deliver({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: w.uuid, attempt: 1 } },
          { outcome: "succeeded", summary: "s", commitSha: "aaaaaaa", descendsFromStartHead: true, dedupeKey: `x${i}` });
        const { reason, ...check } = cases[i];
        expect(await dsp.verifyDeliverySha(agent(), a.uuid, { connectionUuid, deliveryUuid: delivery.uuid, ...check })).toMatchObject({ shaVerification: "unverified" });
        expect((await events(run.uuid)).filter((e) => e.type === "delivery_unverified").at(-1)?.payload).toMatchObject({ reasons: expect.arrayContaining([reason]) });
      }
    });

    it("not_a_git_repo fails the worker without a retry", async () => {
      const run = await startRun(WRITABLE);
      const a1 = await attemptOf(run.uuid, 1);
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "not_a_git_repo", pidGone: true })).outcome).toBe("failed");
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).toMatchObject({ status: "failed", failureReason: "not_a_git_repo" });
    });

    it("worktree_dirty and start_head_diverged fail the worker without burning its attempts", async () => {
      for (const reason of ["worktree_dirty", "start_head_diverged"]) {
        const run = await startRun(WRITABLE);
        const a1 = await attemptOf(run.uuid, 1);
        expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: reason, pidGone: true })).outcome).toBe("failed");
        expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).toMatchObject({ status: "failed", failureReason: reason, currentAttempt: 1 });
        expect(await db.swarmAttempt.count({ where: { workerUuid: a1.workerUuid } })).toBe(1);
      }
    });

    it("chorus-mode daemon (swarmReadonlyOnly): writable is refused at start, never dispatched, and its exit is not retried", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", "swarmReadonlyOnly"] } });
      // Start: a writable plan whose only capable daemon is readonly-only is refused up front.
      await expect(startRun(WRITABLE)).rejects.toMatchObject({ swarmCode: "writable_requires_yolo", status: 409 });
      expect(await db.swarmRun.count({ where: { companyUuid } })).toBe(0);
      // Readonly still runs on it.
      expect((await startRun()).workers.every((w) => w.status === "dispatched")).toBe(true);
      // Eligibility tells the UI.
      const elig = await json(await routes.eligibility.GET(req(`/api/swarm-runs/eligibility?targetType=task&targetUuid=${taskUuid}`, { asUser: true }), params("")));
      expect(elig.body.data).toMatchObject({ eligible: true, capableDaemon: true, writableAvailable: false, connection: { readonlyOnly: true } });
      // A writable run already fixed on this place (the daemon reconnected in chorus mode):
      // its undispatched workers fail writable_requires_yolo instead of being dispatched.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"] } });
      const run = await startRun(WRITABLE);
      const a1 = await attemptOf(run.uuid, 1);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", "swarmReadonlyOnly"] } });
      // Defence in depth: the daemon refused the attempt; the reason is not retryable.
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "writable_requires_yolo", pidGone: true })).outcome).toBe("failed");
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).toMatchObject({ status: "failed", failureReason: "writable_requires_yolo" });
      expect(dsp.NON_RETRYABLE_EXIT_REASONS.has("writable_requires_yolo")).toBe(true);
      const w2 = await db.swarmWorker.findFirstOrThrow({ where: { runUuid: run.uuid, index: 2 } });
      await db.swarmAttempt.updateMany({ where: { workerUuid: w2.uuid }, data: { status: "lost", endedAt: new Date(), exitConfirmedAt: new Date() } });
      await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { status: "retrying" } });
      const before = await db.swarmAttempt.count({ where: { runUuid: run.uuid } });
      expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid } })).toBe(before);
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: w2.uuid } })).toMatchObject({ status: "failed", failureReason: "writable_requires_yolo" });
      // A yolo connection in the fixed place is used instead of the chorus-mode one.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"] } });
      const yolo = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "codex", status: "online", host: "box", cwd: "/repo", lastSeenAt: new Date(Date.now() - 1000), capabilities: ["swarmWorker"],
      } });
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", "swarmReadonlyOnly"], lastSeenAt: new Date() } });
      const fixed = await db.swarmRun.findFirstOrThrow({ where: { uuid: run.uuid } });
      expect((await dsp.findExecutionConnection(fixed))?.uuid).toBe(yolo.uuid);
      expect((await dsp.findExecutionConnection({ ...fixed, mode: "readonly" }))?.uuid).toBe(connectionUuid);
    });

    it("worktree report: removed only after merged; retained writes worktree_retained once; main agent only", async () => {
      const run = await startRun(WRITABLE);
      const [w1, w2] = run.workers;
      await db.swarmWorker.updateMany({ where: { runUuid: run.uuid }, data: { worktreePath: "/w", worktreeState: "active" } });
      await expect(dsp.reportWorktreeState(agent(), w1.uuid, { state: "removed" })).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      await expect(dsp.reportWorktreeState(agent(), w1.uuid, { state: "gone" })).rejects.toMatchObject({ swarmCode: "invalid_plan" });
      await expect(dsp.reportWorktreeState(user, w1.uuid, { state: "retained" })).rejects.toMatchObject({ swarmCode: "forbidden" });
      const stranger = { ...agent(), actorUuid: "someone-else" } as Auth;
      await expect(dsp.reportWorktreeState(stranger, w1.uuid, { state: "retained" })).rejects.toMatchObject({ swarmCode: "not_found" });
      await db.swarmWorker.update({ where: { uuid: w1.uuid }, data: { worktreeState: "merged" } });
      expect(await dsp.reportWorktreeState(agent(), w1.uuid, { state: "removed" })).toMatchObject({ worktreeState: "removed", changed: true });
      expect(await dsp.reportWorktreeState(agent(), w1.uuid, { state: "removed" })).toMatchObject({ changed: false });
      await expect(dsp.reportWorktreeState(agent(), w1.uuid, { state: "retained" })).rejects.toMatchObject({ swarmCode: "invalid_transition" });
      // REST: the daemon keeps a dirty / unmerged worktree and lists it as retained.
      const post = (body: unknown, bearer = apiKey) => routes.worktree.POST(
        req(`/api/daemon/swarm-workers/${w2.uuid}/worktree`, { method: "POST", bearer, body }), params(w2.uuid));
      expect((await json(await post({ state: "retained", reason: "dirty" }))).body.data).toMatchObject({ worktreeState: "retained", changed: true });
      expect((await json(await post({ state: "retained", reason: "dirty" }))).body.data).toMatchObject({ changed: false });
      expect((await post({})).status).toBe(400);
      const retained = (await events(run.uuid)).filter((e) => e.type === "worktree_retained");
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({ workerUuid: w2.uuid, payload: { reason: "dirty", path: "/w", from: "active" } });
    });
  });

  // ===== Sweeper =====

  describe("sweeper rules", () => {
    it("never times out a received attempt queued behind a long worker on a reachable connection", async () => {
      const run = await startRun();
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      await dsp.receivedAttempt(agent(), a1.uuid, { connectionUuid });
      await dsp.receivedAttempt(agent(), b1.uuid, { connectionUuid });
      await ack(a1.uuid); // maxConcurrency 1: W1 runs, W2 waits received
      // Spec "Queued attempt waits behind a long worker": W1 keeps heartbeating far beyond the
      // run's dispatchWaitSec (30 min) and its own timeout; W2 stays queued, never timed out.
      for (const minutes of [5, 11, 30, 45]) {
        const now = new Date(Date.now() + minutes * MIN);
        await touch(now);
        await db.swarmAttempt.update({ where: { uuid: a1.uuid }, data: { lastHeartbeatAt: now, deadlineAt: new Date(now.getTime() + MIN) } });
        expect(await dsp.sweepSwarm({ now })).toMatchObject({ lost: 0, timedOut: 0 });
      }
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: b1.uuid } })).toMatchObject({ status: "received", deadlineAt: null });
      // When it finally starts, its deadline counts from its own start.
      const acked = await ack(b1.uuid);
      expect(new Date(acked.attempt.deadlineAt!).getTime() - new Date(acked.attempt.ackAt!).getTime()).toBe(PLAN.workerTimeoutSec * 1000);
    });

    it("lost (never received / unreachable) and timed-out (deadline / heartbeat) attempts retry, then fail attempts_exhausted", async () => {
      const run = await startRun();
      const a1 = await attemptOf(run.uuid, 1);
      const b1 = await attemptOf(run.uuid, 2);
      await dsp.receivedAttempt(agent(), b1.uuid, { connectionUuid });
      // 61 s later: W1 never received → lost; W2 received on a reachable connection → fine.
      let now = new Date(Date.now() + 61_000);
      await touch(now);
      expect(await dsp.sweepSwarm({ now })).toMatchObject({ lost: 1, timedOut: 0, dispatched: 1 });
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).toMatchObject({ status: "lost", failureReason: "not_received" });
      const a2 = await attemptOf(run.uuid, 1);
      expect(a2).toMatchObject({ attempt: 2, status: "dispatched" });
      expect((await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: a1.workerUuid, attempt: 1 } })).revokedAt).not.toBeNull();
      expect((await events(run.uuid)).filter((e) => e.type === "retry")).toHaveLength(1);
      // W1 attempt 2 runs past its deadline (heartbeating) → no attempts left → failed.
      await ack(a2.uuid);
      const row = await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a2.uuid } });
      now = new Date(row.deadlineAt!.getTime() + 1000);
      await touch(now);
      await db.swarmAttempt.update({ where: { uuid: a2.uuid }, data: { lastHeartbeatAt: now } });
      // W2's connection seen, but 121 s since...: make W2 unreachable by aging the connection.
      const swept = await dsp.sweepSwarm({ now });
      expect(swept.timedOut).toBe(1);
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a2.uuid } })).toMatchObject({ status: "timed_out", failureReason: "deadline_exceeded" });
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).toMatchObject({ status: "failed", failureReason: "attempts_exhausted", currentAttempt: 2 });
      // W2 (received) on a connection unseen for > 120 s → lost → retried.
      now = new Date(now.getTime() + 121_000);
      expect((await dsp.sweepSwarm({ now })).lost).toBe(1);
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: b1.uuid } })).toMatchObject({ status: "lost", failureReason: "connection_unreachable" });
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: b1.workerUuid } })).toMatchObject({ status: "retrying" });
    });

    it("classifyAttempt implements the grace rules", () => {
      const now = new Date("2026-01-01T00:10:00Z");
      const ago = (ms: number) => new Date(now.getTime() - ms);
      const seen = { lastSeenAt: ago(1000) };
      const base = { createdAt: ago(1000), receivedAt: null, ackAt: null, lastHeartbeatAt: null, deadlineAt: null };
      expect(dsp.classifyAttempt({ ...base, status: "dispatched" }, seen, now)).toBeNull();
      expect(dsp.classifyAttempt({ ...base, status: "dispatched", createdAt: ago(61_000) }, seen, now)?.reason).toBe("not_received");
      expect(dsp.classifyAttempt({ ...base, status: "received", createdAt: ago(3_600_000), receivedAt: ago(3_500_000) }, seen, now)).toBeNull();
      expect(dsp.classifyAttempt({ ...base, status: "received" }, { lastSeenAt: ago(121_000) }, now)?.reason).toBe("connection_unreachable");
      expect(dsp.classifyAttempt({ ...base, status: "received" }, null, now)?.reason).toBe("connection_unreachable");
      // Reachability never judges a started attempt.
      expect(dsp.classifyAttempt({ ...base, status: "running", ackAt: ago(1000), deadlineAt: new Date(now.getTime() + 1000) }, null, now)).toBeNull();
      expect(dsp.classifyAttempt({ ...base, status: "running", ackAt: ago(91_000) }, seen, now)?.reason).toBe("heartbeat_stalled");
      expect(dsp.classifyAttempt({ ...base, status: "running", ackAt: ago(1000), deadlineAt: ago(1) }, seen, now)?.reason).toBe("deadline_exceeded");
      expect(dsp.classifyAttempt({ ...base, status: "succeeded" }, seen, now)).toBeNull();
    });

    it("dispatch-wait clock: set at running, reset on retrying, cleared at dispatch; times out; excludes pending_confirmation", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      const proposedAt = Date.now();
      const proposed = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
      expect(proposed.workers.every((w) => w.dispatchWaitStartedAt === null)).toBe(true);
      // Confirmed 2 h later: the next sweep fails nobody.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(proposedAt + 2 * 60 * MIN));
        const confirmed = await svc.confirmPlan({ ...user }, proposed.uuid, { planVersion: 1, idempotencyKey: key() });
        expect(confirmed.workers.every((w) => new Date(w.dispatchWaitStartedAt!).getTime() === proposedAt + 2 * 60 * MIN)).toBe(true);
        expect((await dsp.sweepSwarm({ now: new Date(proposedAt + 2 * 60 * MIN + 15_000) })).waitTimeouts).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      // Past dispatchWaitSec from confirmation: no_capable_daemon_timeout, the run aggregates.
      const result = await dsp.sweepSwarm({ now: new Date(proposedAt + 2 * 60 * MIN + 1801_000) });
      expect(result.waitTimeouts).toBe(2);
      const after = await svc.getRun({ ...user }, proposed.uuid);
      expect(after.workers.map((w) => w.failureReason)).toEqual(["no_capable_daemon_timeout", "no_capable_daemon_timeout"]);
      expect(after.status).toBe("aggregating");
      // Retrying resets the clock; dispatch clears it.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"] } });
      const run = await startRun();
      const a1 = await attemptOf(run.uuid, 1);
      const now = new Date(Date.now() + 61_000);
      await touch(now);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      await dsp.sweepSwarm({ now });
      const retrying = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } });
      expect(retrying.status).toBe("retrying");
      expect(retrying.dispatchWaitStartedAt).not.toBeNull();
    });

    it("dispatch-wait timeout re-checks the CURRENT wait under the run lock (PR #667 review: selection -> dispatch / clock reset -> timeout)", async () => {
      // Waiting workers: no capable daemon, so the user start leaves both pending with a wait clock.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      const run = await startRun();
      const [w1, w2] = await db.swarmWorker.findMany({ where: { runUuid: run.uuid }, orderBy: { index: "asc" } });
      expect(w1.status).toBe("pending");
      expect(w1.dispatchWaitStartedAt).not.toBeNull();
      // The sweep "selected" both workers at this instant: their waits had elapsed.
      const selectedAt = new Date(w1.dispatchWaitStartedAt!.getTime() + 1801_000);
      const timeout = (workerUuid: string) =>
        svc.failWorker(companyUuid, workerUuid, "no_capable_daemon_timeout", svc.SYSTEM_ACTOR, { dispatchWaitExpiredAt: selectedAt });

      // Race 1: a daemon connects and W1 is dispatched between selection and the handler's lock.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"] } });
      await dsp.dispatchPending(companyUuid, run.uuid);
      const dispatched = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: w1.uuid } });
      expect(dispatched.status).toBe("dispatched");
      controls = [];
      expect(await timeout(w1.uuid)).toEqual({ changed: false, completed: false });
      expect((await db.swarmWorker.findUniqueOrThrow({ where: { uuid: w1.uuid } })).status).toBe("dispatched");
      const live = await db.swarmAttempt.findFirstOrThrow({ where: { workerUuid: w1.uuid, attempt: 1 } });
      expect(live.status).toBe("dispatched");
      expect((await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: w1.uuid, attempt: 1 } })).revokedAt).toBeNull();
      expect(controls).toEqual([]);

      // Race 2: W2 entered a NEW wait (retry clock reset) after selection: its current wait has not elapsed.
      await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { status: "retrying", waitReason: "executor_offline", dispatchWaitStartedAt: new Date(selectedAt.getTime() - 5_000) } });
      expect(await timeout(w2.uuid)).toEqual({ changed: false, completed: false });
      expect((await db.swarmWorker.findUniqueOrThrow({ where: { uuid: w2.uuid } })).status).toBe("retrying");
      expect(controls).toEqual([]);

      // harden-swarm-dispatch-resilience D1: an unclassified (legacy null) or queued wait never
      // passes the guard, however old its clock.
      await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { waitReason: null, dispatchWaitStartedAt: new Date(selectedAt.getTime() - 1801_000) } });
      expect((await timeout(w2.uuid)).changed).toBe(false);
      await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { waitReason: "queued" } });
      expect((await timeout(w2.uuid)).changed).toBe(false);
      // A genuinely expired classified wait still fails, naming the executor, reason and deadline.
      await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { waitReason: "executor_offline" } });
      expect((await timeout(w2.uuid)).changed).toBe(true);
      const failedEvent = (await events(run.uuid)).find((e) => e.type === "worker_failed" && e.workerUuid === w2.uuid);
      expect(failedEvent?.payload).toMatchObject({ waitReason: "executor_offline", deadline: "total", executorAgentUuid: w2.executorAgentUuid });
      const failed = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: w2.uuid } });
      expect(failed.status).toBe("failed");
      expect(failed.failureReason).toBe("no_capable_daemon_timeout");
    });

    it("an advisory budget overrun warns, stops dispatch and fails pending / retrying workers (ending their live attempts)", async () => {
      const run = await startRun({ ...PLAN, budgetTokens: 100 });
      const a1 = await attemptOf(run.uuid, 1);
      const b1 = await attemptOf(run.uuid, 2);
      const rawB = await tokenOf(b1);
      await ack(a1.uuid);
      await db.daemonSessionTurn.updateMany({ where: { sessionUuid: a1.daemonSessionUuid! }, data: { status: "ended", usage: { inputTokens: 90, outputTokens: 30 } } });
      // W2 is retrying with a still-active attempt (e.g. awaiting exit confirmation).
      await db.$transaction(async (tx) => {
        const locked = await svc.lockRun(tx, companyUuid, run.uuid);
        const w2 = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: b1.workerUuid } });
        await svc.transitionWorker(tx, locked, w2, "retrying", { actor: svc.SYSTEM_ACTOR, reason: "test" });
      });
      const swept = await dsp.sweepSwarm();
      expect(swept.dispatched).toBe(0);
      const evs = await events(run.uuid);
      expect(evs.filter((e) => e.type === "budget_warning")).toHaveLength(1);
      const w2 = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: b1.workerUuid } });
      expect(w2).toMatchObject({ status: "failed", failureReason: "budget_exhausted", currentAttempt: 1 });
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: b1.uuid } })).toMatchObject({ status: "failed", failureReason: "budget_exhausted" });
      expect(await cred.validateWorkerToken(rawB!)).toMatchObject({ reason: "revoked" });
      expect(controls.some((c) => c.entityUuid === b1.workerUuid)).toBe(true);
      // W1 keeps running; a second sweep warns no more.
      expect((await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } })).status).toBe("running");
      await dsp.sweepSwarm();
      expect((await events(run.uuid)).filter((e) => e.type === "budget_warning")).toHaveLength(1);
    });

    it("a retrying worker never holds a valid token for its current attempt (delivery → credential_revoked)", async () => {
      const run = await startRun();
      const a1 = await attemptOf(run.uuid, 1);
      const raw = await tokenOf(a1);
      await ack(a1.uuid);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      const now = new Date(Date.now() + 2 * MIN);
      await touch(now);
      await db.swarmAttempt.updateMany({ where: { runUuid: run.uuid, uuid: { not: a1.uuid } }, data: { lastHeartbeatAt: now } });
      await dsp.sweepSwarm({ now });
      const worker = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a1.workerUuid } });
      expect(worker).toMatchObject({ status: "retrying", currentAttempt: 1 });
      const validation = await cred.validateWorkerToken(raw!);
      expect(validation).toMatchObject({ reason: "revoked" });
      const credential = await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: a1.workerUuid, attempt: 1 } });
      await expect(svc.deliver({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: worker.uuid, attempt: 1, credentialUuid: credential.uuid } },
        { outcome: "succeeded", summary: "late", dedupeKey: "r" })).rejects.toMatchObject({ swarmCode: "credential_revoked" });
      // Over REST it is a 401 with one metadata-only stale event.
      const response = await routes.wDeliver.POST(req("/api/swarm-worker/deliver", { method: "POST", bearer: raw!, body: { outcome: "succeeded", summary: "x", dedupeKey: "y" } }), params(""));
      expect(response.status).toBe(401);
      expect((await events(run.uuid)).filter((e) => e.type === "delivery_rejected_stale")).toHaveLength(1);
      expect(await db.swarmDelivery.count({ where: { runUuid: run.uuid } })).toBe(0);
    });

    it("completion outbox: an offline main agent gets exactly one wake turn once its daemon reconnects", async () => {
      const run = await startRun();
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      await ack(a1.uuid);
      await ack(b1.uuid);
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      for (const [i, a] of [[1, a1], [2, b1]] as const) {
        const w = await db.swarmWorker.findUniqueOrThrow({ where: { uuid: a.workerUuid } });
        await svc.deliver({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: w.uuid, attempt: 1, workerIndex: i } }, { outcome: "succeeded", summary: "ok", dedupeKey: `d${i}` });
      }
      const turnsFor = () => db.daemonSessionTurn.count({ where: { trigger: "swarm_run_completed", session: { companyUuid } } });
      const completed = async () => (await events(run.uuid)).find((e) => e.type === "completed")!;
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "agent" } })).toBe(1);
      expect(await turnsFor()).toBe(0);
      expect((await completed()).wakeDeliveredAt).toBeNull();
      // Offline: the sweeper keeps it open and creates nothing.
      expect((await dsp.sweepSwarm({ now: new Date(Date.now() + 10_000) })).completions).toBe(0);
      expect(await svc.deliverCompletion(companyUuid, run.uuid)).toMatchObject({ delivered: false, awaitingDaemon: true });
      expect(await turnsFor()).toBe(0);
      // Reconnect → the next sweep creates the one turn and closes the outbox entry.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      expect((await dsp.sweepSwarm({ now: new Date(Date.now() + 10_000) })).completions).toBe(1);
      expect(await turnsFor()).toBe(1);
      expect((await completed()).wakeDeliveredAt).not.toBeNull();
      await dsp.sweepSwarm({ now: new Date(Date.now() + 20_000) });
      expect(await turnsFor()).toBe(1);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "agent" } })).toBe(1);
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_run_completed", recipientType: "user" } })).toBe(1);
      expect(controls.some((c) => c.command === "deliver_turn")).toBe(true);
    });

    it("completion while worker turns still run reports them as unreported; their later usage reaches the drawer and modal", async () => {
      const run = await startRun();
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      const advance = async (attempt: { sessionId: string; daemonSessionUuid: string | null }, body: Record<string, unknown>) => {
        const turn = await db.daemonSessionTurn.findFirstOrThrow({ where: { sessionUuid: attempt.daemonSessionUuid! } });
        return json(await routes.turnAdvance.POST(req("/api/daemon/turn-advance", {
          method: "POST", bearer: apiKey, body: { connectionUuid, sessionId: attempt.sessionId, turnUuid: turn.uuid, ...body },
        }), params("")));
      };
      for (const attempt of [a1, b1]) {
        await ack(attempt.uuid);
        expect((await advance(attempt, { status: "running" })).status).toBe(200);
      }
      // The live order: the last delivery is accepted and the completion fires while both
      // worker turns are still running (their usage arrives with the terminal advance).
      for (const [i, a] of [[1, a1], [2, b1]] as const) {
        await svc.deliver({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: a.workerUuid, attempt: 1, workerIndex: i } },
          { outcome: "succeeded", summary: "ok", dedupeKey: `u${i}` });
      }
      const wake = await db.notification.findFirstOrThrow({ where: { companyUuid, action: "swarm_run_completed", recipientType: "agent" } });
      expect(wake.message).toContain("Known usage 0 tokens across 0 turns, 2 turns not reported.");
      const atCompletion = await svc.getRun({ ...user }, run.uuid);
      expect(atCompletion.status).toBe("aggregating");
      expect(atCompletion.usage).toEqual({
        knownInputTokens: 0, knownOutputTokens: 0, knownCacheReadTokens: 0, knownCacheCreationTokens: 0,
        knownTotalTokens: 0, budgetCountedTokens: 0, reportedTurns: 0, unreportedTurns: 2,
      });
      expect(atCompletion.workerUsage[a1.workerUuid]).toMatchObject({ reportedTurns: 0, unreportedTurns: 1 });

      // ~4 s later the worker turns end and report usage: each advance re-announces the run.
      const changes: Array<{ entityType: string; entityUuid: string }> = [];
      const listener = (event: { entityType: string; entityUuid: string }) => { changes.push(event); };
      eventBus.on("change", listener);
      try {
        const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 900, cacheCreationTokens: null, model: "m", source: "claude_code" });
        expect((await advance(a1, { status: "ended", usage: usage(20_000, 1_200) })).status).toBe(200);
        expect((await advance(b1, { status: "ended", usage: usage(19_500, 1_300) })).status).toBe(200);
      } finally {
        eventBus.off("change", listener);
      }
      expect(changes.filter((c) => c.entityType === "swarm_run" && c.entityUuid === run.uuid)).toHaveLength(2);
      const later = await svc.getRun({ ...user }, run.uuid);
      // Known totals include the prompt-cache tokens, which are also reported apart.
      expect(later.usage).toEqual({
        knownInputTokens: 39_500, knownOutputTokens: 2_500, knownCacheReadTokens: 1_800, knownCacheCreationTokens: 0,
        knownTotalTokens: 43_800, budgetCountedTokens: 42_000, reportedTurns: 2, unreportedTurns: 0,
      });
      expect(later.workerUsage[a1.workerUuid]).toMatchObject({ knownTotalTokens: 22_100, knownCacheReadTokens: 900, reportedTurns: 1, unreportedTurns: 0 });
      expect(later.workerUsage[b1.workerUuid]).toMatchObject({ knownTotalTokens: 21_700, knownCacheReadTokens: 900, reportedTurns: 1, unreportedTurns: 0 });
      const drawer = (await svc.listRunsForIdea({ ...user }, ideaUuid)).find((r) => r.uuid === run.uuid)!;
      expect(drawer.usage).toEqual(later.usage);
    });

    it("runSwarmSweepTick skips while this process is sweeping and uses the injected lock", async () => {
      const lockCalls: number[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const lock = async <T,>(fn: () => Promise<T>) => {
        lockCalls.push(1);
        await gate;
        return { acquired: true as const, value: await fn() };
      };
      const first = dsp.runSwarmSweepTick(lock);
      const second = await dsp.runSwarmSweepTick(lock);
      expect(second).toEqual({ acquired: false, reason: "busy" });
      release();
      expect(await first).toMatchObject({ acquired: true });
      expect(lockCalls).toHaveLength(1);
      expect(await dsp.runSwarmSweepTick(async () => ({ acquired: false }))).toEqual({ acquired: false });
    });
  });

  // ===== Review fixes (swarm run 4eb5cf33) =====

  describe("review fixes: queue stall, token at rest, sweeper scaling", () => {
    it("a received attempt on a wedged connection (nothing acks, heartbeats or exits) is eventually lost queue_stalled", async () => {
      const run = await startRun();
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      await dsp.receivedAttempt(agent(), a1.uuid, { connectionUuid });
      await dsp.receivedAttempt(agent(), b1.uuid, { connectionUuid });
      const received = (await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: b1.uuid } })).receivedAt!.getTime();
      // The connection stays reachable, but its queue never starts anything.
      const window = PLAN.workerTimeoutSec * 1000 + dsp.QUEUE_STALL_GRACE_MS;
      let now = new Date(received + window - 5_000);
      await touch(now);
      // ~15 min with no progress at all, still inside the no-progress window: not lost.
      expect(await dsp.sweepSwarm({ now })).toMatchObject({ lost: 0, timedOut: 0 });
      now = new Date(received + window + 5_000);
      await touch(now);
      expect(await dsp.sweepSwarm({ now })).toMatchObject({ lost: 2, timedOut: 0 });
      for (const a of [a1, b1]) {
        expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a.uuid } })).toMatchObject({ status: "lost", failureReason: "queue_stalled" });
        expect(await tokenOf(a)).toBeNull();
      }
      expect((await attemptOf(run.uuid, 1)).attempt).toBe(2);
    });

    it("queue_stalled counts from the connection's last progress, never from the attempt's queue position", async () => {
      const t0 = new Date("2026-01-01T00:00:00Z");
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const received = { status: "received", createdAt: t0, receivedAt: t0, ackAt: null, lastHeartbeatAt: null, deadlineAt: null };
      const window = 600_000 + dsp.QUEUE_STALL_GRACE_MS;
      const seen = (now: Date) => ({ lastSeenAt: now });
      // Another attempt on the connection heartbeated 1 min ago: the queue is moving.
      let now = at(10 * window);
      expect(dsp.classifyAttempt(received, seen(now), now, { lastProgressAt: at(10 * window - 60_000), maxWorkerTimeoutSec: 600 })).toBeNull();
      // No progress since receipt for longer than the longest active timeout + grace: wedged.
      now = at(window + 1);
      expect(dsp.classifyAttempt(received, seen(now), now, { lastProgressAt: null, maxWorkerTimeoutSec: 600 })?.reason).toBe("queue_stalled");
      // A longer-running active worker on the same connection widens the window.
      expect(dsp.classifyAttempt(received, seen(now), now, { lastProgressAt: null, maxWorkerTimeoutSec: 3600 })).toBeNull();
      // Without queue context (callers that only judge reachability) a queued attempt is never lost.
      expect(dsp.classifyAttempt(received, seen(now), now)).toBeNull();
    });

    it("cache reads never count against the run budget (the daemon probe excludes them too)", async () => {
      const run = await startRun({ ...PLAN, budgetTokens: 1_000 });
      const a1 = await attemptOf(run.uuid, 1);
      const b1 = await attemptOf(run.uuid, 2);
      await ack(a1.uuid);
      await db.daemonSessionTurn.updateMany({
        where: { sessionUuid: a1.daemonSessionUuid! },
        data: { status: "ended", usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 50_000, cacheCreationTokens: 200, source: "claude_code" } },
      });
      await db.$transaction(async (tx) => {
        const locked = await svc.lockRun(tx, companyUuid, run.uuid);
        const w2 = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: b1.workerUuid } });
        await svc.transitionWorker(tx, locked, w2, "retrying", { actor: svc.SYSTEM_ACTOR, reason: "test" });
      });
      await dsp.sweepSwarm();
      expect((await events(run.uuid)).filter((e) => e.type === "budget_warning")).toHaveLength(0);
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: b1.workerUuid } })).not.toMatchObject({ failureReason: "budget_exhausted" });
      const detail = await svc.getRun({ ...user }, run.uuid);
      expect(detail.usage).toMatchObject({ knownTotalTokens: 50_600, budgetCountedTokens: 600, knownCacheReadTokens: 50_000 });
      // Counted tokens past the budget do stop it.
      await db.daemonSessionTurn.updateMany({
        where: { sessionUuid: a1.daemonSessionUuid! },
        data: { usage: { inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheCreationTokens: 200, source: "claude_code" } },
      });
      await dsp.sweepSwarm();
      expect((await events(run.uuid)).find((e) => e.type === "budget_warning")).toMatchObject({ payload: { budgetCountedTokens: 1_200, budgetTokens: 1_000 } });
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: b1.workerUuid } })).toMatchObject({ status: "failed", failureReason: "budget_exhausted" });
    });

    it("never shows the chw_ token in a session / turn view; scrubs it on cancel, lost and timeout, keeps it for the daemon", async () => {
      const { getSessionDetail, getSessionTurns, getPendingTurnsForConnection } = await import("@/services/daemon-session.service");
      const run = await startRun();
      const [a1, b1] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      const raw = await tokenOf(a1);
      expect(raw).toMatch(/^chw_/);
      // Before ack: owner-facing reads are redacted, the daemon's pending-turns read is not.
      const detail = await getSessionDetail({ ...user }, a1.daemonSessionUuid!);
      const turns = await getSessionTurns({ ...user }, a1.daemonSessionUuid!);
      expect(JSON.stringify(detail)).not.toContain("chw_");
      expect(JSON.stringify(turns)).not.toContain("chw_");
      expect(turns![0].operationPayload).toMatchObject({ swarm: { attemptUuid: a1.uuid, token: null } });
      const response = await json(await (await import("@/app/api/daemon-sessions/[sessionUuid]/route")).GET(
        req(`/api/daemon-sessions/${a1.daemonSessionUuid}`, { asUser: true }), { params: Promise.resolve({ sessionUuid: a1.daemonSessionUuid! }) },
      ));
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain("chw_");
      const pending = await getPendingTurnsForConnection({ companyUuid, agentUuid, connectionUuid, operationProtocol: true });
      expect(JSON.stringify(pending)).toContain(raw!);
      // Cancel (before any ack) scrubs the stored token.
      await svc.cancelWorker(user, a1.workerUuid);
      expect(await tokenOf(a1)).toBeNull();
      // Lost (never received) scrubs it too.
      const now = new Date(Date.now() + 61_000);
      await touch(now);
      expect(await tokenOf(b1)).toMatch(/^chw_/);
      expect((await dsp.sweepSwarm({ now })).lost).toBe(1);
      expect(await tokenOf(b1)).toBeNull();
      // Timeout: the retry's token is scrubbed when its deadline passes (after ack it is gone already).
      const b2 = await attemptOf(run.uuid, 2);
      expect(await tokenOf(b2)).toMatch(/^chw_/);
      await db.swarmAttempt.update({ where: { uuid: b2.uuid }, data: { status: "running", ackAt: now, lastHeartbeatAt: now, deadlineAt: new Date(now.getTime() + 1000) } });
      const later = new Date(now.getTime() + 2000);
      await touch(later);
      expect((await dsp.sweepSwarm({ now: later })).timedOut).toBe(1);
      expect(await tokenOf(b2)).toBeNull();
    });

    it("a backlog of healthy rows beyond the per-tick limit never hides an actionable attempt or an elapsed dispatch wait", async () => {
      const run = await startRun();
      const old = new Date(Date.now() - 60 * MIN);
      const now = new Date();
      // SWEEP_BATCH_LIMIT + 5 healthy running attempts, all OLDER than the actionable one.
      const filler = dsp.SWEEP_BATCH_LIMIT + 5;
      await db.swarmAttempt.createMany({
        data: Array.from({ length: filler }, (_, i) => ({
          companyUuid, runUuid: run.uuid, workerUuid: `filler-${i}`, attempt: 1, sessionId: `swarm:filler-${i}:1`, connectionUuid,
          status: "running", ackAt: now, lastHeartbeatAt: now, deadlineAt: new Date(now.getTime() + 60 * MIN), createdAt: old, executorAgentUuid: agentUuid,
        })),
      });
      // …and as many healthy waiting workers of a run with a long dispatch wait.
      const waiting = await startRun({ ...PLAN, dispatchWaitSec: 86_400 });
      await db.swarmWorker.createMany({
        data: Array.from({ length: filler }, (_, i) => ({
          companyUuid, runUuid: waiting.uuid, index: 100 + i, goal: "g", input: {}, expectedOutput: "o", writeScope: [],
          status: "pending", dispatchWaitStartedAt: old, executorAgentUuid: agentUuid,
        })),
      });
      // The actionable rows are the newest: W1 of `run` never received, W2 waits past its (short) dispatch wait.
      const a1 = await attemptOf(run.uuid, 1);
      const short = await startRun({ ...PLAN, dispatchWaitSec: 90 });
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: [] } });
      const shortWorker = (await db.swarmWorker.findMany({ where: { runUuid: short.uuid }, orderBy: { index: "asc" } }))[0];
      await db.swarmAttempt.updateMany({ where: { workerUuid: shortWorker.uuid }, data: { status: "superseded" } });
      await db.swarmWorker.update({ where: { uuid: shortWorker.uuid }, data: { status: "retrying", waitReason: "executor_offline", dispatchWaitStartedAt: new Date(now.getTime() - 2 * MIN) } });
      const later = new Date(Date.now() + 61_000);
      await touch(later);
      const swept = await dsp.sweepSwarm({ now: later });
      expect(await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).toMatchObject({ status: "lost", failureReason: "not_received" });
      expect(await db.swarmWorker.findUniqueOrThrow({ where: { uuid: shortWorker.uuid } })).toMatchObject({ status: "failed", failureReason: "no_capable_daemon_timeout" });
      expect(swept.waitTimeouts).toBe(1);
      // No healthy row was touched.
      expect(await db.swarmAttempt.count({ where: { runUuid: run.uuid, workerUuid: { startsWith: "filler-" }, status: "running" } })).toBe(filler);
      expect(await db.swarmWorker.count({ where: { runUuid: waiting.uuid, index: { gte: 100 }, status: "pending" } })).toBe(filler);
    }, 30_000); // seeds a large backlog: slow under host load

    it("re-drives only completions and requests whose main agent is online, past any backlog of offline ones", async () => {
      const offlineAgent = (await db.agent.create({ data: { companyUuid, name: "Offline", ownerUuid: userUuid, roles: ["developer_agent"], permissions: [] } })).uuid;
      const stuck = await startRun();
      await db.swarmRun.update({ where: { uuid: stuck.uuid }, data: { mainAgentUuid: offlineAgent } });
      await db.swarmWorker.updateMany({ where: { runUuid: stuck.uuid }, data: { status: "succeeded" } });
      await db.$transaction((t) => svc.maybeComplete(t, { uuid: stuck.uuid, companyUuid }));
      const live = await startRun();
      await db.swarmWorker.updateMany({ where: { runUuid: live.uuid }, data: { status: "succeeded" } });
      await db.$transaction((t) => svc.maybeComplete(t, { uuid: live.uuid, companyUuid }));
      // limit 1: the older offline-owner event never occupies the only slot.
      expect(await svc.redriveCompletions({ olderThanMs: 0, now: new Date(Date.now() + 1000), limit: 1 })).toBe(1);
      expect((await db.swarmRunEvent.findFirstOrThrow({ where: { runUuid: live.uuid, type: "completed" } })).wakeDeliveredAt).not.toBeNull();
      expect((await db.swarmRunEvent.findFirstOrThrow({ where: { runUuid: stuck.uuid, type: "completed" } })).wakeDeliveredAt).toBeNull();
    });
  });

  // ===== Worker side =====

  describe("worker side", () => {
    it("context, heartbeat, progress and deliver over REST with the chw_ token", async () => {
      const run = await startRun();
      const a1 = await attemptOf(run.uuid, 1);
      const raw = (await tokenOf(a1))!;
      await ack(a1.uuid);
      const context = await json(await routes.wContext.GET(req("/api/swarm-worker/context", { bearer: raw }), params("")));
      expect(context.body.data).toMatchObject({ runUuid: run.uuid, runGoal: PLAN.goal, mode: "readonly", worker: { index: 1, goal: "shard one", input: { text: "look at a.ts" } }, attempt: { attempt: 1, status: "running" } });
      expect(JSON.stringify(context.body)).not.toContain("chw_");
      const before = (await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).lastHeartbeatAt!;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const hb = await json(await routes.wHeartbeat.POST(req("/api/swarm-worker/heartbeat", { method: "POST", bearer: raw }), params("")));
      expect(hb.body.data.accepted).toBe(true);
      expect((await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a1.uuid } })).lastHeartbeatAt!.getTime()).toBeGreaterThan(before.getTime());
      const seqBefore = (await events(run.uuid)).length;
      expect((await events(run.uuid)).length).toBe(seqBefore); // heartbeats are not events
      await Promise.all([1, 2, 3].map((n) => routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: raw, body: { text: `step ${n} chw_ABCDEFGHIJKLMN` } }), params(""))));
      const progress = (await events(run.uuid)).filter((e) => e.type === "progress");
      expect(progress).toHaveLength(3);
      expect(JSON.stringify(progress)).not.toContain("chw_ABCDEFGH");
      const all = await events(run.uuid);
      expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
      expect((await json(await routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: raw, body: { text: " " } }), params("")))).status).toBe(400);
      const dup = { text: "same", dedupeKey: "p1" };
      await routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: raw, body: dup }), params(""));
      await routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: raw, body: dup }), params(""));
      expect((await events(run.uuid)).filter((e) => e.type === "progress")).toHaveLength(4);

      const delivered = await json(await routes.wDeliver.POST(req("/api/swarm-worker/deliver", { method: "POST", bearer: raw, body: { outcome: "succeeded", summary: "found it", dedupeKey: "final" } }), params("")));
      expect(delivered.body.data).toMatchObject({ accepted: true, duplicate: false });
      const activity = await db.activity.findFirstOrThrow({ where: { companyUuid, action: "swarm_worker_delivered" } });
      expect(activity).toMatchObject({ sessionName: "Clay · worker 1", targetType: "task", targetUuid: taskUuid, actorUuid: agentUuid });
      // The worker is terminal now: its token is stale (401) and a non-worker is 403.
      expect((await routes.wContext.GET(req("/api/swarm-worker/context", { bearer: raw }), params(""))).status).toBe(401);
      expect((await routes.wContext.GET(req("/api/swarm-worker/context", { bearer: apiKey }), params(""))).status).toBe(403);
      // A worker token can never reach the main-agent routes.
      const b1 = await attemptOf(run.uuid, 2);
      const rawB = (await tokenOf(b1))!;
      expect((await routes.run.GET(req(`/api/swarm-runs/${run.uuid}`, { bearer: rawB }), params(run.uuid))).status).toBe(403);
      expect((await routes.ack.POST(req(`/api/daemon/swarm-attempts/${b1.uuid}/ack`, { method: "POST", bearer: rawB, body: { connectionUuid } }), params(b1.uuid))).status).toBe(403);
      await expect(svc.progressNote({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: a1.workerUuid, attempt: 1 } }, { text: "late" }))
        .rejects.toMatchObject({ swarmCode: "invalid_transition" });
      expect(await svc.heartbeat({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: a1.workerUuid, attempt: 1 } })).toEqual({ accepted: false, lastHeartbeatAt: null });
      await expect(svc.getWorkerContext({ companyUuid, actorUuid: agentUuid, swarmWorker: { runUuid: run.uuid, workerUuid: "nope", attempt: 1 } }))
        .rejects.toMatchObject({ swarmCode: "attempt_not_found" });
    });

    it("MCP: a worker delivers through chorus_swarm_deliver; the main agent reads and finalizes", async () => {
      const run = await startRun();
      for (const index of [1, 2]) {
        const attempt = await attemptOf(run.uuid, index);
        const raw = (await tokenOf(attempt))!;
        await ack(attempt.uuid);
        expect((await rpc(raw, "chorus_swarm_worker_context")).value).toMatchObject({ worker: { index } });
        expect((await rpc(raw, "chorus_swarm_heartbeat")).value).toMatchObject({ accepted: true });
        expect((await rpc(raw, "chorus_swarm_progress", { text: "half way" })).value).toMatchObject({ type: "progress" });
        const delivered = await rpc(raw, "chorus_swarm_deliver", { outcome: "succeeded", summary: `w${index} done`, dedupeKey: "final" });
        expect(delivered.value).toMatchObject({ accepted: true });
      }
      expect((await rpc(apiKey, "chorus_swarm_get_run", { runUuid: run.uuid })).value).toMatchObject({ status: "aggregating" });
      const listed = await rpc(apiKey, "chorus_swarm_list_events", { runUuid: run.uuid, afterSeq: 3 });
      expect(listed.value.events[0].seq).toBe(4);
      const deliveries = (await rpc(apiKey, "chorus_swarm_get_deliveries", { runUuid: run.uuid })).value.deliveries;
      expect(deliveries).toHaveLength(2);
      const bad = await rpc(apiKey, "chorus_swarm_finalize", { runUuid: run.uuid, status: "completed", summary: [{ text: "x", deliveryUuid: "nope", attempt: 1 }] });
      expect(bad).toMatchObject({ isError: true, value: { error: "invalid_summary", status: 400 } });
      const finalized = await rpc(apiKey, "chorus_swarm_finalize", {
        runUuid: run.uuid, status: "completed",
        summary: deliveries.map((d: { uuid: string; attempt: number; summary: string }) => ({ text: d.summary, deliveryUuid: d.uuid, attempt: d.attempt })),
      });
      expect(finalized.value).toMatchObject({ status: "completed" });
    });

    it("MCP: the main agent proposes, updates and cancels; a non-owner is refused", async () => {
      const proposed = await rpc(apiKey, "chorus_swarm_propose_plan", { targetType: "idea", targetUuid: ideaUuid, plan: PLAN });
      expect(proposed.value).toMatchObject({ status: "pending_confirmation", mainSessionId: ideaUuid });
      expect(await db.swarmAttempt.count({ where: { runUuid: proposed.value.uuid } })).toBe(0);
      const updated = await rpc(apiKey, "chorus_swarm_update_plan", { runUuid: proposed.value.uuid, plan: { ...PLAN, goal: "narrower" } });
      expect(updated.value).toMatchObject({ planVersion: 2, goal: "narrower" });
      const run = await startRun();
      const cancelledWorker = await rpc(apiKey, "chorus_swarm_cancel", { runUuid: run.uuid, workerUuid: run.workers[0].uuid });
      expect(cancelledWorker.value.workers[0].status).toBe("cancelled");
      expect((await rpc(apiKey, "chorus_swarm_cancel", { runUuid: run.uuid, workerUuid: "nope" })).value).toMatchObject({ error: "not_found" });
      expect((await rpc(apiKey, "chorus_swarm_cancel", { runUuid: proposed.value.uuid })).value).toMatchObject({ status: "cancelled" });
      await db.task.update({ where: { uuid: taskUuid }, data: { assigneeUuid: userUuid, assigneeType: "user" } });
      expect((await rpc(apiKey, "chorus_swarm_propose_plan", { targetType: "task", targetUuid: taskUuid, plan: PLAN })).value)
        .toMatchObject({ error: "no_agent_owner" });
    });
  });

  // ===== REST (main agent / user) =====

  // ===== Goal request (simplify-swarm-goal-entry) =====

  describe("goal request", () => {
    it("REST request → swarm_requested wake → MCP chorus_swarm_launch dispatches once with the tier budget", async () => {
      const body = { targetType: "task", targetUuid: taskUuid, request: { goal: "review auth from two angles", budgetTier: "small" }, idempotencyKey: "idem-request-1" };
      const requested = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body }), params("")));
      expect(requested.status).toBe(200);
      expect(requested.body.data).toMatchObject({ status: "requested", budgetTier: "small", workers: [] });
      const runUuid = requested.body.data.uuid as string;
      const replay = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body }), params("")));
      expect(replay.body.data.uuid).toBe(runUuid);
      const byAgent = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", bearer: apiKey, body: { ...body, idempotencyKey: "idem-request-2" } }), params("")));
      expect(byAgent).toMatchObject({ status: 403 });
      expect(await db.daemonSessionTurn.count({ where: { trigger: "swarm_requested", wakeNotificationUuid: svc.requestWakeNotificationUuid(runUuid) } })).toBe(1);
      // No pending human action while the agent plans.
      expect(await db.swarmRun.count({ where: { companyUuid, status: "pending_confirmation" } })).toBe(0);

      const plan = { ...PLAN, budgetTokens: 5_000_000, workerBudgetTokens: 5_000_000 };
      const launched = await rpc(apiKey, "chorus_swarm_launch", { runUuid, plan });
      expect(launched.isError).toBe(false);
      expect(launched.value).toMatchObject({ status: "running", budgetTokens: 200_000, workerBudgetTokens: 50_000, workerBudgetUsd: 0.25, maxAttemptsPerWorker: 2 });
      expect((await attemptsOf(runUuid)).map((a) => a.attempt)).toEqual([1, 1]);
      const again = await rpc(apiKey, "chorus_swarm_launch", { runUuid, plan });
      expect(again.value.uuid).toBe(runUuid);
      expect(await attemptsOf(runUuid)).toHaveLength(2);
      expect((await events(runUuid)).filter((e) => e.type === "dispatched")).toHaveLength(2);
      expect((await rpc(apiKey, "chorus_swarm_launch", { runUuid: "nope", plan })).value).toMatchObject({ error: "not_found", status: 404 });
    });

    it("MCP decline notifies the requester; the sweeper expires an unlaunched request after 24 h", async () => {
      const declined = await svc.requestRun({ ...user }, { targetType: "idea", targetUuid: ideaUuid, request: { goal: "explore" }, idempotencyKey: key() });
      expect((await rpc(apiKey, "chorus_swarm_cancel", { runUuid: declined.uuid, reason: "not parallelisable" })).value)
        .toMatchObject({ status: "cancelled", cancelReason: "not parallelisable" });
      expect(await db.notification.count({ where: { companyUuid, action: "swarm_request_cancelled", recipientUuid: userUuid } })).toBe(1);
      const stale = await svc.requestRun({ ...user }, { targetType: "task", targetUuid: taskUuid, request: { goal: "audit" }, idempotencyKey: key() });
      const result = await dsp.sweepSwarm({ now: new Date(Date.now() + 25 * 60 * MIN) });
      expect(result.expiredRequests).toBe(1);
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: stale.uuid } })).toMatchObject({ status: "cancelled", cancelReason: "request_expired" });
      expect(await db.swarmAttempt.count({ where: { runUuid: stale.uuid } })).toBe(0);
    });
  });

  describe("REST routes", () => {
    it("user start, agent propose, user confirm, events afterSeq, cancel, eligibility", async () => {
      // Eligibility first.
      const elig = await json(await routes.eligibility.GET(req(`/api/swarm-runs/eligibility?targetType=task&targetUuid=${taskUuid}`, { asUser: true }), params("")));
      expect(elig.body.data).toMatchObject({ eligible: true, reason: null, mainAgentUuid: agentUuid, capableDaemon: true, connection: { uuid: connectionUuid, host: "box", cwd: "/repo" } });
      const missing = await json(await routes.eligibility.GET(req(`/api/swarm-runs/eligibility?targetType=task&targetUuid=nope`, { asUser: true }), params("")));
      expect(missing.body.data).toMatchObject({ eligible: false, reason: "not_found" });
      expect((await routes.eligibility.GET(req(`/api/swarm-runs/eligibility?targetType=task`, { asUser: true }), params(""))).status).toBe(400);

      // User start.
      const started = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body: { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: "idem-key-0001" } }), params("")));
      expect(started.status).toBe(200);
      expect(started.body.data).toMatchObject({ status: "running", createdByType: "user" });
      const again = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body: { targetType: "task", targetUuid: taskUuid, plan: PLAN, idempotencyKey: "idem-key-0001" } }), params("")));
      expect(again.body.data.uuid).toBe(started.body.data.uuid);
      expect(await db.swarmAttempt.count({ where: { runUuid: started.body.data.uuid } })).toBe(2);

      // Agent propose (needs task:write), then user confirm.
      const proposed = await json(await routes.runs.POST(req("/api/swarm-runs", { method: "POST", bearer: apiKey, body: { targetType: "idea", targetUuid: ideaUuid, plan: PLAN } }), params("")));
      expect(proposed.body.data).toMatchObject({ status: "pending_confirmation", createdByType: "agent" });
      const runUuid = proposed.body.data.uuid as string;
      const patched = await json(await routes.run.PATCH(req(`/api/swarm-runs/${runUuid}`, { method: "PATCH", bearer: apiKey, body: { plan: { ...PLAN, goal: "edited" } } }), params(runUuid)));
      expect(patched.body.data).toMatchObject({ planVersion: 2 });
      expect((await routes.confirm.POST(req(`/api/swarm-runs/${runUuid}/confirm`, { method: "POST", bearer: apiKey, body: { planVersion: 2, idempotencyKey: "idem-key-0002" } }), params(runUuid))).status).toBe(403);
      expect((await routes.confirm.POST(req(`/api/swarm-runs/${runUuid}/confirm`, { method: "POST", asUser: true, body: { idempotencyKey: "idem-key-0002" } }), params(runUuid))).status).toBe(400);
      const stale = await json(await routes.confirm.POST(req(`/api/swarm-runs/${runUuid}/confirm`, { method: "POST", asUser: true, body: { planVersion: 1, idempotencyKey: "idem-key-0003" } }), params(runUuid)));
      expect(stale).toMatchObject({ status: 409, body: { error: { code: "stale_plan_version" } } });
      const confirmed = await json(await routes.confirm.POST(req(`/api/swarm-runs/${runUuid}/confirm`, { method: "POST", asUser: true, body: { planVersion: 2, idempotencyKey: "idem-key-0002" } }), params(runUuid)));
      expect(confirmed.body.data).toMatchObject({ status: "running" });

      // Events replay after a seq.
      const all = await json(await routes.events.GET(req(`/api/swarm-runs/${runUuid}/events`, { asUser: true }), params(runUuid)));
      const seqs = all.body.data.events.map((e: { seq: number }) => e.seq);
      expect(seqs).toEqual(seqs.map((_: number, i: number) => i + 1));
      const tail = await json(await routes.events.GET(req(`/api/swarm-runs/${runUuid}/events?afterSeq=2&limit=2`, { asUser: true }), params(runUuid)));
      expect(tail.body.data.events.map((e: { seq: number }) => e.seq)).toEqual([3, 4]);
      expect(tail.body.data.lastSeq).toBe(4);
      const empty = await json(await routes.events.GET(req(`/api/swarm-runs/${runUuid}/events?afterSeq=999&limit=x`, { asUser: true }), params(runUuid)));
      expect(empty.body.data).toEqual({ events: [], lastSeq: 999 });

      // Read the run; list the drawer.
      const got = await json(await routes.run.GET(req(`/api/swarm-runs/${runUuid}`, { bearer: apiKey }), params(runUuid)));
      expect(got.body.data.workers).toHaveLength(2);
      const listed = await json(await routes.runs.GET(req(`/api/swarm-runs?ideaUuid=${ideaUuid}`, { asUser: true }), params("")));
      expect(listed.body.data.map((r: { uuid: string }) => r.uuid).sort()).toEqual([started.body.data.uuid, runUuid].sort());
      expect((await routes.runs.GET(req(`/api/swarm-runs`, { asUser: true }), params(""))).status).toBe(400);

      // Cancel a worker, then the run.
      const workerUuid = got.body.data.workers[0].uuid as string;
      const cw = await json(await routes.cancel.POST(req(`/api/swarm-runs/${runUuid}/cancel`, { method: "POST", asUser: true, body: { workerUuid } }), params(runUuid)));
      expect(cw.body.data.workers[0].status).toBe("cancelled");
      expect((await routes.cancel.POST(req(`/api/swarm-runs/${runUuid}/cancel`, { method: "POST", asUser: true, body: { workerUuid: "nope" } }), params(runUuid))).status).toBe(404);
      const cr = await json(await routes.cancel.POST(req(`/api/swarm-runs/${runUuid}/cancel`, { method: "POST", bearer: apiKey, body: { reason: "done" } }), params(runUuid)));
      expect(cr.body.data).toMatchObject({ status: "cancelled", cancelReason: "done" });
      expect(controls.filter((c) => c.command === "interrupt").length).toBeGreaterThanOrEqual(2);

      // Validation + auth edges.
      expect((await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body: "not-json-object" }), params(""))).status).toBe(400);
      expect((await routes.runs.POST(new NextRequest(new URL("/api/swarm-runs", "http://localhost:3000"), { method: "POST", headers: { "x-test-user": JSON.stringify(user) }, body: "{bad" }), params(""))).status).toBe(400);
      expect((await routes.runs.POST(req("/api/swarm-runs", { method: "POST", asUser: true, body: { targetType: "task" } }), params(""))).status).toBe(400);
      expect((await routes.runs.GET(req(`/api/swarm-runs?ideaUuid=${ideaUuid}`), params(""))).status).toBe(401);
      await db.agent.update({ where: { uuid: agentUuid }, data: { roles: [], permissions: ["task:read"] } });
      expect((await routes.runs.POST(req("/api/swarm-runs", { method: "POST", bearer: apiKey, body: { targetType: "idea", targetUuid: ideaUuid, plan: PLAN } }), params(""))).status).toBe(403);
    });

    it("eligibility reasons: no agent owner, not main agent, not actionable, forbidden", async () => {
      const other = await db.agent.create({ data: { companyUuid, name: "Other", ownerUuid: userUuid } });
      const check = async (auth: Auth, type: string, uuid: string) => svc.getSwarmEligibility(auth, type, uuid);
      expect(await check({ ...agent(), actorUuid: other.uuid } as Auth, "task", taskUuid)).toMatchObject({ eligible: false, reason: "not_main_agent" });
      expect(await check(agent(), "proposal", proposalUuid)).toMatchObject({ eligible: true });
      await db.task.update({ where: { uuid: taskUuid }, data: { status: "done" } });
      expect(await check({ ...user }, "task", taskUuid)).toMatchObject({ eligible: false, reason: "target_not_actionable" });
      const admin = (await db.user.create({ data: { companyUuid, oidcSub: `admin-${Math.random()}` } })).uuid;
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid: admin, role: "admin" } });
      await db.projectMember.create({ data: { companyUuid, projectUuid, userUuid, role: "viewer" } });
      await db.project.update({ where: { uuid: projectUuid }, data: { visibility: "private", createdByUuid: admin } });
      expect(await check({ ...user }, "proposal", proposalUuid)).toMatchObject({ eligible: false, reason: "forbidden" });
      await db.idea.update({ where: { uuid: ideaUuid }, data: { assigneeType: null, assigneeUuid: null } });
      expect(await check({ ...user }, "idea", ideaUuid)).toMatchObject({ eligible: false, reason: "no_agent_owner", capableDaemon: false });
      await expect(check({ ...user }, "bogus", proposalUuid)).rejects.toMatchObject({ swarmCode: "invalid_plan" });
    });

    it("daemon routes: received / ack / exit with the agent key and the owning connection", async () => {
      const run = await startRun();
      const attempt = await attemptOf(run.uuid, 1);
      const post = (route: { POST: (r: NextRequest, c: ReturnType<typeof params>) => Promise<Response> }, name: string, body: unknown) =>
        route.POST(req(`/api/daemon/swarm-attempts/${attempt.uuid}/${name}`, { method: "POST", bearer: apiKey, body }), params(attempt.uuid));
      expect((await json(await post(routes.received, "received", { connectionUuid }))).body.data).toMatchObject({ current: true, attempt: { status: "received" } });
      expect((await post(routes.received, "received", {})).status).toBe(400);
      expect((await post(routes.received, "received", { connectionUuid: "other" })).status).toBe(404);
      const acked = await json(await post(routes.ack, "ack", { connectionUuid, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "probe", credentialIsolation: "best_effort", worktree: { path: "/w" } }));
      expect(acked.body.data).toMatchObject({ current: true, attempt: { status: "running", budgetEnforcement: "probe" } });
      expect((await post(routes.ack, "ack", { connectionUuid, startHead: 5 })).status).toBe(400);
      const exited = await json(await post(routes.exit, "exit", { connectionUuid, exitReason: "crash" }));
      expect(exited.body.data).toMatchObject({ outcome: "retrying", current: false });
      expect((await post(routes.exit, "exit", { connectionUuid })).status).toBe(400);
      expect((await routes.received.POST(req(`/api/daemon/swarm-attempts/${attempt.uuid}/received`, { method: "POST", body: { connectionUuid } }), params(attempt.uuid))).status).toBe(401);
    });
  });

  // ===== add-swarm-cross-agent-delegation §5: per-executor dispatch =====

  describe("delegation: per-executor dispatch", () => {
    let bUuid: string;
    let bConnection: string;
    const GIT = "gitCommonDir=/repo/.git";
    const asB = (): Auth => ({ type: "agent", companyUuid, actorUuid: bUuid, agentName: "Bea", roles: [], permissions: ["task:read"] } as unknown as Auth);
    const delegated = (plan: Record<string, unknown> = PLAN) => ({
      ...plan,
      candidateAgentUuids: [bUuid],
      workers: (plan.workers as Array<Record<string, unknown>>).map((w, i) => (i === 1 ? { ...w, executorAgentUuid: bUuid } : w)),
    });
    const workerOf = (runUuid: string, index: number) => db.swarmWorker.findFirstOrThrow({ where: { runUuid, index } });

    beforeEach(async () => {
      bUuid = (await db.agent.create({ data: { companyUuid, name: "Bea", ownerUuid: userUuid, roles: ["developer_agent"], permissions: [] } })).uuid;
      bConnection = (await db.daemonConnection.create({ data: {
        companyUuid, agentUuid: bUuid, clientType: "codex", status: "online", host: "b-box", cwd: "/b",
        lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } })).uuid;
    });

    it("mixed executors: each worker dispatches to its own executor's connection, bound to that executor", async () => {
      const run = await startRun(delegated());
      const [w1, w2] = [await workerOf(run.uuid, 1), await workerOf(run.uuid, 2)];
      expect(w1).toMatchObject({ executorAgentUuid: agentUuid, executionHost: "box", executionCwd: "/repo", status: "dispatched" });
      expect(w2).toMatchObject({ executorAgentUuid: bUuid, executionHost: "b-box", executionCwd: "/b", status: "dispatched" });
      // The run-level place stays A's (UI / phase-1 readers).
      expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ executionHost: "box", executionCwd: "/repo" });
      const [a1, a2] = [await attemptOf(run.uuid, 1), await attemptOf(run.uuid, 2)];
      expect(a1).toMatchObject({ connectionUuid, executorAgentUuid: agentUuid });
      expect(a2).toMatchObject({ connectionUuid: bConnection, executorAgentUuid: bUuid });
      // Session, credential and turn belong to the executor.
      expect(await db.daemonSession.findUniqueOrThrow({ where: { uuid: a2.daemonSessionUuid! } })).toMatchObject({
        agentUuid: bUuid, originConnectionUuid: bConnection, sessionId: `swarm:${w2.uuid}:1`, runtimeCwd: "/b",
      });
      expect(await db.daemonSession.findUniqueOrThrow({ where: { uuid: a1.daemonSessionUuid! } })).toMatchObject({ agentUuid });
      expect(await db.daemonSessionTurn.findFirstOrThrow({ where: { sessionUuid: a2.daemonSessionUuid! } }))
        .toMatchObject({ wakeTargetConnectionUuid: bConnection, wakeRuntimeCwd: "/b" });
      expect(await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: w2.uuid, attempt: 1 } })).toMatchObject({ agentUuid: bUuid });
      expect(await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: w1.uuid, attempt: 1 } })).toMatchObject({ agentUuid });
      const live = await cred.validateWorkerToken((await tokenOf(a2))!);
      expect(live && "ok" in live && live.ok.actorUuid).toBe(bUuid);
      // One delegation event, for the delegated attempt only.
      const delegations = (await events(run.uuid)).filter((e) => e.type === "swarm_delegation_dispatched");
      expect(delegations).toHaveLength(1);
      expect(delegations[0]).toMatchObject({
        workerUuid: w2.uuid, attempt: 1,
        payload: { initiatorAgentUuid: agentUuid, executorAgentUuid: bUuid, connectionUuid: bConnection, executionHost: "b-box", executionCwd: "/b" },
      });
      // B's daemon (B's key + B's connection) reports its attempt; A's key cannot.
      expect((await dsp.receivedAttempt(asB(), a2.uuid, { connectionUuid: bConnection })).current).toBe(true);
      await expect(dsp.receivedAttempt(agent(), a2.uuid, { connectionUuid: bConnection })).rejects.toMatchObject({ swarmCode: "attempt_not_found" });
      await expect(dsp.receivedAttempt(asB(), a1.uuid, { connectionUuid })).rejects.toMatchObject({ swarmCode: "attempt_not_found" });
      // findWorkerPlace resolves from the worker's executor and its fixed place.
      const fresh = await db.swarmRun.findFirstOrThrow({ where: { uuid: run.uuid } });
      expect(await dsp.findWorkerPlace(fresh, await workerOf(run.uuid, 2))).toMatchObject({ kind: "ready", connection: { uuid: bConnection, fixes: false } });
      expect(await dsp.findWorkerPlace(fresh, await workerOf(run.uuid, 1))).toMatchObject({ kind: "ready", connection: { uuid: connectionUuid, fixes: false } });
    });

    it("a delegated executor with no capable connection fails at once (no_capable_daemon); A's workers still dispatch", async () => {
      await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
      const run = await startRun(delegated());
      const [w1, w2] = [await workerOf(run.uuid, 1), await workerOf(run.uuid, 2)];
      expect(w1.status).toBe("dispatched");
      expect(w2).toMatchObject({ status: "failed", failureReason: "no_capable_daemon", currentAttempt: 0 });
      expect(await db.swarmAttempt.count({ where: { workerUuid: w2.uuid } })).toBe(0);
      const failed = (await events(run.uuid)).find((e) => e.type === "worker_failed" && e.workerUuid === w2.uuid)!;
      expect(failed.payload).toMatchObject({ reason: "no_capable_daemon", executorAgentUuid: bUuid });
      expect((await events(run.uuid)).some((e) => e.type === "swarm_delegation_dispatched")).toBe(false);
      for (const reason of ["no_capable_daemon", "executor_repo_mismatch", "executor_revoked"]) expect(dsp.NON_RETRYABLE_EXIT_REASONS.has(reason)).toBe(true);
    });

    it("A's workers keep the dispatch wait while a delegated worker dispatches", async () => {
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
      const run = await startRun(delegated());
      const [w1, w2] = [await workerOf(run.uuid, 1), await workerOf(run.uuid, 2)];
      expect(w1).toMatchObject({ status: "pending", executionHost: null });
      expect(w1.dispatchWaitStartedAt).not.toBeNull();
      expect(w2).toMatchObject({ status: "dispatched", executionHost: "b-box" });
      expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
      expect(await workerOf(run.uuid, 1)).toMatchObject({ status: "pending", waitReason: "executor_offline" });
      expect((await svc.getRun({ ...user }, run.uuid)).workers[0].status).toBe("pending");
      // A comes back: its worker dispatches on A's connection.
      await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
      const result = await dsp.dispatchPending(companyUuid, run.uuid);
      expect(result.dispatched.map((d) => d.connectionUuid)).toEqual([connectionUuid]);
      expect(await workerOf(run.uuid, 1)).toMatchObject({ status: "dispatched", waitReason: null });
    });

    it("a retry stays on the same executor and its fixed place", async () => {
      // A second capable connection of A on B's host must never take over B's worker.
      await db.daemonConnection.create({ data: {
        companyUuid, agentUuid, clientType: "codex", status: "online", host: "b-box", cwd: "/b", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      const run = await startRun(delegated());
      const a2 = await attemptOf(run.uuid, 2);
      expect(a2.connectionUuid).toBe(bConnection);
      expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true })).outcome).toBe("retrying");
      const retry = await attemptOf(run.uuid, 2, 2);
      expect(retry).toMatchObject({ connectionUuid: bConnection, executorAgentUuid: bUuid });
      expect(await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: a2.workerUuid, attempt: 2 } })).toMatchObject({ agentUuid: bUuid });
      expect((await events(run.uuid)).filter((e) => e.type === "swarm_delegation_dispatched").map((e) => e.attempt)).toEqual([1, 2]);
    });

    it("a read-only delegated retry whose recorded place is offline moves to the executor's other cwd (harden D3)", async () => {
      const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
      const a2 = await attemptOf(run.uuid, 2);
      await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
      const b2 = await db.daemonConnection.create({ data: {
        companyUuid, agentUuid: bUuid, clientType: "claude_code", status: "online", host: "b-box", cwd: "/b2", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
      } });
      expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true })).outcome).toBe("retrying");
      expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", executionCwd: "/b2", waitReason: null });
      expect((await attemptOf(run.uuid, 2, 2)).connectionUuid).toBe(b2.uuid);
      const moved = (await events(run.uuid)).filter((e) => e.type === "worker_place_changed");
      expect(moved).toHaveLength(1);
      expect(moved[0].payload).toMatchObject({ attempt: 2, from: { host: "b-box", cwd: "/b" }, to: { host: "b-box", cwd: "/b2" } });
    });

    describe("harden-swarm-dispatch-resilience: wait reasons and retry grace", () => {
      const SEC = 1000;
      const at = (ms: number) => new Date(Date.now() + ms);
      /** Mark both agents' connections seen at `now` (the sweep judges presence by its own clock). */
      const seen = async (now: Date, b: "online" | "offline" = "online") => {
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: now } });
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: b, lastSeenAt: now } });
      };
      const waitEvents = async (runUuid: string, workerUuid: string) =>
        (await events(runUuid)).filter((e) => e.type === "worker_waiting" && e.workerUuid === workerUuid);

      it("a queued worker outlives dispatchWaitSec and is dispatched after W1 ends; a legacy unclassified row is not failed", async () => {
        const proposed = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: { ...PLAN, dispatchWaitSec: 600 } });
        await db.swarmRun.update({ where: { uuid: proposed.uuid }, data: { maxWorkers: 1 } });
        await svc.confirmPlan({ ...user }, proposed.uuid, { planVersion: 1, idempotencyKey: key() });
        const [w1, w2] = [await workerOf(proposed.uuid, 1), await workerOf(proposed.uuid, 2)];
        expect(w1.status).toBe("dispatched");
        expect(w2).toMatchObject({ status: "pending", waitReason: "queued", dispatchWaitStartedAt: null });
        // Legacy row from before the migration: no reason and an expired clock, at full concurrency.
        await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { waitReason: null, dispatchWaitStartedAt: at(-3600 * SEC) } });
        const a1 = await attemptOf(proposed.uuid, 1);
        await dsp.receivedAttempt(agent(), a1.uuid, { connectionUuid });
        await ack(a1.uuid);
        for (const minutes of [1, 11, 20]) {
          const now = at(minutes * MIN);
          await seen(now);
          await db.swarmAttempt.update({ where: { uuid: a1.uuid }, data: { lastHeartbeatAt: now, deadlineAt: new Date(now.getTime() + MIN) } });
          expect(await dsp.sweepSwarm({ now })).toMatchObject({ waitTimeouts: 0 });
          expect(await workerOf(proposed.uuid, 2)).toMatchObject({ status: "pending", waitReason: "queued", dispatchWaitStartedAt: null });
        }
        // The first pass (confirm) and the legacy reset each moved the worker INTO queued; repeated
        // sweeps that find it queued write nothing more.
        const queuedEvents = await waitEvents(proposed.uuid, w2.uuid);
        expect(queuedEvents.every((e) => (e.payload as { waitReason: string }).waitReason === "queued")).toBe(true);
        expect(queuedEvents).toHaveLength(2);
        // The list summary counts it as queued, never as attention.
        const [listed] = await svc.listRunsForIdea({ ...user }, (await db.swarmRun.findUniqueOrThrow({ where: { uuid: proposed.uuid } })).rootIdeaUuid);
        expect(listed).toMatchObject({ waitingCounts: { queued: 1, executor_offline: 0 }, attentionCount: 0 });
        // W1 ends: W2 is dispatched.
        await svc.cancelWorker({ ...user }, w1.uuid);
        await dsp.dispatchPending(companyUuid, proposed.uuid);
        expect((await workerOf(proposed.uuid, 2)).status).toBe("dispatched");
      });

      it("worker_waiting is written once per transition: queued -> executor_offline -> queued gives three events", async () => {
        const proposed = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
        await db.swarmRun.update({ where: { uuid: proposed.uuid }, data: { maxWorkers: 1 } });
        await svc.confirmPlan({ ...user }, proposed.uuid, { planVersion: 1, idempotencyKey: key() });
        const w2 = await workerOf(proposed.uuid, 2);
        await dsp.dispatchPending(companyUuid, proposed.uuid);
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
        await dsp.dispatchPending(companyUuid, proposed.uuid);
        await dsp.dispatchPending(companyUuid, proposed.uuid);
        expect(await workerOf(proposed.uuid, 2)).toMatchObject({ waitReason: "executor_offline" });
        const offline = await workerOf(proposed.uuid, 2);
        expect(offline.offlineSince).not.toBeNull();
        expect(offline.dispatchWaitStartedAt).not.toBeNull();
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
        await dsp.dispatchPending(companyUuid, proposed.uuid);
        const waits = await waitEvents(proposed.uuid, w2.uuid);
        expect(waits.map((e) => (e.payload as { waitReason: string }).waitReason)).toEqual(["queued", "executor_offline", "queued"]);
        expect(waits.map((e) => (e.payload as { seq: number }).seq)).toEqual([1, 2, 3]);
        expect(waits[1].payload).toMatchObject({ workerUuid: w2.uuid, executorAgentUuid: agentUuid, attempt: 0 });
        expect(await workerOf(proposed.uuid, 2)).toMatchObject({ waitReason: "queued", dispatchWaitStartedAt: null, offlineSince: null });
        // The main worker waited executor_offline: the legacy run-level event is recorded once.
        const legacy = (await events(proposed.uuid)).filter((e) => e.type === "no_capable_daemon");
        expect(legacy).toHaveLength(1);
        expect(legacy[0].payload).toMatchObject({ executorAgentUuid: agentUuid });
      });

      it("a fully delegated run with the main agent offline writes no run-level no_capable_daemon", async () => {
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
        const run = await startRun({ ...PLAN, candidateAgentUuids: [bUuid], workers: PLAN.workers.map((w) => ({ ...w, executorAgentUuid: bUuid })) });
        expect((await workerOf(run.uuid, 1)).status).toBe("dispatched");
        expect((await events(run.uuid)).some((e) => e.type === "no_capable_daemon")).toBe(false);
      });

      it("a delegated retry waits executor_offline and is dispatched when B reconnects within the grace", async () => {
        const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
        const a2 = await attemptOf(run.uuid, 2);
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
        expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true })).outcome).toBe("retrying");
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline" });
        const now = at(120 * SEC);
        await seen(now);
        await dsp.sweepSwarm({ now });
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2, waitReason: null, offlineSince: null });
        expect((await attemptOf(run.uuid, 2, 2)).connectionUuid).toBe(bConnection);
      });

      it("grace expiry fails the delegated retry no_capable_daemon_timeout naming B, the reason and the deadline", async () => {
        const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
        const a2 = await attemptOf(run.uuid, 2);
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
        await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true });
        let now = at(200 * SEC);
        await seen(now, "offline");
        await dsp.sweepSwarm({ now });
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline" });
        now = at(245 * SEC);
        await seen(now, "offline");
        expect((await dsp.sweepSwarm({ now })).waitTimeouts).toBe(1);
        const w2 = await workerOf(run.uuid, 2);
        expect(w2).toMatchObject({ status: "failed", failureReason: "no_capable_daemon_timeout" });
        const failed = (await events(run.uuid)).find((e) => e.type === "worker_failed" && e.workerUuid === w2.uuid)!;
        expect(failed.payload).toMatchObject({ executorAgentUuid: bUuid, waitReason: "executor_offline", deadline: "grace" });
      });

      describe("review fixes: sweep fairness, waitSeq CAS, list attention", () => {
        /**
         * `n` live runs of an agent with no daemon (stable executor_offline waits: they never lock
         * or bump `updatedAt`), each with one pending worker, with the lowest uuids and the oldest
         * `updatedAt` — under the old `updatedAt`-first window of 200 they always came first.
         */
        async function offlineFillers(n: number, over: { waitReason?: string | null; prefix?: string } = {}) {
          const ghost = (await db.agent.create({ data: { companyUuid, name: "Ghost", ownerUuid: userUuid, roles: ["developer_agent"], permissions: [] } })).uuid;
          const old = new Date(Date.now() - 24 * 3600 * SEC);
          const uuids: string[] = [];
          const batch = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0");
          for (let i = 0; i < n; i++) {
            const uuid = `${over.prefix ?? "00000000"}-${batch}-4000-8000-${String(i).padStart(12, "0")}`;
            uuids.push(uuid);
            await db.swarmRun.create({ data: {
              uuid, companyUuid, projectUuid, targetType: "task", targetUuid: taskUuid, rootIdeaUuid: ideaUuid,
              mainAgentUuid: ghost, mainSessionId: `task:${taskUuid}`, createdByType: "user", createdByUuid: userUuid,
              mode: "readonly", status: "running", goal: "filler", maxWorkers: 1, workerTimeoutSec: 600, dispatchWaitSec: 100_000,
              candidateAgentUuids: [ghost],
              workers: { create: [{
                companyUuid, index: 1, goal: "w", input: {}, expectedOutput: "o", status: "pending", executorAgentUuid: ghost,
                waitReason: over.waitReason === undefined ? "executor_offline" : over.waitReason,
                dispatchWaitStartedAt: old, offlineSince: null,
              }] },
            } });
          }
          await db.$executeRawUnsafe(`UPDATE "SwarmRun" SET "updatedAt" = $1 WHERE "uuid" = ANY($2::text[])`, old, uuids);
          return uuids;
        }

        it("with >200 live runs, a delegated retry whose executor reconnected before its deadline is dispatched, not timed out", async () => {
          await offlineFillers(205);
          const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
          const a2 = await attemptOf(run.uuid, 2);
          await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
          await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline" });
          // B came back, but the stored reason still says offline and the grace has passed: the
          // worker is a timeout candidate while its run is outside the 200-run dispatch window.
          await db.swarmRun.update({ where: { uuid: run.uuid }, data: { goal: run.goal } }); // newest updatedAt
          dsp.resetSweepDispatchCursor();
          const now = at(245 * SEC);
          await seen(now);
          expect(await dsp.sweepSwarm({ now })).toMatchObject({ waitTimeouts: 0 });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2 });
        }, 120_000);

        /**
         * B1-timeout-after-failed-classification: the candidate's run dispatch (and so its
         * classification) throws this tick. Its stored `executor_offline` is stale (B is back) and
         * past the grace, yet no timeout decision is made; the next tick dispatches it normally.
         * `outsideWindow` puts the run beyond the 200-run window, so the wait pass's own dispatch throws.
         */
        it.each([
          { name: "in the dispatch window", outsideWindow: false },
          { name: "outside the dispatch window", outsideWindow: true },
        ])("a candidate whose run classification throws ($name) is not timed out; the next tick dispatches it", async ({ outsideWindow }) => {
          if (outsideWindow) await offlineFillers(205);
          const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
          const a2 = await attemptOf(run.uuid, 2);
          await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
          await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline" });
          dsp.resetSweepDispatchCursor();
          const now = at(245 * SEC);
          await seen(now);
          const findFirst = db.swarmRun.findFirst.bind(db.swarmRun);
          let injected = 0;
          const spy = vi.spyOn(db.swarmRun, "findFirst").mockImplementation(((args: { where?: { uuid?: unknown } }) => {
            if (args?.where?.uuid === run.uuid) {
              injected++;
              return Promise.reject(new Error("injected classification failure"));
            }
            return findFirst(args as never);
          }) as never);
          try {
            expect(await dsp.sweepSwarm({ now })).toMatchObject({ waitTimeouts: 0 });
          } finally {
            spy.mockRestore();
          }
          expect(injected).toBe(1);
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline", currentAttempt: 1 });
          // Recovery: the next tick classifies the run and dispatches the retry on B.
          if (outsideWindow) dsp.resetSweepDispatchCursor();
          expect(await dsp.sweepSwarm({ now })).toMatchObject({ waitTimeouts: 0 });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2, waitReason: null });
          expect((await attemptOf(run.uuid, 2, 2)).connectionUuid).toBe(bConnection);
        }, 120_000);

        it("stable-offline runs cannot starve others: the rotating window reaches every live run", async () => {
          await offlineFillers(205);
          const [late] = await offlineFillers(1, { waitReason: null, prefix: "ffffffff" });
          dsp.resetSweepDispatchCursor();
          const now = at(10 * SEC);
          await seen(now);
          await dsp.sweepSwarm({ now });
          // 205 stable runs fill the first window; the next tick wraps to the rest.
          expect((await db.swarmWorker.findFirstOrThrow({ where: { runUuid: late } })).waitReason).toBeNull();
          await dsp.sweepSwarm({ now });
          expect((await db.swarmWorker.findFirstOrThrow({ where: { runUuid: late } })).waitReason).toBe("executor_offline");
        }, 120_000);

        it("waitSeq CAS: a pass whose snapshot predates a newer classification cannot regress waitReason", async () => {
          const proposed = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
          await db.swarmRun.update({ where: { uuid: proposed.uuid }, data: { maxWorkers: 1 } });
          await svc.confirmPlan({ ...user }, proposed.uuid, { planVersion: 1, idempotencyKey: key() });
          const runRow = await db.swarmRun.findUniqueOrThrow({ where: { uuid: proposed.uuid } });
          // The older pass snapshots the worker while A is offline, classifying executor_offline…
          await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
          const stale = await workerOf(proposed.uuid, 2);
          // …meanwhile a newer pass (A back) records the fresher reason first.
          await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
          await db.swarmWorker.update({ where: { uuid: stale.uuid }, data: { waitReason: "exit_confirm", waitSeq: stale.waitSeq + 1, dispatchWaitStartedAt: new Date() } });
          const before = await workerOf(proposed.uuid, 2);
          await dsp.recordWorkerWaits(runRow, [{ worker: stale, reason: "executor_offline" }], new Date());
          expect(await workerOf(proposed.uuid, 2)).toMatchObject({ waitReason: "exit_confirm", waitSeq: before.waitSeq });
          // A pass whose snapshot is current still records its transition.
          await dsp.recordWorkerWaits(runRow, [{ worker: before, reason: "executor_offline" }], new Date());
          expect(await workerOf(proposed.uuid, 2)).toMatchObject({ waitReason: "executor_offline", waitSeq: before.waitSeq + 1 });
        });

        it("a running worker with a stalled heartbeat counts in attentionCount; the list reason matches the detail", async () => {
          const { deriveSwarmHealth } = await import("@/components/swarm/swarm-health");
          const proposed = await svc.proposePlan(agent(), { targetType: "task", targetUuid: taskUuid, plan: PLAN });
          await db.swarmRun.update({ where: { uuid: proposed.uuid }, data: { maxWorkers: 1 } });
          await svc.confirmPlan({ ...user }, proposed.uuid, { planVersion: 1, idempotencyKey: key() });
          const a1 = await attemptOf(proposed.uuid, 1);
          await dsp.receivedAttempt(agent(), a1.uuid, { connectionUuid });
          await ack(a1.uuid);
          // Worker 1 runs with a stalled heartbeat; worker 2 only just started waiting executor_offline
          // (within the grace — not attention) — the old list guess named executor_offline.
          await db.swarmAttempt.update({ where: { uuid: a1.uuid }, data: { lastHeartbeatAt: new Date(Date.now() - 10 * MIN), ackAt: new Date(Date.now() - 11 * MIN) } });
          await db.swarmWorker.update({ where: { uuid: (await workerOf(proposed.uuid, 2)).uuid }, data: { waitReason: "executor_offline", dispatchWaitStartedAt: new Date(), offlineSince: new Date() } });
          const [listed] = (await svc.listRunsForIdea({ ...user }, ideaUuid)).filter((r) => r.uuid === proposed.uuid);
          expect(listed).toMatchObject({ attentionCount: 1, attentionReason: "stalled", waitingCounts: { executor_offline: 1 } });
          const detail = await svc.getRun({ ...user }, proposed.uuid);
          const online = [{ uuid: connectionUuid, effectiveStatus: "online" }];
          const fromDetail = deriveSwarmHealth(detail, online);
          const fromList = deriveSwarmHealth({ ...listed, workers: undefined });
          expect(fromDetail.attention?.reason).toBe("stalled");
          expect(fromList).toEqual({ state: "attention", attention: { workerUuid: null, reason: fromDetail.attention!.reason } });
        });
      });

      it("a read-only retry pinned to cwd1 waits instead of moving to cwd2", async () => {
        const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
        const a2 = await attemptOf(run.uuid, 2);
        const instance = await db.agentInstance.create({ data: { companyUuid, agentUuid: bUuid, host: "b-box", cwd: "/b" } });
        await db.task.update({ where: { uuid: taskUuid }, data: { assigneeType: "agent_instance", assigneeUuid: instance.uuid } });
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { status: "offline" } });
        await db.daemonConnection.create({ data: {
          companyUuid, agentUuid: bUuid, clientType: "claude_code", status: "online", host: "b-box", cwd: "/b2", lastSeenAt: new Date(), capabilities: ["swarmWorker"],
        } });
        expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true })).outcome).toBe("retrying");
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "executor_offline", executionCwd: "/b" });
        expect((await events(run.uuid)).some((e) => e.type === "worker_place_changed")).toBe(false);
      });

      describe("writable delegate in A's repository", () => {
        beforeEach(async () => {
          await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", GIT] } });
          await db.daemonConnection.update({ where: { uuid: bConnection }, data: { host: "box", cwd: "/repo-wt", capabilities: ["swarmWorker", GIT] } });
        });

        const retryAwaitingExit = async () => {
          const run = await startRun(delegated({ ...WRITABLE, maxAttemptsPerWorker: 3, dispatchWaitSec: 1800 }));
          const a2 = await attemptOf(run.uuid, 2);
          // The process tree is not confirmed gone: the retry must wait for the old writer.
          expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: false })).outcome).toBe("retrying");
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "exit_confirm" });
          return { run, a2 };
        };

        it("exit_confirm beyond 240 s with the executor online is bound only by dispatchWaitSec", async () => {
          const { run } = await retryAwaitingExit();
          let now = at(400 * SEC);
          await seen(now);
          await dsp.sweepSwarm({ now });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "exit_confirm" });
          now = at(1805 * SEC);
          await seen(now);
          await dsp.sweepSwarm({ now });
          const w2 = await workerOf(run.uuid, 2);
          expect(w2).toMatchObject({ status: "failed", failureReason: "no_capable_daemon_timeout" });
          const failed = (await events(run.uuid)).find((e) => e.type === "worker_failed" && e.workerUuid === w2.uuid)!;
          expect(failed.payload).toMatchObject({ waitReason: "exit_confirm", deadline: "total" });
        });

        it("exit_confirm for 300 s, then executor_offline, then a reconnect within 240 s dispatches attempt 2", async () => {
          const { run, a2 } = await retryAwaitingExit();
          const startedAt = (await workerOf(run.uuid, 2)).dispatchWaitStartedAt!;
          let now = at(300 * SEC);
          await seen(now, "offline");
          await dsp.sweepSwarm({ now });
          const offline = await workerOf(run.uuid, 2);
          expect(offline).toMatchObject({ status: "retrying", waitReason: "executor_offline" });
          // The total clock is kept across counting reasons; the grace starts at the move.
          expect(offline.dispatchWaitStartedAt!.getTime()).toBe(startedAt.getTime());
          expect(offline.offlineSince!.getTime()).toBe(now.getTime());
          now = at(500 * SEC);
          await seen(now, "offline");
          await dsp.sweepSwarm({ now });
          expect((await workerOf(run.uuid, 2)).status).toBe("retrying");
          await db.swarmAttempt.update({ where: { uuid: a2.uuid }, data: { exitConfirmedAt: now } });
          now = at(520 * SEC);
          await seen(now);
          await dsp.sweepSwarm({ now });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2 });
          expect((await attemptOf(run.uuid, 2, 2)).connectionUuid).toBe(bConnection);
        });

        it("the repository reference ignores A's stale offline row and waits main_place_pending with A offline", async () => {
          const run = await startRun(delegated({ ...WRITABLE, maxAttemptsPerWorker: 3 }));
          // A's newer online row reports the current gitCommonDir; an older offline row a stale one.
          await db.daemonConnection.create({ data: {
            companyUuid, agentUuid, clientType: "codex", status: "offline", host: "box", cwd: "/repo",
            lastSeenAt: new Date(Date.now() - 10 * MIN), capabilities: ["swarmWorker", "gitCommonDir=/old/.git"],
          } });
          const a2 = await attemptOf(run.uuid, 2);
          expect((await dsp.reportAttemptExit(asB(), a2.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true })).outcome).toBe("retrying");
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2 });
          // A goes offline: B's next retry waits for A's place instead of comparing the stale row.
          const a2b = await attemptOf(run.uuid, 2, 2);
          await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
          await dsp.reportAttemptExit(asB(), a2b.uuid, { connectionUuid: bConnection, exitReason: "crash", pidGone: true });
          expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "retrying", waitReason: "main_place_pending" });
        });
      });
    });

    it("a dispatch-time failure decided outside the run lock never kills a worker a concurrent pass just dispatched (review M1)", async () => {
      const run = await startRun(delegated({ ...PLAN, maxAttemptsPerWorker: 3 }));
      const a2 = await attemptOf(run.uuid, 2);
      // Attempt 1 ended: the worker waits for its retry on B's fixed place (direct state, no dispatch).
      await db.swarmAttempt.update({ where: { uuid: a2.uuid }, data: { status: "failed", failureReason: "crash", endedAt: new Date() } });
      await db.swarmWorker.update({ where: { uuid: a2.workerUuid }, data: { status: "retrying" } });
      // Pass P1 reads B's connections while B is reconnecting (none online). Before P1 takes the
      // run lock to fail the worker, pass P2 (the sweeper) sees B back online and dispatches it.
      let interleaved = false;
      const intercepted = {
        ...db.daemonConnection,
        findMany: async (args: { where?: { agentUuid?: string } }) => {
          if (!interleaved && args?.where?.agentUuid === bUuid) {
            interleaved = true;
            state.db = db;
            const p2 = await dsp.dispatchPending(companyUuid, run.uuid);
            expect(p2.dispatched.map((d) => d.connectionUuid)).toEqual([bConnection]);
            return [];
          }
          return db.daemonConnection.findMany(args as never);
        },
      };
      state.db = new Proxy(db, {
        get(target, prop) {
          if (prop === "daemonConnection") return intercepted;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        const p1 = await dsp.dispatchPending(companyUuid, run.uuid);
        expect(p1.dispatched).toEqual([]);
      } finally {
        state.db = db;
      }
      expect(interleaved).toBe(true);
      // P1's stale `no_capable_daemon` was dropped: the worker stays dispatched on its live attempt 2.
      expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", currentAttempt: 2, failureReason: null });
      const live = await attemptOf(run.uuid, 2, 2);
      expect(live).toMatchObject({ status: "dispatched", connectionUuid: bConnection });
      expect((await db.swarmWorkerCredential.findFirstOrThrow({ where: { workerUuid: a2.workerUuid, attempt: 2 } })).revokedAt).toBeNull();
      expect((await events(run.uuid)).some((e) => e.type === "worker_failed" && e.workerUuid === a2.workerUuid)).toBe(false);
      // The guard itself: a stale snapshot (attempt 1) is a no-op; the current one still fails.
      expect(await svc.failWorker(companyUuid, a2.workerUuid, "no_capable_daemon", svc.SYSTEM_ACTOR, { undispatchedAttempt: 1 }))
        .toEqual({ changed: false, completed: false });
      await db.swarmWorker.update({ where: { uuid: a2.workerUuid }, data: { status: "retrying" } });
      expect(await svc.failWorker(companyUuid, a2.workerUuid, "no_capable_daemon", svc.SYSTEM_ACTOR, { undispatchedAttempt: 1 }))
        .toEqual({ changed: false, completed: false });
      expect((await svc.failWorker(companyUuid, a2.workerUuid, "no_capable_daemon", svc.SYSTEM_ACTOR, { undispatchedAttempt: 2 })).changed).toBe(true);
    });

    describe("writable: same host + equal gitCommonDir", () => {
      beforeEach(async () => {
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker", GIT] } });
        // B serves a linked worktree of A's repository on A's host.
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { host: "box", cwd: "/repo-wt", capabilities: ["swarmWorker", GIT] } });
      });

      it("a linked worktree on the same host dispatches into B's cwd", async () => {
        const run = await startRun(delegated(WRITABLE));
        const w2 = await workerOf(run.uuid, 2);
        expect(w2).toMatchObject({ status: "dispatched", executionHost: "box", executionCwd: "/repo-wt", branch: `chorus/swarm/${run.uuid.slice(0, 8)}/w2` });
        const a2 = await attemptOf(run.uuid, 2);
        expect(a2.connectionUuid).toBe(bConnection);
        expect(await db.daemonSessionTurn.findFirstOrThrow({ where: { sessionUuid: a2.daemonSessionUuid! } })).toMatchObject({ wakeRuntimeCwd: "/repo-wt" });
        // The worktree report is the executor's: B may report, A may not.
        await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { worktreePath: "/repo-wt/.chorus/swarm-worktrees/x/2", worktreeState: "active" } });
        await expect(dsp.reportWorktreeState(agent(), w2.uuid, { state: "retained" })).rejects.toMatchObject({ swarmCode: "not_found" });
        expect(await dsp.reportWorktreeState(asB(), w2.uuid, { state: "retained", reason: "unmerged" })).toMatchObject({ worktreeState: "retained", changed: true });
        const w1 = await workerOf(run.uuid, 1);
        await expect(dsp.reportWorktreeState(asB(), w1.uuid, { state: "retained" })).rejects.toMatchObject({ swarmCode: "not_found" });
      });

      describe("swarm_cleanup after finalize (harden-swarm-dispatch-resilience D9)", () => {
        const toAggregating = async (runUuid: string, createdAt = new Date()) => {
          await db.swarmWorker.updateMany({ where: { runUuid }, data: { status: "succeeded" } });
          await db.swarmAttempt.updateMany({ where: { runUuid }, data: { status: "succeeded", endedAt: new Date() } });
          await db.swarmRun.update({ where: { uuid: runUuid }, data: { status: "aggregating" } });
          const run = await db.swarmRun.findUniqueOrThrow({ where: { uuid: runUuid } });
          await db.swarmRunEvent.create({ data: {
            companyUuid, runUuid, seq: run.nextEventSeq, type: "completed", dedupeKey: `swarm-complete:${runUuid}`,
            actorType: "system", actorUuid: "system", actorLabel: "Chorus", payload: {}, createdAt,
          } });
          await db.swarmRun.update({ where: { uuid: runUuid }, data: { nextEventSeq: run.nextEventSeq + 1 } });
        };
        const cleanups = () => controls.filter((c) => c.command === "swarm_cleanup");

        // Listen on B's control channel too (the suite only listens on A's).
        const onB = (event: Record<string, unknown>) => { controls.push(event); };
        beforeEach(() => { eventBus.on(`control:${bConnection}`, onB); });
        afterEach(() => {
          eventBus.off(`control:${bConnection}`, onB);
          dsp.setRevokedExecutorsForRun(null);
        });

        it("finalize sends swarm_cleanup to A's and B's online connections on the run's host only, never as an interrupt", async () => {
          const run = await startRun(delegated(WRITABLE));
          // Noise: B offline elsewhere, B online on another host, and an unrelated agent online on the host.
          await db.daemonConnection.create({ data: { companyUuid, agentUuid: bUuid, clientType: "codex", status: "offline", host: "box", cwd: "/old", lastSeenAt: new Date(Date.now() - 10 * MIN), capabilities: ["swarmWorker"] } });
          await db.daemonConnection.create({ data: { companyUuid, agentUuid: bUuid, clientType: "codex", status: "online", host: "far", cwd: "/x", lastSeenAt: new Date(), capabilities: ["swarmWorker"] } });
          const stranger = (await db.agent.create({ data: { companyUuid, name: "Stranger", ownerUuid: userUuid, roles: [], permissions: [] } })).uuid;
          await db.daemonConnection.create({ data: { companyUuid, agentUuid: stranger, clientType: "codex", status: "online", host: "box", cwd: "/repo", lastSeenAt: new Date(), capabilities: ["swarmWorker"] } });
          await toAggregating(run.uuid);
          controls = [];
          await svc.finalizeRun(agent(), run.uuid, { status: "partially_failed", summary: [] });
          expect(cleanups().map((c) => c.targetConnectionUuid).sort()).toEqual([bConnection, connectionUuid].sort());
          expect(cleanups()[0]).toEqual({ type: "control", command: "swarm_cleanup", targetConnectionUuid: expect.any(String), entityType: "swarm_run", entityUuid: run.uuid });
          expect(controls.some((c) => c.command === "interrupt")).toBe(false);
          // B's daemon removes the merged tree and its `removed` report is accepted.
          const w2 = await workerOf(run.uuid, 2);
          await db.swarmWorker.update({ where: { uuid: w2.uuid }, data: { worktreePath: "/repo-wt/.chorus/swarm-worktrees/x/2", worktreeState: "merged" } });
          expect(await dsp.reportWorktreeState(asB(), w2.uuid, { state: "removed" })).toMatchObject({ worktreeState: "removed", changed: true });
        });

        it("the real revocation predicate excludes an executor revoked for the run", async () => {
          const run = await startRun(delegated(WRITABLE));
          await toAggregating(run.uuid);
          // B's agent revocation covers this run (cutoff after run creation); processed so no sweep runs.
          await db.swarmExecutorRevocation.create({ data: { companyUuid, scopeKind: "agent", agentUuid: bUuid, source: "api_key_revoked", cutoffAt: new Date(), processedAt: new Date() } });
          controls = [];
          await svc.finalizeRun(agent(), run.uuid, { status: "partially_failed", summary: [] });
          expect(cleanups().map((c) => c.targetConnectionUuid)).toEqual([connectionUuid]);
        });

        it("a revoked executor gets no swarm_cleanup (hook stub); the auto-finalize path sends it too; offline is skipped", async () => {
          const run = await startRun(delegated(WRITABLE));
          await toAggregating(run.uuid, new Date(Date.now() - 25 * 60 * MIN));
          dsp.setRevokedExecutorsForRun(({ runUuid }) => new Set(runUuid === run.uuid ? [bUuid] : []));
          controls = [];
          expect(await svc.autoFinalizeStaleRuns()).toBe(1);
          expect(cleanups().map((c) => c.targetConnectionUuid)).toEqual([connectionUuid]);
          // Offline connections are skipped and nothing throws.
          dsp.setRevokedExecutorsForRun(null);
          await db.daemonConnection.updateMany({ where: { companyUuid }, data: { status: "offline" } });
          expect(await dsp.notifyExecutorCleanup({ companyUuid, runUuid: run.uuid })).toEqual([]);
          // A read-only run is never cleaned up.
          const readonly = await startRun(delegated());
          expect(await dsp.notifyExecutorCleanup({ companyUuid, runUuid: readonly.uuid })).toEqual([]);
        });
      });

      const mismatch = async (setup: () => Promise<unknown>, expected: string) => {
        await setup();
        const run = await startRun(delegated(WRITABLE));
        const w2 = await workerOf(run.uuid, 2);
        expect(w2).toMatchObject({ status: "failed", failureReason: "executor_repo_mismatch" });
        expect(await db.swarmAttempt.count({ where: { workerUuid: w2.uuid } })).toBe(0);
        expect((await workerOf(run.uuid, 1)).status).toBe("dispatched");
        const failed = (await events(run.uuid)).find((e) => e.type === "worker_failed" && e.workerUuid === w2.uuid)!;
        expect(failed.payload).toMatchObject({ reason: "executor_repo_mismatch", executorAgentUuid: bUuid, mismatch: expected });
      };

      it("a separate clone fails fast with executor_repo_mismatch", () =>
        mismatch(() => db.daemonConnection.update({ where: { uuid: bConnection }, data: { capabilities: ["swarmWorker", "gitCommonDir=/clone/.git"] } }), "git_common_dir"));
      it("another host fails executor_repo_mismatch even with an equal gitCommonDir", () =>
        mismatch(() => db.daemonConnection.update({ where: { uuid: bConnection }, data: { host: "b-box" } }), "host"));
      it("an executor that does not report gitCommonDir fails executor_repo_mismatch", () =>
        mismatch(() => db.daemonConnection.update({ where: { uuid: bConnection }, data: { capabilities: ["swarmWorker"] } }), "executor_git_common_dir_missing"));
      it("a main agent that does not report gitCommonDir fails executor_repo_mismatch", () =>
        mismatch(() => db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { capabilities: ["swarmWorker"] } }), "main_git_common_dir_missing"));

      it("a chorus-mode executor fails writable_requires_yolo; no capable connection fails no_capable_daemon", async () => {
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { capabilities: ["swarmWorker", "swarmReadonlyOnly", GIT] } });
        const run = await startRun(delegated(WRITABLE));
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "failed", failureReason: "writable_requires_yolo" });
        expect((await workerOf(run.uuid, 1)).status).toBe("dispatched");
        await db.daemonConnection.update({ where: { uuid: bConnection }, data: { capabilities: [] } });
        const second = await startRun(delegated(WRITABLE));
        expect(await workerOf(second.uuid, 2)).toMatchObject({ status: "failed", failureReason: "no_capable_daemon" });
      });

      it("with no fixed run place, the delegated worker waits for A, then fixes the run's place on A's reference", async () => {
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "offline" } });
        const run = await startRun(delegated(WRITABLE));
        expect(run.executionHost).toBeNull();
        expect((await workerOf(run.uuid, 2)).status).toBe("pending");
        expect((await dsp.dispatchPending(companyUuid, run.uuid)).dispatched).toHaveLength(0);
        expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "pending", waitReason: "main_place_pending" });
        expect(await workerOf(run.uuid, 1)).toMatchObject({ status: "pending", waitReason: "executor_offline" });
        await db.daemonConnection.update({ where: { uuid: connectionUuid }, data: { status: "online", lastSeenAt: new Date() } });
        const fresh = await db.swarmRun.findFirstOrThrow({ where: { uuid: run.uuid } });
        // Both workers dispatch now: A on its own connection, B on its linked worktree.
        const result = await dsp.dispatchPending(companyUuid, fresh.uuid);
        expect(result.dispatched.map((d) => d.connectionUuid).sort()).toEqual([bConnection, connectionUuid].sort());
        expect(await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } })).toMatchObject({ executionHost: "box", executionCwd: "/repo" });
        expect(await workerOf(run.uuid, 2)).toMatchObject({ executionHost: "box", executionCwd: "/repo-wt" });
        expect(await workerOf(run.uuid, 1)).toMatchObject({ executionHost: "box", executionCwd: "/repo" });
      });
    });

    it("readonly runs have no host / cwd constraint for a delegated executor", async () => {
      await db.daemonConnection.update({ where: { uuid: bConnection }, data: { host: "far", cwd: "/elsewhere", capabilities: ["swarmWorker", "swarmReadonlyOnly"] } });
      const run = await startRun(delegated());
      expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "dispatched", executionHost: "far", executionCwd: "/elsewhere" });
    });

    // ===== §7: audit attribution, per-executor usage, exit diagnostics =====

    const ackB = (attemptUuid: string) => dsp.ackAttempt(asB(), attemptUuid, {
      connectionUuid: bConnection, readonlyEnforcement: "harness_sandbox", budgetEnforcement: "advisory", credentialIsolation: "full",
    });
    /** B's agent key (its daemon's REST credential). */
    const bKey = async () => {
      const { generateApiKey } = await import("@/lib/api-key");
      const generated = generateApiKey();
      await db.apiKey.create({ data: { companyUuid, agentUuid: bUuid, keyHash: generated.hash, keyPrefix: generated.prefix } });
      return generated.key;
    };

    it("a delegated worker's events and Activity are attributed to the executor, label the delegator and carry both agents", async () => {
      const run = await startRun(delegated());
      const a2 = await attemptOf(run.uuid, 2);
      const raw = (await tokenOf(a2))!;
      await ackB(a2.uuid);
      await routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: raw, body: { text: "halfway" } }), params(""));
      const delivered = await json(await routes.wDeliver.POST(req("/api/swarm-worker/deliver", {
        method: "POST", bearer: raw, body: { outcome: "succeeded", summary: "B found it", dedupeKey: "final" },
      }), params("")));
      expect(delivered.body.data).toMatchObject({ accepted: true });
      const label = "Bea · worker 2 (delegated by Clay)";
      const evs = await events(run.uuid);
      expect(evs.find((e) => e.type === "progress")).toMatchObject({ actorType: "worker", actorUuid: bUuid, actorLabel: label });
      expect(evs.find((e) => e.type === "delivery_accepted")).toMatchObject({ actorUuid: bUuid, actorLabel: label });
      const activity = await db.activity.findFirstOrThrow({ where: { companyUuid, action: "swarm_worker_delivered" } });
      expect(activity).toMatchObject({ actorType: "agent", actorUuid: bUuid, sessionName: label });
      expect(activity.value).toMatchObject({ initiatorAgentUuid: agentUuid, executorAgentUuid: bUuid, workerUuid: a2.workerUuid });
      // The main agent's own worker keeps the plain label.
      const a1 = await attemptOf(run.uuid, 1);
      const rawA = (await tokenOf(a1))!;
      await ack(a1.uuid);
      await routes.wProgress.POST(req("/api/swarm-worker/progress", { method: "POST", bearer: rawA, body: { text: "mine" } }), params(""));
      expect((await events(run.uuid)).find((e) => e.type === "progress" && e.workerUuid === a1.workerUuid))
        .toMatchObject({ actorUuid: agentUuid, actorLabel: "Clay · worker 1" });
    });

    it("usage counts the delegated executor's turns (also via the executor fallback key), per executor; over budget stops dispatch", async () => {
      const run = await startRun(delegated({ ...PLAN, budgetTokens: 8_000 }));
      const a1 = await attemptOf(run.uuid, 1);
      const a2 = await attemptOf(run.uuid, 2);
      await ack(a1.uuid);
      await ackB(a2.uuid);
      await db.daemonSessionTurn.updateMany({ where: { sessionUuid: a1.daemonSessionUuid! }, data: { status: "ended", usage: { inputTokens: 100, outputTokens: 20 } } });
      await db.daemonSessionTurn.updateMany({ where: { sessionUuid: a2.daemonSessionUuid! }, data: { status: "ended", usage: { inputTokens: 9_000, outputTokens: 1_000 } } });
      // The fallback: B's attempt lost its session link; the (executor, swarm:<worker>:<n>) key still finds it.
      await db.swarmAttempt.update({ where: { uuid: a2.uuid }, data: { daemonSessionUuid: null } });
      const fresh = await db.swarmRun.findUniqueOrThrow({ where: { uuid: run.uuid } });
      const usage = await svc.computeUsageBreakdown(companyUuid, fresh);
      expect(usage.total).toMatchObject({ budgetCountedTokens: 10_120, reportedTurns: 2 });
      expect(usage.byExecutor[bUuid]).toMatchObject({ budgetCountedTokens: 10_000, reportedTurns: 1 });
      expect(usage.byExecutor[agentUuid]).toMatchObject({ budgetCountedTokens: 120, reportedTurns: 1 });
      expect(usage.byWorker[a2.workerUuid]).toMatchObject({ budgetCountedTokens: 10_000 });
      expect((await svc.getRun(user, run.uuid)).executorUsage[bUuid]).toMatchObject({ budgetCountedTokens: 10_000 });
      // A's worker crashes and would retry: the run is over budget (B's turns count), so no new attempt starts.
      expect((await dsp.reportAttemptExit(agent(), a1.uuid, { connectionUuid, exitReason: "crashed", pidGone: true })).outcome).toBe("retrying");
      await dsp.sweepSwarm();
      expect((await events(run.uuid)).find((e) => e.type === "budget_warning"))
        .toMatchObject({ payload: { budgetCountedTokens: 10_120, budgetTokens: 8_000 } });
      expect(await workerOf(run.uuid, 1)).toMatchObject({ status: "failed", failureReason: "budget_exhausted", currentAttempt: 1 });
      expect(await db.swarmAttempt.count({ where: { workerUuid: a1.workerUuid } })).toBe(1);
      // B's running attempt continues (the budget is advisory).
      expect(await workerOf(run.uuid, 2)).toMatchObject({ status: "running" });
    });

    it("a failed delegated exit carries the redacted diagnostic, readable by the initiator through the run event log", async () => {
      const run = await startRun(delegated());
      const a2 = await attemptOf(run.uuid, 2);
      await ackB(a2.uuid);
      const stderr = "Error: auth failed for chw_SECRETSECRETSECRET1234 with CHORUS_API_KEY=cho_abc123secret\n" +
        "  at load (/home/bea/.config/chorus/creds.json:3:1)\n  at run (/b/src/index.ts:10:5)";
      const exit = await json(await routes.exit.POST(req(`/api/daemon/swarm-attempts/${a2.uuid}/exit`, {
        method: "POST", bearer: await bKey(),
        body: { connectionUuid: bConnection, exitReason: "crashed", pidGone: true, wakeError: { exitCode: 1, signal: null, message: "auth failed", details: stderr } },
      }), params(a2.uuid)));
      expect(exit.status).toBe(200);
      const ended = (await events(run.uuid)).find((e) => e.type === "attempt_exited" && e.workerUuid === a2.workerUuid)!;
      const diagnostic = (ended.payload as { diagnostic: Record<string, unknown> }).diagnostic;
      expect(diagnostic).toMatchObject({ exitCode: 1, signal: null, reason: "crashed" });
      const summary = diagnostic.summary as string;
      expect(summary).toContain("auth failed");
      expect(summary).toContain("/b/src/index.ts:10:5"); // inside the attempt's working directory
      expect(summary).not.toMatch(/chw_|cho_|SECRET|abc123|\/home\/bea/);
      expect(summary).toContain("CHORUS_API_KEY=[redacted]");
      // The initiator (A, a project member) reads it through the event log.
      const page = await svc.listEvents(agent(), run.uuid, 0);
      expect(JSON.stringify(page)).toContain("auth failed");
      expect(JSON.stringify(page)).not.toContain("SECRETSECRET");
    });

    it("server-side ends (lost / timed out) carry a reason-only diagnostic", async () => {
      const run = await startRun(delegated());
      const a2 = await attemptOf(run.uuid, 2);
      await ackB(a2.uuid);
      await db.swarmAttempt.update({ where: { uuid: a2.uuid }, data: { deadlineAt: new Date(Date.now() - MIN) } });
      await dsp.sweepSwarm();
      expect((await events(run.uuid)).find((e) => e.type === "attempt_timed_out" && e.workerUuid === a2.workerUuid)).toMatchObject({
        payload: { reason: "deadline_exceeded", diagnostic: { exitCode: null, signal: null, reason: "deadline_exceeded", summary: null } },
      });
      // The process exits later with an error: the late_exit event carries the daemon's diagnostic.
      await dsp.reportAttemptExit(asB(), a2.uuid, {
        connectionUuid: bConnection, exitReason: "deadline_exceeded", pidGone: true, wakeError: { exitCode: null, signal: "SIGTERM", message: "killed" },
      });
      expect((await events(run.uuid)).find((e) => e.type === "late_exit" && e.workerUuid === a2.workerUuid)).toMatchObject({
        payload: { diagnostic: { exitCode: null, signal: "SIGTERM", reason: "deadline_exceeded", summary: "killed" } },
      });
    });

    it("a daemon's free-text exit reason and signal never reach an event: unknown values publish as `other` (review finding 5)", async () => {
      const run = await startRun(delegated());
      const a2 = await attemptOf(run.uuid, 2);
      await ackB(a2.uuid);
      const leaky = "crash at /home/bea/.ssh/id_rsa CHORUS_API_KEY=cho_leak";
      await dsp.reportAttemptExit(asB(), a2.uuid, {
        connectionUuid: bConnection, exitReason: leaky, pidGone: true,
        wakeError: { exitCode: 3, signal: "SIG_cho_leak", message: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----" },
      });
      const ended = (await events(run.uuid)).find((e) => e.type === "attempt_exited" && e.workerUuid === a2.workerUuid)!;
      expect(ended.payload).toMatchObject({ diagnostic: { exitCode: 3, signal: "other", reason: "other", summary: "[redacted]" } });
      const attempt = await db.swarmAttempt.findUniqueOrThrow({ where: { uuid: a2.uuid } });
      expect(attempt.failureReason).toBe("other");
      const all = JSON.stringify(await svc.listEvents(agent(), run.uuid, 0));
      expect(all).not.toMatch(/cho_leak|\.ssh|MIIEvQ/);
    });
  });

  it("parseSelfReport persists the declared capabilities on (re)registration", async () => {
    const { parseSelfReport, parseCapabilities, registerConnection } = await import("../daemon-connection.service");
    expect(parseCapabilities("swarmWorker, bad value,swarmWorker,x9")).toEqual(["swarmWorker", "x9"]);
    expect(parseCapabilities(null)).toEqual([]);
    const report = parseSelfReport(new URLSearchParams("clientType=claude_code&host=h&cwd=/c&capabilities=swarmWorker"));
    expect(report.capabilities).toEqual(["swarmWorker"]);
    const handle = await registerConnection(companyUuid, agentUuid, report);
    expect(await db.daemonConnection.findUniqueOrThrow({ where: { uuid: (handle as { uuid: string }).uuid } })).toMatchObject({ capabilities: ["swarmWorker"] });
    await registerConnection(companyUuid, agentUuid, parseSelfReport(new URLSearchParams("clientType=claude_code&host=h&cwd=/c")));
    expect((await db.daemonConnection.findUniqueOrThrow({ where: { uuid: (handle as { uuid: string }).uuid } })).capabilities).toEqual([]);
    // The repository identity rides along as one capability entry (swarm delegation).
    await registerConnection(companyUuid, agentUuid, parseSelfReport(new URLSearchParams("clientType=claude_code&host=h&cwd=/c&capabilities=swarmWorker&gitCommonDir=%2Fr%2C1%2F.git")));
    const withDir = await db.daemonConnection.findUniqueOrThrow({ where: { uuid: (handle as { uuid: string }).uuid } });
    expect(withDir.capabilities).toEqual(["swarmWorker", "gitCommonDir=/r,1/.git"]);
  });
});
