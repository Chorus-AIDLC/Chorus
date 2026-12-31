"use client";

// src/components/swarm/plan-summary.tsx
// The one plan summary (redesign-swarm-ui §4.1): goal, mode, workers, budget and limits.
// Shared by the run view (Progress pane), the plan-confirm dialog and the pending-actions
// confirm dialog, so a user always confirms the full plan, not only its goal.

import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useSwarmFormat } from "./swarm-format";
import { SWARM_CALLOUT, SWARM_PILL } from "./swarm-status";
import { ExecutorCell, executorInfoOf, type ExecutorInfo } from "./executor-chip";

export type UsdEnforcement = "enforced" | "estimate";

/** Claude enforces a USD cap natively (overshoot ≤ one model call); nothing else does. */
export function usdEnforcementFor(clientType: string | null | undefined): UsdEnforcement {
  return clientType === "claude_code" ? "enforced" : "estimate";
}

export interface PlanBudget {
  workers: number;
  maxAttempts: number;
  workerBudgetTokens: number | null;
  workerBudgetUsd: number | null;
  /** The run-level token stop (no new attempts past it). */
  budgetTokens: number | null;
}

/** Worst case if every attempt uses its full cap; null fields are unbounded. */
export function planEstimate(plan: PlanBudget): { tokens: number | null; usd: number | null } {
  const slots = Math.max(1, plan.workers) * Math.max(1, plan.maxAttempts);
  const perWorkerTokens = plan.workerBudgetTokens ? plan.workerBudgetTokens * slots : null;
  const tokens = perWorkerTokens !== null && plan.budgetTokens !== null
    ? Math.min(perWorkerTokens, plan.budgetTokens)
    : perWorkerTokens ?? plan.budgetTokens;
  return { tokens, usd: plan.workerBudgetUsd ? plan.workerBudgetUsd * slots : null };
}

/** "Up to $X · Y tokens" plus the enforced / estimate chip for a USD figure. */
export function BudgetLine({ plan, clientType, className }: { plan: PlanBudget; clientType: string | null | undefined; className?: string }) {
  const t = useTranslations("swarm");
  const f = useSwarmFormat();
  const { tokens, usd } = planEstimate(plan);
  const enforcement = usdEnforcementFor(clientType);
  let text: string;
  if (usd !== null && tokens !== null) text = t("planSummary.estimateBoth", { usd: f.usd(usd), tokens: f.compact(tokens) });
  else if (usd !== null) text = t("planSummary.estimateUsd", { usd: f.usd(usd) });
  else if (tokens !== null) text = t("planSummary.estimateTokens", { tokens: f.compact(tokens) });
  else text = t("planSummary.estimateUnbounded");
  return (
    <p className={cn("flex min-w-0 flex-wrap items-center gap-2 text-xs text-foreground", className)} data-testid="swarm-estimate">
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
      {usd !== null && (
        <Badge
          className={enforcement === "enforced" ? SWARM_PILL.GREEN : SWARM_PILL.GREY}
          data-testid="swarm-usd-label"
          data-enforcement={enforcement}
          title={t(enforcement === "enforced" ? "planSummary.usdEnforcedHint" : "planSummary.usdEstimateHint")}
        >
          {t(enforcement === "enforced" ? "planSummary.usdEnforced" : "planSummary.usdEstimate")}
        </Badge>
      )}
    </p>
  );
}

export interface PlanSummaryData {
  goal: string;
  mode: string;
  baseSha: string | null;
  workers: Array<{ key: string; index: number; goal: string; expectedOutput: string; writeScope: string[]; executor?: ExecutorInfo | null }>;
  workerTimeoutSec: number;
  maxAttemptsPerWorker: number;
  dispatchWaitSec: number;
  budgetTokens: number | null;
  workerBudgetTokens: number | null;
  workerBudgetUsd: number | null;
}

/** A run DTO (or anything shaped like one) → the summary's data. */
export function planSummaryFromRun(run: {
  goal: string; mode: string; baseSha: string | null; workerTimeoutSec: number; maxAttemptsPerWorker: number; dispatchWaitSec: number;
  budgetTokens: number | null; workerBudgetTokens: number | null; workerBudgetUsd: number | null;
  workers: Array<{
    uuid: string; index: number; goal: string; expectedOutput: string; writeScope: string[];
    executorAgentUuid?: string | null; executorName?: string | null; executorTeamRoles?: string[] | null; kind?: string | null; executorSource?: string | null;
    currentAttempt?: number;
    attempts?: Array<{ attempt: number; readonlyEnforcement: string | null; budgetEnforcement: string | null }>;
  }>;
}): PlanSummaryData {
  return {
    goal: run.goal,
    mode: run.mode,
    baseSha: run.baseSha,
    workers: run.workers.map((w) => ({
      key: w.uuid, index: w.index, goal: w.goal, expectedOutput: w.expectedOutput, writeScope: w.writeScope, executor: executorInfoOf(w),
    })),
    workerTimeoutSec: run.workerTimeoutSec,
    maxAttemptsPerWorker: run.maxAttemptsPerWorker,
    dispatchWaitSec: run.dispatchWaitSec,
    budgetTokens: run.budgetTokens,
    workerBudgetTokens: run.workerBudgetTokens,
    workerBudgetUsd: run.workerBudgetUsd,
  };
}

export function PlanSummary({
  plan,
  clientType,
  showGoal = true,
  planVersion,
  executorsChanged = false,
}: {
  plan: PlanSummaryData;
  clientType: string | null | undefined;
  showGoal?: boolean;
  planVersion?: number;
  /** The latest version changed a worker's executor: the plan must be confirmed again. */
  executorsChanged?: boolean;
}) {
  const t = useTranslations("swarm");
  const f = useSwarmFormat();
  const writable = plan.mode === "writable";
  return (
    <div className="flex min-w-0 flex-col gap-3 text-xs [overflow-wrap:anywhere]" data-testid="swarm-plan-summary">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge variant="secondary">{t(`mode.${writable ? "writable" : "readonly"}`)}</Badge>
        <span className="text-muted-foreground">{t("planSummary.workerCount", { count: plan.workers.length })}</span>
        {planVersion !== undefined && planVersion > 0 && (
          <span className="text-muted-foreground">{t("plan.version", { version: planVersion })}</span>
        )}
      </div>
      {!writable && <p className="text-muted-foreground">{t("execution.plan")}</p>}
      {executorsChanged && (
        <p className={cn(SWARM_CALLOUT.AMBER, "px-3 py-2")} role="status" data-testid="swarm-executor-reconfirm">
          {t("executor.reconfirm")}
        </p>
      )}
      {showGoal && <p className="min-w-0 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]" data-testid="swarm-plan-summary-goal">{plan.goal}</p>}
      <ol className="flex min-w-0 flex-col gap-2">
        {plan.workers.map((worker) => (
          <li key={worker.key} className="min-w-0 rounded-md border border-border bg-card p-3" data-testid="swarm-plan-summary-worker">
            <p className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
              <span className="mr-1.5 text-muted-foreground">{t("workerLabel", { index: worker.index })}</span>
              {worker.goal}
            </p>
            <p className="mt-1 min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{t("planSummary.expects", { output: worker.expectedOutput })}</p>
            {worker.executor && <ExecutorCell executor={worker.executor} mode={plan.mode} className="mt-2" />}
            {writable && worker.writeScope.length > 0 && (
              <p className="mt-1 min-w-0 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{t("planSummary.scope", { scope: worker.writeScope.join(", ") })}</p>
            )}
          </li>
        ))}
      </ol>
      <div className="flex min-w-0 flex-col gap-1 rounded-md border border-border p-3">
        <BudgetLine
          clientType={clientType}
          plan={{
            workers: plan.workers.length,
            maxAttempts: plan.maxAttemptsPerWorker,
            workerBudgetTokens: plan.workerBudgetTokens,
            workerBudgetUsd: plan.workerBudgetUsd,
            budgetTokens: plan.budgetTokens,
          }}
        />
        <p className="text-muted-foreground" data-testid="swarm-plan-summary-limits">
          {t("planSummary.limits", {
            timeout: f.seconds(plan.workerTimeoutSec),
            attempts: plan.maxAttemptsPerWorker,
            wait: f.seconds(plan.dispatchWaitSec),
          })}
        </p>
        {writable && (
          <p className="text-muted-foreground">
            {t("planSummary.baseSha")} <span className="font-mono text-foreground [overflow-wrap:anywhere]">{plan.baseSha ?? t("none")}</span>
          </p>
        )}
      </div>
    </div>
  );
}
