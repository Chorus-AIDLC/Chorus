// src/services/plan-limit.service.ts
// Plan-limit snapshots (tech design C1–C4): validation, storage, 14-day retention and dashboard views.

import { createHash } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { groupBy } from "@/lib/group-by";
import {
  CREDENTIAL_KINDS, PLAN_LIMIT_EXPIRY_MS, PLAN_LIMIT_WINDOWS, type CredentialKind, type PlanLimitWindow,
} from "@/lib/plan-limit-constants";
import { getEffectiveLimits } from "./session-limit.service";
import { agentLimitState, type AgentLimitState, isOlderThanStale, staleReasonFor, type StaleReason, type WindowLimitState } from "@/lib/plan-limit-state";

export const PLAN_LIMIT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
// Tolerated reporter clock skew; a far-future observedAt would never turn stale.
const MAX_FUTURE_SKEW_MS = 10 * 60 * 1000;

export { CREDENTIAL_KINDS, PLAN_LIMIT_WINDOWS, type CredentialKind, type PlanLimitWindow };
export type PlanLimitSource = "claude_code" | "codex";

const SOURCE_BY_KIND: Record<CredentialKind, PlanLimitSource> = {
  daemon: "claude_code",
  seat: "claude_code",
  codex: "codex",
};

const isoDateTime = z.string().datetime({ offset: true });

// C1. `.strict()` also rejects identity fields (agentUuid, agentName, credentialKey): C3 requires a 400.
export const planLimitSnapshotSchema = z
  .object({
    credentialKind: z.enum(CREDENTIAL_KINDS),
    source: z.enum(["claude_code", "codex"]),
    observedAt: isoDateTime,
    windows: z
      .array(
        z
          .object({
            window: z.enum(PLAN_LIMIT_WINDOWS),
            usedPercent: z.number().finite().min(0).max(100),
            resetsAt: isoDateTime.nullish(),
            status: z.string().min(1).max(60).nullish(),
          })
          .strict()
      )
      .min(1)
      .max(PLAN_LIMIT_WINDOWS.length),
  })
  .strict()
  .refine((s) => SOURCE_BY_KIND[s.credentialKind] === s.source, {
    message: "source does not match credentialKind",
    path: ["source"],
  })
  .refine((s) => new Set(s.windows.map((w) => w.window)).size === s.windows.length, {
    message: "windows must be unique",
    path: ["windows"],
  });

export type PlanLimitSnapshot = z.infer<typeof planLimitSnapshotSchema>;

export function credentialKeyFor(agentName: string, kind: CredentialKind): string {
  return `${agentName}:${kind}`;
}

export type RecordResult = { ok: true; written: number } | { ok: false; message: string };

/**
 * Validates and stores C1 snapshots for one agent, one row per window, and prunes rows past
 * retention. Nothing is written when any snapshot is invalid.
 */
export async function recordPlanLimitSnapshots(params: {
  companyUuid: string;
  agentUuid: string;
  snapshots: unknown[];
  turnUuid?: string | null;
  now?: Date;
}): Promise<RecordResult> {
  const now = params.now ?? new Date();
  const result = planLimitSnapshotSchema
    .array()
    .refine((a) => new Set(a.map((s) => s.credentialKind)).size === a.length, "credentialKind must be unique")
    .safeParse(params.snapshots);
  if (!result.success) return { ok: false, message: result.error.issues.map((i) => i.message).join("; ") };
  const parsed: PlanLimitSnapshot[] = result.data;
  if (parsed.some((s) => Date.parse(s.observedAt) > now.getTime() + MAX_FUTURE_SKEW_MS)) {
    return { ok: false, message: "observedAt is in the future" };
  }
  if (parsed.length === 0) return { ok: true, written: 0 };

  return prisma.$transaction(async (tx) => {
    // FOR SHARE blocks deleteAgent/deleteCompany until this insert commits, so their sample cleanup sees it.
    const [agent] = await tx.$queryRaw<{ name: string }[]>`
      SELECT name FROM "Agent" WHERE uuid = ${params.agentUuid} AND "companyUuid" = ${params.companyUuid} FOR SHARE
    `;
    if (!agent) return { ok: false, message: "Unknown agent" } as const;

    const data = parsed.flatMap((s) =>
      s.windows.map((w) => ({
        companyUuid: params.companyUuid,
        agentUuid: params.agentUuid,
        credentialKey: credentialKeyFor(agent.name, s.credentialKind),
        credentialKind: s.credentialKind,
        source: s.source,
        window: w.window,
        usedPercent: w.usedPercent,
        resetsAt: w.resetsAt ? new Date(w.resetsAt) : null,
        status: w.status ?? null,
        observedAt: new Date(s.observedAt),
        turnUuid: params.turnUuid ?? null,
      }))
    );
    await tx.agentPlanLimitSample.deleteMany({
      where: { companyUuid: params.companyUuid, observedAt: { lt: new Date(now.getTime() - PLAN_LIMIT_RETENTION_MS) } },
    });
    // skipDuplicates + the (turnUuid, credentialKind, window) unique index make a retried turn advance a no-op.
    const created = await tx.agentPlanLimitSample.createMany({ data, skipDuplicates: true });
    return { ok: true, written: created.count } as const;
  });
}

/** C2: best-effort storage of a turn's rateLimits; never throws, so the turn advance never fails. */
export async function recordTurnPlanLimits(params: {
  companyUuid: string;
  agentUuid: string;
  turnUuid: string;
  rateLimits: unknown;
}): Promise<void> {
  const { turnUuid, rateLimits } = params;
  try {
    if (!Array.isArray(rateLimits)) {
      logger.warn({ turnUuid }, "plan-limits: ignoring non-array rateLimits");
      return;
    }
    const result = await recordPlanLimitSnapshots({ ...params, snapshots: rateLimits });
    if (!result.ok) logger.warn({ turnUuid, reason: result.message }, "plan-limits: ignoring invalid rateLimits");
  } catch (err) {
    logger.warn({ turnUuid, err }, "plan-limits: failed to store rateLimits");
  }
}

export interface PlanLimitSampleRow {
  agentUuid: string;
  credentialKey: string;
  credentialKind: string;
  source: string;
  window: string;
  usedPercent: number;
  resetsAt: Date | null;
  status: string | null;
  observedAt: Date;
}

/** Newest sample per (agent, credentialKey, window) of the last 24 hours. One query for any agent count. */
export async function latestPlanLimitSamples(
  companyUuid: string,
  agentUuids: string[],
  now: Date
): Promise<PlanLimitSampleRow[]> {
  if (agentUuids.length === 0) return [];
  const since = new Date(now.getTime() - PLAN_LIMIT_EXPIRY_MS);
  return prisma.$queryRaw<PlanLimitSampleRow[]>`
    -- All-DESC order lets a backward scan of the (agentUuid, credentialKey, window, observedAt) index serve it.
    SELECT DISTINCT ON ("agentUuid", "credentialKey", "window")
      "agentUuid", "credentialKey", "credentialKind", "source", "window",
      "usedPercent", "resetsAt", "status", "observedAt"
    FROM "AgentPlanLimitSample"
    WHERE "companyUuid" = ${companyUuid}
      AND "agentUuid" = ANY(${agentUuids}::text[])
      AND "observedAt" >= ${since}
    ORDER BY "agentUuid" DESC, "credentialKey" DESC, "window" DESC, "observedAt" DESC`;
}

/** Client types seen per agent in the last 14 days; drives the expected credential set (C4). */
export async function recentClientTypes(
  companyUuid: string,
  agentUuids: string[],
  now: Date
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  if (agentUuids.length === 0) return result;
  const rows = await prisma.daemonConnection.findMany({
    where: {
      companyUuid,
      agentUuid: { in: agentUuids },
      lastSeenAt: { gte: new Date(now.getTime() - PLAN_LIMIT_RETENTION_MS) },
    },
    select: { agentUuid: true, clientType: true },
    distinct: ["agentUuid", "clientType"],
  });
  for (const r of rows) {
    const set = result.get(r.agentUuid) ?? new Set<string>();
    set.add(r.clientType);
    result.set(r.agentUuid, set);
  }
  return result;
}

export interface PlanLimitEntry {
  credentialKey: string;
  credentialKind: string;
  source: string;
  window: string;
  usedPercent: number | null;
  resetsAt: string | null;
  status: string | null;
  observedAt: string | null;
  stale: boolean;
}

export function expectedCredentialKinds(clientTypes: Set<string> | undefined, hasSeatSample: boolean): CredentialKind[] {
  const kinds: CredentialKind[] = [];
  if (clientTypes?.has("claude_code")) {
    kinds.push("daemon");
    if (hasSeatSample) kinds.push("seat");
  }
  if (clientTypes?.has("codex")) kinds.push("codex");
  return kinds;
}

// Unknown values (indexOf -1) sort first; samples are validated, so that never happens in practice.
const rank = (list: readonly string[], value: string) => list.indexOf(value);

function compareEntries(a: PlanLimitEntry, b: PlanLimitEntry): number {
  return (
    rank(CREDENTIAL_KINDS, a.credentialKind) - rank(CREDENTIAL_KINDS, b.credentialKind) ||
    a.credentialKey.localeCompare(b.credentialKey) ||
    rank(PLAN_LIMIT_WINDOWS, a.window) - rank(PLAN_LIMIT_WINDOWS, b.window)
  );
}

const NO_DATA = { usedPercent: null, resetsAt: null, status: "no_data", observedAt: null, stale: false } as const;

/** One agent's planLimits: its samples plus no_data placeholders for each unreported expected window. */
export function buildPlanLimits(params: {
  agentName: string;
  samples: PlanLimitSampleRow[];
  clientTypes: Set<string> | undefined;
  now: Date;
}): PlanLimitEntry[] {
  const { agentName, samples, now } = params;
  // Keys embed the agent name, so a rename leaves older keys behind: keep the newest per kind and window.
  const newest = new Map<string, PlanLimitSampleRow>();
  for (const s of samples) {
    const slot = `${s.credentialKind}|${s.window}`;
    const current = newest.get(slot);
    if (!current || new Date(s.observedAt).getTime() > new Date(current.observedAt).getTime()) newest.set(slot, s);
  }
  const entries: PlanLimitEntry[] = [...newest.values()].map((s) => ({
    credentialKey: credentialKeyFor(agentName, s.credentialKind as CredentialKind),
    credentialKind: s.credentialKind,
    source: s.source,
    window: s.window,
    usedPercent: s.usedPercent,
    resetsAt: s.resetsAt ? new Date(s.resetsAt).toISOString() : null,
    status: s.status,
    observedAt: new Date(s.observedAt).toISOString(),
    stale: isOlderThanStale(s.observedAt, now),
  }));
  const reported = new Set(entries.map((e) => `${e.credentialKind}|${e.window}`));
  const hasSeatSample = samples.some((s) => s.credentialKind === "seat");
  for (const kind of expectedCredentialKinds(params.clientTypes, hasSeatSample)) {
    for (const window of PLAN_LIMIT_WINDOWS) {
      if (reported.has(`${kind}|${window}`)) continue;
      entries.push({
        credentialKey: credentialKeyFor(agentName, kind),
        credentialKind: kind,
        source: SOURCE_BY_KIND[kind],
        window,
        ...NO_DATA,
      });
    }
  }
  return entries.sort(compareEntries);
}

interface PlanLimitReading {
  account: string;
  credentialKind: CredentialKind;
  source: "claude_code" | "codex";
  window: PlanLimitWindow;
  usedPercent: number;
  status: string | null;
  resetsAt: string | null;
  observedAt: string;
  stale: boolean;
  staleReason: Exclude<StaleReason, "no_reading"> | null;
}

interface AgentPlanLimitsResult {
  generatedAt: string;
  agents: Array<{
    uuid: string;
    name: string;
    readings: PlanLimitReading[];
    effectiveState: AgentLimitState["effectiveState"];
    windows: Array<Omit<WindowLimitState, "resetsAt">>;
  }>;
}

/** Each agent's newest readings and the state they give. A reading without a value never counts. */
async function limitStatesOf(companyUuid: string, agents: { uuid: string; name: string }[], now: Date) {
  const agentUuids = agents.map((a) => a.uuid);
  const [samples, limits] = await Promise.all([
    latestPlanLimitSamples(companyUuid, agentUuids, now),
    getEffectiveLimits(companyUuid, agentUuids),
  ]);
  const byAgent = groupBy(samples, (sample) => sample.agentUuid);
  return new Map(agents.map(({ uuid, name }) => {
    const entries = buildPlanLimits({ agentName: name, samples: byAgent.get(uuid) ?? [], clientTypes: undefined, now });
    return [uuid, { entries, state: agentLimitState(entries, limits.get(uuid)!, now) }];
  }));
}

export async function getAgentPlanLimitsForCaller({
  companyUuid, ownerUuid, agentUuid, now = new Date(),
}: {
  companyUuid: string;
  ownerUuid: string | undefined;
  agentUuid?: string;
  now?: Date;
}): Promise<AgentPlanLimitsResult | { notFound: true }> {
  const generatedAt = now.toISOString();
  if (!ownerUuid) return agentUuid ? { notFound: true } : { generatedAt, agents: [] };

  const agents = await prisma.agent.findMany({
    where: { companyUuid, ownerUuid, uuid: agentUuid },
    select: { uuid: true, name: true },
    orderBy: { name: "asc" },
  });
  if (!agents.length) return agentUuid ? { notFound: true } : { generatedAt, agents: [] };

  const states = await limitStatesOf(companyUuid, agents, now);
  return {
    generatedAt,
    agents: agents.map(({ uuid, name }) => {
      const { entries, state: { effectiveState, windows } } = states.get(uuid)!;
      const readings: PlanLimitReading[] = [];
      for (const entry of entries) {
        if (entry.observedAt === null || entry.usedPercent === null) continue;
        const staleReason = staleReasonFor({ observedAt: entry.observedAt, resetsAt: entry.resetsAt }, now);
        readings.push({
          account: "acct-" + createHash("sha256").update(`${companyUuid}:${entry.credentialKey}`).digest("hex").slice(0, 8),
          credentialKind: entry.credentialKind as CredentialKind,
          source: entry.source as PlanLimitReading["source"],
          window: entry.window as PlanLimitWindow,
          usedPercent: entry.usedPercent,
          status: entry.status,
          resetsAt: entry.resetsAt,
          observedAt: entry.observedAt,
          stale: staleReason !== null,
          staleReason,
        });
      }
      return {
        uuid, name, readings, effectiveState,
        // Agents read resetsAt from `readings`; the window fields are a documented MCP contract.
        windows: windows.map(({ window, usedPercent, slow, stop, state, source, observedAt, stale, staleReason }) => ({
          window, usedPercent, slow, stop, state, source, observedAt, stale, staleReason,
        })),
      };
    }),
  };
}
