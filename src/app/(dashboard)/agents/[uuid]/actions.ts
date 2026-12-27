"use server";

import { getServerAuthContext } from "@/lib/auth-server";
import { canViewAgentDashboard } from "@/lib/agent-dashboard-access";
import { prisma } from "@/lib/prisma";
import {
  clearAgentLimit, getEffectiveLimit, setAgentLimit, setCompanyDefault, type SessionLimit,
} from "@/services/session-limit.service";

type Change = { kind: "clear" } | { kind: "agent" | "company"; value: SessionLimit };

export async function sessionLimits(uuid: string, change?: Change) {
  const auth = await getServerAuthContext();
  if (!auth || typeof uuid !== "string") return null;
  const { companyUuid } = auth;
  const agent = await prisma.agent.findFirst({
    where: { uuid, companyUuid },
    select: { name: true, ownerUuid: true },
  });
  if (!agent) return null;

  const admin = !!auth.workspaceAdmin || await canViewAgentDashboard(auth);
  const editable = admin || agent.ownerUuid === auth.actorUuid;
  if (change) {
    if (!editable) return null;
    switch (change.kind) {
      case "clear": await clearAgentLimit(auth, uuid); break;
      case "agent": await setAgentLimit(auth, uuid, change.value); break;
      case "company":
        if (!admin) return null;
        await setCompanyDefault(auth, change.value);
        break;
      default: return null;
    }
  }

  return {
    name: agent.name, editable,
    effective: await getEffectiveLimit(companyUuid, uuid),
    company: admin ? await getEffectiveLimit(companyUuid, null) : null,
  };
}
