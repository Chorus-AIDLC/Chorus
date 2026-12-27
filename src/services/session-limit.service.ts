import { z } from "zod";
import type { AgentSessionLimit } from "@/generated/prisma/client";
import { canViewAgentDashboard } from "@/lib/agent-dashboard-access";
import { isUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import type { AuthContext } from "@/types/auth";

const percent = z.number().int().min(1).max(100);
const thresholds = z.object({
  unit: z.literal("percent").default("percent"),
  fiveHourSlowPercent: percent,
  fiveHourStopPercent: percent,
  weeklySlowPercent: percent,
  weeklyStopPercent: percent,
}).refine(v => v.fiveHourSlowPercent < v.fiveHourStopPercent &&
  v.weeklySlowPercent < v.weeklyStopPercent, "Slow must be below stop in each window");

export type SessionLimit = z.output<typeof thresholds>;
const builtin: SessionLimit = {
  unit: "percent",
  fiveHourSlowPercent: 70, fiveHourStopPercent: 90,
  weeklySlowPercent: 70, weeklyStopPercent: 90,
};

export const SESSION_LIMIT_ACTIONS = ["session_limit_set", "session_limit_changed", "session_limit_cleared"] as const;
export type SessionLimitAction = typeof SESSION_LIMIT_ACTIONS[number];

const THRESHOLDS = [
  { field: "fiveHourSlowPercent", window: "5h", kind: "slow" },
  { field: "fiveHourStopPercent", window: "5h", kind: "stop" },
  { field: "weeklySlowPercent", window: "weekly", kind: "slow" },
  { field: "weeklyStopPercent", window: "weekly", kind: "stop" },
] as const;

/** One audit entry per threshold whose value differs; "set"/"cleared" when the old/new side is empty. */
function diffThresholds(scope: string, before: SessionLimit | null, after: SessionLimit | null) {
  return THRESHOLDS.flatMap(({ field, window, kind }) => {
    const oldValue = before?.[field] ?? null;
    const newValue = after?.[field] ?? null;
    if (oldValue === newValue) return [];
    const action: SessionLimitAction = oldValue === null ? "session_limit_set" : newValue === null ? "session_limit_cleared" : "session_limit_changed";
    return [{ action, value: { scope, window, kind, unit: "percent", oldValue, newValue } }];
  });
}

export class SessionLimitError extends Error {
  constructor(public readonly status: 400 | 403 | 404, message: string) {
    super(message);
  }
}

function parseRow(row: AgentSessionLimit) {
  return { ...thresholds.parse(row), source: row.agentUuid === null ? "default" as const : "override" as const };
}

// Parses only the rows an agent actually resolves to, once each: an unrelated invalid row must not fail the read.
function resolveLimits<K extends string | null>(rows: AgentSessionLimit[], agentUuids: K[]) {
  const raw = new Map(rows.map(r => [r.agentUuid, r]));
  const parsed = new Map<string | null, ReturnType<typeof parseRow>>();
  const resolve = (uuid: string | null) => {
    const row = raw.get(uuid);
    if (!row) return undefined;
    if (!parsed.has(uuid)) parsed.set(uuid, parseRow(row));
    return parsed.get(uuid);
  };
  const fallback = () => resolve(null) ?? { ...builtin, source: "builtin" as const };
  return new Map(agentUuids.map(uuid => [uuid, resolve(uuid) ?? fallback()]));
}

export async function getEffectiveLimit(companyUuid: string, agentUuid: string | null) {
  const rows = await prisma.agentSessionLimit.findMany({
    where: { companyUuid, OR: [{ agentUuid }, { agentUuid: null }] },
  });
  return resolveLimits(rows, [agentUuid]).get(agentUuid)!;
}

/** One query for any number of agents: per-agent override, else company default, else built-in. */
export async function getEffectiveLimits(companyUuid: string, agentUuids: string[]) {
  const rows = await prisma.agentSessionLimit.findMany({
    where: { companyUuid, OR: [{ agentUuid: { in: agentUuids } }, { agentUuid: null }] },
  });
  return resolveLimits(rows, agentUuids);
}

type Change = { kind: "default"; input: unknown } |
  { kind: "set"; agentUuid: string; input: unknown } |
  { kind: "clear"; agentUuid: string };

/** Who may set the company default and any agent's override, and read the audit entries. */
export async function isSessionLimitAdmin(auth: AuthContext) {
  return isUser(auth) && (auth.workspaceAdmin || await canViewAgentDashboard(auth));
}

async function changeLimit(auth: AuthContext, change: Change) {
  if (!isUser(auth)) throw new SessionLimitError(403, "Human session required");
  const admin = await isSessionLimitAdmin(auth);
  const { companyUuid, actorUuid } = auth;
  const agentUuid = change.kind === "default" ? null : change.agentUuid;
  return prisma.$transaction(async tx => {
    // Lock the parent even on first insert, so concurrent changes audit the previous committed value.
    if (change.kind === "default") {
      if (!admin) throw new SessionLimitError(403, "Admin required");
      const companies = await tx.$queryRaw<{ uuid: string }[]>`
        SELECT uuid FROM "Company" WHERE uuid = ${companyUuid} FOR UPDATE`;
      if (!companies.length) throw new SessionLimitError(404, "Company not found");
    } else {
      if (!agentUuid) throw new SessionLimitError(400, "Agent UUID required");
      const [agent] = await tx.$queryRaw<{ ownerUuid: string | null }[]>`
        SELECT "ownerUuid" FROM "Agent"
        WHERE uuid = ${agentUuid} AND "companyUuid" = ${companyUuid} FOR UPDATE`;
      if (!agent) throw new SessionLimitError(404, "Agent not found");
      if (!admin && agent.ownerUuid !== actorUuid) throw new SessionLimitError(403, "Owner or admin required");
    }

    const parsed = change.kind === "clear" ? null : thresholds.safeParse(change.input);
    if (parsed && !parsed.success) throw new SessionLimitError(400, parsed.error.issues[0].message);
    const newValue = parsed?.data ?? null;
    const scope = { companyUuid, agentUuid };
    const existing = await tx.agentSessionLimit.findFirst({ where: scope });
    const before = existing ? thresholds.parse(existing) : null;
    const entries = diffThresholds(agentUuid ?? "global", before, newValue);
    if (!entries.length) return;
    if (newValue) {
      const data = { ...newValue, updatedByUuid: actorUuid };
      if (existing) await tx.agentSessionLimit.update({ where: { uuid: existing.uuid, companyUuid }, data });
      else await tx.agentSessionLimit.create({ data: { ...scope, ...data } });
    } else if (existing) {
      await tx.agentSessionLimit.delete({ where: { uuid: existing.uuid, companyUuid } });
    }
    await tx.activity.createMany({ data: entries.map(entry => ({
      companyUuid, actorType: "user", actorUuid,
      targetType: agentUuid === null ? "company" : "agent",
      targetUuid: agentUuid ?? companyUuid,
      ...entry,
    })) });
  });
}

/** Company-level read of the audit entries (they carry no project), newest first, optionally one event type. */
export async function listSessionLimitActivity(
  companyUuid: string, { skip, take, action }: { skip: number; take: number; action?: SessionLimitAction },
) {
  const where = { companyUuid, projectUuid: null, action: action ?? { in: [...SESSION_LIMIT_ACTIONS] } };
  const [activities, total] = await Promise.all([
    prisma.activity.findMany({
      where, skip, take, orderBy: { id: "desc" },
      select: { uuid: true, targetType: true, targetUuid: true, actorType: true, actorUuid: true, action: true, value: true, createdAt: true },
    }),
    prisma.activity.count({ where }),
  ]);
  return { activities, total };
}

export function setAgentLimit(auth: AuthContext, agentUuid: string, input: unknown) {
  return changeLimit(auth, { kind: "set", agentUuid, input });
}

export function clearAgentLimit(auth: AuthContext, agentUuid: string) {
  return changeLimit(auth, { kind: "clear", agentUuid });
}

export function setCompanyDefault(auth: AuthContext, input: unknown) {
  return changeLimit(auth, { kind: "default", input });
}
