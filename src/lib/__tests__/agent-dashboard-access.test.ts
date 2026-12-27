import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { canViewAgentDashboard } from "@/lib/agent-dashboard-access";
import type { AuthContext } from "@/types/auth";

const companyUuid = "company-1";
const ADMIN = "2edc1c42-0ec8-4952-9cca-ff5db4010a41";
const OPS = "6a1f0d3e-7b2c-4c55-9e10-3f4a5b6c7d8e";
const OTHER = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
const user = (actorUuid: string, email?: string): AuthContext =>
  ({ type: "user", companyUuid, actorUuid, ...(email ? { email } : {}) }) as AuthContext;

beforeEach(() => {
  vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", `${ADMIN}, ${OPS.toUpperCase()} ,`);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("canViewAgentDashboard", () => {
  it("allows an allow-listed user UUID, trimmed and case-insensitively", async () => {
    expect(await canViewAgentDashboard(user(ADMIN))).toBe(true);
    expect(await canViewAgentDashboard(user(OPS))).toBe(true);
  });

  it("denies a user who is not on the list", async () => {
    expect(await canViewAgentDashboard(user(OTHER))).toBe(false);
  });

  it("ignores email: an unlisted user carrying an admin's email is denied", async () => {
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", `${ADMIN},admin@chorus.local`);
    expect(await canViewAgentDashboard(user(OTHER, "admin@chorus.local"))).toBe(false);
  });

  it("denies agents and super admins", async () => {
    expect(await canViewAgentDashboard({ type: "agent", companyUuid, actorUuid: ADMIN })).toBe(false);
    expect(await canViewAgentDashboard({ type: "super_admin", companyUuid, actorUuid: ADMIN })).toBe(false);
  });

  it("denies everyone when the env var is unset or blank", async () => {
    for (const blank of ["", "   ", " , "]) {
      vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", blank);
      expect(await canViewAgentDashboard(user(ADMIN))).toBe(false);
    }
    delete process.env.CHORUS_AGENT_DASHBOARD_ADMINS;
    expect(await canViewAgentDashboard(user(ADMIN))).toBe(false);
  });
});
