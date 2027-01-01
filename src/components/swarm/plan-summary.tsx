"use client";

// src/components/swarm/plan-summary.tsx
// The one plan summary (redesign-swarm-ui §4.1): goal, mode, workers, budget and limits.
// Shared by the run view (Progress pane), the plan-confirm dialog and the pending-actions
// confirm dialog, so a user always confirms the full plan, not only its goal.

import { useFormatter, useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useSwarmFormat } from "./swarm-format";
import { SWARM_CALLOUT } from "./swarm-status";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { ExecutorCell, executorPresence, executorInfoOf, resolveReconfirmation, type ExecutorInfo, type ReconfirmPrompt } from "./executor-chip";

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
          variant="secondary"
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

type ExecutorChange = { workerKey: string; workerIndex: number; currentIndex?: number | null; goal: string; from: string; to: string };
type Reconfirmation = { changes: readonly ExecutorChange[]; names: Record<string, string>; poolAdded: readonly string[]; escalationKeys: readonly string[] };

/** A locale-aware enumeration ("a, b, c" / "a、b、c"): no hardcoded list punctuation. */
export function useListFormat() {
  const format = useFormatter();
  return (items: readonly string[]) => format.list(items, { type: "conjunction", style: "narrow" });
}

/** Escalation reasons with a label under `plan.reconfirm.escalation.*`; other server values are skipped. */
const ESCALATION_KEYS = new Set(["mode", "limits", "budget"]);

function ReconfirmationNotice({ changes, prompt, displayAgent }: {
  changes: readonly ExecutorChange[]; prompt: Reconfirmation | null; displayAgent: (uuid: string) => string;
}) {
  const t = useTranslations("swarm");
  const list = useListFormat();
  const agents = prompt?.poolAdded.length ? list(prompt.poolAdded.map(displayAgent)) : null;
  return (
    <div className={cn(SWARM_CALLOUT.AMBER, "flex min-w-0 flex-col gap-1 px-3 py-2")} role="status" data-testid="swarm-executor-reconfirm">
      <p>{t("plan.reconfirm.title")}</p>
      {changes.length > 0 && <ol className="list-inside list-decimal" data-testid="swarm-reconfirm-changes">{changes.map((change) => {
        const index = change.currentIndex ?? change.workerIndex;
        const key = change.currentIndex === null ? "plan.reconfirm.removed" : "plan.reconfirm.change";
        const worker = t("workerLabel", { index });
        return <li key={change.workerKey} data-testid="swarm-reconfirm-change" data-worker-key={change.workerKey}>{t(key, {
          worker: change.currentIndex === null && change.goal ? `${worker} (${change.goal})` : worker,
          index, from: displayAgent(change.from), to: displayAgent(change.to),
        })}</li>;
      })}</ol>}
      {agents && <p data-testid="swarm-reconfirm-pool">{t("plan.reconfirm.poolAdded", { agents })}</p>}
      {prompt?.escalationKeys.filter((reason) => ESCALATION_KEYS.has(reason)).map((reason) => <p key={reason}>{t(`plan.reconfirm.escalation.${reason}`)}</p>)}
    </div>
  );
}

export interface PlanSummaryData {
  candidateAgentUuids?: string[];
  goal: string;
  mode: string;
  baseSha: string | null;
  workers: Array<{
    key: string; index: number; goal: string; expectedOutput: string; writeScope: string[]; executor?: ExecutorInfo | null;
    status?: string; executorOnline?: boolean | null;
    /** harden-swarm-dispatch-resilience D7: the worker's stable plan key (re-confirm resolution). */
    planKey?: string | null;
  }>;
  /** D8: read-only workers read different commits (run-level hint; null = none). */
  headDivergence?: Array<{ head: string; workerIndexes: number[] }> | null;
  workerTimeoutSec: number;
  maxAttemptsPerWorker: number;
  dispatchWaitSec: number;
  budgetTokens: number | null;
  workerBudgetTokens: number | null;
  workerBudgetUsd: number | null;
}

/** A run DTO (or anything shaped like one) → the summary's data. */
export function planSummaryFromRun(run: {
  candidateAgentUuids?: string[];
  goal: string; mode: string; baseSha: string | null; workerTimeoutSec: number; maxAttemptsPerWorker: number; dispatchWaitSec: number;
  budgetTokens: number | null; workerBudgetTokens: number | null; workerBudgetUsd: number | null;
  workers: Array<{
    uuid: string; index: number; goal: string; expectedOutput: string; writeScope: string[];
    status?: string; executorOnline?: boolean | null; executorAgentUuid?: string | null; executorName?: string | null; executorTeamRoles?: string[] | null; kind?: string | null; executorSource?: string | null;
    currentAttempt?: number;
    attempts?: Array<{ attempt: number; readonlyEnforcement: string | null; budgetEnforcement: string | null }>;
    waitReason?: string | null; planKey?: string | null; headMismatch?: { expected: string; actual: string } | null;
  }>;
  headDivergence?: Array<{ head: string; workerUuids: string[] }> | null;
}): PlanSummaryData {
  const indexOf = new Map(run.workers.map((w) => [w.uuid, w.index]));
  return {
    goal: run.goal,
    candidateAgentUuids: run.candidateAgentUuids,
    mode: run.mode,
    baseSha: run.baseSha,
    workers: run.workers.map((w) => ({
      key: w.uuid, status: w.status, executorOnline: w.executorOnline, index: w.index, goal: w.goal, expectedOutput: w.expectedOutput, writeScope: w.writeScope, executor: executorInfoOf(w),
      planKey: w.planKey ?? null,
    })),
    headDivergence: run.headDivergence?.map((group) => ({
      head: group.head,
      workerIndexes: group.workerUuids.map((uuid) => indexOf.get(uuid)).filter((i): i is number => i !== undefined),
    })) ?? null,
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
  executorChanges = [],
}: {
  plan: PlanSummaryData;
  clientType: string | null | undefined;
  showGoal?: boolean;
  planVersion?: number;
  /**
   * The plan must be confirmed again: `true` (legacy boolean, shows the generic prompt) or the
   * re-confirmation prompt (harden-swarm-dispatch-resilience I-4) listing each executor change
   * — resolved here to this summary's workers by plan key — and the pool additions. Rendered
   * once, by {@link ReconfirmationNotice}.
   */
  executorsChanged?: boolean | ReconfirmPrompt | null;
  executorChanges?: readonly ExecutorChange[];
}) {
  const t = useTranslations("swarm");
  const f = useSwarmFormat();
  const list = useListFormat();
  const presence = useAgentPresenceOptional();
  // Re-resolve by plan key against this summary's workers when they carry keys; a prompt
  // already resolved by the caller (needsReconfirmation) is kept as supplied otherwise.
  const keyed = plan.workers.some((w) => w.planKey);
  const prompt = executorsChanged && typeof executorsChanged === "object"
    ? !keyed ? executorsChanged : resolveReconfirmation(executorsChanged, plan.workers.map((w) => ({
      planKey: w.planKey ?? null, index: w.index, executorAgentUuid: w.executor?.executorAgentUuid ?? null, executorName: w.executor?.executorName ?? null,
    })))
    : null;
  const changes = prompt?.changes ?? executorChanges ?? [];
  const executorNames = new Map(plan.workers.flatMap(({ executor }) => executor?.executorName ? [[executor.executorAgentUuid, executor.executorName] as const] : []));
  const displayAgent = (uuid: string) => executorNames.get(uuid) ?? prompt?.names[uuid] ?? presence?.connections.find((connection) => connection.agentUuid === uuid)?.agentName ?? uuid;
  const pool = plan.candidateAgentUuids?.length ? list(plan.candidateAgentUuids.map(displayAgent)) : t("ux.poolDefault");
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
      {(executorsChanged || changes.length > 0) && (
        <ReconfirmationNotice changes={changes} prompt={prompt} displayAgent={displayAgent} />
      )}
      {plan.headDivergence && plan.headDivergence.length > 1 && (
        <p className={cn(SWARM_CALLOUT.NEUTRAL, "px-3 py-2")} data-testid="swarm-head-divergence">
          {t("headDrift.divergence", {
            heads: list(plan.headDivergence.map((group) => t("headDrift.divergenceItem", {
              head: group.head.slice(0, 12),
              workers: list(group.workerIndexes.map((index) => t("workerLabel", { index }))),
            }))),
          })}
        </p>
      )}
      <p>{t("ux.candidatePool", { pool })}</p>
      {!writable && <p className="text-muted-foreground">{t("execution.plan")}</p>}
      {showGoal && <p className="min-w-0 whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]" data-testid="swarm-plan-summary-goal">{plan.goal}</p>}
      <ol className="flex min-w-0 flex-col gap-2">
        {plan.workers.map((worker) => (
          <li key={worker.key} className="min-w-0 rounded-md border border-border bg-card p-3" data-testid="swarm-plan-summary-worker">
            <p className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
              <span className="mr-1.5 text-muted-foreground">{t("workerLabel", { index: worker.index })}</span>
              {worker.goal}
            </p>
            <p className="mt-1 min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{t("planSummary.expects", { output: worker.expectedOutput })}</p>
            {worker.executor ? <ExecutorCell executor={worker.executor} online={worker.status && ["failed", "cancelled", "succeeded"].includes(worker.status) ? null : executorPresence(worker.executor.executorAgentUuid, worker.executorOnline, presence)} mode={plan.mode} className="mt-2" /> : <p className="mt-2 min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{t("agents.group.main")}</p>}
            {writable && worker.writeScope.length > 0 && (
              <p className="mt-1 min-w-0 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{t("planSummary.scope", { scope: list(worker.writeScope) })}</p>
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
