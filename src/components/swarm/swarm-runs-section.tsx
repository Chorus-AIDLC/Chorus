"use client";

// src/components/swarm/swarm-runs-section.tsx
// Idea-drawer "Swarms" card (redesign-swarm-ui §4.2, spec swarm-run-ui "Swarm summary in
// the Idea drawer"). Lists the runs rooted at the Idea — on the Idea itself, its Proposals
// and their Tasks — newest first, at most three until "Show all". Each run is one compact
// row: health · goal · segmented worker bar · "done/total · elapsed · tokens" (the
// budget-counted figure). Health and attention come from the list row alone (the server's
// `attentionCount`): no per-run detail fetch, and a row from a server without the aggregate
// stays neutral. The bar shows the real status buckets; attention is a separate fact.
// Cancel sits in the row's overflow menu.
// Renders nothing while there are no runs; refreshes on `swarm_run` change events.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2, MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { useRealtimeEntityTypeEvent } from "@/contexts/realtime-context";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import type { SwarmRunListItemDTO } from "@/services/swarm-run.types";
import { cancelSwarmRun, fetchIdeaSwarmRuns, swarmErrorText } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";
import { useSwarmFormat } from "./swarm-format";
import { WORKER_STATUS_BUCKETS, deriveSwarmHealth, isTerminalRunStatus, workerStateCounts } from "./swarm-health";
import { budgetTierLabel, SWARM_TONE } from "./swarm-status";
import { SwarmMark } from "./swarm-mark";
import { SwarmRetry } from "./swarm-retry";
import { SwarmStatusBadge } from "./swarm-status-badge";
import { useLiveRefresh } from "./use-swarm-refresh";

export const DRAWER_ROW_LIMIT = 3;
/** Bar order (real status buckets): finished work first, then live, then waiting, then what did not finish. */
const BAR_ORDER = WORKER_STATUS_BUCKETS;

export function SwarmRunsSection({ ideaUuid }: { ideaUuid: string }) {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const presence = useAgentPresenceOptional();
  const [runs, setRuns] = useState<SwarmRunListItemDTO[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [cancelRun, setCancelRun] = useState<SwarmRunListItemDTO | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // Synchronous double-click guard: state updates land after the second click's handler.
  const cancelInFlight = useRef(false);

  const load = useCallback(async () => {
    const result = await fetchIdeaSwarmRuns(ideaUuid);
    setLoadError(result.ok ? null : result.code);
    setNow(Date.now());
    if (result.ok && Array.isArray(result.data)) setRuns(result.data);
  }, [ideaUuid]);

  useEffect(() => {
    void load();
  }, [load]);
  useRealtimeEntityTypeEvent("swarm_run", () => {
    void load();
  });
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // Heartbeats emit no SSE: re-read while any run is unfinished (cadence + focus / visibility).
  useLiveRefresh(runs.some((r) => !isTerminalRunStatus(r.status)), () => void load());

  const visible = showAll ? runs : runs.slice(0, DRAWER_ROW_LIMIT);

  const doCancel = async () => {
    if (!cancelRun || cancelInFlight.current) return;
    cancelInFlight.current = true;
    setCancelling(true);
    try {
      // Conditional on what the drawer showed: a requested / pending plan that another editor
      // launched or confirmed meanwhile is never stopped from here (stale_plan_version).
      const expect = cancelRun.status === "pending_confirmation"
        ? { status: cancelRun.status, planVersion: cancelRun.planVersion }
        : cancelRun.status === "requested" ? { status: cancelRun.status } : undefined;
      const result = await cancelSwarmRun(cancelRun.uuid, undefined, expect);
      const requested = cancelRun.status === "requested";
      setCancelRun(null);
      if (result.ok) {
        toast.success(t(requested ? "cancel.requestDone" : "cancel.runDone"));
        void load();
      } else if (result.code === "stale_plan_version") {
        toast.error(t("plan.cancelStale"));
        void load();
      } else {
        toast.error(swarmErrorText(t, result.code));
      }
    } finally {
      cancelInFlight.current = false;
      setCancelling(false);
    }
  };

  if (runs.length === 0 && !loadError) return null;
  const connections = presence?.connections ?? null;

  return (
    <section className="mt-5 min-w-0 space-y-2" data-testid="swarm-runs-section">
      <div className="flex items-center gap-1.5">
        <SwarmMark className="h-3.5 w-3.5" />
        <span className="text-[12px] font-semibold text-foreground/80">{t("section.title")}</span>
        <span className="text-[11px] text-muted-foreground">{runs.length}</span>
      </div>
      {loadError && <SwarmRetry message={swarmErrorText(t, loadError)} onRetry={() => void load()} />}
      <div className="flex min-w-0 flex-col divide-y divide-border overflow-hidden rounded-md border border-border bg-card">
        {visible.map((run) => {
          const health = deriveSwarmHealth(run, connections, now);
          const counts = workerStateCounts(run.workerCounts, run.attentionCount);
          const total = BAR_ORDER.reduce((n, s) => n + counts[s], 0);
          const requested = run.status === "requested";
          const cancellable = requested || run.status === "running" || run.status === "pending_confirmation";
          return (
            <div key={run.uuid} className="flex min-w-0 items-stretch">
              <Button
                type="button"
                variant="ghost"
                className="flex h-auto min-w-0 flex-1 shrink flex-col items-stretch gap-1.5 whitespace-normal rounded-none px-3 py-2 text-left font-normal hover:bg-secondary"
                onClick={() => modal?.openSwarmRun(run.uuid)}
                disabled={!modal}
                title={run.requestGoal ?? run.goal}
                data-testid="swarm-run-row"
                data-health={health.state}
              >
                <span className="flex min-w-0 items-center gap-2 text-xs">
                  <SwarmStatusBadge className="shrink-0" health={health.state} data-testid="swarm-run-health" label={t(`health.${health.state}`)} />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-foreground" data-testid="swarm-run-goal">{run.requestGoal ?? run.goal}</span>
                </span>
                {total > 0 && (
                  <span className="flex h-1.5 w-full overflow-hidden rounded-full bg-secondary" data-testid="swarm-run-bar" aria-hidden="true">
                    {BAR_ORDER.filter((s) => counts[s] > 0).map((s) => (
                      <span key={s} className={cn("h-full", SWARM_TONE[s].segment)} style={{ width: `${(counts[s] / total) * 100}%` }} data-segment={s} />
                    ))}
                  </span>
                )}
                <RunFacts run={run} done={counts.done} total={total} attention={health.state === "attention" ? counts.attention : 0} now={now} />
              </Button>
              {cancellable && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-auto shrink-0 rounded-none px-2 text-muted-foreground hover:bg-secondary"
                      aria-label={t("section.more")}
                      data-testid="swarm-run-menu"
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => setCancelRun(run)} data-testid="swarm-run-cancel">
                      {t(requested ? "cancel.request" : "cancel.run")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          );
        })}
      </div>
      {runs.length > DRAWER_ROW_LIMIT && (
        <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setShowAll((v) => !v)} data-testid="swarm-runs-show-all">
          {showAll ? t("section.showFewer") : t("section.showAll", { count: runs.length })}
        </Button>
      )}

      <AlertDialog open={!!cancelRun} onOpenChange={(o) => !o && setCancelRun(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(cancelRun?.status === "requested" ? "cancel.requestTitle" : "cancel.runTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t(cancelRun?.status === "requested" ? "cancel.requestDescription" : "cancel.runDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel.keep")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={cancelling} onClick={(e) => { e.preventDefault(); void doCancel(); }} data-testid="swarm-run-cancel-confirm">
              {cancelling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("cancel.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/** "done/total · elapsed · tokens" (the budget-counted figure); a request shows its tier first. */
function RunFacts({ run, done, total, attention, now }: { run: SwarmRunListItemDTO; done: number; total: number; attention: number; now: number }) {
  const t = useTranslations("swarm");
  const f = useSwarmFormat();
  const facts: string[] = [];
  if (run.status === "requested") facts.push(budgetTierLabel(t, run.budgetTier));
  if (total > 0) facts.push(t("section.done", { done, total }));
  if (attention > 0) facts.push(t("section.attention", { count: attention }));
  facts.push(f.duration(run.startedAt ?? run.createdAt, run.endedAt, now));
  const tokens = run.usage.budgetCountedTokens ?? run.usage.knownTotalTokens;
  if (tokens > 0) facts.push(t("section.tokens", { tokens: f.compact(tokens) }));
  return (
    <span className="min-w-0 truncate text-[11px] text-muted-foreground tabular-nums" data-testid="swarm-run-usage">
      {facts.join(t("sep"))}
    </span>
  );
}
