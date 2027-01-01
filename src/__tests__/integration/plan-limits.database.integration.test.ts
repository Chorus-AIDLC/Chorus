// Opt-in: set RESEARCH_DATABASE_URL to an isolated, migrated database; skipped otherwise.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
// Relative import: the "@/generated/prisma/client" alias points at a test stub.
import { PrismaClient } from "../../generated/prisma/client";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/event-bus", () => ({ eventBus: { emitChange: vi.fn() } }));
// The stub's DbNull is a string; the real query needs Prisma's sentinel.
vi.mock("@/generated/prisma/client", async () => import("../../generated/prisma/client"));

const url = process.env.RESEARCH_DATABASE_URL;

describe.skipIf(!url)("agent dashboard v2 against a real database", () => {
  const companyUuid = randomUUID();
  const otherCompanyUuid = randomUUID();
  const claudeAgent = randomUUID();
  const codexAgent = randomUUID();
  const auth = { type: "user" as const, companyUuid, actorUuid: randomUUID(), workspaceAdmin: true };
  const H = 60 * 60 * 1000;
  const now = new Date("2026-12-09T17:00:00.000Z");
  const at = (ms: number) => new Date(now.getTime() - ms);

  let pool: pg.Pool;
  let prisma: PrismaClient;
  let planLimits: typeof import("@/services/plan-limit.service");
  let dashboard: typeof import("@/services/agent-dashboard.service");

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = prisma;
    planLimits = await import("@/services/plan-limit.service");
    dashboard = await import("@/services/agent-dashboard.service");
    for (const uuid of [companyUuid, otherCompanyUuid]) {
      await prisma.company.create({ data: { uuid, name: `pl-${uuid.slice(0, 8)}` } });
    }
    await prisma.agent.create({ data: { uuid: claudeAgent, companyUuid, name: "claude-agent" } });
    await prisma.agent.create({ data: { uuid: codexAgent, companyUuid, name: "codex-agent" } });
    await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: claudeAgent, clientType: "claude_code", lastSeenAt: at(H) } });
    await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: codexAgent, clientType: "codex", lastSeenAt: at(H) } });

    const session = await prisma.daemonSession.create({ data: { companyUuid, agentUuid: claudeAgent, sessionId: randomUUID() } });
    const turn = (seq: number, endedAt: Date, usage: object | undefined, trigger = "task_assigned") =>
      prisma.daemonSessionTurn.create({
        data: { sessionUuid: session.uuid, seq, trigger, status: "ended", startedAt: endedAt, endedAt, ...(usage ? { usage } : {}) },
      });
    await turn(1, at(2 * H), { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheCreationTokens: 0, model: "claude-opus-5-5", source: "claude_code" });
    await turn(2, at(3 * 24 * H), { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, model: "sonnet", source: "claude_code" }, "cli_session");
    await turn(3, at(H), undefined);
    await turn(4, at(8 * 24 * H), { inputTokens: 9, outputTokens: 9, model: "claude-opus-5-5", source: "claude_code" });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentPlanLimitSample.deleteMany({ where: { companyUuid: { in: [companyUuid, otherCompanyUuid] } } });
    await prisma.daemonSession.deleteMany({ where: { companyUuid } });
    await prisma.daemonConnection.deleteMany({ where: { companyUuid } });
    await prisma.agent.deleteMany({ where: { companyUuid } });
    await prisma.company.deleteMany({ where: { uuid: { in: [companyUuid, otherCompanyUuid] } } });
    await prisma.$disconnect();
    await pool.end();
  });

  it("stores snapshots, prunes past 14 days and serves the newest window with placeholders", async () => {
    const snapshot = (observedAt: Date, fiveHour: number) => ({
      credentialKind: "daemon",
      source: "claude_code",
      observedAt: observedAt.toISOString(),
      windows: [
        { window: "five_hour", usedPercent: fiveHour, resetsAt: "2026-12-09T21:00:00Z", status: "allowed" },
        { window: "seven_day", usedPercent: 34, resetsAt: "2026-12-15T18:00:00Z", status: "allowed" },
      ],
    });
    // An old row that the next insert prunes, and another company's row it must not touch.
    await prisma.agentPlanLimitSample.create({
      data: {
        companyUuid, agentUuid: claudeAgent, credentialKey: "claude-agent:daemon", credentialKind: "daemon", source: "claude_code",
        window: "five_hour", usedPercent: 99, observedAt: at(15 * 24 * H),
      },
    });
    await prisma.agentPlanLimitSample.create({
      data: {
        companyUuid: otherCompanyUuid, agentUuid: randomUUID(), credentialKey: "x:daemon", credentialKind: "daemon",
        source: "claude_code", window: "five_hour", usedPercent: 1, observedAt: at(15 * 24 * H),
      },
    });

    expect(await planLimits.recordPlanLimitSnapshots({ companyUuid, agentUuid: claudeAgent, snapshots: [snapshot(at(7 * H), 10)], now })).toEqual({ ok: true, written: 2 });
    expect(
      await planLimits.recordPlanLimitSnapshots({ companyUuid, agentUuid: claudeAgent, turnUuid: "turn-x", snapshots: [snapshot(at(30 * 60 * 1000), 18)], now })
    ).toEqual({ ok: true, written: 2 });
    // A retried terminal advance for the same turn inserts nothing.
    expect(
      await planLimits.recordPlanLimitSnapshots({ companyUuid, agentUuid: claudeAgent, turnUuid: "turn-x", snapshots: [snapshot(at(30 * 60 * 1000), 18)], now })
    ).toEqual({ ok: true, written: 0 });
    await planLimits.recordPlanLimitSnapshots({
      companyUuid, agentUuid: codexAgent, now,
      snapshots: [{ credentialKind: "codex", source: "codex", observedAt: at(H).toISOString(), windows: [{ window: "seven_day", usedPercent: 57, resetsAt: "2026-12-14T20:17:39Z" }] }],
    });

    expect(await prisma.agentPlanLimitSample.count({ where: { companyUuid, usedPercent: 99 } })).toBe(0);
    expect(await prisma.agentPlanLimitSample.count({ where: { companyUuid: otherCompanyUuid } })).toBe(1);
    expect(await prisma.agentPlanLimitSample.count({ where: { companyUuid, turnUuid: "turn-x" } })).toBe(2);

    const result = await dashboard.getAgentDashboard(auth, now);
    const [h, m] = result.agents;

    expect(h.planLimits.map((p) => [p.credentialKey, p.window, p.usedPercent, p.stale])).toEqual([
      ["claude-agent:daemon", "five_hour", 18, false],
      ["claude-agent:daemon", "seven_day", 34, false],
    ]);
    expect(m.planLimits.map((p) => [p.credentialKey, p.window, p.usedPercent, p.status])).toEqual([
      ["codex-agent:codex", "five_hour", null, "no_data"],
      ["codex-agent:codex", "seven_day", 57, null],
    ]);

    // Opus 1M in + 100k out = $6; sonnet alias 1M in = $2 (7d only).
    expect(h.tokens.h24).toEqual({ in: 1_000_000, out: 100_000, cacheRead: 0, cacheWrite: 0, estUsd: 6 });
    expect(h.tokens.d7).toEqual({ in: 2_000_000, out: 100_000, cacheRead: 0, cacheWrite: 0, estUsd: 8 });
    expect(h.tokens.byModel.map((b) => b.model)).toEqual(["claude-opus-5-5", "claude-sonnet-5-6"]);
    expect(h.tokens.coverage).toEqual(["daemon", "cli_session"]);
    expect(m.tokens.d7.in).toBe(0);
  });

  it("hides readings older than 24 hours from the dashboard and the MCP tool but keeps them stored", async () => {
    const ownerUuid = randomUUID();
    const [idle, seatGone, seatPartial] = [randomUUID(), randomUUID(), randomUUID()];
    const edge = at(24 * H);
    const expired = at(24 * H + 1);
    const seed = async (uuid: string, name: string, readings: Array<["daemon" | "seat", string, number, Date]>) => {
      await prisma.agent.create({ data: { uuid, companyUuid, ownerUuid, name } });
      // Connected more than 24 hours ago but within 14 days: the login is still expected.
      await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: uuid, clientType: "claude_code", lastSeenAt: at(13 * 24 * H) } });
      await prisma.agentPlanLimitSample.createMany({
        data: readings.map(([credentialKind, window, usedPercent, observedAt]) => ({
          companyUuid, agentUuid: uuid, credentialKey: `${name}:${credentialKind}`, credentialKind, source: "claude_code",
          window, usedPercent, observedAt,
        })),
      });
    };
    await seed(idle, "idle", [["daemon", "five_hour", 91, expired], ["daemon", "seven_day", 92, expired]]);
    await seed(seatGone, "seat-gone", [
      ["daemon", "five_hour", 11, at(H)], ["daemon", "seven_day", 12, at(H)],
      ["seat", "five_hour", 93, expired], ["seat", "seven_day", 94, expired],
    ]);
    await seed(seatPartial, "seat-partial", [["seat", "five_hour", 95, expired], ["seat", "seven_day", 41, edge]]);

    const result = await dashboard.getAgentDashboard(auth, now);
    const rows = (uuid: string) =>
      result.agents.find((a) => a.uuid === uuid)!.planLimits.map((p) => [p.credentialKey, p.window, p.usedPercent, p.status]);
    expect(rows(idle)).toEqual([
      ["idle:daemon", "five_hour", null, "no_data"],
      ["idle:daemon", "seven_day", null, "no_data"],
    ]);
    expect(rows(seatGone)).toEqual([
      ["seat-gone:daemon", "five_hour", 11, null],
      ["seat-gone:daemon", "seven_day", 12, null],
    ]);
    expect(rows(seatPartial)).toEqual([
      ["seat-partial:daemon", "five_hour", null, "no_data"],
      ["seat-partial:daemon", "seven_day", null, "no_data"],
      ["seat-partial:seat", "five_hour", null, "no_data"],
      ["seat-partial:seat", "seven_day", 41, null],
    ]);

    const noReading = { usedPercent: null, state: "ok", observedAt: null, stale: true, staleReason: "no_reading" };
    const atEdge = { usedPercent: 41, state: "ok", observedAt: edge.toISOString(), stale: true, staleReason: "older_than_6h" };
    const limits = (uuid: string) => result.agents.find((a) => a.uuid === uuid)!.limits;
    expect(limits(idle)).toMatchObject({ effectiveState: "ok", windows: [noReading, noReading] });
    expect(limits(seatPartial)).toMatchObject({ effectiveState: "ok", windows: [noReading, atEdge] });

    const mcp = await planLimits.getAgentPlanLimitsForCaller({ companyUuid, ownerUuid, now });
    if ("notFound" in mcp) throw new Error("agents not found");
    expect(mcp.agents.map((a) => [a.name, a.readings.map((r) => [r.credentialKind, r.window, r.usedPercent])])).toEqual([
      ["idle", []],
      ["seat-gone", [["daemon", "five_hour", 11], ["daemon", "seven_day", 12]]],
      ["seat-partial", [["seat", "seven_day", 41]]],
    ]);
    expect(mcp.agents[0]).toMatchObject({ effectiveState: "ok", windows: [noReading, noReading] });
    expect(mcp.agents[2]).toMatchObject({ effectiveState: "ok", windows: [noReading, atEdge] });

    // The next report's cleanup still uses 14 days, so expired rows stay stored.
    await planLimits.recordPlanLimitSnapshots({
      companyUuid, agentUuid: idle, now,
      snapshots: [{ credentialKind: "codex", source: "codex", observedAt: at(H).toISOString(), windows: [{ window: "seven_day", usedPercent: 1 }] }],
    });
    expect(await prisma.agentPlanLimitSample.count({ where: { companyUuid, observedAt: expired } })).toBe(5);
  });
});
