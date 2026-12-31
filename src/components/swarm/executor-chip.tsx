"use client";

// src/components/swarm/executor-chip.tsx
// add-swarm-cross-agent-delegation §9 — the executor column of the plan card and the run
// modal's Workers table: avatar, name, Team role tag(s) (the executor's roles in the owner's
// project Team; none when it has no role or the viewer is not the owner), the worker's kind,
// source chip (Assigned / Recommended / Default) and the readonly / budget enforcement level of
// its current attempt. Source chips use the swarm pill palette (light + hue-matched dark: pairs);
// role tags and the kind tag are token-only badges, so all read in light and dark themes.

import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { SwarmHealthDot } from "./swarm-status-badge";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { AgentAvatar } from "@/components/ui/agent-avatar";
import { cn } from "@/lib/utils";
import type { SwarmRunEventDTO } from "@/services/swarm-run.types";
import { AGENT_TEAM_ROLES, type AgentTeamRole } from "@/lib/agent-team-roles";
import { roleIcons } from "@/components/agent-team/role-icons";
import { codeLabel } from "./swarm-format";
import { SWARM_PILL } from "./swarm-status";

export interface ExecutorInfo {
  executorAgentUuid: string;
  executorName: string | null;
  /** The executor's Team roles (owner's project Team); [] / null show no role tag. */
  teamRoles: string[] | null;
  kind: string | null;
  executorSource: string;
  /** The current attempt's enforcement levels (null before any attempt). */
  readonlyEnforcement?: string | null;
  budgetEnforcement?: string | null;
}

const SOURCE_KEYS = new Set(["plan", "recommended", "default"]);
const KIND_KEYS = new Set(["research", "development", "review"]);

export const EXECUTOR_SOURCE_PILL: Record<string, string> = {
  plan: SWARM_PILL.BLUE,
  recommended: SWARM_PILL.PURPLE,
  default: SWARM_PILL.GREY,
};

/** The kind a worker counts as (mirrors swarm-executor `effectiveKind`). */
export function effectiveKind(kind: string | null | undefined, mode: string): string {
  return kind ?? (mode === "writable" ? "development" : "research");
}

/** A worker DTO (or anything shaped like one) → the executor cell's data. */
export function executorInfoOf(worker: {
  executorAgentUuid?: string | null;
  executorName?: string | null;
  executorTeamRoles?: string[] | null;
  kind?: string | null;
  executorSource?: string | null;
  currentAttempt?: number;
  attempts?: Array<{ attempt: number; readonlyEnforcement: string | null; budgetEnforcement: string | null }>;
}): ExecutorInfo | null {
  if (!worker.executorAgentUuid) return null;
  const current = worker.attempts?.find((a) => a.attempt === worker.currentAttempt) ?? worker.attempts?.at(-1) ?? null;
  return {
    executorAgentUuid: worker.executorAgentUuid,
    executorName: worker.executorName ?? null,
    teamRoles: worker.executorTeamRoles ?? null,
    kind: worker.kind ?? null,
    executorSource: worker.executorSource ?? "default",
    readonlyEnforcement: current?.readonlyEnforcement ?? null,
    budgetEnforcement: current?.budgetEnforcement ?? null,
  };
}

export function ExecutorSourceChip({ source, className }: { source: string; className?: string }) {
  const t = useTranslations("swarm");
  const known = SOURCE_KEYS.has(source) ? source : "default";
  return (
    <Badge className={cn("text-[10px]", EXECUTOR_SOURCE_PILL[known], className)} data-testid="swarm-executor-source" data-source={known}>
      {t(`executor.source.${known}`)}
    </Badge>
  );
}

const isTeamRole = (role: string): role is AgentTeamRole => (AGENT_TEAM_ROLES as readonly string[]).includes(role);

/**
 * One executor cell. `compact` (list rows) shows avatar, name and source; the full cell adds
 * the Team role tag(s), the worker kind and the enforcement level.
 */
export function ExecutorCell({ executor, mode, compact = false, className, online = null }: {
  executor: ExecutorInfo;
  online?: boolean | null;
  mode: string;
  compact?: boolean;
  className?: string;
}) {
  const t = useTranslations("swarm");
  const roleNames = useTranslations("settings.teams.roles");
  const name = executor.executorName ?? t("executor.unknown");
  const kind = effectiveKind(executor.kind, mode);
  const teamRoles = (executor.teamRoles ?? []).filter(isTeamRole);
  const enforced = executor.readonlyEnforcement || executor.budgetEnforcement;
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]", className)} data-testid="swarm-executor" data-executor={executor.executorAgentUuid}>
      <span className="sr-only">{t("executor.label")}</span>
      <AgentAvatar name={executor.executorName ?? executor.executorAgentUuid} size="xs" animate={false} className="shrink-0" />
      <span className="min-w-0 truncate font-medium text-foreground" title={name} data-testid="swarm-executor-name">{name}</span>
      {online !== null && <span className="inline-flex items-center gap-1 text-muted-foreground" data-testid="swarm-executor-online"><SwarmHealthDot health={online ? "done" : "cancelled"} />{t(online ? "agents.online" : "agents.offline")}</span>}
      {!compact && teamRoles.map((role) => {
        const Icon = roleIcons[role];
        return (
          <Badge
            key={role}
            variant="outline"
            className="gap-1 border-border bg-secondary text-[10px] font-normal text-foreground"
            title={t("executor.teamRole")}
            data-testid="swarm-executor-role"
            data-role={role}
          >
            <Icon className="h-3 w-3" aria-hidden />
            {roleNames(`${role}.name`)}
          </Badge>
        );
      })}
      {!compact && (
        <Badge
          variant="outline"
          className="border-dashed border-border text-[10px] font-normal text-muted-foreground"
          title={t("executor.kindLabel")}
          data-testid="swarm-executor-kind"
          data-kind={kind}
        >
          {t("executor.kindLabel")}: {t(`executor.kind.${KIND_KEYS.has(kind) ? kind : "research"}`)}
        </Badge>
      )}
      <ExecutorSourceChip source={executor.executorSource} />
      {!compact && (
        <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]" data-testid="swarm-executor-enforcement">
          {!enforced
            ? t("executor.enforcementPending")
            : mode === "writable"
              ? t("executor.enforcementWritable", { budget: codeLabel(t, "budget", executor.budgetEnforcement) })
              : t("executor.enforcement", {
                readonly: codeLabel(t, "readonly", executor.readonlyEnforcement),
                budget: codeLabel(t, "budget", executor.budgetEnforcement),
              })}
        </span>
      )}
    </div>
  );
}

export function executorPresence(agentUuid: string | null | undefined, snapshot: boolean | null | undefined, presence: ReturnType<typeof useAgentPresenceOptional>): boolean | null {
  if (!agentUuid || presence?.status !== "ok") return snapshot ?? null;
  const owned = presence.connections.filter((connection) => connection.agentUuid === agentUuid);
  if (!owned.length) return snapshot ?? null;
  const online = owned.filter((connection) => connection.effectiveStatus === "online");
  if (online.some((connection) => connection.swarmCapable === true)) return true;
  if (online.some((connection) => connection.swarmCapable === undefined)) return snapshot ?? null;
  return false;
}

export function WorkerExecutorCell({ worker, ...props }: Omit<Parameters<typeof ExecutorCell>[0], "executor" | "online"> & {
  worker: Parameters<typeof executorInfoOf>[0] & { status: string; executorOnline?: boolean | null };
}) {
  const presence = useAgentPresenceOptional();
  const executor = executorInfoOf(worker);
  if (!executor) return null;
  const online = ["succeeded", "failed", "cancelled"].includes(worker.status) ? null : executorPresence(worker.executorAgentUuid, worker.executorOnline, presence);
  return <ExecutorCell {...props} executor={executor} online={online} />;
}

/** Executors per worker index from a plan event payload (`plan_created` / `plan_updated`). */
function planExecutors(event: SwarmRunEventDTO): Array<string | null> {
  const workers = (event.payload as { workers?: unknown } | null)?.workers;
  if (!Array.isArray(workers)) return [];
  return workers.map((w) => (w && typeof w === "object" && typeof (w as { executorAgentUuid?: unknown }).executorAgentUuid === "string"
    ? (w as { executorAgentUuid: string }).executorAgentUuid
    : null));
}

/**
 * True when the latest plan version changed any worker's executor against the version before
 * it: the plan card then says it must be confirmed again (the server clears a confirmation on
 * an executor change).
 */
export function executorsChangedInLatestPlan(events: readonly SwarmRunEventDTO[]): boolean {
  const plans = events.filter((e) => e.type === "plan_created" || e.type === "plan_updated");
  const last = plans.at(-1);
  const previous = plans.at(-2);
  if (!last || !previous || last.type !== "plan_updated") return false;
  const before = planExecutors(previous);
  const after = planExecutors(last);
  if (after.length === 0) return false;
  return after.some((uuid, i) => i < before.length && uuid !== before[i]);
}
