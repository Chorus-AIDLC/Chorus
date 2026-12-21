"use client";

// src/components/swarm/swarm-runs-section.tsx
// Idea-drawer swarm summary (spec swarm-run-ui "Swarm summary in the Idea drawer").
// Lists every run rooted at the Idea — on the Idea itself, its Proposals and their
// Tasks — with target, mode, state, worker counts and known usage + unreported turns.
// Renders nothing while there are no runs. Refreshes on `swarm_run` change events.

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Network } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useRealtimeEntityTypeEvent } from "@/contexts/realtime-context";
import type { SwarmRunListItemDTO } from "@/services/swarm-run.types";
import { fetchIdeaSwarmRuns } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";
import { RUN_STATUS_KEYS, WORKER_STATUS_KEYS, runStatusClass, workerStatusClass } from "./swarm-status";

const TARGET_TYPES = ["task", "proposal", "idea"];

export function SwarmRunsSection({ ideaUuid }: { ideaUuid: string }) {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const [runs, setRuns] = useState<SwarmRunListItemDTO[]>([]);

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
          return (
            <Button
              key={run.uuid}
              type="button"
              variant="outline"
              className="flex h-auto w-full flex-col items-stretch gap-1.5 whitespace-normal border-border bg-card px-3 py-2 text-left hover:bg-secondary"
              onClick={() => modal?.openSwarmRun(run.uuid)}
              disabled={!modal}
              data-testid="swarm-run-row"
            >
              <span className="flex flex-wrap items-center gap-1.5 text-xs">
                <Badge className={runStatusClass(run.status)}>
                  {RUN_STATUS_KEYS.includes(run.status) ? t(`runStatus.${run.status}`) : run.status}
                </Badge>
                <Badge variant="secondary">{t(`mode.${run.mode === "writable" ? "writable" : "readonly"}`)}</Badge>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {t(`targetType.${targetType}`)}: {run.targetTitle || run.targetUuid.slice(0, 8)}
                </span>
              </span>
              <span className="line-clamp-1 text-[11px] text-muted-foreground">{run.goal}</span>
              <span className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                {counts.map(([status, n]) => (
                  <Badge key={status} className={`text-[10px] ${workerStatusClass(status)}`}>
                    {n} {WORKER_STATUS_KEYS.includes(status) ? t(`workerStatus.${status}`) : status}
                  </Badge>
                ))}
                <span className="ml-auto tabular-nums" data-testid="swarm-run-usage">
                  {t("section.usage", { tokens: run.usage.knownTotalTokens.toLocaleString(), unreported: run.usage.unreportedTurns })}
                </span>
              </span>
            </Button>
          );
        })}
      </div>
    </section>
  );
}
