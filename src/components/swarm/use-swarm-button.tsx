"use client";

// src/components/swarm/use-swarm-button.tsx
// "Use swarm" entry point (redesign-swarm-ui §4.1). Asks the server whether a swarm is
// available on the target (GET /api/swarm-runs/eligibility); when it is not — e.g.
// `no_agent_owner` — the action stays visible but disabled with that reason.
//
// When the target already has a run that is not finished, the action becomes that run's
// health + progress ("Swarm · Running 2/4") and opens it instead of starting a duplicate;
// "Start another swarm" is a secondary (overflow) option. The active run is found
// client-side: the target's Idea (GET /api/entities/<type>/<uuid>/root-idea) → the Idea's
// runs (GET /api/swarm-runs?ideaUuid=) filtered to this target. The list row's own health
// (server `attentionCount`) is used — never a per-run detail fetch; without the aggregate it
// stays neutral. Until the run list has answered for this target (or while it fails with no
// last known answer) starting a new swarm stays disabled, so a failed read can never offer a
// duplicate "Use swarm" next to a run that is still going.

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SwarmEntryContent } from "./swarm-entry-content";
import { authFetch } from "@/lib/auth-client";
import { useRealtimeEntityTypeEvent } from "@/contexts/realtime-context";
import type { SwarmRunListItemDTO, SwarmTargetType } from "@/services/swarm-run.types";
import { fetchIdeaSwarmRuns, fetchSwarmEligibility, type SwarmEligibility } from "./swarm-client";
import { useLiveRefresh } from "./use-swarm-refresh";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { useSwarmModalOptional } from "./swarm-modal-context";
import { deriveSwarmHealth, isTerminalRunStatus, type SwarmHealthState } from "./swarm-health";

export interface SwarmAction {
  /** False outside the dashboard shell — callers render nothing. */
  available: boolean;
  /** Eligibility or the target's run list has not answered yet. */
  checkingEligibility: boolean;
  /** Eligibility or the run list could not be read: offer `retryEligibility` (re-reads both). */
  eligibilityFailed: boolean;
  retryEligibility: () => void;
  needsAssignment: boolean;
  label: string;
  /** Set while the action cannot be used; the localized server reason. */
  disabledReason?: string;
  onSelect: () => void;
  /** The target's newest unfinished run, when there is one: `onSelect` opens it. */
  activeRun: { uuid: string; health: SwarmHealthState } | null;
  /** "Start another swarm" — only while an active run exists and a new one may be started. */
  startAnother: { label: string; disabledReason?: string; onSelect: () => void } | null;
}

/** The Idea whose drawer lists the target's runs (the run's `rootIdeaUuid`); null = none, undefined = unreadable. */
async function resolveRunIdea(targetType: SwarmTargetType, targetUuid: string): Promise<string | null | undefined> {
  if (targetType === "idea") return targetUuid;
  try {
    const res = await authFetch(`/api/entities/${targetType}/${encodeURIComponent(targetUuid)}/root-idea`);
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.success) return undefined;
    return body.data?.directIdeaUuid ?? body.data?.rootIdeaUuid ?? null;
  } catch {
    return undefined;
  }
}

/** The target's newest unfinished run (`run: null` when it has none), or `ok: false` when it could not be read. */
export async function findActiveRun(
  targetType: SwarmTargetType,
  targetUuid: string,
): Promise<{ ok: true; run: SwarmRunListItemDTO | null } | { ok: false }> {
  const ideaUuid = await resolveRunIdea(targetType, targetUuid);
  if (ideaUuid === undefined) return { ok: false };
  if (ideaUuid === null) return { ok: true, run: null };
  const result = await fetchIdeaSwarmRuns(ideaUuid);
  if (!result.ok || !Array.isArray(result.data)) return { ok: false };
  return { ok: true, run: result.data.find((r) => r.targetType === targetType && r.targetUuid === targetUuid && !isTerminalRunStatus(r.status)) ?? null };
}

/** Shared state for the button and the menu-item variants. `refreshKey` re-checks eligibility. */
export function useSwarmAction(
  targetType: SwarmTargetType,
  targetUuid: string | null | undefined,
  title?: string | null,
  refreshKey?: unknown,
): SwarmAction {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const presence = useAgentPresenceOptional();
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(null);
  const [eligibilityTick, setEligibilityTick] = useState(0);
  const retryEligibility = () => { setCheckedFor(null); setRunsFailedFor(null); setEligibilityTick((tick) => tick + 1); setRunsTick((n) => n + 1); };
  const [failed, setFailed] = useState(false);
  // Which target the state above belongs to: a new target is "checking" until ITS answer
  // arrives (never the previous target's eligibility, which could open the wrong dialog).
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  // The last run-list answer (kept across a failed re-read) and the target whose read failed.
  const [active, setActive] = useState<{ key: string; run: SwarmRunListItemDTO | null; fetchedAt: number } | null>(null);
  const [runsFailedFor, setRunsFailedFor] = useState<string | null>(null);
  const [runsTick, setRunsTick] = useState(0);
  const enabled = !!modal && !!targetUuid;
  const targetKey = targetUuid ? `${targetType}:${targetUuid}` : null;

  useEffect(() => {
    if (!enabled || !targetUuid) return;
    let cancelled = false;
    void fetchSwarmEligibility(targetType, targetUuid).then((result) => {
      if (cancelled) return;
      setCheckedFor(`${targetType}:${targetUuid}`);
      if (result.ok) {
        setEligibility(result.data);
        setFailed(false);
      } else {
        setEligibility(null);
        setFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, targetType, targetUuid, refreshKey, eligibilityTick]);

  useEffect(() => {
    if (!enabled || !targetUuid) return;
    let cancelled = false;
    const key = `${targetType}:${targetUuid}`;
    void findActiveRun(targetType, targetUuid).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setActive({ key, run: result.run, fetchedAt: Date.now() });
        setRunsFailedFor(null);
      } else {
        // Keep the last known answer for this target; only an unknown list disables starting.
        setRunsFailedFor(key);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, targetType, targetUuid, refreshKey, runsTick, modal?.runUuid]);

  const bump = useCallback(() => setRunsTick((n) => n + 1), []);
  useRealtimeEntityTypeEvent("swarm_run", bump);
  // Heartbeats emit no SSE: while the target has an unfinished run, re-read it on a cadence.
  useLiveRefresh(!!active?.run, bump);

  const current = checkedFor === targetKey;
  const runsKnown = !!active && active.key === targetKey;
  const runsFailed = !runsKnown && runsFailedFor === targetKey;
  let disabledReason: string | undefined;
  if (current && failed) disabledReason = t("eligibility.unavailable");
  else if (!current || !eligibility) disabledReason = t("eligibility.checking");
  else if (!eligibility.eligible) disabledReason = t(`eligibility.${eligibility.reason ?? "forbidden"}`);
  else if (runsFailed) disabledReason = t("entry.runsUnavailable");
  else if (!runsKnown) disabledReason = t("eligibility.checking");

  const openCreate = () => {
    if (!modal || !targetUuid || disabledReason) return;
    modal.openSwarmPlan({ targetType, targetUuid, title, eligibility });
  };

  const activeRun = runsKnown ? active.run : null;
  const repair = {
    checkingEligibility: !current || (!runsKnown && !runsFailed),
    eligibilityFailed: (current && failed) || runsFailed,
    retryEligibility,
    needsAssignment: current && eligibility?.reason === "no_agent_owner",
  };
  if (activeRun && active) {
    const health = deriveSwarmHealth(activeRun, presence?.connections ?? null, active.fetchedAt).state;
    const counts = activeRun.workerCounts ?? {};
    const total = Object.values(counts).reduce((n, c) => n + c, 0);
    const done = counts.succeeded ?? 0;
    return {
      available: enabled,
      ...repair,
      label: total > 0
        ? t("entry.activeProgress", { health: t(`health.${health}`), done, total })
        : t("entry.active", { health: t(`health.${health}`) }),
      onSelect: () => modal?.openSwarmRun(activeRun.uuid),
      activeRun: { uuid: activeRun.uuid, health },
      startAnother: { label: t("entry.startAnother"), disabledReason, onSelect: openCreate },
    };
  }

  return {
    available: enabled,
    ...repair,
    label: t("useSwarm"),
    disabledReason,
    onSelect: openCreate,
    activeRun: null,
    startAnother: null,
  };
}

export function UseSwarmButton({
  targetType,
  targetUuid,
  title,
  refreshKey,
  className,
  size = "default",
  onAssign,
}: {
  targetType: SwarmTargetType;
  targetUuid: string;
  title?: string | null;
  refreshKey?: unknown;
  className?: string;
  size?: "default" | "sm";
  onAssign?: () => void;
}) {
  const t = useTranslations("swarm");
  const action = useSwarmAction(targetType, targetUuid, title, refreshKey);
  const [showReason, setShowReason] = useState(false);
  if (!action.available) return null;

  if (action.activeRun) {
    const another = action.startAnother;
    return (
      <div className={cn("inline-flex items-stretch", className)} data-testid="use-swarm-active">
        <Button
          type="button"
          variant="outline"
          size={size}
          className="rounded-r-none border-border"
          onClick={action.onSelect}
          data-testid="use-swarm-button"
          data-health={action.activeRun.health}
        >
          <SwarmEntryContent activeRun={action.activeRun} label={action.label} />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size={size} className="rounded-l-none border-l-0 border-border px-2" aria-label={t("entry.more")} data-testid="use-swarm-more">
              <ChevronDown className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {another && (
              <DropdownMenuItem
                disabled={!!another.disabledReason}
                onSelect={another.onSelect}
                data-testid="use-swarm-start-another"
              >
                <SwarmEntryContent label={another.label} />
              </DropdownMenuItem>
            )}
            {another?.disabledReason && <p className="px-2 text-xs text-muted-foreground">{another.disabledReason}</p>}
            {action.eligibilityFailed && <DropdownMenuItem onSelect={(event) => { event.preventDefault(); action.retryEligibility(); }}>{t("ux.retry")}</DropdownMenuItem>}
            {action.needsAssignment && onAssign && <DropdownMenuItem onSelect={onAssign}>{t("ux.assign")}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  const button = (
    <Button
      type="button"
      variant="outline"
      size={size}
      className={cn(className, action.disabledReason && "cursor-not-allowed opacity-60")}
      aria-disabled={!!action.disabledReason}
      data-testid="use-swarm-button"
      onClick={action.onSelect}
    >
      <SwarmEntryContent label={action.label} />
      {action.disabledReason && <span className="sr-only">{t("entry.disabledSuffix", { reason: action.disabledReason })}</span>}
    </Button>
  );
  return (
    <Popover open={!!action.disabledReason && showReason} onOpenChange={(open) => setShowReason(open && !!action.disabledReason)}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent className="w-fit max-w-64 space-y-2 text-sm">
        <p>{action.disabledReason}</p>
        {action.eligibilityFailed && <Button size="sm" variant="outline" onClick={action.retryEligibility}>{t("ux.retry")}</Button>}
        {action.needsAssignment && onAssign && <Button size="sm" variant="link" onClick={onAssign}>{t("ux.assign")}</Button>}
      </PopoverContent>
    </Popover>
  );
}
