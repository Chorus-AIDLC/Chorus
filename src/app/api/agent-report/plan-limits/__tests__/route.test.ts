import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mockGetAuthContext = vi.fn();
const mockRecord = vi.fn();
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  getAuthContext: (...args: unknown[]) => mockGetAuthContext(...args),
}));
vi.mock("@/services/plan-limit.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/plan-limit.service")>()),
  recordPlanLimitSnapshots: (...args: unknown[]) => mockRecord(...args),
}));

import { POST } from "@/app/api/agent-report/plan-limits/route";

const companyUuid = "company-1";
const agentUuid = "agent-1";
const agentAuth = { type: "agent", companyUuid, actorUuid: agentUuid, permissions: [] };
const emptyCtx = { params: Promise.resolve({}) } as { params: Promise<Record<string, string>> };

// Seat credentials can report reset times with fractional seconds.
const seatSnapshot = {
  credentialKind: "seat",
  source: "claude_code",
  observedAt: "2026-12-09T16:18:19Z",
  windows: [
    { window: "five_hour", usedPercent: 18, resetsAt: "2026-12-09T20:59:59.513072+00:00", status: null },
    { window: "seven_day", usedPercent: 35, resetsAt: "2026-12-15T17:59:59.513092+00:00", status: null },
  ],
};

const post = (body: unknown, raw = false) =>
  POST(
    new NextRequest(new URL("/api/agent-report/plan-limits", "http://localhost:3000"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw ? (body as string) : JSON.stringify(body),
    }),
    emptyCtx
  );

beforeEach(async () => {
  vi.clearAllMocks();
  mockGetAuthContext.mockResolvedValue(agentAuth);
  // The real validator; it rejects before touching the database.
  const actual = await vi.importActual<typeof import("@/services/plan-limit.service")>("@/services/plan-limit.service");
  mockRecord.mockImplementation((p) => actual.recordPlanLimitSnapshots(p));
});

describe("POST /api/agent-report/plan-limits", () => {
  it("returns 202 and records the snapshot under the key's agent", async () => {
    mockRecord.mockResolvedValueOnce({ ok: true, written: 2 });
    const res = await post(seatSnapshot);

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ success: true, data: { written: 2 } });
    expect(mockRecord).toHaveBeenCalledWith({ companyUuid, agentUuid, snapshots: [seatSnapshot] });
  });

  it("returns 401 without auth", async () => {
    mockGetAuthContext.mockResolvedValue(null);
    expect((await post(seatSnapshot)).status).toBe(401);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("returns 403 for a user session", async () => {
    mockGetAuthContext.mockResolvedValue({ type: "user", companyUuid, actorUuid: "user-1" });
    expect((await post(seatSnapshot)).status).toBe(403);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it.each(["agentUuid", "agentName", "credentialKey"])("returns 400 for a body carrying %s", async (field) => {
    const res = await post({ ...seatSnapshot, [field]: "another-agent" });

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(field);
  });

  it.each([
    ["invalid JSON", "{nope", true],
    ["an array", [seatSnapshot], false],
    ["null", null, false],
  ])("returns 400 for %s", async (_label, body, raw) => {
    expect((await post(body, raw as boolean)).status).toBe(400);
  });

  it("returns 400 when the snapshot fails C1 validation", async () => {
    mockRecord.mockResolvedValueOnce({ ok: false, message: "windows must be unique" });
    const res = await post(seatSnapshot);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("windows must be unique");
  });

  it("returns 400 for a schema failure", async () => {
    const res = await post({ ...seatSnapshot, windows: [{ window: "five_hour", usedPercent: 0.18, extra: true }] });
    expect(res.status).toBe(400);
  });
});
