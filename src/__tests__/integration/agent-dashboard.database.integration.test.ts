// Opt-in: set RESEARCH_DATABASE_URL to an isolated, migrated database; skipped otherwise.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
// Relative import: the "@/generated/prisma/client" alias points at a test stub.
import { PrismaClient } from "../../generated/prisma/client";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/event-bus", () => ({ eventBus: { emitChange: vi.fn() } }));

const url = process.env.RESEARCH_DATABASE_URL;

describe.skipIf(!url)("agent dashboard busy time through the real session write path", () => {
  const companyUuid = randomUUID();
  const agentUuid = randomUUID();
  const projectUuid = randomUUID();
  const taskUuid = randomUUID();
  const auth = { type: "user" as const, companyUuid, actorUuid: randomUUID(), workspaceAdmin: true };
  const H = 60 * 60 * 1000;
  const t0 = new Date("2026-11-20T08:00:00.000Z");
  const at = (offsetMs: number) => new Date(t0.getTime() + offsetMs);

  let pool: pg.Pool;
  let prisma: PrismaClient;
  let sessions: typeof import("@/services/session.service");
  let dashboard: typeof import("@/services/agent-dashboard.service");
  type ToolHandler = (params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const tools: Record<string, ToolHandler> = {};

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = prisma;
    sessions = await import("@/services/session.service");
    dashboard = await import("@/services/agent-dashboard.service");
    const { registerSessionTools } = await import("@/mcp/tools/session");
    const server = { registerTool: (name: string, _config: unknown, handler: ToolHandler) => { tools[name] = handler; } };
    registerSessionTools(server as never, {
      type: "agent", companyUuid, actorUuid: agentUuid, ownerUuid: auth.actorUuid,
      roles: ["developer_agent"], permissions: [], agentName: "Dash Agent",
    });
    await prisma.company.create({ data: { uuid: companyUuid, name: `dash-${companyUuid.slice(0, 8)}` } });
    await prisma.agent.create({ data: { uuid: agentUuid, companyUuid, name: "Dash Agent", roles: ["developer_agent"] } });
    await prisma.project.create({ data: { uuid: projectUuid, companyUuid, name: "Dash" } });
    await prisma.task.create({
      data: {
        uuid: taskUuid, companyUuid, projectUuid, title: "Dash task", status: "assigned", createdByUuid: auth.actorUuid,
        assigneeType: "agent", assigneeUuid: agentUuid,
      },
    });
  });

  afterEach(() => { vi.useRealTimers(); });

  afterAll(async () => {
    vi.useRealTimers();
    if (!prisma) return;
    await prisma.agentSessionInterval.deleteMany({ where: { companyUuid } });
    await prisma.sessionTaskCheckin.deleteMany({ where: { taskUuid } });
    await prisma.task.deleteMany({ where: { companyUuid } });
    await prisma.project.deleteMany({ where: { companyUuid } });
    await prisma.agentSession.deleteMany({ where: { companyUuid } });
    await prisma.agent.deleteMany({ where: { companyUuid } });
    await prisma.company.deleteMany({ where: { uuid: companyUuid } });
    await prisma.$disconnect();
    await pool.end();
  });

  it("counts both open stretches and excludes the closed gap", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    vi.setSystemTime(at(0));
    const session = await sessions.createSession({ companyUuid, agentUuid, name: "worker" });
    vi.setSystemTime(at(1 * H));
    await sessions.closeSession(companyUuid, session.uuid);
    vi.setSystemTime(at(3 * H));
    await sessions.reopenSession(companyUuid, session.uuid);

    // Mid-second-stretch: 1h closed stretch + 15m of the open one.
    vi.setSystemTime(at(3.25 * H));
    const open = await dashboard.getAgentDashboard(auth, at(3.25 * H));
    expect(open.agents[0].busyPct["24h"]).toBe(Math.round(((1.25 * H) / (24 * H)) * 1000) / 10);
    expect(open.agents[0].activeSessions.map((s) => s.sessionUuid)).toEqual([session.uuid]);

    vi.setSystemTime(at(3.5 * H));
    await sessions.closeSession(companyUuid, session.uuid);

    const rows = await prisma.agentSessionInterval.findMany({
      where: { sessionUuid: session.uuid },
      orderBy: { startedAt: "asc" },
      select: { startedAt: true, endedAt: true },
    });
    expect(rows).toEqual([
      { startedAt: at(0), endedAt: at(1 * H) },
      { startedAt: at(3 * H), endedAt: at(3.5 * H) },
    ]);

    vi.setSystemTime(at(4 * H));
    const closed = await dashboard.getAgentDashboard(auth, at(4 * H));
    // 1h + 30m busy; the 2h gap between close and reopen is not counted.
    expect(closed.agents[0].busyPct).toEqual({
      "24h": Math.round(((1.5 * H) / (24 * H)) * 1000) / 10,
      "7d": Math.round(((1.5 * H) / (7 * 24 * H)) * 1000) / 10,
    });
    expect(closed.agents[0].activeSessions).toEqual([]);
    expect(closed.agents[0].lastHeartbeatAt).toBe(at(3.5 * H).toISOString());
  });

  it("lets only one of two concurrent reopens open an interval", async () => {
    vi.useRealTimers();
    const session = await sessions.createSession({ companyUuid, agentUuid, name: "racer" });
    await sessions.closeSession(companyUuid, session.uuid);

    const results = await Promise.allSettled([
      sessions.reopenSession(companyUuid, session.uuid),
      sessions.reopenSession(companyUuid, session.uuid),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [rejected] = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(String(rejected.reason)).toContain("Only closed sessions can be reopened");
    expect(await prisma.agentSessionInterval.count({ where: { sessionUuid: session.uuid, endedAt: null } })).toBe(1);
    // This session uses the real clock, so left open it could overlap the fixed dates below.
    await sessions.closeSession(companyUuid, session.uuid);
  });

  it("treats a repeated close as a no-op", async () => {
    vi.useRealTimers();
    const session = await sessions.createSession({ companyUuid, agentUuid, name: "twice" });
    const first = await sessions.closeSession(companyUuid, session.uuid);
    const intervals = await prisma.agentSessionInterval.findMany({ where: { sessionUuid: session.uuid } });

    const second = await sessions.closeSession(companyUuid, session.uuid);

    expect(second.lastActiveAt).toBe(first.lastActiveAt);
    expect(await prisma.agentSessionInterval.findMany({ where: { sessionUuid: session.uuid } })).toEqual(intervals);
  });

  it("closes a stale session's interval at its stale cutoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(10 * H));
    const session = await sessions.createSession({ companyUuid, agentUuid, name: "idle" });
    vi.setSystemTime(at(20 * H));
    await sessions.closeSession(companyUuid, session.uuid);

    const [row] = await prisma.agentSessionInterval.findMany({ where: { sessionUuid: session.uuid } });
    expect(row.endedAt).toEqual(at(11 * H));
    vi.useRealTimers();
  });

  // chorus_close_session must not refresh lastActiveAt before closing.
  it.each([
    ["stale", 30, 40, 31],
    ["fresh", 50, 50.5, 50.5],
  ])("ends a %s session's interval correctly through chorus_close_session", async (_kind, createdH, closedH, endedH) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(createdH * H));
    const session = await sessions.createSession({ companyUuid, agentUuid, name: `mcp-${createdH}` });
    vi.setSystemTime(at(closedH * H));

    const res = await tools.chorus_close_session({ sessionUuid: session.uuid });

    expect(res.isError).toBeUndefined();
    const [row] = await prisma.agentSessionInterval.findMany({ where: { sessionUuid: session.uuid } });
    expect(row.endedAt).toEqual(at(endedH * H));
    vi.useRealTimers();
  });

  describe("activity after a gap", () => {
    const D = 24 * H;
    const intervalsOf = (sessionUuid: string) =>
      prisma.agentSessionInterval.findMany({
        where: { sessionUuid },
        orderBy: { startedAt: "asc" },
        select: { startedAt: true, endedAt: true },
      });
    const lastActiveAtOf = async (sessionUuid: string) =>
      (await prisma.agentSession.findUniqueOrThrow({ where: { uuid: sessionUuid } })).lastActiveAt;
    const pct = (busyMs: number, windowMs: number) => Math.round((busyMs / windowMs) * 1000) / 10;

    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

    async function sessionStartedAt(offsetMs: number, name: string) {
      vi.setSystemTime(at(offsetMs));
      return (await sessions.createSession({ companyUuid, agentUuid, name })).uuid;
    }

    it.each([
      ["chorus_session_heartbeat", 100 * D],
      ["chorus_session_checkin_task", 200 * D],
      ["chorus_session_checkout_task", 300 * D],
    ])("%s after three days starts a new interval and leaves the gap out", async (tool, start) => {
      const sessionUuid = await sessionStartedAt(start, tool);

      vi.setSystemTime(at(start + 3 * D));
      const res = await tools[tool]({ sessionUuid, taskUuid });
      expect(res.isError).toBeUndefined();

      expect(await intervalsOf(sessionUuid)).toEqual([
        { startedAt: at(start), endedAt: at(start + H) },
        { startedAt: at(start + 3 * D), endedAt: null },
      ]);
      expect(await lastActiveAtOf(sessionUuid)).toEqual(at(start + 3 * D));

      const now = at(start + 3 * D + 0.5 * H);
      vi.setSystemTime(now);
      const { agents } = await dashboard.getAgentDashboard(auth, now);
      expect(agents[0].busyPct).toEqual({ "24h": pct(0.5 * H, D), "7d": pct(1.5 * H, 7 * D) });
    });

    it("reading a session after three days records no activity", async () => {
      const start = 400 * D;
      const sessionUuid = await sessionStartedAt(start, "read");

      const now = at(start + 3 * D);
      vi.setSystemTime(now);
      const res = await tools.chorus_get_session({ sessionUuid });

      expect(JSON.parse(res.content[0].text).lastActiveAt).toBe(at(start).toISOString());
      expect(await lastActiveAtOf(sessionUuid)).toEqual(at(start));
      expect(await intervalsOf(sessionUuid)).toEqual([{ startedAt: at(start), endedAt: null }]);
      const { agents } = await dashboard.getAgentDashboard(auth, now);
      expect(agents[0].busyPct).toEqual({ "24h": 0, "7d": pct(H, 7 * D) });
    });

    it.each([
      ["keeps the interval at exactly the threshold", 500 * D, 0, 1],
      ["splits it one millisecond later", 501 * D, 1, 2],
    ])("%s", async (_name, start, extraMs, count) => {
      const sessionUuid = await sessionStartedAt(start, `threshold-${extraMs}`);
      const later = at(start + sessions.SESSION_STALE_THRESHOLD_MS + extraMs);
      vi.setSystemTime(later);

      await sessions.heartbeatSession(companyUuid, sessionUuid);

      const rows = await intervalsOf(sessionUuid);
      expect(rows).toHaveLength(count);
      expect(rows[0]).toEqual({ startedAt: at(start), endedAt: count === 1 ? null : at(start + H) });
      expect(await lastActiveAtOf(sessionUuid)).toEqual(later);
    });

    it("two heartbeats at the same time open exactly one new interval", async () => {
      const start = 600 * D;
      const sessionUuid = await sessionStartedAt(start, "race");
      vi.setSystemTime(at(start + 3 * D));

      // Hold the row until both heartbeats wait for it, so that they really overlap.
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query('SELECT 1 FROM "AgentSession" WHERE uuid = $1 FOR UPDATE', [sessionUuid]);
        const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
        const beats = Promise.all([
          sessions.heartbeatSession(companyUuid, sessionUuid),
          sessions.heartbeatSession(companyUuid, sessionUuid),
        ]);
        await vi.waitFor(async () => {
          // The second waiter can queue behind the first instead of behind the holder.
          const { rows } = await holder.query(
            `WITH RECURSIVE waiting(pid) AS (
               SELECT $1::int
               UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
             ) SELECT count(*)::int - 1 AS n FROM waiting`,
            [pid],
          );
          expect(rows[0].n).toBe(2);
        }, { timeout: 4000, interval: 20 });
        vi.setSystemTime(at(start + 3 * D)); // waitFor moves the faked clock.
        await holder.query("COMMIT");
        await beats;
      } finally {
        holder.release();
      }

      expect(await intervalsOf(sessionUuid)).toEqual([
        { startedAt: at(start), endedAt: at(start + H) },
        { startedAt: at(start + 3 * D), endedAt: null },
      ]);
    });

    it("opens an interval for a session from before intervals were recorded", async () => {
      const start = 700 * D;
      const sessionUuid = await sessionStartedAt(start, "legacy");
      await prisma.agentSessionInterval.deleteMany({ where: { sessionUuid } });

      vi.setSystemTime(at(start + 3 * D));
      await sessions.heartbeatSession(companyUuid, sessionUuid);

      expect(await intervalsOf(sessionUuid)).toEqual([{ startedAt: at(start + 3 * D), endedAt: null }]);
    });

    it("ignores activity on a closed session", async () => {
      const start = 800 * D;
      const sessionUuid = await sessionStartedAt(start, "closed");
      await sessions.closeSession(companyUuid, sessionUuid);
      const before = await intervalsOf(sessionUuid);

      vi.setSystemTime(at(start + 3 * D));
      await sessions.heartbeatSession(companyUuid, sessionUuid);

      expect(await intervalsOf(sessionUuid)).toEqual(before);
      expect(await lastActiveAtOf(sessionUuid)).toEqual(at(start));
    });
  });
});
