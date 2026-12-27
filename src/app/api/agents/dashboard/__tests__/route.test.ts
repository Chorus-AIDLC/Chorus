import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
const ADMIN = "2edc1c42-0ec8-4952-9cca-ff5db4010a41";
const OTHER = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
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
  vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", ` ${ADMIN.toUpperCase()} , 6a1f0d3e-7b2c-4c55-9e10-3f4a5b6c7d8e`);
  mockGetAgentDashboardList.mockResolvedValue(dashboard);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/agents/dashboard", () => {
  it("returns 200 with the dashboard contract for an allow-listed user", async () => {
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: ADMIN, email: "admin@chorus.local" });

    const res = await get();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: dashboard });
    expect(mockGetAgentDashboardList).toHaveBeenCalledWith(expect.objectContaining({ companyUuid, actorUuid: ADMIN }));
  });

  it("returns 403 for a user who is not allow-listed", async () => {
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: OTHER, email: "dev@chorus.local" });

    const res = await get();

    expect(res.status).toBe(403);
    expect((await res.json()).success).toBe(false);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });

  it("returns 403 for an OIDC user whose email was rewritten to an admin's via /api/auth/callback", async () => {
    // verifyOidcAccessToken reports the stored (spoofable) User.email with the caller's own uuid.
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", `${ADMIN},admin@chorus.local`);
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: OTHER, email: "admin@chorus.local" });

    expect((await get()).status).toBe(403);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });

  it("returns 403 for an API-key agent, even when its owner is allow-listed", async () => {
    mockGetAuthContext.mockResolvedValue({
      type: "agent", companyUuid, actorUuid: "agent-1", ownerUuid: ADMIN,
      roles: ["admin_agent"], permissions: [], agentName: "Bob",
    });

    expect((await get()).status).toBe(403);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });

  it("returns 403 for everyone when the allow-list env is unset", async () => {
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", "");
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: ADMIN, email: "admin@chorus.local" });

    expect((await get()).status).toBe(403);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockGetAuthContext.mockResolvedValue(null);

    expect((await get()).status).toBe(401);
    expect(mockGetAgentDashboardList).not.toHaveBeenCalled();
  });
});
