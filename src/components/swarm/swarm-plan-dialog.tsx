"use client";

// src/components/swarm/swarm-plan-dialog.tsx
// Plan-card dialog (add-swarm-run-single-agent §4, spec swarm-run-ui "Use swarm plan
// card"; simplify-swarm-goal-entry §6). Two entry modes:
//   create  — opens on the SIMPLE view: a goal and a budget tier. Submit sends one
//             POST /api/swarm-runs { request: { goal, budgetTier } } — a `requested` run
//             the main agent plans and launches. The ADVANCED collapsible holds the
//             full plan card: Start sends { plan } and starts the run immediately.
//             Each submit path keeps one idempotency key for the dialog's lifetime, so
//             a double click (or a retry) creates exactly one run.
//   confirm — an agent-proposed plan in pending_confirmation opens read-only with
//             Confirm (POST …/confirm { planVersion, idempotencyKey }).
// Enforced limits and estimated cost are two separately labelled groups. A USD cap is
// "enforced, may overshoot by one model call" only on Claude (native
// --max-budget-usd); on any other backend it is an estimate.

import { useEffect, useMemo, useRef, useState } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SwarmMode, SwarmPlanInput, SwarmRunDetailDTO } from "@/services/swarm-run.types";
import {
  cancelSwarmRun,
  confirmSwarmRun,
  fetchSwarmEligibility,
  fetchSwarmRun,
  newIdempotencyKey,
  requestSwarmRun,
  startSwarmRun,
  swarmErrorText,
  type SwarmEligibility,
  type SwarmResult,
} from "./swarm-client";
import { useSwarmModalOptional, type SwarmPlanTarget } from "./swarm-modal-context";
import { BUDGET_TIERS, DEFAULT_TIER, runStatusClass, type BudgetTierName } from "./swarm-status";

// Mirrors SWARM_LIMITS in swarm-run.types (a value import would pull zod + the API
// error class into the client bundle).
export const PLAN_LIMITS = { maxWorkers: 8, maxAttempts: 5, minTimeoutMin: 1, maxTimeoutMin: 240, minWaitMin: 1, maxWaitMin: 1440 };
const BASE_SHA_RE = /^[0-9a-f]{7,40}$/;

export type UsdEnforcement = "enforced" | "estimate";

/** Claude enforces a USD cap natively (overshoot ≤ one model call); nothing else does. */
export function usdEnforcementFor(clientType: string | null | undefined): UsdEnforcement {
  return clientType === "claude_code" ? "enforced" : "estimate";
}

interface ShardDraft {
  goal: string;
  expectedOutput: string;
  writeScope: string;
}

interface PlanDraft {
  goal: string;
  mode: SwarmMode;
  maxWorkers: string;
  timeoutMin: string;
  maxAttempts: string;
  waitMin: string;
  budgetTokens: string;
  workerBudgetTokens: string;
  workerBudgetUsd: string;
  baseSha: string;
  shards: ShardDraft[];
}

const emptyShard = (): ShardDraft => ({ goal: "", expectedOutput: "", writeScope: "" });

export function defaultDraft(): PlanDraft {
  return {
    goal: "",
    mode: "readonly",
    maxWorkers: "2",
    timeoutMin: "30",
    maxAttempts: "2",
    waitMin: "30",
    budgetTokens: "",
    workerBudgetTokens: "",
    workerBudgetUsd: "",
    baseSha: "",
    shards: [emptyShard(), emptyShard()],
  };
}

const optionalInt = (value: string): number | null => {
  const n = Number(value.trim());
  return value.trim() && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};
const optionalNumber = (value: string): number | null => {
  const n = Number(value.trim());
  return value.trim() && Number.isFinite(n) && n > 0 ? n : null;
};

/** Draft → the wire plan (server re-validates everything). */
export function draftToPlan(draft: PlanDraft): SwarmPlanInput {
  const writable = draft.mode === "writable";
  return {
    goal: draft.goal.trim(),
    mode: draft.mode,
    maxWorkers: Math.floor(Number(draft.maxWorkers) || 1),
    workerTimeoutSec: Math.round((Number(draft.timeoutMin) || 0) * 60),
    maxAttemptsPerWorker: Math.floor(Number(draft.maxAttempts) || 1),
    dispatchWaitSec: Math.round((Number(draft.waitMin) || 0) * 60),
    budgetTokens: optionalInt(draft.budgetTokens),
    workerBudgetTokens: optionalInt(draft.workerBudgetTokens),
    workerBudgetUsd: optionalNumber(draft.workerBudgetUsd),
    baseSha: writable ? draft.baseSha.trim() || null : null,
    workers: draft.shards.map((shard) => ({
      goal: shard.goal.trim(),
      expectedOutput: shard.expectedOutput.trim(),
      ...(writable
        ? { writeScope: shard.writeScope.split(/[\n,]/).map((s) => s.trim()).filter(Boolean) }
        : {}),
    })),
  };
}

/** Client-side gate for Start (the server still validates). Returns an i18n key or null. */
export function draftProblem(draft: PlanDraft): string | null {
  if (!draft.goal.trim()) return "plan.problem.goal";
  if (draft.shards.length === 0) return "plan.problem.shards";
  if (draft.shards.some((s) => !s.goal.trim() || !s.expectedOutput.trim())) return "plan.problem.shardFields";
  const maxWorkers = Number(draft.maxWorkers);
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > PLAN_LIMITS.maxWorkers) return "plan.problem.maxWorkers";
  if (draft.shards.length > maxWorkers) return "plan.problem.tooManyShards";
  if (draft.mode === "writable") {
    if (!BASE_SHA_RE.test(draft.baseSha.trim())) return "plan.problem.baseSha";
    if (draft.shards.some((s) => !s.writeScope.trim())) return "plan.problem.writeScope";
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
  return (result: Extract<SwarmResult<unknown>, { ok: false }>): string => swarmErrorText(t, result.code);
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
  const [advanced, setAdvanced] = useState(false);
  const [requestGoal, setRequestGoal] = useState("");
  const [tier, setTier] = useState<BudgetTierName>(DEFAULT_TIER);
  const [draft, setDraft] = useState<PlanDraft>(defaultDraft);
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(target.eligibility ?? null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // One key per submit path per dialog lifetime: a double click or a retry after a
  // network error replays the same request / start, so the server creates exactly one run.
  const [idempotencyKey] = useState(newIdempotencyKey);
  const [requestKey] = useState(newIdempotencyKey);
  const inFlight = useRef(false);

  useEffect(() => {
    if (target.eligibility) return;
    let cancelled = false;
    void fetchSwarmEligibility(target.targetType, target.targetUuid).then((r) => {
      if (!cancelled && r.ok) setEligibility(r.data);
    });
    return () => {
      cancelled = true;
    };
  }, [target]);

  const set = <K extends keyof PlanDraft>(key: K, value: PlanDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const setShard = (index: number, patch: Partial<ShardDraft>) =>
    setDraft((d) => ({ ...d, shards: d.shards.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));

  const problem = draftProblem(draft);

  const toggleAdvanced = (open: boolean) => {
    setAdvanced(open);
    setError(null);
    // Carry the simple goal into an empty plan card.
    if (open && !draft.goal.trim() && requestGoal.trim()) set("goal", requestGoal);
  };

  const submitRequest = async () => {
    if (inFlight.current || !requestGoal.trim()) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await requestSwarmRun({
      targetType: target.targetType,
      targetUuid: target.targetUuid,
      request: { goal: requestGoal.trim(), budgetTier: tier },
      idempotencyKey: requestKey,
    });
    if (result.ok) {
      toast.success(t("request.submitted"));
      onClose();
      onStarted(result.data.uuid);
      return;
    }
    inFlight.current = false;
    setSubmitting(false);
    setError(serverError(result));
  };

  const start = async () => {
    if (inFlight.current || problem) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await startSwarmRun({
      targetType: target.targetType,
      targetUuid: target.targetUuid,
      plan: draftToPlan(draft),
      idempotencyKey,
    });
    if (result.ok) {
      toast.success(t("plan.started"));
      onClose();
      onStarted(result.data.uuid);
      return;
    }
    inFlight.current = false;
    setSubmitting(false);
    setError(serverError(result));
  };

  const writable = draft.mode === "writable";
  // The only capable daemon runs in chorus mode: the server refuses writable (writable_requires_yolo).
  const writableUnavailable = eligibility?.writableAvailable === false;
  // The USD field lives in whichever group tells the truth about it.
  const usdMode = usdEnforcementFor(eligibility?.connection?.clientType);
  const usdField = (
    <NumberField id="swarm-worker-usd" label={t("plan.workerBudgetUsd")} value={draft.workerBudgetUsd} onChange={(v) => set("workerBudgetUsd", v)} min={0} step="0.01" />
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-0 p-0 sm:max-w-2xl" data-testid="swarm-plan-dialog">
        <DialogHeader className="border-b border-border px-6 pt-6 pb-4">
          <DialogTitle>{t("plan.title")}</DialogTitle>
          <DialogDescription>
            {t("plan.description", { target: t(`targetType.${target.targetType}`), title: target.title || target.targetUuid.slice(0, 8) })}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-5 px-6 py-4">
            {eligibility && !eligibility.capableDaemon && (
              <p className="rounded-md bg-[#FFF3E0] px-3 py-2 text-xs text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]">
                {t("plan.noCapableDaemon")}
              </p>
            )}
            {writableUnavailable && (
              <p className="rounded-md bg-[#FFF3E0] px-3 py-2 text-xs text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]" data-testid="swarm-writable-unavailable">
                {t("plan.writableUnavailable")}
              </p>
            )}
            {!advanced && (
              <div className="flex flex-col gap-4" data-testid="swarm-request-form">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="swarm-request-goal">{t("request.goal")}</Label>
                  <Textarea
                    id="swarm-request-goal"
                    value={requestGoal}
                    onChange={(e) => setRequestGoal(e.target.value)}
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
                    className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                    data-testid="swarm-request-tier"
                  >
                    {BUDGET_TIERS.map((option) => (
                      <Label
                        key={option.name}
                        htmlFor={`swarm-tier-${option.name}`}
                        className="flex cursor-pointer flex-col items-start gap-1 rounded-md border border-border bg-card p-3 font-normal transition-colors hover:bg-secondary has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5 dark:has-[[data-state=checked]]:bg-primary/10"
                        data-testid={`swarm-tier-${option.name}`}
                      >
                        <span className="flex items-center gap-2">
                          <RadioGroupItem id={`swarm-tier-${option.name}`} value={option.name} />
                          <span className="text-sm font-medium text-foreground">{t(`request.tiers.${option.name}`)}</span>
                        </span>
                        <span className="text-xs font-semibold tabular-nums text-foreground">
                          {option.usd === null ? t("request.noCap") : t("request.usd", { usd: option.usd })}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {option.tokens === null ? t("request.hardLimitsOnly") : t("request.tokens", { tokens: option.tokens.toLocaleString() })}
                        </span>
                      </Label>
                    ))}
                  </RadioGroup>
                </div>
                <p className="rounded-md bg-secondary px-3 py-2 text-xs text-muted-foreground" data-testid="swarm-request-hint">
                  {t("request.hint", { maxWorkers: PLAN_LIMITS.maxWorkers })}
                </p>
              </div>
            )}

            <Collapsible open={advanced} onOpenChange={toggleAdvanced}>
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="group -ml-2 h-8 w-fit gap-1 px-2 text-muted-foreground hover:text-foreground"
                  data-testid="swarm-advanced-toggle"
                >
                  <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
                  {t(advanced ? "request.advancedOpen" : "request.advanced")}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="flex flex-col gap-5 pt-3" data-testid="swarm-advanced">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="swarm-goal">{t("plan.goal")}</Label>
                  <Textarea id="swarm-goal" value={draft.goal} onChange={(e) => set("goal", e.target.value)} placeholder={t("plan.goalPlaceholder")} className="min-h-[64px]" />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label>{t("plan.mode")}</Label>
                    <Select value={draft.mode} onValueChange={(v) => set("mode", v as SwarmMode)}>
                      <SelectTrigger aria-label={t("plan.mode")} data-testid="swarm-mode">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="z-[120]">
                        <SelectItem value="readonly">{t("mode.readonly")}</SelectItem>
                        <SelectItem value="writable" disabled={writableUnavailable && !writable}>{t("mode.writable")}</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-[11px] text-muted-foreground">{t(`plan.modeHint.${draft.mode}`)}</p>
                  </div>
                  {writable && (
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="swarm-base-sha">{t("plan.baseSha")}</Label>
                      <Input id="swarm-base-sha" value={draft.baseSha} onChange={(e) => set("baseSha", e.target.value)} placeholder={t("plan.baseShaPlaceholder")} className="font-mono" />
                      <p className="text-[11px] text-muted-foreground">{t("plan.baseShaHint")}</p>
                    </div>
                  )}
                </div>

                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-foreground">{t("plan.shards")}</h3>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={draft.shards.length >= PLAN_LIMITS.maxWorkers}
                      onClick={() => setDraft((d) => ({ ...d, shards: [...d.shards, emptyShard()] }))}
                    >
                      <Plus className="mr-1 h-3.5 w-3.5" />
                      {t("plan.addShard")}
                    </Button>
                  </div>
                  {draft.shards.map((shard, index) => (
                    <div key={index} className="flex flex-col gap-2 rounded-md border border-border bg-card p-3" data-testid="swarm-shard">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-muted-foreground">{t("workerLabel", { index: index + 1 })}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-muted-foreground"
                          disabled={draft.shards.length <= 1}
                          aria-label={t("plan.removeShard", { index: index + 1 })}
                          onClick={() => setDraft((d) => ({ ...d, shards: d.shards.filter((_, i) => i !== index) }))}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      <Input value={shard.goal} onChange={(e) => setShard(index, { goal: e.target.value })} placeholder={t("plan.shardGoal")} aria-label={t("plan.shardGoal")} />
                      <Input value={shard.expectedOutput} onChange={(e) => setShard(index, { expectedOutput: e.target.value })} placeholder={t("plan.expectedOutput")} aria-label={t("plan.expectedOutput")} />
                      {writable && (
                        <Textarea
                          value={shard.writeScope}
                          onChange={(e) => setShard(index, { writeScope: e.target.value })}
                          placeholder={t("plan.writeScopePlaceholder")}
                          aria-label={t("plan.writeScope")}
                          className="min-h-[52px] font-mono text-xs"
                        />
                      )}
                    </div>
                  ))}
                </section>

                <section className="flex flex-col gap-3 rounded-md border border-border p-3" data-testid="swarm-enforced-limits">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{t("plan.enforcedLimits")}</h3>
                    <p className="text-[11px] text-muted-foreground">{t("plan.enforcedLimitsHint")}</p>
                  </div>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <NumberField id="swarm-max-workers" label={t("plan.maxWorkers")} value={draft.maxWorkers} onChange={(v) => set("maxWorkers", v)} min={1} max={PLAN_LIMITS.maxWorkers} />
                    <NumberField id="swarm-timeout" label={t("plan.timeoutMin")} value={draft.timeoutMin} onChange={(v) => set("timeoutMin", v)} min={PLAN_LIMITS.minTimeoutMin} max={PLAN_LIMITS.maxTimeoutMin} />
                    <NumberField id="swarm-attempts" label={t("plan.maxAttempts")} value={draft.maxAttempts} onChange={(v) => set("maxAttempts", v)} min={1} max={PLAN_LIMITS.maxAttempts} />
                    <NumberField id="swarm-wait" label={t("plan.dispatchWaitMin")} value={draft.waitMin} onChange={(v) => set("waitMin", v)} min={PLAN_LIMITS.minWaitMin} max={PLAN_LIMITS.maxWaitMin} />
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <NumberField id="swarm-worker-tokens" label={t("plan.workerBudgetTokens")} value={draft.workerBudgetTokens} onChange={(v) => set("workerBudgetTokens", v)} min={1} hint={t("plan.workerBudgetTokensHint")} />
                    {usdMode === "enforced" && usdField}
                  </div>
                </section>

                <BudgetSummary
                  clientType={eligibility?.connection?.clientType ?? null}
                  plan={{
                    workers: draft.shards.length,
                    maxAttempts: Number(draft.maxAttempts) || 1,
                    budgetTokens: optionalInt(draft.budgetTokens),
                    workerBudgetTokens: optionalInt(draft.workerBudgetTokens),
                    workerBudgetUsd: optionalNumber(draft.workerBudgetUsd),
                  }}
                  budgetTokensField={
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <NumberField id="swarm-run-tokens" label={t("plan.budgetTokens")} value={draft.budgetTokens} onChange={(v) => set("budgetTokens", v)} min={1} hint={t("plan.budgetTokensHint")} />
                      {usdMode === "estimate" && usdField}
                    </div>
                  }
                />

                {problem && <p className="text-xs text-muted-foreground" data-testid="swarm-plan-problem">{t(problem)}</p>}
              </CollapsibleContent>
            </Collapsible>
            {error && <p role="alert" className="text-xs text-destructive" data-testid="swarm-plan-error">{error}</p>}
          </div>
        </div>
        <DialogFooter className="gap-2 border-t border-border px-6 py-4">
          <Button variant="outline" onClick={onClose}>{t("plan.close")}</Button>
          {advanced ? (
            <Button onClick={() => void start()} disabled={submitting || !!problem} data-testid="swarm-plan-start">
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("plan.start")}
            </Button>
          ) : (
            <Button onClick={() => void submitRequest()} disabled={submitting || !requestGoal.trim()} data-testid="swarm-request-submit">
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("request.submit")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NumberField({ id, label, value, onChange, min, max, step, hint }: {
  id: string; label: string; value: string; onChange: (value: string) => void; min?: number; max?: number; step?: string; hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      <Input id={id} type="number" inputMode="decimal" value={value} min={min} max={max} step={step} onChange={(e) => onChange(e.target.value)} />
      {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * The USD label + the estimated-cost group. The USD cap sits under "Enforced limits"
 * on Claude and under "Estimated cost" everywhere else.
 */
export function BudgetSummary({
  clientType,
  plan,
  budgetTokensField,
}: {
  clientType: string | null;
  plan: { workers: number; maxAttempts: number; budgetTokens: number | null; workerBudgetTokens: number | null; workerBudgetUsd: number | null };
  budgetTokensField?: React.ReactNode;
}) {
  const t = useTranslations("swarm");
  const usd = usdEnforcementFor(clientType);
  const maxTokens = plan.workerBudgetTokens ? plan.workerBudgetTokens * plan.workers * plan.maxAttempts : null;
  const maxUsd = plan.workerBudgetUsd ? plan.workerBudgetUsd * plan.workers * plan.maxAttempts : null;
  return (
    <>
      {plan.workerBudgetUsd !== null && (
        <p
          className={usd === "enforced"
            ? "rounded-md bg-[#E8F5E9] px-3 py-2 text-xs text-[#2E7D32] dark:bg-[#14281a] dark:text-[#6FD19A]"
            : "rounded-md bg-secondary px-3 py-2 text-xs text-muted-foreground"}
          data-testid="swarm-usd-label"
          data-enforcement={usd}
        >
          {usd === "enforced" ? t("plan.usdEnforced") : t("plan.usdEstimate")}
        </p>
      )}
      <section className="flex flex-col gap-3 rounded-md border border-dashed border-border p-3" data-testid="swarm-estimated-cost">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t("plan.estimatedCost")}</h3>
          <p className="text-[11px] text-muted-foreground">{t("plan.estimatedCostHint")}</p>
        </div>
        {budgetTokensField}
        <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
          <li>{maxTokens !== null ? t("plan.estimateTokens", { tokens: maxTokens.toLocaleString() }) : t("plan.estimateTokensUnbounded")}</li>
          {maxUsd !== null && (
            <li>{t(usd === "enforced" ? "plan.estimateUsdCapped" : "plan.estimateUsd", { usd: maxUsd.toFixed(2) })}</li>
          )}
        </ul>
      </section>
    </>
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
  const [run, setRun] = useState<SwarmRunDetailDTO | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [eligibility, setEligibility] = useState<SwarmEligibility | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"confirm" | "cancel" | null>(null);
  const [idempotencyKey] = useState(newIdempotencyKey);
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void fetchSwarmRun(runUuid).then((r) => {
      if (cancelled) return;
      if (r.ok) {
        setRun(r.data);
        void fetchSwarmEligibility(r.data.targetType as SwarmPlanTarget["targetType"], r.data.targetUuid).then((e) => {
          if (!cancelled && e.ok) setEligibility(e.data);
        });
      } else setLoadError(serverError(r));
    });
    return () => {
      cancelled = true;
    };
    // serverError is a fresh closure per render; the load runs once per run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runUuid]);

  const pending = run?.status === "pending_confirmation";

  const act = async (kind: "confirm" | "cancel") => {
    if (!run || inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    setError(null);
    const result = kind === "confirm"
      ? await confirmSwarmRun(run.uuid, run.planVersion, idempotencyKey)
      : await cancelSwarmRun(run.uuid);
    if (result.ok) {
      toast.success(t(kind === "confirm" ? "plan.confirmed" : "plan.cancelled"));
      onClose();
      if (kind === "confirm") onStarted(run.uuid);
      return;
    }
    inFlight.current = false;
    setBusy(null);
    setError(serverError(result));
  };

  const plan = useMemo(() => run && ({
    workers: run.workers.length,
    maxAttempts: run.maxAttemptsPerWorker,
    budgetTokens: run.budgetTokens,
    workerBudgetTokens: run.workerBudgetTokens,
    workerBudgetUsd: run.workerBudgetUsd,
  }), [run]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-0 p-0 sm:max-w-2xl" data-testid="swarm-plan-dialog">
        <DialogHeader className="border-b border-border px-6 pt-6 pb-4">
          <DialogTitle>{t("plan.confirmTitle")}</DialogTitle>
          <DialogDescription>{t("plan.confirmDescription")}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-4 px-6 py-4">
            {loadError ? (
              <p role="alert" className="text-xs text-destructive">{loadError}</p>
            ) : !run || !plan ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("loading")}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge className={runStatusClass(run.status)}>{t(`runStatus.${run.status}`)}</Badge>
                  <Badge variant="secondary">{t(`mode.${run.mode}`)}</Badge>
                  <span className="text-muted-foreground">{t("plan.version", { version: run.planVersion })}</span>
                </div>
                <p className="whitespace-pre-wrap text-sm text-foreground">{run.goal}</p>
                {run.mode === "writable" && eligibility?.writableAvailable === false && (
                  <p className="rounded-md bg-[#FFF3E0] px-3 py-2 text-xs text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]" data-testid="swarm-writable-unavailable">
                    {t("plan.writableUnavailable")}
                  </p>
                )}
                {run.mode === "writable" && (
                  <p className="text-xs text-muted-foreground">{t("plan.baseSha")}: <span className="font-mono text-foreground">{run.baseSha ?? "—"}</span></p>
                )}
                <div className="flex flex-col gap-2">
                  {run.workers.map((worker) => (
                    <div key={worker.uuid} className="rounded-md border border-border bg-card p-3 text-xs">
                      <p className="font-medium text-foreground">{t("workerLabel", { index: worker.index })} · {worker.goal}</p>
                      <p className="mt-1 text-muted-foreground">{t("plan.expectedOutput")}: {worker.expectedOutput}</p>
                      {worker.writeScope.length > 0 && (
                        <p className="mt-1 font-mono text-muted-foreground">{worker.writeScope.join(", ")}</p>
                      )}
                    </div>
                  ))}
                </div>
                <section className="rounded-md border border-border p-3 text-xs" data-testid="swarm-enforced-limits">
                  <h3 className="text-sm font-semibold text-foreground">{t("plan.enforcedLimits")}</h3>
                  <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-muted-foreground sm:grid-cols-3">
                    <Fact label={t("plan.maxWorkers")} value={run.maxWorkers} />
                    <Fact label={t("plan.timeoutMin")} value={Math.round(run.workerTimeoutSec / 60)} />
                    <Fact label={t("plan.maxAttempts")} value={run.maxAttemptsPerWorker} />
                    <Fact label={t("plan.dispatchWaitMin")} value={Math.round(run.dispatchWaitSec / 60)} />
                    <Fact label={t("plan.workerBudgetTokens")} value={run.workerBudgetTokens?.toLocaleString() ?? "—"} />
                    {usdEnforcementFor(eligibility?.connection?.clientType) === "enforced" && (
                      <Fact label={t("plan.workerBudgetUsd")} value={run.workerBudgetUsd ?? "—"} />
                    )}
                  </dl>
                </section>
                <BudgetSummary
                  clientType={eligibility?.connection?.clientType ?? null}
                  plan={plan}
                  budgetTokensField={
                    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                      <p>{t("plan.budgetTokens")}: {run.budgetTokens?.toLocaleString() ?? "—"}</p>
                      {usdEnforcementFor(eligibility?.connection?.clientType) === "estimate" && (
                        <p>{t("plan.workerBudgetUsd")}: {run.workerBudgetUsd ?? "—"}</p>
                      )}
                    </div>
                  }
                />
                {!pending && <p className="text-xs text-muted-foreground">{t("plan.notPending")}</p>}
              </>
            )}
            {error && <p role="alert" className="text-xs text-destructive" data-testid="swarm-plan-error">{error}</p>}
          </div>
        </div>
        <DialogFooter className="gap-2 border-t border-border px-6 py-4">
          <Button variant="outline" onClick={onClose}>{t("plan.close")}</Button>
          {pending && (
            <>
              <Button variant="outline" className="text-destructive" disabled={!!busy} onClick={() => void act("cancel")} data-testid="swarm-plan-cancel">
                {busy === "cancel" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {t("plan.cancelPlan")}
              </Button>
              <Button disabled={!!busy} onClick={() => void act("confirm")} data-testid="swarm-plan-confirm">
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

function Fact({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex flex-col">
      <dt className="text-[11px]">{label}</dt>
      <dd className="font-medium text-foreground tabular-nums">{value}</dd>
    </div>
  );
}
