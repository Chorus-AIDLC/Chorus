"use client";

// src/components/swarm/swarm-runs-section.tsx
// Idea-drawer swarm summary (spec swarm-run-ui "Swarm summary in the Idea drawer").
// Lists every run rooted at the Idea — on the Idea itself, its Proposals and their
// Tasks — with target, mode, state, worker counts and known usage + unreported turns.
// Renders nothing while there are no runs. Refreshes on `swarm_run` change events.
// A `requested` goal request (simplify-swarm-goal-entry) reads as waiting for the agent
// to plan, with its goal, budget tier and a cancel action.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Ban, Loader2, Network } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { useRealtimeEntityTypeEvent } from "@/contexts/realtime-context";
import type { SwarmRunListItemDTO } from "@/services/swarm-run.types";
import { cancelSwarmRun, fetchIdeaSwarmRuns, swarmErrorText } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";
import { RUN_STATUS_KEYS, WORKER_STATUS_KEYS, budgetTierLabel, runStatusClass, workerStatusClass } from "./swarm-status";

const TARGET_TYPES = ["task", "proposal", "idea"];

/** Prompt-cache tokens included in the known total (shown apart in the drawer). */
const cacheTokens = (usage: SwarmRunListItemDTO["usage"]): number =>
  (usage.knownCacheReadTokens ?? 0) + (usage.knownCacheCreationTokens ?? 0);

export function SwarmRunsSection({ ideaUuid }: { ideaUuid: string }) {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const [runs, setRuns] = useState<SwarmRunListItemDTO[]>([]);
  const [cancelUuid, setCancelUuid] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Synchronous double-click guard: state updates land after the second click's handler.
  const cancelInFlight = useRef(false);

  const load = useCallback(async () => {
    const result = await fetchIdeaSwarmRuns(ideaUuid);
    if (result.ok && Array.isArray(result.data)) setRuns(result.data);
  }, [ideaUuid]);

  useEffect(() => {
    void load();
  }, [load]);
  useRealtimeEntityTypeEvent("swarm_run", () => {
    void load();
  });

  const doCancel = async () => {
    if (!cancelUuid || cancelInFlight.current) return;
    cancelInFlight.current = true;
    setCancelling(true);
    try {
      const result = await cancelSwarmRun(cancelUuid);
      setCancelUuid(null);
      if (result.ok) {
        toast.success(t("cancel.requestDone"));
        void load();
      } else {
        toast.error(swarmErrorText(t, result.code));
      }
    } finally {
      cancelInFlight.current = false;
      setCancelling(false);
    }
  };

  if (runs.length === 0) return null;

  return (
    <section className="mt-5 space-y-2" data-testid="swarm-runs-section">
      <div className="flex items-center gap-1.5">
        <Network className="h-3.5 w-3.5 text-primary" />
        <span className="text-[12px] font-semibold text-foreground/80">{t("section.title")}</span>
        <span className="text-[11px] text-muted-foreground">{runs.length}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        {runs.map((run) => {
          const counts = Object.entries(run.workerCounts).filter(([, n]) => n > 0);
          const targetType = TARGET_TYPES.includes(run.targetType) ? run.targetType : "task";
          const requested = run.status === "requested";
          return (
            <div key={run.uuid} className="flex items-stretch gap-1">
              <Button
                type="button"
                variant="outline"
                className="flex h-auto min-w-0 flex-1 flex-col items-stretch gap-1.5 whitespace-normal border-border bg-card px-3 py-2 text-left hover:bg-secondary"
                onClick={() => modal?.openSwarmRun(run.uuid)}
                disabled={!modal}
                data-testid="swarm-run-row"
              >
                <span className="flex flex-wrap items-center gap-1.5 text-xs">
                  <Badge className={runStatusClass(run.status)}>
                    {RUN_STATUS_KEYS.includes(run.status) ? t(`runStatus.${run.status}`) : run.status}
                  </Badge>
                  {requested ? (
                    <Badge variant="secondary" data-testid="swarm-run-tier">{budgetTierLabel(t, run.budgetTier)}</Badge>
                  ) : (
                    <Badge variant="secondary">{t(`mode.${run.mode === "writable" ? "writable" : "readonly"}`)}</Badge>
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {t(`targetType.${targetType}`)}: {run.targetTitle || run.targetUuid.slice(0, 8)}
                  </span>
                </span>
                <span className="line-clamp-1 text-[11px] text-muted-foreground">{run.requestGoal ?? run.goal}</span>
                {!requested && (
                <span className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                  {counts.map(([status, n]) => (
                    <Badge key={status} className={`text-[10px] ${workerStatusClass(status)}`}>
                      {n} {WORKER_STATUS_KEYS.includes(status) ? t(`workerStatus.${status}`) : status}
                    </Badge>
                  ))}
                  <span className="ml-auto tabular-nums" data-testid="swarm-run-usage">
                    {t("section.usage", { tokens: run.usage.knownTotalTokens.toLocaleString(), unreported: run.usage.unreportedTurns })}
                    {cacheTokens(run.usage) > 0 && ` · ${t("section.usageCache", { tokens: cacheTokens(run.usage).toLocaleString() })}`}
                  </span>
                </span>
                )}
              </Button>
              {requested && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-auto shrink-0 border-border bg-card px-2 text-destructive hover:bg-secondary"
                  onClick={() => setCancelUuid(run.uuid)}
                  aria-label={t("cancel.request")}
                  title={t("cancel.request")}
                  data-testid="swarm-run-cancel-request"
                >
                  <Ban className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          );
        })}
      </div>

      <AlertDialog open={!!cancelUuid} onOpenChange={(o) => !o && setCancelUuid(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("cancel.requestTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("cancel.requestDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel.keep")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={cancelling} onClick={(e) => { e.preventDefault(); void doCancel(); }} data-testid="swarm-run-cancel-request-confirm">
              {cancelling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("cancel.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
