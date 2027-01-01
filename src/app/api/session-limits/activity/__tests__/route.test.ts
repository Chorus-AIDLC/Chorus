import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthContext = vi.fn();
const mockList = vi.fn();
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getAuthContext: (...args: unknown[]) => mockGetAuthContext(...args),
}));
vi.mock("@/services/session-limit.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/session-limit.service")>()),
  listSessionLimitActivity: (...args: unknown[]) => mockList(...args),
}));

import { GET } from "../route";

const ctx = { params: Promise.resolve({}) } as { params: Promise<Record<string, string>> };
const admin = { type: "user", actorUuid: "admin", companyUuid: "co", workspaceAdmin: true };
const member = { type: "user", actorUuid: "member", companyUuid: "co", workspaceAdmin: false };
const get = (qs = "") => GET(new NextRequest(`http://localhost/api/session-limits/activity${qs}`), ctx);

beforeEach(() => {
  vi.resetAllMocks();
  mockGetAuthContext.mockResolvedValue(admin);
  mockList.mockResolvedValue({ activities: [], total: 0 });
});

describe("GET /api/session-limits/activity", () => {
  it("rejects anonymous callers, non-admin users and agents", async () => {
    mockGetAuthContext.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(401);
    mockGetAuthContext.mockResolvedValueOnce(member);
    expect((await get()).status).toBe(403);
    mockGetAuthContext.mockResolvedValueOnce({ ...admin, type: "agent", roles: ["admin_agent"] });
    expect((await get()).status).toBe(403);
    expect(mockList).not.toHaveBeenCalled();
  });

  it("filters by event type and paginates", async () => {
    const createdAt = new Date("2026-12-21T12:00:00Z");
    mockList.mockResolvedValue({ total: 1, activities: [{
      uuid: "e1", targetType: "agent", targetUuid: "a", actorType: "user", actorUuid: "admin",
      action: "session_limit_cleared", value: { scope: "a", window: "5h", kind: "stop", oldValue: 90, newValue: null }, createdAt,
    }] });
    const res = await get("?action=session_limit_cleared&page=2&pageSize=5");
    expect(mockList).toHaveBeenCalledWith("co", { skip: 5, take: 5, action: "session_limit_cleared" });
    expect(await res.json()).toEqual({ success: true, meta: { page: 2, pageSize: 5, total: 1 }, data: [{
      uuid: "e1", targetType: "agent", targetUuid: "a", actor: { type: "user", uuid: "admin" },
      action: "session_limit_cleared", value: { scope: "a", window: "5h", kind: "stop", oldValue: 90, newValue: null },
      createdAt: createdAt.toISOString(),
    }] });
  });

  it("lists every session-limit type without a filter and rejects an unknown one", async () => {
    expect((await get()).status).toBe(200);
    expect(mockList).toHaveBeenCalledWith("co", { skip: 0, take: 20, action: undefined });
    expect((await get("?action=task_created")).status).toBe(422);
    expect((await get("?action=")).status).toBe(422);
    expect(mockList).toHaveBeenCalledTimes(1);
  });
});
