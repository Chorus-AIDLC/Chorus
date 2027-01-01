import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { isAgentDashboardAdmin, viewableAgents } from "@/lib/agent-dashboard-access";
import type { UserAuthContext } from "@/types/auth";

const companyUuid = "company-1";
const ADMIN = "3d5e7f91-2a4c-4b6d-8e0f-1a2b3c4d5e6f";
const OPS = "6a1f0d3e-7b2c-4c55-9e10-3f4a5b6c7d8e";
const OTHER = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
const user = (actorUuid: string, email?: string): UserAuthContext =>
  ({ type: "user", companyUuid, actorUuid, ...(email ? { email } : {}) });

beforeEach(() => {
  vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", `${ADMIN}, ${OPS.toUpperCase()} ,`);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isAgentDashboardAdmin", () => {
  it("allows an allow-listed user UUID, trimmed and case-insensitively", () => {
    expect(isAgentDashboardAdmin(user(ADMIN))).toBe(true);
    expect(isAgentDashboardAdmin(user(OPS))).toBe(true);
  });

  it("denies a user who is not on the list", () => {
    expect(isAgentDashboardAdmin(user(OTHER))).toBe(false);
  });

  it("ignores email: an unlisted user carrying an admin's email is denied", () => {
    vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", `${ADMIN},admin@chorus.local`);
    expect(isAgentDashboardAdmin(user(OTHER, "admin@chorus.local"))).toBe(false);
  });

  it("denies agents and super admins", () => {
    expect(isAgentDashboardAdmin({ type: "agent", companyUuid, actorUuid: ADMIN })).toBe(false);
    expect(isAgentDashboardAdmin({ type: "super_admin", companyUuid, actorUuid: ADMIN })).toBe(false);
  });

  it("denies everyone when the env var is unset or blank", () => {
    for (const blank of ["", "   ", " , "]) {
      vi.stubEnv("CHORUS_AGENT_DASHBOARD_ADMINS", blank);
      expect(isAgentDashboardAdmin(user(ADMIN))).toBe(false);
    }
    delete process.env.CHORUS_AGENT_DASHBOARD_ADMINS;
    expect(isAgentDashboardAdmin(user(ADMIN))).toBe(false);
  });
});

describe("viewableAgents", () => {
  const all = { companyUuid };

  it("covers every agent of the company for a workspace admin and an allow-listed user", () => {
    expect(viewableAgents({ ...user(OTHER), workspaceAdmin: true })).toEqual(all);
    expect(viewableAgents(user(ADMIN))).toEqual(all);
  });

  it("covers only their own agents for everyone else", () => {
    expect(viewableAgents(user(OTHER))).toEqual({ companyUuid, ownerUuid: OTHER });
    expect(viewableAgents({ ...user(OTHER), workspaceAdmin: false })).toEqual({ companyUuid, ownerUuid: OTHER });
  });
});
