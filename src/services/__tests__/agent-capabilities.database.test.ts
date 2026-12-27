import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { PrismaClient } from "../../generated/prisma/client";
import { reportCapabilities } from "../agent-capabilities.service";
import { GET } from "@/app/api/agents/[uuid]/capabilities/route";

const state = vi.hoisted(() => ({ db: null as unknown, companyUuid: "" }));
vi.mock("@/lib/prisma", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/auth", () => ({
  getAuthContext: () => ({ type: "user", actorUuid: "viewer", companyUuid: state.companyUuid }),
  isUser: () => true,
}));

const connectionString = process.env.RESEARCH_DATABASE_URL;
it.skipIf(!connectionString)("reads only the latest report through the company-scoped API", async () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  state.db = db;
  const { uuid: companyUuid } = await db.company.create({ data: { name: "capability test" } });
  try {
    const { uuid } = await db.agent.create({ data: { companyUuid, name: "collector" } });
    const get = () => GET(new NextRequest(`http://localhost/api/agents/${uuid}/capabilities`), {
      params: Promise.resolve({ uuid }),
    });
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", "");
    expect((await get()).status).toBe(403);
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", "viewer");
    state.companyUuid = crypto.randomUUID();
    expect((await get()).status).toBe(404);
    state.companyUuid = companyUuid;
    expect((await (await get()).json()).data.status).toBe("not reported");
    const item = { type: "skill", name: "review", source: "plugin" } as const;
    const first = await reportCapabilities(uuid, { claude_code_version: "unknown", items: [item] });
    expect((await (await get()).json()).data).toEqual({
      status: "reported", items: [item], reportedAt: first.reportedAt.toISOString(),
    });
    await reportCapabilities(uuid, { claude_code_version: "unknown", items: [] });
    expect((await (await get()).json()).data.items).toEqual([]);
    await db.agent.delete({ where: { uuid } });
    await expect(reportCapabilities(uuid, { claude_code_version: "unknown", items: [item] }))
      .rejects.toThrow("Agent no longer exists");
    expect(await db.agentCapabilitySnapshot.count({ where: { agentUuid: uuid } })).toBe(0);
  } finally {
    vi.unstubAllEnvs();
    await db.agent.deleteMany({ where: { companyUuid } });
    await db.company.delete({ where: { uuid: companyUuid } });
    await db.$disconnect();
  }
});
