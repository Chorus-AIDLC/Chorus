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
  /**
   * harden-swarm-dispatch-resilience D1: the undispatched worker's wait reason (shown as a short
   * label naming the executor for `executor_offline`); null / absent once dispatched or ended.
   */
  waitReason?: string | null;
  /** D8: the read-only attempt read a different commit than the run's baseSha. */
  headMismatch?: { expected: string; actual: string } | null;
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
  status?: string;
  waitReason?: string | null;
  headMismatch?: { expected: string; actual: string } | null;
}): ExecutorInfo | null {
  if (!worker.executorAgentUuid) return null;
  const current = worker.attempts?.find((a) => a.attempt === worker.currentAttempt) ?? worker.attempts?.at(-1) ?? null;
  const undispatched = worker.status === "pending" || worker.status === "retrying";
  return {
    waitReason: undispatched ? worker.waitReason ?? null : null,
    headMismatch: worker.headMismatch ?? null,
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

const WAIT_KEYS = new Set(["queued", "executor_offline", "main_place_pending", "exit_confirm"]);

/**
 * harden-swarm-dispatch-resilience D1 — the short wait label of an undispatched worker:
 * queued / waiting for the named executor's daemon / waiting for the main agent / waiting for
 * the previous attempt to exit. An unknown value reads as a neutral "Waiting". Neutral tokens
 * only (queued is never an attention state); `unify-swarm-ux` owns the visual style.
 */
export function WaitReasonLabel({ reason, executorName, className }: { reason: string; executorName: string | null; className?: string }) {
  const t = useTranslations("swarm");
  const key = WAIT_KEYS.has(reason) ? reason : "unknown";
  const text = key === "executor_offline"
    ? t("wait.executor_offline", { executor: executorName ?? t("executor.unknown") })
    : t(`wait.${key}`);
  return (
    <Badge variant="outline" className={cn("border-border text-[10px] font-normal text-muted-foreground", className)} data-testid="swarm-wait-reason" data-wait={key}>
      {text}
    </Badge>
  );
}

/** D8 — the per-worker read-only HEAD mismatch hint (never fails the worker). */
export function HeadMismatchHint({ mismatch, className }: { mismatch: { expected: string; actual: string }; className?: string }) {
  const t = useTranslations("swarm");
  return (
    <p className={cn("min-w-0 text-[11px] text-muted-foreground [overflow-wrap:anywhere]", className)} data-testid="swarm-head-mismatch">
      {t("headDrift.mismatch", { expected: mismatch.expected.slice(0, 12), actual: mismatch.actual.slice(0, 12) })}
    </p>
  );
}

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
          {t("labelValue", { label: t("executor.kindLabel"), value: t(`executor.kind.${KIND_KEYS.has(kind) ? kind : "research"}`) })}
        </Badge>
      )}
      <ExecutorSourceChip source={executor.executorSource} />
      {executor.waitReason && <WaitReasonLabel reason={executor.waitReason} executorName={executor.executorName} />}
      {!compact && executor.headMismatch && <HeadMismatchHint mismatch={executor.headMismatch} className="basis-full" />}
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

// ===== Re-confirmation prompt (harden-swarm-dispatch-resilience D7 / I-4) =====

/** One executor change of the prompt, resolved to the current worker row by its plan key. */
export interface ReconfirmChange {
  workerKey: string;
  /** The worker's index at the edit (display fallback) and its current index (null = removed). */
  workerIndex: number;
  currentIndex: number | null;
  goal: string;
  from: string;
  to: string;
}

export interface ReconfirmPrompt {
  changes: ReconfirmChange[];
  poolAdded: string[];
  escalationKeys: string[];
  /** Agent names known from the plan events and the current workers. */
  names: Record<string, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * The prompt from the run's events alone: the ordered union of the `executorChanges`,
 * `poolAdded` and `escalationKeys` of every escalated `plan_updated` after the latest
 * confirmation (or the plan's creation). A worker changed twice shows its net change. Null when
 * nothing escalated since. Workers are NOT resolved here (see {@link resolveReconfirmation}).
 */
export function reconfirmationFromEvents(events: readonly SwarmRunEventDTO[]): ReconfirmPrompt | null {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let from = -1;
  ordered.forEach((event, i) => {
    if (event.type === "confirmed" || event.type === "plan_created") from = i;
  });
  const names: Record<string, string> = {};
  const byKey = new Map<string, ReconfirmChange>();
  const poolAdded: string[] = [];
  const escalationKeys: string[] = [];
  let escalated = false;
  ordered.forEach((event, i) => {
    const payload = isRecord(event.payload) ? event.payload : {};
    const planWorkers = Array.isArray(payload.workers) ? payload.workers : [];
    for (const w of planWorkers) {
      if (isRecord(w) && typeof w.executorAgentUuid === "string" && typeof w.executorName === "string") names[w.executorAgentUuid] = w.executorName;
    }
    if (isRecord(payload.agentNames)) {
      for (const [uuid, name] of Object.entries(payload.agentNames)) if (typeof name === "string") names[uuid] = name;
    }
    if (i <= from || event.type !== "plan_updated" || payload.escalated !== true) return;
    escalated = true;
    for (const raw of Array.isArray(payload.executorChanges) ? payload.executorChanges : []) {
      if (!isRecord(raw) || typeof raw.workerKey !== "string" || typeof raw.from !== "string" || typeof raw.to !== "string") continue;
      const prior = byKey.get(raw.workerKey);
      byKey.delete(raw.workerKey);
      byKey.set(raw.workerKey, {
        workerKey: raw.workerKey,
        workerIndex: typeof raw.workerIndex === "number" ? raw.workerIndex : prior?.workerIndex ?? 0,
        currentIndex: null,
        goal: typeof raw.goal === "string" ? raw.goal : prior?.goal ?? "",
        from: prior?.from ?? raw.from,
        to: raw.to,
      });
    }
    for (const uuid of strings(payload.poolAdded)) if (!poolAdded.includes(uuid)) poolAdded.push(uuid);
    for (const key of strings(payload.escalationKeys)) if (!escalationKeys.includes(key)) escalationKeys.push(key);
  });
  if (!escalated) return null;
  return { changes: [...byKey.values()].filter((c) => c.from !== c.to), poolAdded, escalationKeys, names };
}

/** Resolve each change to the current worker row by plan key (never by index). */
export function resolveReconfirmation(
  prompt: ReconfirmPrompt,
  workers: ReadonlyArray<{ planKey?: string | null; index: number; executorAgentUuid?: string | null; executorName?: string | null }>,
): ReconfirmPrompt {
  const names = { ...prompt.names };
  for (const w of workers) if (w.executorAgentUuid && w.executorName) names[w.executorAgentUuid] = w.executorName;
  return {
    ...prompt,
    names,
    changes: prompt.changes.map((change) => ({
      ...change,
      currentIndex: workers.find((w) => w.planKey === change.workerKey)?.index ?? null,
    })),
  };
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

/**
 * The plan card's re-confirmation prompt (replaces `executorsChangedInLatestPlan`'s two-version
 * comparison): only while the plan awaits confirmation, from every escalated edit since the
 * latest confirmation, resolved to the current rows. It stays until the plan is confirmed.
 */
export function needsReconfirmation(
  run: { status: string; workers: ReadonlyArray<{ planKey?: string | null; index: number; executorAgentUuid?: string | null; executorName?: string | null }> },
  events: readonly SwarmRunEventDTO[],
): ReconfirmPrompt | null {
  if (run.status !== "pending_confirmation") return null;
  const prompt = reconfirmationFromEvents(events);
  return prompt ? resolveReconfirmation(prompt, run.workers) : null;
}

/**
 * @deprecated Compatibility shim for callers that only pass the events (the run modal): the
 * unresolved prompt (truthy) or null. `PlanSummary` resolves it against its own workers.
 */
export function executorsChangedInLatestPlan(events: readonly SwarmRunEventDTO[]): ReconfirmPrompt | null {
  return reconfirmationFromEvents(events);
}
