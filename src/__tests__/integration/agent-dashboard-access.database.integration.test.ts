// Who sees which agents and who may change which limits, through the routes, the page and its action on a real database.
import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../../generated/prisma/client";
import type { AgentAuthContext, UserAuthContext } from "@/types/auth";

const state = vi.hoisted(() => ({ db: null as unknown, caller: null as { type: string } | null }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
// The real one reads the browser's session cookie, so an agent key never gets a context from it.
vi.mock("@/lib/auth-server", () => ({ getServerAuthContext: async () => (state.caller?.type === "user" ? state.caller : null) }));
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/auth")>(), getAuthContext: async () => state.caller,
}));

import AgentPage from "@/app/(dashboard)/agents/[uuid]/page";
import { sessionLimits } from "@/app/(dashboard)/agents/[uuid]/actions";
import { GET as capabilities } from "@/app/api/agents/[uuid]/capabilities/route";
import { GET as dashboard } from "@/app/api/agents/dashboard/route";
import { GET as activity } from "@/app/api/session-limits/activity/route";
import { clearAgentLimit, setAgentLimit, setCompanyDefault } from "@/services/session-limit.service";

const connectionString = process.env.RESEARCH_DATABASE_URL;
const LIMIT = { unit: "percent", fiveHourSlowPercent: 41, fiveHourStopPercent: 42, weeklySlowPercent: 43, weeklyStopPercent: 44 } as const;
const PAGE_NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;
async function answer(handler: unknown, uuid = "") {
  const response = await (handler as Handler)(new NextRequest("http://localhost/api"), { params: Promise.resolve({ uuid } as never) });
  return { status: response.status, body: await response.text() };
}
const openPage = (uuid: string) => AgentPage({ params: Promise.resolve({ uuid }) });
/** "saved", or the refusal's HTTP status. */
const outcome = (write: Promise<unknown>) => write.then(() => "saved", (error: { status?: number }) => error.status ?? String(error));

// [caller, sees every agent of the company]
const PEOPLE = [["workspace admin", true], ["allow-listed", true], ["owner", false], ["other", false]] as const;
type Person = (typeof PEOPLE)[number][0];

describe.skipIf(!connectionString)("agent dashboard access", () => {
  let db: PrismaClient;
  let companyUuid: string;
  let foreignCompanyUuid: string;
  let people: Record<Person, UserAuthContext>;
  let key: AgentAuthContext;
  /** The agent that each person owns. */
  let own: Record<Person, string>;
  let ownerless: string;
  let foreign: string;

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
    state.db = db;
  });
  afterAll(() => db.$disconnect());

  beforeEach(async () => {
    companyUuid = (await db.company.create({ data: { name: "Example" } })).uuid;
    foreignCompanyUuid = (await db.company.create({ data: { name: "Foreign" } })).uuid;
    const user = async (name: string, over: Partial<UserAuthContext> = {}): Promise<UserAuthContext> => {
      const { uuid } = await db.user.create({ data: { companyUuid, name, oidcSub: `${name}-${companyUuid}` } });
      return { type: "user", companyUuid, actorUuid: uuid, ...over };
    };
    people = {
      "workspace admin": await user("Admin", { workspaceAdmin: true }),
      "allow-listed": await user("Listed"),
      owner: await user("Owner"),
      other: await user("Other"),
    };
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", people["allow-listed"].actorUuid);
    // Every agent has a skill, so that a leak would show.
    const agent = async (name: string, ownerUuid: string | null, company = companyUuid) => {
      const { uuid } = await db.agent.create({ data: { companyUuid: company, name, ownerUuid } });
      await db.agentCapabilitySnapshot.create({ data: {
        agentUuid: uuid, claudeCodeVersion: "2.1.332", reportedAt: new Date(), items: [{ type: "skill", name: "known-skill", source: "plugin" }],
      } });
      return uuid;
    };
    own = {} as Record<Person, string>;
    for (const [name] of PEOPLE) own[name] = await agent(`Agent of ${name}`, people[name].actorUuid);
    ownerless = await agent("Ownerless", null);
    // Same owner, other company: only the company keeps it out.
    foreign = await agent("Foreign agent", people.owner.actorUuid, foreignCompanyUuid);
    // The key of an agent whose owner is allow-listed.
    key = {
      type: "agent", companyUuid, actorUuid: own["allow-listed"], ownerUuid: people["allow-listed"].actorUuid,
      agentName: "Key", roles: ["admin_agent"], permissions: [],
    };
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    const where = { companyUuid: { in: [companyUuid, foreignCompanyUuid] } };
    await db.activity.deleteMany({ where });
    await db.agentSessionLimit.deleteMany({ where });
    await db.agentCapabilitySnapshot.deleteMany({ where: { agent: where } });
    await db.agent.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.company.deleteMany({ where: { uuid: where.companyUuid } });
  });

  const another = (name: Person) => own[name === "owner" ? "other" : "owner"];

  it.each(PEOPLE)("lists for %s: their own agents, and all others: %s", async (name, seesAll) => {
    state.caller = people[name];
    const { status, body } = await answer(dashboard);
    expect(status).toBe(200);
    const listed = (JSON.parse(body).data.agents as { uuid: string }[]).map((agent) => agent.uuid);
    expect(listed.sort()).toEqual(seesAll ? [...Object.values(own), ownerless].sort() : [own[name]]);
  });

  it.each(PEOPLE)("opens for %s: their own agent, and all others: %s", async (name, seesAll) => {
    state.caller = people[name];
    const unknown = await answer(capabilities, randomUUID());
    expect(unknown.status).toBe(404);

    for (const [kind, uuid, seen] of [
      ["own", own[name], true], ["another", another(name), seesAll], ["ownerless", ownerless, seesAll], ["foreign", foreign, false],
    ] as const) {
      if (seen) {
        const agent = await db.agent.findUniqueOrThrow({ where: { uuid } });
        expect((await answer(capabilities, uuid)).body, kind).toContain("known-skill");
        expect(await sessionLimits(uuid), kind).toMatchObject({ name: agent.name, editable: true });
        expect((await openPage(uuid)).props, kind).toMatchObject({ name: agent.name, summary: { online: false } });
      } else {
        // The very same answer as for an agent that does not exist.
        expect(await answer(capabilities, uuid), kind).toEqual(unknown);
        expect(await sessionLimits(uuid), kind).toBeNull();
        await expect(openPage(uuid), kind).rejects.toThrow(PAGE_NOT_FOUND);
      }
    }
  });

  it("shows no agents to a user who owns none", async () => {
    await db.agent.delete({ where: { uuid: own.other } });
    state.caller = people.other;
    expect(JSON.parse((await answer(dashboard)).body).data.agents).toEqual([]);
  });

  it("refuses an agent key everywhere, also for itself", async () => {
    state.caller = key;
    expect((await answer(dashboard)).status).toBe(403);
    expect((await answer(activity)).status).toBe(403);
    for (const uuid of [key.actorUuid, own.owner, ownerless, foreign]) {
      expect((await answer(capabilities, uuid)).status).toBe(403);
      expect(await sessionLimits(uuid)).toBeNull();
      await expect(openPage(uuid)).rejects.toThrow(PAGE_NOT_FOUND);
    }
  });

  // [caller, may change every agent's limits and the company default, and read the log]
  it.each(PEOPLE)("lets %s change the limits of their own agent, and everything else: %s", async (name, admin) => {
    const caller = people[name];
    state.caller = caller;
    const overrides = () => db.agentSessionLimit.findMany({ where: { companyUuid }, select: { agentUuid: true } });
    const change = { kind: "agent", value: LIMIT } as const;

    expect(await sessionLimits(own[name], change)).toMatchObject({ effective: { source: "override", weeklySlowPercent: 43 } });
    expect(await sessionLimits(own[name], { kind: "clear" })).toMatchObject({ effective: { source: "builtin" } });
    expect((await sessionLimits(own[name]))?.company).toEqual(admin ? expect.objectContaining({ source: "builtin" }) : null);

    for (const uuid of [another(name), ownerless]) {
      const saved = await sessionLimits(uuid, change);
      if (admin) expect(saved).toMatchObject({ effective: { source: "override" } });
      else expect(saved).toBeNull();
      expect(await outcome(setAgentLimit(caller, uuid, LIMIT))).toBe(admin ? "saved" : 403);
      expect(await outcome(clearAgentLimit(caller, uuid))).toBe(admin ? "saved" : 403);
    }
    expect(await outcome(setAgentLimit(caller, foreign, LIMIT))).toBe(404);
    expect(await overrides()).toEqual([]);

    const company = await sessionLimits(own[name], { kind: "company", value: LIMIT });
    if (admin) expect(company).toMatchObject({ company: { source: "default" } });
    else expect(company).toBeNull();
    expect(await overrides()).toEqual(admin ? [{ agentUuid: null }] : []);
    expect(await outcome(setCompanyDefault(caller, LIMIT))).toBe(admin ? "saved" : 403);
    expect((await answer(activity)).status).toBe(admin ? 200 : 403);
  });
});
