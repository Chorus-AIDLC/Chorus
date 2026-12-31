import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthContext = vi.fn();
const mockGetAgentDashboardList = vi.fn();
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getAuthContext: (...args: unknown[]) => mockGetAuthContext(...args),
}));
vi.mock("@/services/agent-dashboard.service", () => ({
  getAgentDashboardList: (...args: unknown[]) => mockGetAgentDashboardList(...args),
}));

import { GET } from "@/app/api/agents/dashboard/route";

const companyUuid = "company-1";
const USER = "2edc1c42-0ec8-4952-9cca-ff5db4010a41";
const emptyCtx = { params: Promise.resolve({}) } as { params: Promise<Record<string, string>> };
const dashboard = {
  generatedAt: "2026-12-03T12:00:00.000Z",
  agents: [
    {
      uuid: "agent-1",
      name: "Bob",
      owner: { uuid: "user-1", name: "admin" },
      online: true,
      lastHeartbeatAt: "2026-12-03T11:59:50.000Z",
      busyPct: { "24h": 12.5, "7d": 30.1 },
      historyComplete: { "24h": true, "7d": false },
      limits: { effectiveState: "ok", windows: [] },
    },
  ],
};

const get = () => GET(new NextRequest(new URL("/api/agents/dashboard", "http://localhost:3000")), emptyCtx);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAgentDashboardList.mockResolvedValue(dashboard);
});

describe("GET /api/agents/dashboard", () => {
  it("returns 200 with the dashboard contract for a signed-in user", async () => {
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: USER });

    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: dashboard });
    expect(mockGetAgentDashboardList).toHaveBeenCalledWith(expect.objectContaining({ companyUuid, actorUuid: USER }));
  });

  it("returns 403 for an API-key agent", async () => {
    mockGetAuthContext.mockResolvedValue({
      type: "agent", companyUuid, actorUuid: "agent-1", ownerUuid: USER,
      roles: ["admin_agent"], permissions: [], agentName: "Bob",
    });

    expect((await get()).status).toBe(403);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthContext.mockResolvedValue(null);

    expect((await get()).status).toBe(401);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });
});
