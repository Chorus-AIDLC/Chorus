// src/lib/agent-dashboard-access.ts
// Who sees which agents on the dashboard, and who is on its allow-list.

import { isUser } from "@/lib/auth";
import type { AgentAuthContext, AuthContext, UserAuthContext } from "@/types/auth";

export const AGENT_DASHBOARD_ADMINS_ENV = "CHORUS_AGENT_DASHBOARD_ADMINS";

function allowListedUserUuids(): Set<string> {
  const raw = process.env[AGENT_DASHBOARD_ADMINS_ENV] ?? "";
  return new Set(
    raw
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * True only for a user whose UUID is in CHORUS_AGENT_DASHBOARD_ADMINS; unset → nobody.
 * Matches the server-assigned actorUuid, never the email (users can rewrite it via /api/auth/callback).
 */
export function isAgentDashboardAdmin(auth: AuthContext): boolean {
  if (!isUser(auth)) return false;
  return allowListedUserUuids().has(auth.actorUuid.trim().toLowerCase());
}

/** Prisma filter for the agents the user may see on the dashboard. Never use it as a right to change them. */
export function viewableAgents(auth: UserAuthContext): { companyUuid: string; ownerUuid?: string } {
  const seesAll = auth.workspaceAdmin === true || isAgentDashboardAdmin(auth);
  return { companyUuid: auth.companyUuid, ...(!seesAll && { ownerUuid: auth.actorUuid }) };
}

// Custom permissions never grant access to plan readings.
export function hasPlanLimitAccess(auth: AgentAuthContext): boolean {
  return auth.roles.some((role) => {
    const preset = role.endsWith("_agent") ? role : `${role}_agent`;
    return preset === "admin_agent" || preset === "pm_agent";
  });
}
