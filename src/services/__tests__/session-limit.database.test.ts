import { readFileSync } from "node:fs";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";
import { clearAgentLimit, getEffectiveLimit, setAgentLimit, setCompanyDefault } from "../session-limit.service";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/auth", () => ({ isUser: (auth: { type: string }) => auth.type === "user" }));

const connectionString = process.env.RESEARCH_DATABASE_URL;

it.skipIf(!connectionString)("migration permits one company default alongside agent overrides", async () => {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query("BEGIN");
    // Exercise the actual migration without touching the shared db-push schema.
    await client.query('CREATE TEMP TABLE "Activity" ("projectUuid" TEXT NOT NULL)');
    await client.query("SET LOCAL search_path TO pg_temp");
    await client.query(readFileSync("prisma/migrations/20261231120200_agent_session_limit/migration.sql", "utf8"));
    const insert = (company: string, agent: string | null) => client.query(`
      INSERT INTO agent_session_limit
        (uuid, "companyUuid", "agentUuid", "fiveHourSlowPercent", "fiveHourStopPercent",
         "weeklySlowPercent", "weeklyStopPercent", "updatedByUuid", "updatedAt")
      VALUES (gen_random_uuid(), $1, $2, 70, 90, 70, 90, 'admin', now())`, [company, agent]);
    await insert("one", null);
    await insert("two", null);
    await insert("one", "agent");
    await expect(insert("one", null)).rejects.toMatchObject({
      code: "23505", constraint: "agent_session_limit_company_default_key",
    });
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});

it.skipIf(!connectionString)("serializes concurrent first writes and records each prior value", async () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  state.db = db;
  const { uuid: companyUuid } = await db.company.create({ data: { name: "session limits" } });
  const admin = { type: "user", actorUuid: crypto.randomUUID(), companyUuid, workspaceAdmin: true } as const;
  const limit = { unit: "percent", fiveHourSlowPercent: 10, fiveHourStopPercent: 80,
    weeklySlowPercent: 50, weeklyStopPercent: 90 };
  try {
    const { uuid } = await db.agent.create({ data: { companyUuid, name: "test" } });
    await Promise.all([setCompanyDefault(admin, limit), setCompanyDefault(admin, { ...limit, weeklyStopPercent: 99 })]);
    expect(await db.agentSessionLimit.count({ where: { companyUuid } })).toBe(1);
    const entries = await db.activity.findMany({ where: { companyUuid }, orderBy: { id: "asc" } });
    // Whichever write wins the lock: four "set" entries, then one "changed" with the winner's value as old.
    expect(entries.map(e => e.action)).toEqual([...Array(4).fill("session_limit_set"), "session_limit_changed"]);
    const weeklyStop = entries[3].value as { newValue: number };
    expect(entries[4].value).toMatchObject({ scope: "global", window: "weekly", kind: "stop", oldValue: weeklyStop.newValue });
    const effective = await getEffectiveLimit(companyUuid, uuid);
    expect(effective.weeklyStopPercent).toBe((entries[4].value as { newValue: number }).newValue);
    await setAgentLimit(admin, uuid, limit);
    expect(await getEffectiveLimit(companyUuid, uuid)).toEqual({ ...limit, source: "override" });
    await clearAgentLimit(admin, uuid);
    expect(await getEffectiveLimit(companyUuid, uuid)).toEqual(effective);
    expect(await db.activity.count({ where: { companyUuid, projectUuid: null, actorUuid: admin.actorUuid } })).toBe(5 + 4 + 4);
    await setAgentLimit(admin, uuid, limit);
    await db.agent.delete({ where: { uuid, companyUuid } });
    expect(await db.agentSessionLimit.findMany({ where: { companyUuid } })).toMatchObject([{ agentUuid: null }]);
    await db.activity.deleteMany({ where: { companyUuid } });
    await db.company.deleteMany({ where: { uuid: companyUuid } });
    expect(await db.agentSessionLimit.count({ where: { companyUuid } })).toBe(0);
  } finally {
    await db.activity.deleteMany({ where: { companyUuid } });
    await db.agentSessionLimit.deleteMany({ where: { companyUuid } });
    await db.agent.deleteMany({ where: { companyUuid } });
    await db.company.deleteMany({ where: { uuid: companyUuid } });
    await db.$disconnect();
  }
});
