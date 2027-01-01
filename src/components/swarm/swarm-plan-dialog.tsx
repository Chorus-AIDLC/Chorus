"use client";

import { SwarmRetry } from "./swarm-retry";
import { SwarmStatusBadge } from "./swarm-status-badge";

// src/components/swarm/swarm-plan-dialog.tsx
// Start dialog + plan-confirm dialog (redesign-swarm-ui §4.1, spec swarm-run-ui "Use swarm
// plan card").
//   create  — ONE step: "What should the swarm do?", a segmented budget tier, one hint line
//             and "Start swarm" (a goal request the main agent plans). "Plan it yourself"
//             expands an editor IN PLACE: the goal and tier stay; the editor adds the mode,
//             the workers, the base SHA (writable) and collapsed Limits. The worker count is
//             derived from the list and the budget comes from the tier, so there is one
//             estimate line instead of three budget fields. With the editor open,
//             "Start swarm" starts the self-written plan at once.
//             One idempotency key per dialog lifetime + a synchronous in-flight guard: a
//             double click (or a retry after an error) creates exactly one run.
//   confirm — an agent-proposed plan in pending_confirmation, shown through the shared
//             PlanSummary with Confirm / Cancel plan.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { ChevronRight, Loader2, Plus, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SwarmMark } from "./swarm-mark";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import type { SwarmMode, SwarmPlanInput, SwarmRunDetailDTO, SwarmRunEventDTO } from "@/services/swarm-run.types";
import {
  cancelSwarmPlan,
  confirmSwarmRun,
  fetchSwarmEligibility,
  fetchSwarmRun,
  newIdempotencyKey,
  replaySwarmEvents,
  swarmEventsCaughtUp,
  requestSwarmRun,
  poolLimit,
  startSwarmRun,
  swarmErrorText,
  type SwarmEligibility,
  type SwarmResult,
} from "./swarm-client";
import { useSwarmModalOptional, type SwarmPlanTarget } from "./swarm-modal-context";
import { BudgetLine, PlanSummary, planSummaryFromRun } from "./plan-summary";
import { deriveSwarmHealth } from "./swarm-health";
import { AgentPoolSelect, useAgentPool } from "./agent-pool-select";
import { needsReconfirmation } from "./executor-chip";
import { STREAM_RESET_EVENT, useDashboardEventsOptional } from "@/contexts/dashboard-event-context";
import { BUDGET_TIERS, DEFAULT_TIER, SWARM_CALLOUT, SWARM_CONFIRM_BUTTON, tierBudgets, type BudgetTierName } from "./swarm-status";

export { usdEnforcementFor } from "./plan-summary";

// Mirrors SWARM_LIMITS in swarm-run.types (a value import would pull zod + the API
// error class into the client bundle).
export const PLAN_LIMITS = { maxWorkers: 8, maxAttempts: 5, minTimeoutMin: 1, maxTimeoutMin: 240, minWaitMin: 1, maxWaitMin: 1440 };
const BASE_SHA_RE = /^[0-9a-f]{7,40}$/;

interface WorkerDraft {
  goal: string;
  expectedOutput: string;
  writeScope: string;
}

export interface PlanDraft {
  goal: string;
  mode: SwarmMode;
  timeoutMin: string;
  maxAttempts: string;
  waitMin: string;
  baseSha: string;
  workers: WorkerDraft[];
}

const emptyWorker = (): WorkerDraft => ({ goal: "", expectedOutput: "", writeScope: "" });

export function defaultDraft(): PlanDraft {
  return {
    goal: "",
    mode: "readonly",
    timeoutMin: "30",
    maxAttempts: "2",
    waitMin: "30",
    baseSha: "",
    workers: [emptyWorker(), emptyWorker()],
  };
}

/** Draft + tier → the wire plan (the server re-validates everything). maxWorkers is the list length. */
export function draftToPlan(draft: PlanDraft, tier: string = DEFAULT_TIER): SwarmPlanInput {
  const writable = draft.mode === "writable";
  const budgets = tierBudgets(tier, draft.workers.length, Math.floor(Number(draft.maxAttempts) || 1));
  return {
    goal: draft.goal.trim(),
    mode: draft.mode,
    maxWorkers: draft.workers.length,
    workerTimeoutSec: Math.round((Number(draft.timeoutMin) || 0) * 60),
    maxAttemptsPerWorker: budgets.maxAttemptsPerWorker,
    dispatchWaitSec: Math.round((Number(draft.waitMin) || 0) * 60),
    budgetTokens: budgets.budgetTokens,
    workerBudgetTokens: budgets.workerBudgetTokens,
    workerBudgetUsd: budgets.workerBudgetUsd,
    baseSha: writable ? draft.baseSha.trim() || null : null,
    workers: draft.workers.map((worker) => ({
      goal: worker.goal.trim(),
      expectedOutput: worker.expectedOutput.trim(),
      ...(writable
        ? { writeScope: worker.writeScope.split(/[\n,]/).map((s) => s.trim()).filter(Boolean) }
        : {}),
    })),
  };
}

/** Client-side gate for a self-written plan (the server still validates). Returns an i18n key or null. */
export function draftProblem(draft: PlanDraft): string | null {
  if (!draft.goal.trim()) return "plan.problem.goal";
  if (draft.workers.length === 0) return "plan.problem.workers";
  if (draft.workers.length > PLAN_LIMITS.maxWorkers) return "plan.problem.tooManyWorkers";
  if (draft.workers.some((w) => !w.goal.trim() || !w.expectedOutput.trim())) return "plan.problem.workerFields";
  const timeout = Number(draft.timeoutMin);
  if (!Number.isFinite(timeout) || timeout < PLAN_LIMITS.minTimeoutMin || timeout > PLAN_LIMITS.maxTimeoutMin) return "plan.problem.timeout";
  const attempts = Number(draft.maxAttempts);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > PLAN_LIMITS.maxAttempts) return "plan.problem.attempts";
  const wait = Number(draft.waitMin);
  if (!Number.isFinite(wait) || wait < PLAN_LIMITS.minWaitMin || wait > PLAN_LIMITS.maxWaitMin) return "plan.problem.wait";
  if (draft.mode === "writable") {
    if (!BASE_SHA_RE.test(draft.baseSha.trim())) return "plan.problem.baseSha";
    if (draft.workers.some((w) => !w.writeScope.trim())) return "plan.problem.writeScope";
  }
  return null;
}

/** Root dialog: renders whichever plan state the shell context holds. */
export function SwarmPlanDialog() {
  const modal = useSwarmModalOptional();
  if (!modal?.plan) return null;
  const plan = modal.plan;
  return plan.kind === "create" ? (
    <CreatePlanDialog key={`create:${plan.target.targetUuid}`} target={plan.target} onClose={modal.closeSwarmPlan} onStarted={(uuid) => modal.openSwarmRun(uuid)} />
  ) : (
    <ConfirmPlanDialog key={`confirm:${plan.runUuid}`} runUuid={plan.runUuid} onClose={modal.closeSwarmPlan} onStarted={(uuid) => modal.openSwarmRun(uuid)} />
  );
}

function useServerError() {
  const t = useTranslations("swarm");
  // Translated by code only: the server's message is English and never shown.
  return (result: Extract<SwarmResult<unknown>, { ok: false }>): string => {
    const max = poolLimit(result);
    return max === null ? swarmErrorText(t, result.code) : t("ux.poolCap", { max });
  };
}

function CreatePlanDialog({
  target,
  onClose,
  onStarted,
}: {
  target: SwarmPlanTarget;
  onClose: () => void;
  onStarted: (runUuid: string) => void;
}) {
  const t = useTranslations("swarm");
  const serverError = useServerError();
  const [ownPlan, setOwnPlan] = useState(false);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [tier, setTier] = useState<BudgetTierName>(DEFAULT_TIER);
  const [draft, setDraft] = useState<PlanDraft>(defaultDraft);
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(target.eligibility ?? null);
  const [eligibilityError, setEligibilityError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // One key for the dialog's lifetime: a double click or a retry after a network error
  // replays the same POST, so the server creates exactly one run.
  const [idempotencyKey] = useState(newIdempotencyKey);
  const inFlight = useRef(false);

  useEffect(() => {
    if (target.eligibility) return;
    let cancelled = false;
    void fetchSwarmEligibility(target.targetType, target.targetUuid).then((r) => {
      if (cancelled) return;
      setEligibilityError(!r.ok);
      if (r.ok) setEligibility(r.data);
    });
    return () => {
      cancelled = true;
    };
  }, [target, retry]);

  const set = <K extends keyof PlanDraft>(key: K, value: PlanDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const setWorker = (index: number, patch: Partial<WorkerDraft>) =>
    setDraft((d) => ({ ...d, workers: d.workers.map((w, i) => (i === index ? { ...w, ...patch } : w)) }));

  const goal = draft.goal;
  const problem = ownPlan ? draftProblem(draft) : goal.trim() ? null : "plan.problem.goal";
  const writable = draft.mode === "writable";
  // The only capable daemon runs in chorus mode: the server refuses writable (writable_requires_yolo).
  const writableUnavailable = eligibility?.writableAvailable === false;
  const clientType = eligibility?.connection?.clientType ?? null;
  const budgets = tierBudgets(tier, draft.workers.length, Math.floor(Number(draft.maxAttempts) || 1));
  // The owner's Agents multi-select (hidden for anyone else: their run uses the default pool).
  const pool = useAgentPool(target.targetType, target.targetUuid, ownPlan ? draft.mode : "readonly");
  const candidateAgentUuids = pool.selection.visible ? pool.selection.candidateAgentUuids : undefined;

  let blockingReason: string | null = null;
  if (eligibilityError) blockingReason = t("eligibility.unavailable");
  else if (!eligibility) blockingReason = t("eligibility.checking");
  else if (!eligibility.eligible) blockingReason = t(`eligibility.${eligibility.reason ?? "forbidden"}`);
  else if (pool.limit !== null) blockingReason = t("ux.poolCap", { max: pool.limit });
  else if (problem) blockingReason = t(problem);
  else if (pool.state === "loading") blockingReason = t("agents.loading");

  const submit = async () => {
    if (inFlight.current || blockingReason) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = ownPlan
      ? await startSwarmRun({
        targetType: target.targetType, targetUuid: target.targetUuid, idempotencyKey,
        plan: { ...draftToPlan(draft, tier), ...(candidateAgentUuids ? { candidateAgentUuids } : {}) },
      })
      : await requestSwarmRun({
        targetType: target.targetType, targetUuid: target.targetUuid, idempotencyKey,
        request: { goal: goal.trim(), budgetTier: tier, ...(candidateAgentUuids ? { candidateAgentUuids } : {}) },
      });
    if (result.ok) {
      toast.success(t(ownPlan ? "plan.started" : "request.submitted"));
      onClose();
      onStarted(result.data.uuid);
      return;
    }
    inFlight.current = false;
    setSubmitting(false);
    setError(serverError(result));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-0 p-0 sm:max-w-xl" data-testid="swarm-plan-dialog">
        <DialogHeader className="min-w-0 shrink-0 border-b border-border px-6 pt-6 pb-4 [overflow-wrap:anywhere]">
          <DialogTitle className="flex items-center gap-2"><SwarmMark size={20} />{t("plan.title")}</DialogTitle>
          <DialogDescription className="line-clamp-3" title={target.title ?? undefined}>
            {t("plan.description", { target: t(`targetType.${target.targetType}`), title: target.title || target.targetUuid.slice(0, 8) })}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden" data-testid="swarm-plan-body">
          <div className="flex min-w-0 flex-col gap-4 px-6 py-4 [overflow-wrap:anywhere]">
            {eligibilityError && <SwarmRetry message={t("eligibility.unavailable")} onRetry={() => setRetry((value) => value + 1)} />}
            {eligibility && !eligibility.capableDaemon && (
              <p className={cn(SWARM_CALLOUT.AMBER, "px-3 py-2 text-xs")} data-testid="swarm-no-daemon">{t("plan.noCapableDaemon")}</p>
            )}
            {writableUnavailable && (
              <p className={cn(SWARM_CALLOUT.NEUTRAL, "px-3 py-2 text-xs")} data-testid="swarm-writable-unavailable">
                {t("plan.writableUnavailable")}
              </p>
            )}

            <div className="flex flex-col gap-1.5" data-testid="swarm-request-form">
              <Label htmlFor="swarm-request-goal">{t("request.goal")}</Label>
              <Textarea
                id="swarm-request-goal"
                value={goal}
                onChange={(e) => set("goal", e.target.value)}
                placeholder={t("request.goalPlaceholder")}
                className="min-h-[96px]"
                required
                aria-required="true"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label id="swarm-request-tier-label">{t("request.tier")}</Label>
              <RadioGroup
                value={tier}
                onValueChange={(v) => setTier(v as BudgetTierName)}
                aria-labelledby="swarm-request-tier-label"
                className="grid grid-cols-2 gap-0 overflow-hidden rounded-md border border-border sm:grid-cols-4"
                data-testid="swarm-request-tier"
              >
                {BUDGET_TIERS.map((option, i) => (
                  <Label
                    key={option.name}
                    htmlFor={`swarm-tier-${option.name}`}
                    className={cn(
                      "flex cursor-pointer items-center justify-center gap-1.5 bg-card px-2 py-2 text-sm font-normal text-muted-foreground transition-colors hover:bg-secondary",
                      "has-[[data-state=checked]]:bg-primary/10 has-[[data-state=checked]]:font-medium has-[[data-state=checked]]:text-foreground dark:has-[[data-state=checked]]:bg-primary/20",
                      i > 0 && "border-l border-border",
                      i === 2 && "max-sm:border-l-0 max-sm:border-t",
                      i === 3 && "max-sm:border-t",
                    )}
                    data-testid={`swarm-tier-${option.name}`}
                  >
                    <RadioGroupItem id={`swarm-tier-${option.name}`} value={option.name} className="sr-only" />
                    <span className="whitespace-nowrap">{t(`request.tiers.${option.name}`)}</span>
                    {option.usd !== null && <span className="whitespace-nowrap tabular-nums">{t("request.usd", { usd: option.usd })}</span>}
                  </Label>
                ))}
              </RadioGroup>
            </div>

            <p className="text-xs text-muted-foreground" data-testid="swarm-request-hint">
              {t("request.hint", { maxWorkers: PLAN_LIMITS.maxWorkers })}
            </p>

            {pool.state === "error" ? <SwarmRetry message={pool.limit === null ? t("ux.poolError") : t("ux.poolCap", { max: pool.limit })} onRetry={pool.retry} /> : pool.state !== "hidden" && (
              <AgentPoolSelect
                list={pool.list}
                mode={ownPlan ? draft.mode : "readonly"}
                selected={pool.selected}
                onChange={pool.setSelected}
                loading={pool.state === "loading"}
              />
            )}

            {!ownPlan && pool.state !== "hidden" && <p className="text-xs text-muted-foreground">{t("ux.goalWritable")}</p>}
            <Collapsible open={ownPlan} onOpenChange={(open) => { setOwnPlan(open); setError(null); }}>
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="group -ml-2 h-8 w-fit gap-1 px-2 text-muted-foreground hover:text-foreground"
                  data-testid="swarm-advanced-toggle"
                >
                  <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
                  {t("request.planYourself")}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="flex flex-col gap-4 pt-2" data-testid="swarm-advanced">
                <div className="flex flex-col gap-1.5">
                  <Label id="swarm-mode-label">{t("plan.mode")}</Label>
                  <RadioGroup
                    value={draft.mode}
                    onValueChange={(v) => set("mode", v as SwarmMode)}
                    aria-labelledby="swarm-mode-label"
                    className="grid w-fit grid-cols-2 gap-0 overflow-hidden rounded-md border border-border"
                    data-testid="swarm-mode"
                  >
                    {(["readonly", "writable"] as const).map((mode, i) => {
                      const disabled = mode === "writable" && writableUnavailable && !writable;
                      return (
                        <Label
                          key={mode}
                          htmlFor={`swarm-mode-${mode}`}
                          className={cn(
                            "flex cursor-pointer items-center justify-center bg-card px-3 py-1.5 text-sm font-normal text-muted-foreground hover:bg-secondary",
                            "has-[[data-state=checked]]:bg-primary/10 has-[[data-state=checked]]:font-medium has-[[data-state=checked]]:text-foreground dark:has-[[data-state=checked]]:bg-primary/20",
                            i > 0 && "border-l border-border",
                            disabled && "cursor-not-allowed opacity-50",
                          )}
                          data-testid={`swarm-mode-${mode}`}
                        >
                          <RadioGroupItem id={`swarm-mode-${mode}`} value={mode} disabled={disabled} className="sr-only" />
                          {t(`mode.${mode}`)}
                        </Label>
                      );
                    })}
                  </RadioGroup>
                  <p className="text-[11px] text-muted-foreground">{t(`plan.modeHint.${draft.mode}`)}</p>
                </div>

                <section className="flex flex-col gap-2">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{t("plan.workers", { count: draft.workers.length })}</h3>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={draft.workers.length >= PLAN_LIMITS.maxWorkers}
                      onClick={() => setDraft((d) => ({ ...d, workers: [...d.workers, emptyWorker()] }))}
                      data-testid="swarm-add-worker"
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" />
                      {t("plan.addWorker")}
                    </Button>
                  </div>
                  {draft.workers.map((worker, index) => (
                    <div key={index} className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-card p-3" data-testid="swarm-shard">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-muted-foreground">{t("workerLabel", { index: index + 1 })}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-muted-foreground"
                          disabled={draft.workers.length <= 1}
                          aria-label={t("plan.removeWorker", { index: index + 1 })}
                          onClick={() => setDraft((d) => ({ ...d, workers: d.workers.filter((_, i) => i !== index) }))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      <Input value={worker.goal} onChange={(e) => setWorker(index, { goal: e.target.value })} placeholder={t("plan.workerGoal")} aria-label={t("plan.workerGoal")} />
                      <Input value={worker.expectedOutput} onChange={(e) => setWorker(index, { expectedOutput: e.target.value })} placeholder={t("plan.expectedOutput")} aria-label={t("plan.expectedOutput")} />
                      {writable && (
                        <Textarea
                          value={worker.writeScope}
                          onChange={(e) => setWorker(index, { writeScope: e.target.value })}
                          placeholder={t("plan.writeScopePlaceholder")}
                          aria-label={t("plan.writeScope")}
                          className="min-h-[52px] font-mono text-xs"
                        />
                      )}
                    </div>
                  ))}
                </section>

                {writable && (
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="swarm-base-sha">{t("plan.baseSha")}</Label>
                    <Input id="swarm-base-sha" value={draft.baseSha} onChange={(e) => set("baseSha", e.target.value)} placeholder={t("plan.baseShaPlaceholder")} className="font-mono" />
                    <p className="text-[11px] text-muted-foreground">{t("plan.baseShaHint")}</p>
                  </div>
                )}

                <Collapsible open={limitsOpen} onOpenChange={setLimitsOpen}>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" className="group -ml-2 h-auto min-h-8 w-fit max-w-full shrink flex-wrap justify-start gap-1 whitespace-normal px-2 py-1 text-left text-muted-foreground hover:text-foreground" data-testid="swarm-limits-toggle">
                      <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
                      {t("plan.limits")}
                      {!limitsOpen && (
                        <span className="text-[11px] font-normal">
                          {t("plan.limitsSummary", { timeout: draft.timeoutMin, attempts: draft.maxAttempts, wait: draft.waitMin })}
                        </span>
                      )}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="grid grid-cols-1 gap-3 pt-2 sm:grid-cols-3" data-testid="swarm-limits">
                    <NumberField id="swarm-timeout" label={t("plan.timeoutMin")} value={draft.timeoutMin} onChange={(v) => set("timeoutMin", v)} min={PLAN_LIMITS.minTimeoutMin} max={PLAN_LIMITS.maxTimeoutMin} />
                    <NumberField id="swarm-attempts" label={t("plan.maxAttempts")} value={draft.maxAttempts} onChange={(v) => set("maxAttempts", v)} min={1} max={PLAN_LIMITS.maxAttempts} />
                    <NumberField id="swarm-wait" label={t("plan.daemonWaitMin")} value={draft.waitMin} onChange={(v) => set("waitMin", v)} min={PLAN_LIMITS.minWaitMin} max={PLAN_LIMITS.maxWaitMin} />
                  </CollapsibleContent>
                </Collapsible>

                <BudgetLine
                  clientType={clientType}
                  plan={{
                    workers: draft.workers.length,
                    maxAttempts: budgets.maxAttemptsPerWorker,
                    workerBudgetTokens: budgets.workerBudgetTokens,
                    workerBudgetUsd: budgets.workerBudgetUsd,
                    budgetTokens: budgets.budgetTokens,
                  }}
                />
              </CollapsibleContent>
            </Collapsible>

            {error && <p role="alert" className="text-xs text-destructive" data-testid="swarm-plan-error">{error}</p>}
          </div>
        </div>
        <DialogFooter className="shrink-0 gap-2 border-t border-border px-6 py-4">
          <Button variant="outline" onClick={onClose}>{t("plan.close")}</Button>
          {blockingReason && <p className="mr-auto self-center text-xs text-muted-foreground" data-testid="swarm-plan-problem">{blockingReason}</p>}
          <Button className={SWARM_CONFIRM_BUTTON} onClick={() => void submit()} disabled={submitting || !!blockingReason} data-testid="swarm-start">
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {t("plan.start")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NumberField({ id, label, value, onChange, min, max }: {
  id: string; label: string; value: string; onChange: (value: string) => void; min?: number; max?: number;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} type="number" inputMode="numeric" value={value} min={min} max={max} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

function ConfirmPlanDialog({
  runUuid,
  onClose,
  onStarted,
}: {
  runUuid: string;
  onClose: () => void;
  onStarted: (runUuid: string) => void;
}) {
  const t = useTranslations("swarm");
  const serverError = useServerError();
  // harden-swarm-dispatch-resilience D7: ONE snapshot (run + its events at one plan version).
  // The summary, the re-confirm prompt and the confirm action all render from it, and confirm
  // sends its planVersion. A response for an older version never replaces a newer snapshot.
  const [snapshot, setSnapshot] = useState<{ run: SwarmRunDetailDTO; events: SwarmRunEventDTO[]; eventsOk: boolean } | null>(null);
  const run = snapshot?.run ?? null;
  const events = snapshot?.events ?? [];
  // unify-swarm-ux: a failed first load offers Retry, which bumps this tick.
  const [loadTick, setLoadTick] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"confirm" | "cancel" | null>(null);
  const [idempotencyKey] = useState(newIdempotencyKey);
  const inFlight = useRef(false);
  const versionRef = useRef(-1);
  const eligibilityLoaded = useRef(false);
  const dashboard = useDashboardEventsOptional();

  const load = useCallback(async () => {
    const [r, e] = await Promise.all([fetchSwarmRun(runUuid), replaySwarmEvents(runUuid, 0)]);
    if (!r.ok) {
      if (versionRef.current < 0) setLoadError(serverError(r));
      return;
    }
    // Keep the highest plan version (a later status change at the same version still applies).
    if (r.data.planVersion < versionRef.current) return;
    versionRef.current = r.data.planVersion;
    setSnapshot((current) => ({
      run: r.data,
      // The plan history says which edits since the latest confirmation escalated.
      events: e.ok ? e.data : current?.events ?? [],
      eventsOk: e.ok,
    }));
    if (!eligibilityLoaded.current) {
      eligibilityLoaded.current = true;
      void fetchSwarmEligibility(r.data.targetType as SwarmPlanTarget["targetType"], r.data.targetUuid).then((el) => {
        if (el.ok) setEligibility(el.data);
      });
    }
    // serverError is a fresh closure per render; the loader is keyed on the run only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runUuid]);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void load().then(() => {
      if (cancelled) return;
    });
    return () => {
      cancelled = true;
    };
  }, [load, loadTick]);

  // Another editor (the agent via MCP, another tab) saved a newer version: refresh BOTH the run
  // and its events, so the dialog shows and confirms that version.
  useEffect(() => {
    if (!dashboard) return;
    return dashboard.subscribe((event) => {
      if (event.type === STREAM_RESET_EVENT || (event.type === "swarm_run_changed" && event.runUuid === runUuid)) void load();
    });
  }, [dashboard, load, runUuid]);

  const pending = run?.status === "pending_confirmation";
  const reconfirm = run && pending ? needsReconfirmation(run, events) : null;
  // Confirm only from a complete history: until the events reach the run's lastEventSeq the
  // re-confirm prompt may be missing a change, so confirm stays disabled and Retry reloads.
  const eventsReady = !!run && swarmEventsCaughtUp(run, events, snapshot?.eventsOk ?? false);

  const act = async (kind: "confirm" | "cancel") => {
    if (!run || inFlight.current || (kind === "confirm" && !eventsReady)) return;
    inFlight.current = true;
    setBusy(kind);
    setError(null);
    const result = kind === "confirm"
      ? await confirmSwarmRun(run.uuid, run.planVersion, idempotencyKey)
      : await cancelSwarmPlan(run.uuid, run.planVersion);
    if (result.ok) {
      toast.success(t(kind === "confirm" ? "plan.confirmed" : "plan.cancelled"));
      onClose();
      if (kind === "confirm") onStarted(run.uuid);
      return;
    }
    inFlight.current = false;
    setBusy(null);
    if (result.code === "stale_plan_version") {
      // The plan changed under the user: show the new version and ask for a fresh review.
      await load();
      // A cancel refused by its precondition: the plan was confirmed or edited meanwhile.
      setError(t(kind === "cancel" ? "plan.cancelStale" : "plan.reconfirm.stale"));
      return;
    }
    setError(serverError(result));
  };

  const health = run ? deriveSwarmHealth(run).state : null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-0 p-0 sm:max-w-xl" data-testid="swarm-plan-dialog">
        <DialogHeader className="min-w-0 shrink-0 border-b border-border px-6 pt-6 pb-4 [overflow-wrap:anywhere]">
          <DialogTitle className="flex items-center gap-2"><SwarmMark size={20} />{t("plan.confirmTitle")}</DialogTitle>
          <DialogDescription>{t("plan.confirmDescription")}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden" data-testid="swarm-plan-body">
          <div className="flex min-w-0 flex-col gap-4 px-6 py-4 [overflow-wrap:anywhere]">
            {loadError ? (
              <SwarmRetry message={loadError} onRetry={() => setLoadTick((value) => value + 1)} />
            ) : !run ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("loading")}
              </div>
            ) : (
              <>
                {health && <SwarmStatusBadge className="w-fit" health={health} data-testid="swarm-confirm-health" label={t(`health.${health}`)} />}
                {run.mode === "writable" && eligibility?.writableAvailable === false && (
                  <p className={cn(SWARM_CALLOUT.AMBER, "px-3 py-2 text-xs")} data-testid="swarm-writable-unavailable">
                    {t("plan.writableUnavailable")}
                  </p>
                )}
                <PlanSummary
                  plan={planSummaryFromRun(run)}
                  clientType={eligibility?.connection?.clientType ?? null}
                  planVersion={run.planVersion}
                  executorsChanged={reconfirm}
                />
                {pending && !eventsReady && (
                  <div data-testid="swarm-plan-events-retry"><SwarmRetry message={t("plan.eventsBehind")} onRetry={() => void load()} /></div>
                )}
                {!pending && <p className="text-xs text-muted-foreground">{t("plan.notPending")}</p>}
              </>
            )}
            {error && <p role="alert" className="text-xs text-destructive" data-testid="swarm-plan-error">{error}</p>}
          </div>
        </div>
        <DialogFooter className="shrink-0 gap-2 border-t border-border px-6 py-4">
          <Button variant="outline" onClick={onClose}>{t("plan.close")}</Button>
          {pending && (
            <>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="outline" className="text-destructive" disabled={!!busy} data-testid="swarm-plan-cancel">
                    {busy === "cancel" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {t("plan.cancelPlan")}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t("plan.cancelPlan")}</AlertDialogTitle>
                    <AlertDialogDescription>{t("ux.cancelPlan")}</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t("plan.close")}</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void act("cancel")}>{t("plan.cancelPlan")}</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Button className={SWARM_CONFIRM_BUTTON} disabled={!!busy || !eventsReady} onClick={() => void act("confirm")} data-testid="swarm-plan-confirm">
                {busy === "confirm" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t("plan.confirm")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
