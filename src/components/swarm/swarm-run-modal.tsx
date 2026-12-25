"use client";

// src/components/swarm/swarm-run-modal.tsx
// Shell-level swarm run modal (add-swarm-run-single-agent §4, spec swarm-run-ui).
// Same Dialog (sm:h-[92vh] sm:w-[min(96vw,1100px)]) / mobile bottom-Sheet shell as the
// Agent Session modal, three tabs: Overview, Workers, Message board.
//
// Live updates: the dashboard SSE stream carries `swarm_run_changed {runUuid}`; on it —
// and on STREAM_RESET_EVENT after a reconnect — the modal re-reads the run and replays
// `GET …/events?afterSeq=<last seen seq>`. The event log is the source of truth, so a
// dropped SSE message never leaves a gap.
//
// Signals are kept apart (no combined status dot): daemon connection reachability (from
// the presence connection set), attempt liveness (ackAt / lastHeartbeatAt / deadlineAt)
// and server-accepted delivery.
//
// Redaction: project members see the overview, the event log and redacted delivery
// summaries; the raw transcript renders only when GET /api/daemon-sessions/[uuid]
// succeeds (owner/self rule) — a 403/404 shows the owner-only placeholder.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { VisuallyHidden } from "radix-ui";
import { Ban, Hourglass, Loader2, Lock, RefreshCw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { authFetch } from "@/lib/auth-client";
import { cn } from "@/lib/utils";
import { STREAM_RESET_EVENT, useDashboardEventsOptional } from "@/contexts/dashboard-event-context";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { TranscriptView } from "@/components/agent-presence/chat/transcript-view";
import type { SessionDetailView } from "@/services/daemon-session.service";
import type {
  SwarmAttemptDTO,
  SwarmDeliveryDTO,
  SwarmRunDetailDTO,
  SwarmRunEventDTO,
  SwarmWorkerDTO,
} from "@/services/swarm-run.types";
import { cancelSwarmRun, fetchSwarmRun, mergeEvents, replaySwarmEvents, swarmErrorText } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";
import {
  ATTEMPT_STATUS_KEYS,
  EVENT_TYPE_KEYS,
  HEARTBEAT_STALL_MS,
  RUN_STATUS_KEYS,
  SWARM_PILL,
  WORKER_STATUS_KEYS,
  attemptStatusClass,
  budgetTierLabel,
  eventToneClass,
  runStatusClass,
  workerStatusClass,
} from "./swarm-status";

const MOBILE_QUERY = "(max-width: 639px)";
const TERMINAL_RUN = new Set(["completed", "partially_failed", "failed", "cancelled"]);
const TERMINAL_WORKER = new Set(["succeeded", "failed", "cancelled"]);
const ACTIVE_ATTEMPT = new Set(["dispatched", "received", "running"]);

function subscribeMobile(onChange: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener?.("change", onChange);
  return () => query.removeEventListener?.("change", onChange);
}
const mobileSnapshot = () => typeof window !== "undefined" && !!window.matchMedia?.(MOBILE_QUERY).matches;

function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

type T = ReturnType<typeof useTranslations>;

/** Translate a server-side enum code under `swarm.codes.<group>`; unknown codes fall back to a translated "code" wrapper. */
function codeLabel(t: T, group: "reason" | "worktree" | "readonly" | "budget" | "isolation", code: string | null | undefined): string {
  if (!code) return "—";
  const key = `codes.${group}.${code}`;
  return t.has(key) ? t(key) : t("codes.unknown", { code });
}

function label(t: T, group: string, keys: readonly string[], value: string): string {
  return keys.includes(value) ? t(`${group}.${value}`) : value;
}

function ago(t: T, iso: string | null, now: number): string {
  if (!iso) return t("time.never");
  const sec = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (sec < 60) return t("time.secondsAgo", { count: sec });
  if (sec < 3600) return t("time.minutesAgo", { count: Math.floor(sec / 60) });
  return t("time.hoursAgo", { count: Math.floor(sec / 3600) });
}

function duration(t: T, fromIso: string | null, toIso: string | null, now: number): string {
  if (!fromIso) return "—";
  const sec = Math.max(0, Math.round(((toIso ? Date.parse(toIso) : now) - Date.parse(fromIso)) / 1000));
  if (sec < 60) return t("time.seconds", { count: sec });
  if (sec < 3600) return t("time.minutes", { count: Math.floor(sec / 60) });
  return t("time.hoursMinutes", { hours: Math.floor(sec / 3600), minutes: Math.floor((sec % 3600) / 60) });
}

const clock = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString() : "—");

/** Attempt liveness, independent of connection reachability and delivery. */
export function attemptLiveness(attempt: SwarmAttemptDTO, now: number): "awaiting_receipt" | "awaiting_ack" | "alive" | "stalled" | "ended" {
  if (!ACTIVE_ATTEMPT.has(attempt.status)) return "ended";
  if (attempt.status === "dispatched") return "awaiting_receipt";
  if (attempt.status === "received" || !attempt.ackAt) return "awaiting_ack";
  const beat = attempt.lastHeartbeatAt ?? attempt.ackAt;
  return now - Date.parse(beat) > HEARTBEAT_STALL_MS ? "stalled" : "alive";
}

const LIVENESS_CLASS: Record<ReturnType<typeof attemptLiveness>, string> = {
  awaiting_receipt: SWARM_PILL.GREY,
  awaiting_ack: SWARM_PILL.AMBER,
  alive: SWARM_PILL.GREEN,
  stalled: SWARM_PILL.RED,
  ended: SWARM_PILL.GREY,
};

/** A short, already-redacted line from an event payload (never transcript text). */
export function eventDetail(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  for (const key of ["text", "summary", "reason", "exitReason", "attemptReason", "message"]) {
    if (typeof p[key] === "string" && p[key]) return p[key] as string;
  }
  if (typeof p.from === "string" && typeof p.to === "string") return `${p.from} → ${p.to}`;
  return null;
}

// ===== Data hook =====

export function useSwarmRunData(runUuid: string | null) {
  const [run, setRun] = useState<SwarmRunDetailDTO | null>(null);
  const [events, setEvents] = useState<SwarmRunEventDTO[]>([]);
  const [error, setError] = useState<string | null>(null);
  const lastSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const runRef = useRef(runUuid);
  runRef.current = runUuid;
  const dashboard = useDashboardEventsOptional();

  const refresh = useCallback(async () => {
    const uuid = runRef.current;
    if (!uuid) return;
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const [runResult, eventResult] = await Promise.all([
        fetchSwarmRun(uuid),
        replaySwarmEvents(uuid, lastSeqRef.current),
      ]);
      if (runRef.current !== uuid) return;
      if (runResult.ok) {
        setRun(runResult.data);
        setError(null);
      } else {
        // The error CODE: the view translates it (never the server's English message).
        setError(runResult.code);
      }
      if (eventResult.ok && eventResult.data.length > 0) {
        lastSeqRef.current = Math.max(lastSeqRef.current, ...eventResult.data.map((e) => e.seq));
        setEvents((current) => mergeEvents(current, eventResult.data));
      }
    } finally {
      inFlightRef.current = false;
      if (queuedRef.current) {
        queuedRef.current = false;
        void refresh();
      }
    }
  }, []);

  useEffect(() => {
    setRun(null);
    setEvents([]);
    setError(null);
    lastSeqRef.current = 0;
    if (runUuid) void refresh();
  }, [runUuid, refresh]);

  useEffect(() => {
    if (!runUuid || !dashboard) return;
    return dashboard.subscribe((event) => {
      if (event.type === STREAM_RESET_EVENT) {
        void refresh();
        return;
      }
      if (event.type === "swarm_run_changed" && event.runUuid === runUuid) void refresh();
    });
  }, [runUuid, dashboard, refresh]);

  return { run, events, error, refresh };
}

// ===== Root =====

export function SwarmRunModal() {
  const modal = useSwarmModalOptional();
  const t = useTranslations("swarm");
  const isMobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const open = !!modal?.runUuid;
  const onOpenChange = (next: boolean) => {
    if (!next) modal?.closeSwarmRun();
  };
  if (!modal) return null;

  const body = modal.runUuid ? (
    <SwarmRunView key={modal.runUuid} runUuid={modal.runUuid} initialWorkerUuid={modal.workerUuid} />
  ) : null;

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="bottom" className="h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] gap-0 overflow-hidden rounded-t-2xl border-x border-t p-0 pb-[env(safe-area-inset-bottom)]">
          <VisuallyHidden.Root>
            <SheetTitle>{t("modal.title")}</SheetTitle>
            <SheetDescription>{t("modal.subtitle")}</SheetDescription>
          </VisuallyHidden.Root>
          <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden="true" />
          {body}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:h-[92vh] sm:max-h-[92vh] sm:w-[min(96vw,1100px)] sm:max-w-[min(96vw,1100px)] sm:rounded-lg sm:border"
        data-testid="swarm-run-modal"
      >
        <VisuallyHidden.Root>
          <DialogTitle>{t("modal.title")}</DialogTitle>
          <DialogDescription>{t("modal.subtitle")}</DialogDescription>
        </VisuallyHidden.Root>
        {body}
      </DialogContent>
    </Dialog>
  );
}

export function SwarmRunView({ runUuid, initialWorkerUuid }: { runUuid: string; initialWorkerUuid?: string | null }) {
  const t = useTranslations("swarm");
  const modal = useSwarmModalOptional();
  const { run, events, error, refresh } = useSwarmRunData(runUuid);
  const [tab, setTab] = useState(initialWorkerUuid ? "workers" : "overview");
  const [workerUuid, setWorkerUuid] = useState<string | null>(initialWorkerUuid ?? null);
  const [cancelTarget, setCancelTarget] = useState<{ workerUuid?: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // Synchronous double-click guard: state updates land after the second click's handler.
  const cancelInFlight = useRef(false);
  const now = useNow();

  const doCancel = async () => {
    if (!cancelTarget || cancelInFlight.current) return;
    cancelInFlight.current = true;
    setCancelling(true);
    try {
      const result = await cancelSwarmRun(runUuid, cancelTarget.workerUuid);
      setCancelTarget(null);
      if (result.ok) {
        toast.success(t(cancelTarget.workerUuid ? "cancel.workerDone" : "cancel.runDone"));
        void refresh();
      } else {
        toast.error(swarmErrorText(t, result.code));
      }
    } finally {
      cancelInFlight.current = false;
      setCancelling(false);
    }
  };

  if (!run) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
        {error ? <span role="alert" className="text-destructive">{swarmErrorText(t, error)}</span> : <><Loader2 className="h-4 w-4 animate-spin" />{t("loading")}</>}
      </div>
    );
  }

  const selectedWorker = run.workers.find((w) => w.uuid === workerUuid) ?? run.workers[0] ?? null;
  const terminal = TERMINAL_RUN.has(run.status);
  const requested = run.status === "requested";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-col gap-2 border-b border-border px-5 pt-5 pb-3 pr-12">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-foreground">{t("modal.title")}</h2>
          <Badge className={runStatusClass(run.status)} data-testid="swarm-run-status">{label(t, "runStatus", RUN_STATUS_KEYS, run.status)}</Badge>
          {run.status !== "requested" && (
            <Badge variant="secondary">{t(`mode.${run.mode === "writable" ? "writable" : "readonly"}`)}</Badge>
          )}
          <span className="text-xs text-muted-foreground">{t(`targetType.${run.targetType === "idea" || run.targetType === "proposal" ? run.targetType : "task"}`)}</span>
          <Button variant="ghost" size="sm" className="ml-auto h-7 px-2 text-muted-foreground" onClick={() => void refresh()} aria-label={t("modal.refresh")}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
        <p className="line-clamp-2 text-sm text-muted-foreground">{run.goal}</p>
      </header>
      <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="mx-5 mt-3 w-fit">
          <TabsTrigger value="overview" data-testid="swarm-tab-overview">{t("modal.tabs.overview")}</TabsTrigger>
          <TabsTrigger value="workers" data-testid="swarm-tab-workers">{t("modal.tabs.workers")}</TabsTrigger>
          <TabsTrigger value="board" data-testid="swarm-tab-board">{t("modal.tabs.board", { count: events.length })}</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <OverviewTab
              run={run}
              now={now}
              terminal={terminal}
              onCancelRun={() => setCancelTarget({})}
              onCancelWorker={(uuid) => setCancelTarget({ workerUuid: uuid })}
              onOpenWorker={(uuid) => {
                setWorkerUuid(uuid);
                setTab("workers");
              }}
              onReviewPlan={() => modal?.openSwarmConfirm(run.uuid)}
            />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="workers" className="min-h-0 flex-1">
          <div className="flex h-full min-h-0 flex-col md:flex-row">
            <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-border p-3 md:w-56 md:flex-col md:overflow-y-auto md:border-r md:border-b-0">
              {run.workers.map((worker) => (
                <Button
                  key={worker.uuid}
                  variant={selectedWorker?.uuid === worker.uuid ? "secondary" : "ghost"}
                  size="sm"
                  className="justify-start gap-2"
                  onClick={() => setWorkerUuid(worker.uuid)}
                  data-testid="swarm-worker-tab"
                >
                  {t("workerLabel", { index: worker.index })}
                  <Badge className={cn("ml-auto", workerStatusClass(worker.status))}>{label(t, "workerStatus", WORKER_STATUS_KEYS, worker.status)}</Badge>
                </Button>
              ))}
            </div>
            <ScrollArea className="min-h-0 flex-1">
              {selectedWorker && <WorkerDetail run={run} worker={selectedWorker} events={events} now={now} />}
            </ScrollArea>
          </div>
        </TabsContent>
        <TabsContent value="board" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <MessageBoard events={events} workers={run.workers} />
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <AlertDialog open={!!cancelTarget} onOpenChange={(o) => !o && setCancelTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(cancelTarget?.workerUuid ? "cancel.workerTitle" : requested ? "cancel.requestTitle" : "cancel.runTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t(cancelTarget?.workerUuid ? "cancel.workerDescription" : requested ? "cancel.requestDescription" : "cancel.runDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel.keep")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={cancelling} onClick={(e) => { e.preventDefault(); void doCancel(); }} data-testid="swarm-cancel-confirm">
              {cancelling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("cancel.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ===== Overview =====

function OverviewTab({ run, now, terminal, onCancelRun, onCancelWorker, onOpenWorker, onReviewPlan }: {
  run: SwarmRunDetailDTO;
  now: number;
  terminal: boolean;
  onCancelRun: () => void;
  onCancelWorker: (workerUuid: string) => void;
  onOpenWorker: (workerUuid: string) => void;
  onReviewPlan: () => void;
}) {
  const t = useTranslations("swarm");
  // The budget counts what the daemon probe counts (input + output + cache creation), never cache reads.
  const budgetUsed = run.usage.budgetCountedTokens ?? run.usage.knownTotalTokens;
  const budgetPct = run.budgetTokens ? Math.min(100, Math.round((budgetUsed / run.budgetTokens) * 100)) : null;
  const deliveryOf = (worker: SwarmWorkerDTO) => run.deliveries.find((d) => d.uuid === worker.acceptedDeliveryUuid) ?? null;
  const retained = run.workers.filter((w) => w.worktreeState === "retained");

  return (
    <div className="flex flex-col gap-5 p-5">
      <div className="flex flex-wrap items-center gap-2">
        {run.status === "pending_confirmation" && (
          <Button size="sm" onClick={onReviewPlan} data-testid="swarm-review-plan">{t("modal.reviewPlan")}</Button>
        )}
        {!terminal && run.status !== "aggregating" && (
          <Button size="sm" variant="outline" className="text-destructive" onClick={onCancelRun} data-testid="swarm-cancel-run">
            <Ban className="mr-1.5 h-3.5 w-3.5" />
            {t(run.status === "requested" ? "cancel.request" : "cancel.run")}
          </Button>
        )}
        {run.cancelReason && <span className="text-xs text-muted-foreground">{t("modal.cancelReason", { reason: codeLabel(t, "reason", run.cancelReason) })}</span>}
      </div>

      {run.requestGoal !== null && <RequestCard run={run} />}
      {run.status === "requested" ? null : (
      <>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label={t("modal.workers")} value={`${run.workers.length}`} />
        <Stat label={t("modal.knownTokens")} value={run.usage.knownTotalTokens.toLocaleString()} />
        <Stat label={t("modal.unreportedTurns")} value={`${run.usage.unreportedTurns}`} />
        <Stat label={t("modal.elapsed")} value={duration(t, run.startedAt, run.endedAt, now)} />
      </section>

      <section className="flex flex-col gap-2 rounded-md border border-border p-3" data-testid="swarm-budget">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">{t("modal.budget")}</span>
          <span className="text-muted-foreground tabular-nums">
            {run.budgetTokens
              ? t("modal.budgetProgress", { used: budgetUsed.toLocaleString(), budget: run.budgetTokens.toLocaleString() })
              : t("modal.noRunBudget")}
          </span>
        </div>
        {budgetPct !== null && <Progress value={budgetPct} aria-label={t("modal.budget")} />}
        <p className="text-[11px] text-muted-foreground">
          {t("modal.budgetLimits", {
            tokens: run.workerBudgetTokens?.toLocaleString() ?? "—",
            usd: run.workerBudgetUsd ?? "—",
          })}
          {run.usage.unreportedTurns > 0 && ` · ${t("modal.unreportedNote", { count: run.usage.unreportedTurns })}`}
        </p>
        <p className="text-[11px] text-muted-foreground tabular-nums" data-testid="swarm-usage-breakdown">
          {t("modal.usageBreakdown", {
            input: run.usage.knownInputTokens.toLocaleString(),
            output: run.usage.knownOutputTokens.toLocaleString(),
            cacheRead: run.usage.knownCacheReadTokens.toLocaleString(),
            cacheWrite: run.usage.knownCacheCreationTokens.toLocaleString(),
          })}
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t("modal.workers")}</h3>
        <div className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
          {run.workers.map((worker) => {
            const delivery = deliveryOf(worker);
            const usage = run.workerUsage?.[worker.uuid];
            const first = worker.attempts[0];
            const last = worker.attempts[worker.attempts.length - 1];
            return (
              <div key={worker.uuid} className="flex flex-col gap-1.5 p-3 text-xs" data-testid="swarm-worker-row">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="link" className="h-auto p-0 text-sm font-medium text-foreground" onClick={() => onOpenWorker(worker.uuid)}>
                    {t("workerLabel", { index: worker.index })}
                  </Button>
                  <Badge className={workerStatusClass(worker.status)}>{label(t, "workerStatus", WORKER_STATUS_KEYS, worker.status)}</Badge>
                  <span className="text-muted-foreground">{t("modal.attempts", { current: worker.currentAttempt, max: run.maxAttemptsPerWorker })}</span>
                  <span className="text-muted-foreground">{duration(t, first?.ackAt ?? first?.createdAt ?? null, TERMINAL_WORKER.has(worker.status) ? last?.endedAt ?? null : null, now)}</span>
                  <span className="text-muted-foreground">{t("modal.workerTokens", { tokens: (usage?.knownTotalTokens ?? 0).toLocaleString() })}</span>
                  {!TERMINAL_WORKER.has(worker.status) && !terminal && (
                    <Button variant="ghost" size="sm" className="ml-auto h-7 px-2 text-destructive" onClick={() => onCancelWorker(worker.uuid)} data-testid="swarm-cancel-worker">
                      {t("cancel.worker")}
                    </Button>
                  )}
                </div>
                <p className="text-muted-foreground">{worker.goal}</p>
                {run.mode === "writable" && (
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {worker.branch ?? t("modal.noBranch")}
                    {delivery?.commitSha ? ` @ ${delivery.commitSha.slice(0, 12)}` : ""}
                    {worker.worktreeState ? ` · ${codeLabel(t, "worktree", worker.worktreeState)}` : ""}
                  </p>
                )}
                {worker.failureReason && <p className="text-destructive">{t("modal.failureReason", { reason: codeLabel(t, "reason", worker.failureReason) })}</p>}
              </div>
            );
          })}
        </div>
      </section>

      {retained.length > 0 && (
        <section className="rounded-md bg-[#FFF3E0] p-3 text-xs text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]">
          <p className="font-medium">{t("modal.retainedWorktrees")}</p>
          {retained.map((w) => <p key={w.uuid} className="font-mono">{w.worktreePath ?? w.branch}</p>)}
        </section>
      )}
      </>
      )}
    </div>
  );
}

/**
 * The user's goal request (simplify-swarm-goal-entry): while `requested` it reads as
 * waiting for the main agent to plan; after launch it stays as the original ask.
 */
function RequestCard({ run }: { run: SwarmRunDetailDTO }) {
  const t = useTranslations("swarm");
  const waiting = run.status === "requested";
  return (
    <section
      className={cn(
        "flex flex-col gap-2 rounded-md p-3 text-xs",
        waiting ? SWARM_PILL.AMBER : "border border-border bg-card text-muted-foreground",
      )}
      data-testid="swarm-request-card"
    >
      <p className="flex items-center gap-1.5 font-semibold">
        <Hourglass className="h-3.5 w-3.5" />
        {waiting ? t("runStatus.requested") : t("request.originalRequest")}
      </p>
      {waiting && <p>{t("request.waitingHint")}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="font-medium">{t("request.goal")}</dt>
        <dd className="whitespace-pre-wrap text-foreground" data-testid="swarm-request-goal">{run.requestGoal}</dd>
        <dt className="font-medium">{t("request.tier")}</dt>
        <dd className="text-foreground" data-testid="swarm-request-tier-value">{budgetTierLabel(t, run.budgetTier)}</dd>
      </dl>
    </section>
  );
}

function Stat({ label: text, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-card p-3">
      <p className="text-[11px] text-muted-foreground">{text}</p>
      <p className="text-sm font-semibold text-foreground tabular-nums">{value}</p>
    </div>
  );
}

// ===== Worker detail =====

function WorkerDetail({ run, worker, events, now }: { run: SwarmRunDetailDTO; worker: SwarmWorkerDTO; events: SwarmRunEventDTO[]; now: number }) {
  const t = useTranslations("swarm");
  const attempts = [...worker.attempts].sort((a, b) => b.attempt - a.attempt);
  return (
    <div className="flex flex-col gap-4 p-5" data-testid="swarm-worker-detail">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-foreground">{t("workerLabel", { index: worker.index })}</h3>
        <p className="text-xs text-muted-foreground">{worker.goal}</p>
        <p className="text-xs text-muted-foreground">{t("plan.expectedOutput")}: {worker.expectedOutput}</p>
        {worker.writeScope.length > 0 && <p className="font-mono text-[11px] text-muted-foreground">{worker.writeScope.join(", ")}</p>}
      </div>
      {attempts.length === 0 && <p className="text-xs text-muted-foreground">{t("worker.noAttempts")}</p>}
      {attempts.map((attempt) => (
        <AttemptCard
          key={attempt.uuid}
          attempt={attempt}
          current={attempt.attempt === worker.currentAttempt}
          deliveries={run.deliveries.filter((d) => d.workerUuid === worker.uuid && d.attempt === attempt.attempt)}
          events={events.filter((e) => e.workerUuid === worker.uuid && e.attempt === attempt.attempt)}
          now={now}
        />
      ))}
    </div>
  );
}

function AttemptCard({ attempt, current, deliveries, events, now }: {
  attempt: SwarmAttemptDTO; current: boolean; deliveries: SwarmDeliveryDTO[]; events: SwarmRunEventDTO[]; now: number;
}) {
  const t = useTranslations("swarm");
  const presence = useAgentPresenceOptional();
  const connection = attempt.connectionUuid ? presence?.connections.find((c) => c.uuid === attempt.connectionUuid) ?? null : null;
  const liveness = attemptLiveness(attempt, now);
  const accepted = deliveries.find((d) => d.accepted) ?? null;
  const late = deliveries.filter((d) => !d.accepted);
  const notable = events.filter((e) => ["delivery_rejected_stale", "late_exit", "delivery_late", "heartbeat_stalled", "attempt_lost", "attempt_timed_out", "worktree_busy", "delivery_unverified"].includes(e.type));

  return (
    <section className="flex flex-col gap-3 rounded-md border border-border bg-card p-4" data-testid="swarm-attempt">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-foreground">{t("worker.attempt", { attempt: attempt.attempt })}</span>
        <Badge className={attemptStatusClass(attempt.status)}>{label(t, "attemptStatus", ATTEMPT_STATUS_KEYS, attempt.status)}</Badge>
        {current && <Badge variant="outline">{t("worker.current")}</Badge>}
      </div>

      {/* Three separate signals — never one combined dot. */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Signal title={t("signal.connection")} testId="swarm-signal-connection">
          {!attempt.connectionUuid ? (
            <Badge className={SWARM_PILL.GREY}>{t("signal.connectionNone")}</Badge>
          ) : !connection ? (
            <Badge className={SWARM_PILL.GREY}>{t("signal.connectionUnknown")}</Badge>
          ) : connection.effectiveStatus === "online" ? (
            <Badge className={SWARM_PILL.GREEN}>{t("signal.online")}</Badge>
          ) : (
            <>
              <Badge className={SWARM_PILL.RED}>{t("signal.offline")}</Badge>
              <span className="text-[11px] text-muted-foreground">{t("signal.lastSeen", { ago: ago(t, connection.lastSeenAt, now) })}</span>
            </>
          )}
        </Signal>
        <Signal title={t("signal.liveness")} testId="swarm-signal-liveness">
          <Badge className={LIVENESS_CLASS[liveness]} data-liveness={liveness}>{t(`liveness.${liveness}`)}</Badge>
          {attempt.ackAt && <span className="text-[11px] text-muted-foreground">{t("signal.lastHeartbeat", { ago: ago(t, attempt.lastHeartbeatAt ?? attempt.ackAt, now) })}</span>}
        </Signal>
        <Signal title={t("signal.delivery")} testId="swarm-signal-delivery">
          {accepted ? (
            <Badge className={accepted.outcome === "succeeded" ? SWARM_PILL.GREEN : SWARM_PILL.RED}>{t(`delivery.accepted_${accepted.outcome === "succeeded" ? "succeeded" : "failed"}`)}</Badge>
          ) : (
            <Badge className={SWARM_PILL.GREY}>{t("delivery.none")}</Badge>
          )}
          {late.length > 0 && <Badge className={SWARM_PILL.AMBER}>{t("delivery.late", { count: late.length })}</Badge>}
        </Signal>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-muted-foreground sm:grid-cols-4">
        <Kv k={t("worker.receivedAt")} v={clock(attempt.receivedAt)} />
        <Kv k={t("worker.ackAt")} v={clock(attempt.ackAt)} />
        <Kv k={t("worker.lastHeartbeatAt")} v={clock(attempt.lastHeartbeatAt)} />
        <Kv k={t("worker.deadlineAt")} v={clock(attempt.deadlineAt)} />
        <Kv k={t("worker.readonlyEnforcement")} v={codeLabel(t, "readonly", attempt.readonlyEnforcement)} />
        <Kv k={t("worker.budgetEnforcement")} v={codeLabel(t, "budget", attempt.budgetEnforcement)} />
        <Kv k={t("worker.credentialIsolation")} v={codeLabel(t, "isolation", attempt.credentialIsolation)} />
        <Kv k={t("worker.endedAt")} v={clock(attempt.endedAt)} />
      </dl>
      {attempt.failureReason && <p className="text-xs text-destructive">{t("modal.failureReason", { reason: codeLabel(t, "reason", attempt.failureReason) })}</p>}

      {deliveries.length > 0 && (
        <div className="flex flex-col gap-2">
          {deliveries.map((d) => (
            <div key={d.uuid} className={cn("rounded-md border p-2 text-xs", d.accepted ? "border-border" : "border-dashed border-border opacity-80")} data-testid="swarm-delivery">
              <div className="mb-1 flex items-center gap-2">
                <Badge className={d.accepted ? (d.outcome === "succeeded" ? SWARM_PILL.GREEN : SWARM_PILL.RED) : SWARM_PILL.AMBER}>
                  {d.accepted ? t(`delivery.accepted_${d.outcome === "succeeded" ? "succeeded" : "failed"}`) : t("delivery.lateOne")}
                </Badge>
                {d.commitSha && <span className="font-mono text-muted-foreground">{d.commitSha.slice(0, 12)}</span>}
              </div>
              <p className="whitespace-pre-wrap text-foreground">{d.summary}</p>
            </div>
          ))}
        </div>
      )}

      {notable.length > 0 && (
        <ul className="flex flex-col gap-1" data-testid="swarm-attempt-events">
          {notable.map((e) => (
            <li key={e.seq} className="flex items-center gap-2 text-xs">
              <Badge className={eventToneClass(e.type)}>{label(t, "eventType", EVENT_TYPE_KEYS, e.type)}</Badge>
              <span className="text-muted-foreground">{clock(e.createdAt)}</span>
              {eventDetail(e.payload) && <span className="truncate text-muted-foreground">{eventDetail(e.payload)}</span>}
            </li>
          ))}
        </ul>
      )}

      <AttemptTranscript daemonSessionUuid={attempt.daemonSessionUuid} />
    </section>
  );
}

function Signal({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-md bg-secondary/60 p-2" data-testid={testId}>
      <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

function Kv({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex flex-col">
      <dt>{k}</dt>
      <dd className="font-mono text-foreground">{v}</dd>
    </div>
  );
}

type TranscriptState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; detail: SessionDetailView }
  | { kind: "hidden" }
  | { kind: "error" };

/** Transcript under the existing owner/self read rule: renders only on a 200. */
export function AttemptTranscript({ daemonSessionUuid }: { daemonSessionUuid: string | null }) {
  const t = useTranslations("swarm");
  const [state, setState] = useState<TranscriptState>({ kind: "idle" });
  const executionsByUuid = useMemo(() => new Map(), []);

  useEffect(() => {
    if (!daemonSessionUuid) return;
    let cancelled = false;
    setState({ kind: "loading" });
    void (async () => {
      try {
        const res = await authFetch(`/api/daemon-sessions/${encodeURIComponent(daemonSessionUuid)}`);
        if (cancelled) return;
        if (res.status === 403 || res.status === 404) {
          setState({ kind: "hidden" });
          return;
        }
        const body = await res.json();
        if (cancelled) return;
        if (res.ok && body?.success) setState({ kind: "ready", detail: body.data as SessionDetailView });
        else setState({ kind: "error" });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [daemonSessionUuid]);

  if (!daemonSessionUuid) {
    return <p className="text-xs text-muted-foreground" data-testid="swarm-transcript-none">{t("transcript.none")}</p>;
  }
  if (state.kind === "hidden") {
    return (
      <p className="flex items-center gap-1.5 rounded-md bg-secondary px-3 py-2 text-xs text-muted-foreground" data-testid="swarm-transcript-owner-only">
        <Lock className="h-3.5 w-3.5" />
        {t("transcript.ownerOnly")}
      </p>
    );
  }
  if (state.kind === "error") return <p className="text-xs text-destructive">{t("transcript.error")}</p>;
  if (state.kind !== "ready") {
    return <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("transcript.loading")}</p>;
  }
  return (
    <div className="flex h-[420px] min-h-0 flex-col overflow-hidden rounded-md border border-border" data-testid="swarm-transcript">
      <TranscriptView
        session={state.detail.session}
        turns={state.detail.turns}
        title={t("transcript.title")}
        loading={false}
        error={false}
        originConnection={null}
        originOnline={false}
        sessionExecutions={[]}
        executionsByUuid={executionsByUuid}
        hasMoreEarlier={false}
        loadingEarlier={false}
        onLoadEarlier={() => {}}
      />
    </div>
  );
}

// ===== Message board =====

function MessageBoard({ events, workers }: { events: SwarmRunEventDTO[]; workers: SwarmWorkerDTO[] }) {
  const t = useTranslations("swarm");
  const indexOf = new Map(workers.map((w) => [w.uuid, w.index]));
  if (events.length === 0) return <p className="p-5 text-sm text-muted-foreground">{t("board.empty")}</p>;
  return (
    <ol className="flex flex-col divide-y divide-border p-2" data-testid="swarm-message-board">
      {events.map((event) => {
        const detail = eventDetail(event.payload);
        const worker = event.workerUuid ? indexOf.get(event.workerUuid) : undefined;
        return (
          <li key={event.seq} className="flex flex-col gap-1 px-3 py-2 text-xs" data-seq={event.seq} data-testid="swarm-event">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-muted-foreground tabular-nums">#{event.seq}</span>
              <Badge className={eventToneClass(event.type)}>{label(t, "eventType", EVENT_TYPE_KEYS, event.type)}</Badge>
              {worker !== undefined && <span className="text-muted-foreground">{t("workerLabel", { index: worker })}{event.attempt ? ` · ${t("worker.attempt", { attempt: event.attempt })}` : ""}</span>}
              <span className="text-foreground">{event.actorLabel}</span>
              <span className="ml-auto text-muted-foreground">{new Date(event.createdAt).toLocaleString()}</span>
            </div>
            {detail && <p className="whitespace-pre-wrap break-words text-muted-foreground">{detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}
