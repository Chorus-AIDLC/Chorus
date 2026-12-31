import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthContext = vi.fn();
const mockGetPendingActions = vi.fn();

vi.mock("@/lib/auth", () => ({
  getAuthContext: (...args: unknown[]) => mockGetAuthContext(...args),
  isUser: (auth: { type: string }) => auth.type === "user",
}));

vi.mock("@/services/pending-actions.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/pending-actions.service")>();
  return { ...actual, getPendingActions: (...args: unknown[]) => mockGetPendingActions(...args) };
});

import { GET } from "@/app/api/pending/route";

const userAuth = { type: "user", companyUuid: "company-1", actorUuid: "user-1" };
const req = (qs = "") => new NextRequest(new URL(`/api/pending${qs}`, "http://localhost:3000"));

describe("GET /api/pending", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAuthContext.mockResolvedValue(userAuth);
    mockGetPendingActions.mockResolvedValue({ items: [], counts: { total: 0, byType: {}, byProject: {} } });
  });

  it("returns items and counts for the current user without filters", async () => {
    const res = await GET(req(), { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { items: [], counts: { total: 0, byType: {}, byProject: {} } } });
    expect(mockGetPendingActions).toHaveBeenCalledWith(userAuth, { projectUuids: undefined, types: undefined });
  });

  it("passes project and type filters (groups expanded)", async () => {
    await GET(req("?projectUuid=p-1&type=approvals,elaboration_pending"), { params: Promise.resolve({}) });
    expect(mockGetPendingActions).toHaveBeenCalledWith(userAuth, {
      projectUuids: ["p-1"],
      types: ["proposal_pending", "task_to_verify", "swarm_plan_pending", "elaboration_pending"],
    });
  });

  it("rejects an unknown type with 400", async () => {
    const res = await GET(req("?type=bogus"), { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    expect(mockGetPendingActions).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated and 403 for agents", async () => {
    mockGetAuthContext.mockResolvedValueOnce(null);
    expect((await GET(req(), { params: Promise.resolve({}) })).status).toBe(401);
    mockGetAuthContext.mockResolvedValueOnce({ type: "agent", companyUuid: "company-1", actorUuid: "a-1" });
    expect((await GET(req(), { params: Promise.resolve({}) })).status).toBe(403);
    expect(mockGetPendingActions).not.toHaveBeenCalled();
  });
});
