// DELETE /api/api-keys/[uuid]: only the agent's owner (or a workspace admin) may revoke.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthContext = vi.fn();
const mockPrisma = vi.hoisted(() => ({ apiKey: { findFirst: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
const mockRevokeApiKey = vi.hoisted(() => vi.fn());
vi.mock("@/services/agent.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/agent.service")>()),
  revokeApiKey: (...args: unknown[]) => mockRevokeApiKey(...args),
}));
vi.mock("@/lib/auth", () => ({
  getAuthContext: (...args: unknown[]) => mockGetAuthContext(...args),
  isUser: (auth: { type: string }) => auth?.type === "user",
}));

import { DELETE } from "@/app/api/api-keys/[uuid]/route";
import { AgentManagementForbiddenError } from "@/services/agent.service";

const companyUuid = "company-1";
const userUuid = "user-1";
const keyUuid = "key-1";
const request = () => new NextRequest(new URL(`/api/api-keys/${keyUuid}`, "http://localhost:3000"), { method: "DELETE" });
const ctx = { params: Promise.resolve({ uuid: keyUuid }) };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: userUuid });
  mockPrisma.apiKey.findFirst.mockResolvedValue({ uuid: keyUuid, revokedAt: null });
});

describe("DELETE /api/api-keys/[uuid]", () => {
  it("revokes through the service with the requesting user as the manager", async () => {
    mockRevokeApiKey.mockResolvedValue({ uuid: keyUuid });
    const res = await DELETE(request(), ctx);
    expect(res.status).toBe(200);
    expect(mockRevokeApiKey).toHaveBeenCalledWith(keyUuid, { companyUuid, userUuid });
  });

  it("returns 403 when the service rejects a same-company non-owner", async () => {
    mockRevokeApiKey.mockRejectedValue(new AgentManagementForbiddenError());
    const res = await DELETE(request(), ctx);
    expect(res.status).toBe(403);
  });

  it("returns 404 for an unknown key and 400 for an already revoked one, without revoking", async () => {
    mockPrisma.apiKey.findFirst.mockResolvedValueOnce(null);
    expect((await DELETE(request(), ctx)).status).toBe(404);
    mockPrisma.apiKey.findFirst.mockResolvedValueOnce({ uuid: keyUuid, revokedAt: new Date() });
    expect((await DELETE(request(), ctx)).status).toBe(400);
    expect(mockRevokeApiKey).not.toHaveBeenCalled();
  });

  it("rejects non-user callers", async () => {
    mockGetAuthContext.mockResolvedValue({ type: "agent", companyUuid, actorUuid: "agent-1" });
    expect((await DELETE(request(), ctx)).status).toBe(403);
    expect(mockRevokeApiKey).not.toHaveBeenCalled();
  });
});
