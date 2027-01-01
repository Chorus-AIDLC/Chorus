"use client";

// src/components/swarm/agent-pool-select.tsx
// add-swarm-cross-agent-delegation §9 / spec swarm-delegation-ui "Agent multi-select in the
// swarm request form". The owner of the main agent picks the run's candidate pool:
//   groups  — the idea's assignee (fixed, always selected), Team · worker, Team · development,
//             Team · review, Team · product, then other same-owner agents (an agent in several
//             roles is listed once, in its first group);
//   rows    — avatar, name, online dot, swarm-capable badge, load;
//   gating  — offline / non-capable / ineligible agents are disabled with the reason in a
//             tooltip; in writable mode an online, swarm-capable delegate that cannot write
//             into the main agent's repository (another host) is hidden;
//   default — online, capable Team `worker` members are checked; nothing else is. Agents the
//             server recommends for a worker kind are only highlighted ("Recommended").
// Only the owner ever sees this: the executors endpoint answers `forbidden` to anyone else,
// and the form then renders no selector (their run uses the default pool).

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { AgentAvatar } from "@/components/ui/agent-avatar";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { SwarmExecutorCandidate, SwarmExecutorListDTO } from "@/services/swarm-executor.service";
import type { SwarmMode, SwarmTargetType } from "@/services/swarm-run.types";
import { fetchSwarmExecutors, poolLimit } from "./swarm-client";
import { SwarmHealthDot } from "./swarm-status-badge";
import { SWARM_PILL } from "./swarm-status";

export const POOL_GROUPS = ["main", "worker", "development", "review", "product", "other"] as const;
export type PoolGroup = (typeof POOL_GROUPS)[number];

export type UnavailableReason = "ineligible" | "offline" | "not_capable";

/** Why a candidate cannot be selected for `mode`, or null when it can. */
export function unavailableReason(candidate: SwarmExecutorCandidate, mode: SwarmMode): UnavailableReason | null {
  if (!candidate.eligible) return "ineligible";
  if (!candidate.online) return "offline";
  if (!(mode === "writable" ? candidate.writableCapable : candidate.swarmCapable)) return "not_capable";
  return null;
}

/**
 * Writable mode hides a delegate that is online and swarm-capable but cannot write into the
 * main agent's repository (its swarm connection is on another host). The main agent is never
 * hidden.
 */
export function hiddenInMode(candidate: SwarmExecutorCandidate, mode: SwarmMode): boolean {
  return mode === "writable" && !candidate.isMainAgent && candidate.online && candidate.swarmCapable && !candidate.writableCapable;
}

export function groupOf(candidate: SwarmExecutorCandidate): PoolGroup {
  if (candidate.isMainAgent) return "main";
  for (const role of ["worker", "development", "review", "product"] as const) {
    if (candidate.teamRoles.includes(role)) return role;
  }
  return "other";
}

/** The default selection: online, capable Team `worker` members (the assignee is implicit). */
export function defaultPool(candidates: readonly SwarmExecutorCandidate[], mode: SwarmMode): string[] {
  return candidates
    .filter((c) => !c.isMainAgent && c.teamRoles.includes("worker") && unavailableReason(c, mode) === null && !hiddenInMode(c, mode))
    .map((c) => c.agentUuid);
}

/** Agents the server would pick for some worker kind (highlighted, never preselected). */
export function recommendedAgents(list: SwarmExecutorListDTO): Set<string> {
  const out = new Set<string>();
  if (!list.recommendation) return out;
  for (const pick of Object.values(list.recommendation)) {
    if (pick.executorSource === "recommended") out.add(pick.executorAgentUuid);
  }
  return out;
}

export interface PoolSelection {
  /** The selector is shown (the viewer owns the main agent). */
  visible: boolean;
  /** Selected delegates (the main agent excluded; the server always adds it). */
  candidateAgentUuids: string[];
}

/**
 * Loads the executors for `target` / `mode` and owns the selection. A mode change re-reads the
 * list; a selection the user made survives it, minus agents that became unavailable or hidden.
 */
export function useAgentPool(targetType: SwarmTargetType, targetUuid: string, mode: SwarmMode) {
  const [list, setList] = useState<SwarmExecutorListDTO | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "hidden" | "error">("loading");
  const [limit, setLimit] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState<string[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    setLimit(null);
    const timer = setTimeout(() => { cancelled = true; setState("error"); }, 10_000);
    void fetchSwarmExecutors(targetType, targetUuid, mode).then((result) => {
      if (cancelled) return;
      clearTimeout(timer);
      if (!result.ok) {
        setLimit(poolLimit(result));
        setState(["forbidden", "not_main_agent"].includes(result.code) ? "hidden" : "error");
        return;
      }
      setList(result.data);
      setState("ready");
      setSelected((current) => {
        if (current === null) return defaultPool(result.data.candidates, mode);
        const usable = new Set(result.data.candidates
          .filter((c) => unavailableReason(c, mode) === null && !hiddenInMode(c, mode))
          .map((c) => c.agentUuid));
        return current.filter((uuid) => usable.has(uuid));
      });
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [targetType, targetUuid, mode, tick]);

  const selection: PoolSelection = {
    visible: state === "ready" && !!list,
    candidateAgentUuids: state === "ready" ? (selected ?? []) : [],
  };
  return { list, state, limit, retry: () => setTick((value) => value + 1), selected: selected ?? [], setSelected, selection };
}

export function AgentPoolSelect({ list, mode, selected, onChange, loading }: {
  list: SwarmExecutorListDTO | null;
  mode: SwarmMode;
  selected: readonly string[];
  onChange: (next: string[]) => void;
  loading?: boolean;
}) {
  const t = useTranslations("swarm");
  const recommended = useMemo(() => (list ? recommendedAgents(list) : new Set<string>()), [list]);
  const groups = useMemo(() => {
    const out = new Map<PoolGroup, SwarmExecutorCandidate[]>();
    for (const candidate of list?.candidates ?? []) {
      if (hiddenInMode(candidate, mode)) continue;
      const group = groupOf(candidate);
      out.set(group, [...(out.get(group) ?? []), candidate]);
    }
    return POOL_GROUPS.filter((g) => out.has(g)).map((g) => ({ group: g, members: out.get(g)! }));
  }, [list, mode]);

  if (loading && !list) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="swarm-agents-loading">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t("agents.loading")}
      </div>
    );
  }
  if (!list) return null;
  const chosen = new Set(selected);
  // harden-swarm-dispatch-resilience D6: the pool holds at most POOL_CAP agents, the main agent
  // included; at the cap every unchecked row is disabled (the server rejects, never truncates).
  const others = [...chosen].filter((uuid) => !list.candidates.some((c) => c.isMainAgent && c.agentUuid === uuid)).length;
  const atCap = others >= POOL_CAP - 1;
  const toggle = (uuid: string, on: boolean) => {
    onChange(on ? [...selected.filter((u) => u !== uuid), uuid] : selected.filter((u) => u !== uuid));
  };

  return (
    <TooltipProvider delayDuration={200}>
      <section className="flex min-w-0 flex-col gap-2" data-testid="swarm-agents">
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
          <Label id="swarm-agents-label">{t("agents.title")}</Label>
          <span className="text-[11px] text-muted-foreground" data-testid="swarm-agents-count">
            {t("agents.selected", { count: chosen.size + 1 })}
          </span>
        </div>
        <p className="text-[11px] text-muted-foreground">{t("agents.hint")}</p>
        {atCap && <p className="text-[11px] text-muted-foreground" role="status" data-testid="swarm-agents-cap">{t("poolCap.reached", { max: POOL_CAP })}</p>}
        {groups.every(({ group }) => group === "main") && <div className="space-y-1 text-xs"><p>{t("ux.emptyPool")}</p><Link className="underline" href="/settings">{t("ux.agentsSettings")}</Link>{" · "}<Link className="underline" href="/settings/teams">{t("ux.teamSettings")}</Link></div>}
        {list.teamState === "paused" && <p className="text-[11px] text-muted-foreground" data-testid="swarm-agents-team-paused">{t("agents.teamPaused")}</p>}
        <div
          role="group"
          aria-labelledby="swarm-agents-label"
          className="flex max-h-64 min-w-0 flex-col overflow-y-auto rounded-md border border-border bg-card"
        >
          {groups.map(({ group, members }) => (
            <div key={group} className="flex min-w-0 flex-col border-b border-border last:border-b-0" data-testid={`swarm-agents-group-${group}`}>
              <p className="bg-secondary px-3 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(`agents.group.${group}`)}
              </p>
              {members.map((candidate) => (
                <AgentRow
                  key={candidate.agentUuid}
                  candidate={candidate}
                  mode={mode}
                  checked={candidate.isMainAgent || chosen.has(candidate.agentUuid)}
                  recommended={recommended.has(candidate.agentUuid)}
                  capped={atCap && !candidate.isMainAgent && !chosen.has(candidate.agentUuid)}
                  onCheckedChange={(on) => toggle(candidate.agentUuid, on)}
                />
              ))}
            </div>
          ))}
        </div>
      </section>
    </TooltipProvider>
  );
}

/** Mirrors MAX_CANDIDATE_AGENTS in swarm-run.types (a value import would pull zod into the client). */
export const POOL_CAP = 50;

function AgentRow({ candidate, mode, checked, recommended, capped = false, onCheckedChange }: {
  candidate: SwarmExecutorCandidate;
  mode: SwarmMode;
  checked: boolean;
  recommended: boolean;
  /** The pool is full: this unchecked row cannot be added. */
  capped?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const t = useTranslations("swarm");
  const reason = candidate.isMainAgent ? null : unavailableReason(candidate, mode);
  const disabled = candidate.isMainAgent || reason !== null || capped;
  const id = `swarm-agent-${candidate.agentUuid}`;
  const capable = mode === "writable" ? candidate.writableCapable : candidate.swarmCapable;
  const row = (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-2 px-3 py-1.5 text-xs",
        recommended && "bg-primary/5 dark:bg-primary/10",
        reason && "opacity-60",
      )}
      data-testid="swarm-agent-row"
      data-agent={candidate.agentUuid}
      data-disabled={disabled ? "true" : undefined}
      data-reason={reason ?? undefined}
      data-capped={capped ? "true" : undefined}
    >
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onCheckedChange(v === true)}
        aria-describedby={reason ? `${id}-reason` : undefined}
        data-testid="swarm-agent-checkbox"
      />
      <AgentAvatar name={candidate.name} size="xs" animate={false} className="shrink-0" />
      <Label htmlFor={id} className={cn("min-w-0 flex-1 truncate font-normal text-foreground", disabled ? "cursor-default" : "cursor-pointer")} title={candidate.name}>
        {candidate.name}
      </Label>
      <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground" data-testid="swarm-agent-online" data-online={candidate.online}>
        <SwarmHealthDot health={candidate.online ? "done" : "cancelled"} />
        {t(candidate.online ? "agents.online" : "agents.offline")}
      </span>
      {candidate.isMainAgent && <Badge variant="outline" className="border-border text-[10px] font-normal text-muted-foreground">{t("agents.fixed")}</Badge>}
      {recommended && <Badge className={cn("text-[10px]", SWARM_PILL.PURPLE)} data-testid="swarm-agent-recommended">{t("executor.source.recommended")}</Badge>}
      <Badge
        className={cn("text-[10px]", SWARM_PILL.GREY)}
        data-testid="swarm-agent-capable"
      >
        {t(capable ? "agents.capable" : "agents.notCapable")}
      </Badge>
      <span className="shrink-0 tabular-nums text-muted-foreground" data-testid="swarm-agent-load">{t("agents.load", { count: candidate.load })}</span>
      {reason && <span id={`${id}-reason`} className="basis-full text-muted-foreground">{t(`agents.reason.${reason}`)}</span>}
    </div>
  );
  if (!reason) return row;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{row}</TooltipTrigger>
      <TooltipContent className="max-w-64" data-testid="swarm-agent-reason">{t(`agents.reason.${reason}`)}</TooltipContent>
    </Tooltip>
  );
}
