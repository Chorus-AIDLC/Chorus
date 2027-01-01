import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentLimit, getEffectiveLimit, getEffectiveLimits, isSessionLimitAdmin, listSessionLimitActivity, setAgentLimit, setCompanyDefault } from "../session-limit.service";

const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  agentSessionLimit: {
    findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(),
  },
  activity: { createMany: vi.fn(), findMany: vi.fn(), count: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  ...tx, $transaction: (fn: (client: typeof tx) => unknown) => fn(tx),
} }));
vi.mock("@/lib/auth", () => ({ isUser: (auth: { type: string }) => auth.type === "user" }));

const owner = { type: "user", actorUuid: "owner", companyUuid: "co" } as const;
const admin = { ...owner, actorUuid: "admin" };
const other = { ...owner, actorUuid: "other" };
const key = { ...admin, type: "agent", roles: ["admin_agent"] } as const;
const limit = { unit: "percent", fiveHourSlowPercent: 1, fiveHourStopPercent: 100,
  weeklySlowPercent: 40, weeklyStopPercent: 60 };
const row = { ...limit, uuid: "row", agentUuid: "a" };
const table = tx.agentSessionLimit;
const THRESHOLD_ROWS = [["5h", "slow", "fiveHourSlowPercent"], ["5h", "stop", "fiveHourStopPercent"],
  ["weekly", "slow", "weeklySlowPercent"], ["weekly", "stop", "weeklyStopPercent"]] as const;
const entries = () => tx.activity.createMany.mock.calls.flatMap(([{ data }]) => data as
  { action: string; targetType: string; targetUuid: string; actorUuid: string; value: Record<string, unknown> }[]);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", "admin");
  tx.$queryRaw.mockResolvedValue([{ ownerUuid: "owner" }]);
});

describe("session limits", () => {
  it("prefers overrides regardless of query order and strips metadata", async () => {
    const fallback = { ...limit, fiveHourSlowPercent: 12, agentUuid: null };
    table.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([fallback]).mockResolvedValueOnce([fallback, row]);
    const read = () => getEffectiveLimit("co", "a");
    expect(await read()).toEqual({ source: "builtin", unit: "percent", fiveHourSlowPercent: 70,
      fiveHourStopPercent: 90, weeklySlowPercent: 70, weeklyStopPercent: 90 });
    expect(await read()).toEqual({ ...limit, fiveHourSlowPercent: 12, source: "default" });
    expect(await read()).toEqual({ ...limit, source: "override" });
    expect(table.findMany).toHaveBeenCalledWith({ where: { companyUuid: "co", OR: [{ agentUuid: "a" }, { agentUuid: null }] } });
  });

  it("resolves many agents in one query, parsing only the rows they use", async () => {
    const fallback = { ...limit, agentUuid: null };
    const invalidUnused = { ...limit, weeklySlowPercent: 0, agentUuid: "unused" };
    table.findMany.mockResolvedValue([invalidUnused, row, fallback]);

    const result = await getEffectiveLimits("co", ["a", "b"]);

    expect(table.findMany).toHaveBeenCalledTimes(1);
    expect(table.findMany).toHaveBeenCalledWith({
      where: { companyUuid: "co", OR: [{ agentUuid: { in: ["a", "b"] } }, { agentUuid: null }] },
    });
    expect(result.get("a")).toMatchObject({ source: "override" });
    expect(result.get("b")).toMatchObject({ source: "default" });
  });

  it("falls back to the built-in limit when no row exists", async () => {
    table.findMany.mockResolvedValue([]);
    expect((await getEffectiveLimits("co", ["a"])).get("a")).toMatchObject({ source: "builtin", fiveHourStopPercent: 90 });
  });

  it.each([{ unit: "tokens" }, { weeklySlowPercent: 0 }, { fiveHourStopPercent: 101 },
    { weeklyStopPercent: 60.1 }, { fiveHourSlowPercent: 100 }, { weeklyStopPercent: 39 },
    { weeklySlowPercent: "10" }])("rejects %j", async patch => {
    await expect(setAgentLimit(owner, "a", { ...limit, ...patch })).rejects.toMatchObject({ status: 400 });
    expect(table.create).not.toHaveBeenCalled();
    expect(tx.activity.createMany).not.toHaveBeenCalled();
  });

  it.each([other, { ...key, roles: [...key.roles] }])("denies $type without write access", async auth => {
    for (const write of [setAgentLimit(auth, "a", limit), clearAgentLimit(auth, "a"), setCompanyDefault(auth, limit)]) {
      await expect(write).rejects.toMatchObject({ status: 403 });
    }
    expect(table.findFirst).not.toHaveBeenCalled();
  });

  it("rejects missing agents and never treats a blank override as a default", async () => {
    tx.$queryRaw.mockResolvedValue([]);
    await expect(setAgentLimit(admin, "foreign", limit)).rejects.toMatchObject({ status: 404 });
    await expect(clearAgentLimit(admin, "")).rejects.toMatchObject({ status: 400 });
  });

  it("counts workspace admins and the allow-list as admins, not an owner, another user or an agent key", () => {
    expect([admin, { ...other, workspaceAdmin: true }].map(isSessionLimitAdmin)).toEqual([true, true]);
    expect([owner, other, { ...other, workspaceAdmin: false }, { ...key, roles: [...key.roles] }].map(isSessionLimitAdmin))
      .toEqual([false, false, false, false]);
  });

  it("reserves the company default for admins", async () => {
    await expect(setCompanyDefault(owner, limit)).rejects.toMatchObject({ status: 403 });
    await setCompanyDefault(admin, limit);
    expect(table.create).toHaveBeenCalledWith({ data: { ...limit, companyUuid: "co", agentUuid: null, updatedByUuid: "admin" } });
    expect(entries()).toMatchObject(THRESHOLD_ROWS.map(([window, kind, field]) => ({
      action: "session_limit_set", targetType: "company", targetUuid: "co", actorUuid: "admin",
      value: { scope: "global", window, kind, unit: "percent", oldValue: null, newValue: limit[field] },
    })));
  });

  it.each([admin, owner])("audits set, change and clear of an override by $actorUuid", async auth => {
    table.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(row).mockResolvedValueOnce(row);
    await setAgentLimit(auth, "a", limit);
    expect(entries().map(e => e.action)).toEqual(Array(4).fill("session_limit_set"));
    tx.activity.createMany.mockClear();

    await setAgentLimit(auth, "a", { ...limit, weeklyStopPercent: 80 });
    expect(table.update).toHaveBeenCalledWith({ where: { uuid: "row", companyUuid: "co" },
      data: { ...limit, weeklyStopPercent: 80, updatedByUuid: auth.actorUuid } });
    expect(entries()).toMatchObject([{
      action: "session_limit_changed", targetType: "agent", targetUuid: "a", actorUuid: auth.actorUuid,
      value: { scope: "a", window: "weekly", kind: "stop", unit: "percent", oldValue: 60, newValue: 80 },
    }]);
    tx.activity.createMany.mockClear();

    await clearAgentLimit(auth, "a");
    expect(table.delete).toHaveBeenCalledWith({ where: { uuid: "row", companyUuid: "co" } });
    expect(entries().map(e => [e.action, e.value.window, e.value.kind, e.value.oldValue, e.value.newValue])).toEqual(
      THRESHOLD_ROWS.map(([window, kind, field]) => ["session_limit_cleared", window, kind, limit[field], null]));
  });

  it("writes one entry per changed threshold across both windows, with distinct types", async () => {
    table.findFirst.mockResolvedValue(row);
    await setAgentLimit(admin, "a", { ...limit, fiveHourStopPercent: 95, weeklySlowPercent: 30 });
    expect(entries().map(e => [e.action, e.value.window, e.value.kind])).toEqual([
      ["session_limit_changed", "5h", "stop"], ["session_limit_changed", "weekly", "slow"],
    ]);
    expect(entries().every(e => e.actorUuid === "admin")).toBe(true);
  });

  it("writes nothing and stores nothing for a save or clear that changes nothing", async () => {
    table.findFirst.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await setAgentLimit(admin, "a", limit);
    await clearAgentLimit(admin, "a");
    expect(tx.activity.createMany).not.toHaveBeenCalled();
    expect(table.update).not.toHaveBeenCalled();
    expect(table.create).not.toHaveBeenCalled();
    expect(table.delete).not.toHaveBeenCalled();
  });

  it("lists the project-less audit entries, all three types or one", async () => {
    tx.activity.findMany.mockResolvedValue([{ uuid: "e1" }]);
    tx.activity.count.mockResolvedValue(7);
    expect(await listSessionLimitActivity("co", { skip: 20, take: 10 })).toEqual({ activities: [{ uuid: "e1" }], total: 7 });
    expect(tx.activity.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 10, orderBy: { id: "desc" },
      where: { companyUuid: "co", projectUuid: null,
        action: { in: ["session_limit_set", "session_limit_changed", "session_limit_cleared"] } } }));
    await listSessionLimitActivity("co", { skip: 0, take: 5, action: "session_limit_cleared" });
    expect(tx.activity.count).toHaveBeenLastCalledWith({ where: { companyUuid: "co", projectUuid: null, action: "session_limit_cleared" } });
  });
});
