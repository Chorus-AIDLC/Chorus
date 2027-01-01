"use client";

import { SwarmMark } from "./swarm-mark";
import { SwarmRetry } from "./swarm-retry";
import { SwarmStatusBadge } from "./swarm-status-badge";

// src/components/swarm/swarm-run-modal.tsx
// Shell-level swarm run view (redesign-swarm-ui §4.3, spec swarm-run-ui "Swarm run modal").
// Same Dialog (sm:h-[92vh] sm:w-[min(96vw,1100px)]) / mobile bottom-Sheet shell as the
// Agent Session modal, and the same master-detail layout:
//   header  — linked target title, ONE derived health state, "x of n done · elapsed ·
//             budget %", one state-dependent primary action;
//   callout — only when the user should act (attention / confirmation / failures);
//   left    — Result (finished) or Progress (going), then one row per worker named by its goal;
//   right   — the selection: the Result, the Progress, or a worker with its OUTPUT first and
//             "Open session". Attempts, the three signals, timestamps, enforcement, tokens
//             and branch/SHA sit under a collapsed Details;
//   footer  — Activity: notable events in plain language, "Show all events" for the raw log.
//
// Live updates: the dashboard SSE stream carries `swarm_run_changed {runUuid}`; on it — and
// on STREAM_RESET_EVENT after a reconnect — the view re-reads the run and replays
// `GET …/events?afterSeq=<last seen seq>`. The event log is the source of truth.
//
// Redaction: the view never embeds a transcript. A worker links to its session in the
// Agent Session modal, which applies the owner/self read rule itself.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { VisuallyHidden } from "radix-ui";
import {
  Activity as ActivityIcon, Ban, CheckCircle2, ChevronLeft, ChevronRight, Copy, ExternalLink,
  Hourglass, ListChecks, Loader2, MessagesSquare, RefreshCw,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useSheetDragDismiss } from "@/hooks/use-sheet-drag-dismiss";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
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
import { MarkdownContent } from "@/components/markdown-content";
import { cn } from "@/lib/utils";
import { STREAM_RESET_EVENT, useDashboardEventsOptional } from "@/contexts/dashboard-event-context";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import type {
  SwarmAttemptDTO,
  SwarmDeliveryDTO,
  SwarmRunDetailDTO,
  SwarmRunEventDTO,
  SwarmUsageDTO,
  SwarmWorkerDTO,
} from "@/services/swarm-run.types";
import type { RetainedBranchState } from "@/services/swarm-retained-branch";
import {
  cancelSwarmRun, confirmRevokedMerge, fetchIdeaSwarmRuns, fetchRevokedMergeAccess, fetchSwarmRun, mergeEvents, replaySwarmEvents,
  swarmErrorText,
} from "./swarm-client";
import { WorkerExecutorCell, executorPresence, needsReconfirmation } from "./executor-chip";
import { useSwarmModalOptional } from "./swarm-modal-context";
import { codeLabel, enumLabel, useSwarmFormat, type SwarmFormat } from "./swarm-format";
import {
  attemptLiveness,
  currentAttemptOf,
  deriveSwarmHealth,
  deriveWorkerState,
  isTerminalRunStatus,
  type Liveness,
  type RunHealth,
  type WorkerHealth,
} from "./swarm-health";
import { PlanSummary, planSummaryFromRun, useListFormat } from "./plan-summary";
import { LiveAtContext, useLiveAt, useLiveRefresh } from "./use-swarm-refresh";
import { SWARM_CALLOUT, SWARM_PILL, swarmTone, attemptStatusClass, budgetTierLabel, eventDotClass, eventToneClass } from "./swarm-status";

export { attemptLiveness } from "./swarm-health";

const MOBILE_QUERY = "(max-width: 639px)";
/** Keep markdown list markers inside their card. */
const MARKDOWN_LISTS = "[&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5";
/**
 * Long-content guards (fix-swarm-ui-overflow). Agent output carries 2000-char tokens, long
 * paths, URLs, SHAs and CJK text, so:
 *   WRAP     — any text block: break anywhere rather than push its box wider;
 *   MARKDOWN — a markdown body: wraps prose, while tables and code blocks keep their words and
 *              scroll inside Streamdown's own overflow-x-auto wrapper;
 *   SCROLL_Y — a ScrollArea: Radix wraps the content in a `display: table; min-width: 100%`
 *              div that grows to the widest unbreakable line, so force it back to block.
 */
export const WRAP = "min-w-0 [overflow-wrap:anywhere]";
export const MARKDOWN_WRAP = cn(WRAP, "max-w-full [&_pre]:[overflow-wrap:normal] [&_table]:[overflow-wrap:normal]");
export const SCROLL_Y = "[&>[data-slot=scroll-area-viewport]>div]:!block";
const TERMINAL_WORKER = new Set(["succeeded", "failed", "cancelled"]);
const REQUEST_EXPIRY_MS = 24 * 60 * 60 * 1000; // SWARM_REQUEST_EXPIRY_MS
const PLAN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000; // SWARM_PLAN_EXPIRY_MS
const AGGREGATION_TTL_MS = 24 * 60 * 60 * 1000; // SWARM_AGGREGATION_TTL_MS

/** Event types the Activity panel shows by default, each as one plain-language sentence. */
export const NOTABLE_EVENTS = new Set([
  "request_created", "launched", "confirmed", "retry", "heartbeat_stalled", "no_capable_daemon", "budget_warning",
  "worker_succeeded", "worker_failed", "worker_cancelled", "attempt_lost", "attempt_timed_out", "conflict",
  "worktree_retained", "completed", "finalized", "cancelled", "candidate_revoked", "executor_revoked", "revoked_merge_authorized",
  "revoked_branch_head", "revoked_branch_unverified",
]);

export interface ExitDiagnostic {
  exitCode: number | null;
  signal: string | null;
  reason: string | null;
  summary: string | null;
}

/** The redacted exit diagnostic an attempt-end event carries (add-swarm-cross-agent-delegation §7). */
export function diagnosticOf(payload: unknown): ExitDiagnostic | null {
  const raw = payload && typeof payload === "object" ? (payload as { diagnostic?: unknown }).diagnostic : null;
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const diagnostic: ExitDiagnostic = {
    exitCode: typeof d.exitCode === "number" ? d.exitCode : null,
    signal: typeof d.signal === "string" && d.signal ? d.signal : null,
    reason: typeof d.reason === "string" && d.reason ? d.reason : null,
    summary: typeof d.summary === "string" && d.summary ? d.summary : null,
  };
  return diagnostic.exitCode === null && !diagnostic.signal && !diagnostic.summary && !diagnostic.reason ? null : diagnostic;
}

/** The newest diagnostic for a worker (optionally one attempt). */
export function latestDiagnostic(events: readonly SwarmRunEventDTO[], workerUuid: string, attempt?: number): ExitDiagnostic | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.workerUuid !== workerUuid || (attempt !== undefined && e.attempt !== attempt)) continue;
    const diagnostic = diagnosticOf(e.payload);
    if (diagnostic) return diagnostic;
  }
  return null;
}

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

/** The event detail with a known reason code translated (Details + the raw log). */
function eventLine(t: T, payload: unknown): string | null {
  const reason = payloadString(payload, "reason") ?? payloadString(payload, "exitReason") ?? payloadString(payload, "attemptReason");
  if (reason && t.has(`codes.reason.${reason}`)) return t(`codes.reason.${reason}`);
  return eventDetail(payload);
}

const payloadString = (payload: unknown, key: string): string | null => {
  if (!payload || typeof payload !== "object") return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : null;
};

/** A one-line preview of a markdown output: emphasis, code ticks, headings and list marks removed. */
export function plainPreview(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/gm, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The run summary the main agent finalized: `[{ text, deliveryUuid, attempt, sha? }]`. */
export interface SummaryItem {
  text: string;
  deliveryUuid: string | null;
  attempt: number | null;
  sha: string | null;
}

export function parseRunSummary(summary: unknown): SummaryItem[] {
  if (!Array.isArray(summary)) {
    if (typeof summary === "string" && summary.trim()) return [{ text: summary, deliveryUuid: null, attempt: null, sha: null }];
    return [];
  }
  return summary.flatMap((item): SummaryItem[] => {
    if (typeof item === "string") return item.trim() ? [{ text: item, deliveryUuid: null, attempt: null, sha: null }] : [];
    if (!item || typeof item !== "object") return [];
    const o = item as Record<string, unknown>;
    if (typeof o.text !== "string" || !o.text.trim()) return [];
    return [{
      text: o.text,
      deliveryUuid: typeof o.deliveryUuid === "string" ? o.deliveryUuid : null,
      attempt: typeof o.attempt === "number" ? o.attempt : null,
      sha: typeof o.sha === "string" ? o.sha : null,
    }];
  });
}

// ===== Data hooks =====

export function useSwarmRunData(runUuid: string | null) {
  const [run, setRun] = useState<SwarmRunDetailDTO | null>(null);
  const [events, setEvents] = useState<SwarmRunEventDTO[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The events read failed (code): the view says so with Retry instead of silently dropping
  // what only the events carry (auto-finalize notice, conflicts, merged workers after cleanup).
  const [eventsError, setEventsError] = useState<string | null>(null);
  // Part of the log loaded before the read failed: the view says "incomplete", not "unavailable".
  const [eventsIncomplete, setEventsIncomplete] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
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
        setFetchedAt(Date.now());
        setError(null);
      } else {
        // The error CODE: the view translates it (never the server's English message).
        setError(runResult.code);
      }
      // A later page failing still yields the pages before it: keep that prefix (and resume
      // after it on Retry) but leave the error up until a replay reaches the end of the log,
      // so a `finalized` event on the missing page is never silently dropped.
      const received = eventResult.ok ? eventResult.data : eventResult.partial;
      if (received.length > 0) {
        lastSeqRef.current = Math.max(lastSeqRef.current, ...received.map((e) => e.seq));
        setEvents((current) => mergeEvents(current, received));
      }
      if (eventResult.ok) {
        setEventsError(null);
        setEventsIncomplete(false);
      } else {
        setEventsError(eventResult.code);
        // Some history is shown (this page's prefix or an earlier read): say it is incomplete.
        if (received.length > 0) setEventsIncomplete(true);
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
    setEventsError(null);
    setEventsIncomplete(false);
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

  // Heartbeats emit no SSE: keep an unfinished run fresh on a cadence + focus / visibility.
  useLiveRefresh(!!runUuid && !!run && !isTerminalRunStatus(run.status), () => void refresh());

  return { run, events, error, eventsError, eventsIncomplete, refresh, fetchedAt };
}

/** The target's title: the run detail has none, the Idea's run list does (client-side join). */
function useTargetTitle(run: SwarmRunDetailDTO | null): string | null {
  const [title, setTitle] = useState<string | null>(null);
  const runUuid = run?.uuid ?? null;
  const ideaUuid = run?.rootIdeaUuid ?? null;
  useEffect(() => {
    if (!runUuid || !ideaUuid) return;
    let cancelled = false;
    void fetchIdeaSwarmRuns(ideaUuid).then((result) => {
      if (cancelled || !result.ok || !Array.isArray(result.data)) return;
      setTitle(result.data.find((r) => r.uuid === runUuid)?.targetTitle ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [runUuid, ideaUuid]);
  return title;
}

export function targetHref(run: { projectUuid: string; targetType: string; targetUuid: string }): string {
  const base = `/projects/${run.projectUuid}`;
  if (run.targetType === "proposal") return `${base}/proposals/${run.targetUuid}`;
  if (run.targetType === "idea") return `${base}/dashboard?panel=${run.targetUuid}`;
  return `${base}/tasks/${run.targetUuid}`;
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
  const { sheetRef, handleProps } = useSheetDragDismiss(() => modal?.closeSwarmRun());
  if (!modal) return null;

  const body = modal.runUuid ? (
    <SwarmRunView key={modal.runUuid} runUuid={modal.runUuid} initialWorkerUuid={modal.workerUuid} />
  ) : null;

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent ref={sheetRef} side="bottom" className="h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] gap-0 overflow-hidden rounded-t-2xl border-x border-t p-0 pb-[env(safe-area-inset-bottom)]">
          <VisuallyHidden.Root>
            <SheetTitle>{t("modal.title")}</SheetTitle>
            <SheetDescription>{t("modal.subtitle")}</SheetDescription>
          </VisuallyHidden.Root>
          <div
            data-slot="swarm-sheet-handle"
            className="flex h-7 shrink-0 touch-none cursor-grab items-center justify-center active:cursor-grabbing"
            aria-hidden="true"
            {...handleProps}
          >
            <div className="h-1 w-10 rounded-full bg-muted-foreground/25" />
          </div>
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

type Selection = "overview" | string;

export function SwarmRunView({ runUuid, initialWorkerUuid }: { runUuid: string; initialWorkerUuid?: string | null }) {
  const t = useTranslations("swarm");
  const f = useSwarmFormat();
  const modal = useSwarmModalOptional();
  const presence = useAgentPresenceOptional();
  const { run, events, error, eventsError, eventsIncomplete, refresh, fetchedAt } = useSwarmRunData(runUuid);
  const targetTitle = useTargetTitle(run);
  const [selection, setSelection] = useState<Selection>(initialWorkerUuid ?? "overview");
  // Below md the list drills down into the selected item (Agent Session modal parity).
  const [mobileDetail, setMobileDetail] = useState(!!initialWorkerUuid);
  const [cancelTarget, setCancelTarget] = useState<{ workerUuid?: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  // Synchronous double-click guard: state updates land after the second click's handler.
  const cancelInFlight = useRef(false);
  const now = useNow();
  const connections = presence?.connections ?? null;
  const revokedAccess = useRevokedMergeAccess(run, events);

  const select = (next: Selection) => {
    setSelection(next);
    setMobileDetail(true);
  };

  const doCancel = async () => {
    if (!cancelTarget || cancelInFlight.current) return;
    cancelInFlight.current = true;
    setCancelling(true);
    try {
      const result = await cancelSwarmRun(runUuid, cancelTarget.workerUuid);
      setCancelTarget(null);
      if (result.ok) {
        toast.success(t(cancelTarget.workerUuid ? "cancel.workerDone" : run?.status === "requested" ? "cancel.requestDone" : "cancel.runDone"));
        void refresh();
      } else {
        toast.error(swarmErrorText(t, result.code));
      }
    } finally {
      cancelInFlight.current = false;
      setCancelling(false);
    }
  };

  const agentName = useMemo(() => {
    if (!run) return null;
    return presence?.connections.find((c) => c.agentUuid === run.mainAgentUuid)?.agentName ?? null;
  }, [presence, run]);

  if (!run) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
        {error ? <><span role="alert" className="text-destructive">{swarmErrorText(t, error)}</span><Button size="sm" variant="outline" onClick={() => void refresh()}>{t("ux.retry")}</Button><Button size="sm" variant="ghost" onClick={() => modal?.closeSwarmRun()}>{t("plan.close")}</Button></> : <><Loader2 className="h-4 w-4 animate-spin" />{t("loading")}</>}
      </div>
    );
  }

  // Liveness is judged at fetch time (see use-swarm-refresh): an open page never stales a healthy worker.
  const liveAt = fetchedAt ?? now;
  const health = deriveSwarmHealth(run, connections, liveAt);
  const terminal = isTerminalRunStatus(run.status);
  const agent = agentName ?? t("theAgent");
  // The same name at the start of a sentence ("The agent proposed …").
  const agentSubject = agentName ?? t("theAgentSubject");
  const openAgentSession = presence
    ? () => {
      modal?.closeSwarmRun();
      presence.openChatForAgent(run.mainAgentUuid);
    }
    : null;
  const selectedWorker = selection === "overview" ? null : run.workers.find((w) => w.uuid === selection) ?? null;

  return (
    <LiveAtContext.Provider value={liveAt}>
    <TooltipProvider delayDuration={200}>
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", WRAP)} data-testid="swarm-run-view">
        <RunHeader
          run={run}
          health={health}
          targetTitle={targetTitle}
          now={now}
          f={f}
          onRefresh={() => void refresh()}
          onCancel={() => setCancelTarget({})}
          onReviewPlan={() => modal?.openSwarmConfirm(run.uuid)}
          onOpenAgentSession={openAgentSession}
          onNavigate={() => modal?.closeSwarmRun()}
          agent={agent}
        />
        <RunCallout
          attentionCount={health.state === "attention" ? run.workers.filter((worker) => deriveWorkerState(worker, connections, liveAt).state === "attention").length : 0}
          run={run}
          health={health}
          agent={agentSubject}
          onSelectWorker={select}
        />

        <div className="flex min-h-0 min-w-0 flex-1">
          <nav
            className={cn(
              "flex w-full min-w-0 shrink-0 flex-col gap-1 overflow-y-auto overflow-x-hidden border-border p-3 md:w-64 md:border-r",
              mobileDetail && "hidden md:flex",
            )}
            aria-label={t("modal.listLabel")}
            data-testid="swarm-run-list"
          >
            <NavItem
              selected={selection === "overview"}
              onClick={() => select("overview")}
              testId="swarm-nav-overview"
              icon={terminal ? <CheckCircle2 className="h-4 w-4" /> : <ListChecks className="h-4 w-4" />}
              title={t(terminal ? "nav.result" : "nav.progress")}
            />
            {run.workers.length > 0 && (
              <p className="px-2 pt-3 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("nav.workers", { count: run.workers.length })}
              </p>
            )}
            {run.workers.map((worker) => (
              <WorkerNavRow
                key={worker.uuid}
                worker={worker}
                health={deriveWorkerState(worker, connections, liveAt)}
                selected={selection === worker.uuid}
                onClick={() => select(worker.uuid)}
                now={now}
                f={f}
              />
            ))}
          </nav>

          <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !mobileDetail && "hidden md:flex")}>
            <div className="flex shrink-0 items-center border-b border-border px-2 py-1.5 md:hidden">
              <Button variant="ghost" size="sm" className="gap-1 text-primary" onClick={() => setMobileDetail(false)}>
                <ChevronLeft className="h-4 w-4" />
                {t("modal.back")}
              </Button>
            </div>
            <ScrollArea className={cn("min-h-0 min-w-0 flex-1", SCROLL_Y)} data-testid="swarm-run-detail">
              {selectedWorker ? (
                <WorkerPane
                  run={run}
                  worker={selectedWorker}
                  events={events}
                  now={now}
                  f={f}
                  revokedAccess={revokedAccess}
                  onCancelWorker={() => setCancelTarget({ workerUuid: selectedWorker.uuid })}
                />
              ) : terminal ? (
                <ResultPane run={run} events={events} eventsError={eventsError} eventsIncomplete={eventsIncomplete} onRetryEvents={() => void refresh()} now={now} f={f} onSelectWorker={select} />
              ) : (
                <ProgressPane openAgentSession={openAgentSession} run={run} events={events} now={now} f={f} agent={agent} onSelectWorker={select} />
              )}
            </ScrollArea>
          </div>
        </div>

        <ActivityPanel open={activityOpen} onOpenChange={setActivityOpen} events={events} workers={run.workers} f={f} />

        <AlertDialog open={!!cancelTarget} onOpenChange={(o) => !o && setCancelTarget(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(cancelTarget?.workerUuid ? "cancel.workerTitle" : run.status === "requested" ? "cancel.requestTitle" : "cancel.runTitle")}</AlertDialogTitle>
              <AlertDialogDescription>{t(cancelTarget?.workerUuid ? "cancel.workerDescription" : run.status === "requested" ? "cancel.requestDescription" : "cancel.runDescription")}</AlertDialogDescription>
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
    </TooltipProvider>
    </LiveAtContext.Provider>
  );
}

// ===== Header + callout =====

function budgetCounted(usage: SwarmUsageDTO): number {
  // The budget counts what the daemon probe counts (input + output + cache creation), never cache reads.
  return usage.budgetCountedTokens ?? usage.knownTotalTokens;
}

function RunHeader({ run, health, targetTitle, now, f, onRefresh, onCancel, onReviewPlan, onOpenAgentSession, onNavigate, agent }: {
  run: SwarmRunDetailDTO;
  health: RunHealth;
  targetTitle: string | null;
  now: number;
  f: SwarmFormat;
  onRefresh: () => void;
  onCancel: () => void;
  onReviewPlan: () => void;
  onOpenAgentSession: (() => void) | null;
  onNavigate: () => void;
  agent: string;
}) {
  const t = useTranslations("swarm");
  const total = run.workers.length;
  const done = run.workers.filter((w) => w.status === "succeeded").length;
  const used = budgetCounted(run.usage);
  const pct = run.budgetTokens ? Math.round((used / run.budgetTokens) * 100) : null;
  const facts: string[] = [];
  if (total > 0) facts.push(t("header.progress", { done, total }));
  if (run.startedAt) facts.push(f.duration(run.startedAt, run.endedAt, now));
  else facts.push(t("header.waitingFor", { duration: f.duration(run.createdAt, run.endedAt, now) }));
  if (pct !== null && used > 0) facts.push(t("header.budgetPct", { pct }));
  else if (used > 0) facts.push(t("header.tokens", { tokens: f.compact(used) }));

  let action: React.ReactNode = null;
  if (health.state === "needs_confirmation") {
    action = <Button size="sm" onClick={onReviewPlan} data-testid="swarm-review-plan">{t("modal.reviewPlan")}</Button>;
  } else if (run.status === "requested" || run.status === "running") {
    action = (
      <Button size="sm" variant="outline" className="text-destructive" onClick={onCancel} data-testid="swarm-cancel-run">
        <Ban className="mr-1.5 h-3.5 w-3.5" />
        {t(run.status === "requested" ? "cancel.request" : "cancel.run")}
      </Button>
    );
  } else if (onOpenAgentSession) {
    action = (
      <Button
        size="sm"
        variant="outline"
        className="min-w-0 max-w-full shrink"
        onClick={onOpenAgentSession}
        title={t("modal.openAgentSession", { agent })}
        data-testid="swarm-open-agent-session"
      >
        <MessagesSquare className="mr-1.5 h-3.5 w-3.5" />
        <span className="truncate">{t("modal.openAgentSession", { agent })}</span>
      </Button>
    );
  }

  return (
    <header className="flex min-w-0 shrink-0 flex-col gap-1.5 border-b border-border px-5 pt-5 pb-3 pr-12" data-testid="swarm-run-header">
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <SwarmMark size={20} /><span className="shrink-0">{t(`targetType.${run.targetType === "idea" || run.targetType === "proposal" ? run.targetType : "task"}`)}</span>
        <Link
          href={targetHref(run)}
          onClick={onNavigate}
          className="flex min-w-0 items-center gap-1 font-medium text-foreground hover:text-primary hover:underline"
          title={targetTitle ?? undefined}
          data-testid="swarm-target-link"
        >
          <span className="truncate">{targetTitle ?? t("header.openTarget")}</span>
          <ExternalLink className="h-3 w-3 shrink-0" />
        </Link>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2
          className={cn("line-clamp-2 min-w-0 flex-1 basis-64 text-base font-semibold text-foreground", WRAP)}
          title={run.requestGoal ?? run.goal}
          data-testid="swarm-run-goal"
        >
          {run.requestGoal ?? run.goal}
        </h2>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
          {action}
          <Button variant="ghost" size="sm" className="h-8 px-2 text-muted-foreground" onClick={onRefresh} aria-label={t("modal.refresh")}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <SwarmStatusBadge health={health.state} data-testid="swarm-run-status" data-health={health.state} label={t(`health.${health.state}`)} />
        <span className={cn("tabular-nums", WRAP)} data-testid="swarm-run-facts">{facts.join(t("sep"))}</span>
      </div>
    </header>
  );
}

function RunCallout({ run, health, agent, onSelectWorker, attentionCount }: {
  attentionCount: number;
  run: SwarmRunDetailDTO;
  health: RunHealth;
  agent: string;
  onSelectWorker: (workerUuid: string) => void;
}) {
  const t = useTranslations("swarm");
  let text: string | null = null;
  let action: React.ReactNode = null;
  if (health.state === "attention" && health.attention) {
    const worker = run.workers.find((w) => w.uuid === health.attention?.workerUuid);
    text = t(`callout.attention.${health.attention.reason}`, { executor: worker?.executorName ?? worker?.executorAgentUuid ?? t("agents.group.main"), worker: worker ? t("workerLabel", { index: worker.index }) : t("aWorker") });
    if (attentionCount > 1) text += `${t("sep")}${t("ux.more", { count: attentionCount - 1 })}`;
    if (worker) action = <Button size="sm" variant="outline" onClick={() => onSelectWorker(worker.uuid)} data-testid="swarm-callout-action">{t("callout.showWorker")}</Button>;
  } else if (health.state === "needs_confirmation") {
    // The header already carries "Review plan" as its primary action.
    text = t("callout.needsConfirmation", { agent, count: run.workers.length });
  } else if (health.state === "done_with_failures") {
    const failed = run.workers.filter((w) => w.status === "failed" || w.status === "cancelled");
    text = t("callout.doneWithFailures", { count: failed.length });
    if (failed[0]) action = <Button size="sm" variant="outline" onClick={() => onSelectWorker(failed[0].uuid)} data-testid="swarm-callout-action">{t("callout.showFailed")}</Button>;
  }
  if (!text) return null;
  const Icon = swarmTone(health.state).icon;
  return (
    <div className={cn(SWARM_CALLOUT.AMBER, "mx-5 mt-3 flex min-w-0 shrink-0 flex-wrap items-center gap-3 px-3 py-2 text-xs")} role="status" data-testid="swarm-callout">
      <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className={cn("flex-1", WRAP)}>{text}</span>
      {action}
    </div>
  );
}

// ===== Left list =====

function NavItem({ selected, onClick, icon, title, testId }: { selected: boolean; onClick: () => void; icon: React.ReactNode; title: string; testId: string }) {
  return (
    <Button
      variant={selected ? "secondary" : "ghost"}
      className="h-auto min-w-0 shrink justify-start gap-2 px-2 py-2 text-sm font-medium"
      onClick={onClick}
      aria-current={selected ? "true" : undefined}
      data-testid={testId}
    >
      {icon}
      <span className="min-w-0 truncate">{title}</span>
    </Button>
  );
}

function workerDuration(worker: SwarmWorkerDTO, now: number, f: SwarmFormat): string | null {
  const first = [...worker.attempts].sort((a, b) => a.attempt - b.attempt)[0];
  const start = first?.ackAt ?? first?.receivedAt ?? first?.createdAt ?? null;
  if (!start) return null;
  const last = currentAttemptOf(worker);
  return f.duration(start, TERMINAL_WORKER.has(worker.status) ? last?.endedAt ?? null : null, now);
}

function WorkerStatePill({ health, worker, className }: { health: WorkerHealth; worker: SwarmWorkerDTO; className?: string }) {
  const t = useTranslations("swarm");
  const pill = (
    <SwarmStatusBadge className={className} health={health.state} retrying={health.reason === "retrying"} data-testid="swarm-worker-state" data-state={health.state} label={t(`workerState.${health.state}`)} />
  );
  if (!health.reason) return pill;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{pill}</TooltipTrigger>
      <TooltipContent className="max-w-64">{t(`attention.${health.reason}`, { executor: worker.executorName ?? worker.executorAgentUuid ?? t("agents.group.main") })}</TooltipContent>
    </Tooltip>
  );
}

function WorkerNavRow({ worker, health, selected, onClick, now, f }: {
  worker: SwarmWorkerDTO; health: WorkerHealth; selected: boolean; onClick: () => void; now: number; f: SwarmFormat;
}) {
  const t = useTranslations("swarm");
  const time = workerDuration(worker, now, f);
  return (
    <Button
      variant={selected ? "secondary" : "ghost"}
      className="h-auto w-full min-w-0 shrink flex-col items-stretch gap-1 whitespace-normal px-2 py-2 text-left font-normal"
      onClick={onClick}
      aria-current={selected ? "true" : undefined}
      title={worker.goal}
      data-testid="swarm-worker-row"
      data-worker={worker.uuid}
    >
      <span className={cn("line-clamp-2 text-sm text-foreground", WRAP)} data-testid="swarm-worker-row-goal">{worker.goal}</span>
      <WorkerExecutorCell worker={worker} mode="" compact />
      <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
        <span className="shrink-0">{t("workerLabel", { index: worker.index })}</span>
        {time && <span className="min-w-0 truncate tabular-nums">{t("sep")}{time}</span>}
        <WorkerStatePill health={health} worker={worker} className="ml-auto text-[10px]" />
      </span>
    </Button>
  );
}

// ===== Result (finished run) =====

function acceptedDelivery(run: SwarmRunDetailDTO, worker: SwarmWorkerDTO): SwarmDeliveryDTO | null {
  return run.deliveries.find((d) => d.uuid === worker.acceptedDeliveryUuid) ??
    run.deliveries.find((d) => d.workerUuid === worker.uuid && d.accepted) ?? null;
}

/** Server-set cancel codes (cancelRun defaults + system cancels); any other reason is free text. */
const SYSTEM_CANCEL_REASONS = new Set([
  "user_cancelled", "agent_cancelled", "main_agent_revoked", "target_not_actionable", "owner_changed",
  "request_expired", "plan_expired", "cancelled_from_pending", "project_access_lost",
]);

/**
 * The cancelled run's explanation. Only the default decline code is localized as a decline; a
 * server cancel code is localized as "Cancelled: …"; any other reason is someone's own text and
 * is rendered verbatim (never looked up as a code): as the agent's decline unless a user
 * cancelled (from the `cancelled` event's actor).
 */
function cancellationText(t: T, reason: string | null, events: readonly SwarmRunEventDTO[]): string {
  if (!reason) return t("result.cancelled");
  if (reason === "declined_by_agent") return t("codes.reason.declined_by_agent");
  if (SYSTEM_CANCEL_REASONS.has(reason)) return t("result.cancelledBecause", { reason: codeLabel(t, "reason", reason) });
  const byUser = events.find((event) => event.type === "cancelled")?.actorType === "user";
  return byUser ? t("result.cancelledBecause", { reason }) : t("ux.declined", { reason });
}

/** The finalize event's merged workers (with the merged SHA when recorded): survives worktree cleanup. */
function finalizedMerges(events: readonly SwarmRunEventDTO[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const finalized = [...events].reverse().find((event) => event.type === "finalized");
  const payload = (finalized?.payload ?? {}) as { mergedWorkerUuids?: unknown; merged?: unknown };
  if (Array.isArray(payload.mergedWorkerUuids)) {
    for (const uuid of payload.mergedWorkerUuids) if (typeof uuid === "string") out.set(uuid, null);
  }
  if (Array.isArray(payload.merged)) {
    for (const item of payload.merged) {
      const m = item as { workerUuid?: unknown; sha?: unknown } | null;
      if (m && typeof m.workerUuid === "string") out.set(m.workerUuid, typeof m.sha === "string" ? m.sha : null);
    }
  }
  return out;
}

function ResultPane({ run, events, eventsError = null, eventsIncomplete = false, onRetryEvents, now, f, onSelectWorker }: {
  run: SwarmRunDetailDTO;
  events: SwarmRunEventDTO[];
  eventsError?: string | null;
  eventsIncomplete?: boolean;
  onRetryEvents?: () => void;
  now: number;
  f: SwarmFormat;
  onSelectWorker: (workerUuid: string) => void;
}) {
  const t = useTranslations("swarm");
  const liveAt = useLiveAt(now);
  const items = parseRunSummary(run.summary);
  const automatic = events.some((event) => event.type === "finalized" && (event.payload as { auto?: boolean } | null)?.auto === true);
  const workerByDelivery = new Map(run.deliveries.map((d) => [d.uuid, run.workers.find((w) => w.uuid === d.workerUuid) ?? null]));
  const writable = run.mode === "writable";
  const list = useListFormat();
  // Merged = the worktree says so OR the finalize event recorded it (cleanup later sets the
  // worktree to `removed`, which must not hide a merged branch).
  const finalMerges = finalizedMerges(events);
  const merged = run.workers.filter((w) => w.worktreeState === "merged" || finalMerges.has(w.uuid));
  const retained = run.workers.filter((w) => w.worktreeState === "retained" && !finalMerges.has(w.uuid));
  const conflicts = events.filter((e) => e.type === "conflict");
  const cancellation = cancellationText(t, run.cancelReason, events);

  const copy = async () => {
    const text = items.map((item) => item.text).join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("result.copied"));
    } catch {
      toast.error(t("result.copyFailed"));
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-5 p-5" data-testid="swarm-result">
      {run.status === "cancelled" && (
        <p className={cn(SWARM_CALLOUT.NEUTRAL, "px-3 py-2 text-xs", WRAP)} data-testid="swarm-cancel-reason">
          {cancellation}
        </p>
      )}

      {eventsError && onRetryEvents && (
        <div className={cn(SWARM_CALLOUT.NEUTRAL, "px-3 py-2")} data-testid="swarm-events-error" data-incomplete={eventsIncomplete || undefined}>
          <SwarmRetry message={`${t(eventsIncomplete ? "result.eventsIncomplete" : "result.eventsUnavailable")} ${swarmErrorText(t, eventsError)}`} onRetry={onRetryEvents} />
        </div>
      )}
      {automatic && <p role="status" className={cn(SWARM_CALLOUT.NEUTRAL, "p-3 text-xs")} data-testid="swarm-auto-finalized">{t("ux.autoFinalized")}</p>}
      {(!automatic || items.length > 0) && <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t("result.summary")}</h3>
          <div className="ml-auto flex items-center gap-1.5">
            {items.length > 0 && (
              <Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-muted-foreground" onClick={() => void copy()} data-testid="swarm-copy-summary">
                <Copy className="h-3.5 w-3.5" />
                {t("result.copy")}
              </Button>
            )}
          </div>
        </div>
        {items.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="swarm-summary-empty">{t("result.noSummary")}</p>
        ) : (
          <ol className="flex flex-col gap-2" data-testid="swarm-summary">
            {items.map((item, i) => {
              const worker = item.deliveryUuid ? workerByDelivery.get(item.deliveryUuid) ?? null : null;
              return (
                <li key={i} className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-card p-3 text-sm" data-testid="swarm-summary-item">
                  <div className={cn("text-foreground [&_p]:my-1", MARKDOWN_LISTS, MARKDOWN_WRAP)} data-testid="swarm-summary-text">
                    <MarkdownContent>{item.text}</MarkdownContent>
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    {worker && (
                      <Button variant="link" className="h-auto p-0 text-[11px]" onClick={() => onSelectWorker(worker.uuid)} data-testid="swarm-summary-worker-link">
                        {t("result.fromWorker", { index: worker.index })}
                      </Button>
                    )}
                    {item.sha && <span className="font-mono">{item.sha.slice(0, 12)}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>}

      {writable && (merged.length > 0 || conflicts.length > 0 || retained.length > 0) && (
        <section className="flex flex-col gap-2" data-testid="swarm-writable-outcome">
          <h3 className="text-sm font-semibold text-foreground">{t("result.changes")}</h3>
          {merged.map((worker) => {
            const delivery = acceptedDelivery(run, worker);
            const sha = finalMerges.get(worker.uuid) ?? delivery?.verifiedSha ?? delivery?.commitSha ?? null;
            return (
              <div key={worker.uuid} className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs" data-testid="swarm-merged" data-worker={worker.uuid}>
                <Badge className={SWARM_PILL.GREEN}>{t("result.merged")}</Badge>
                <Button variant="link" className="h-auto min-w-0 flex-1 shrink justify-start p-0 text-xs text-foreground" onClick={() => onSelectWorker(worker.uuid)} title={worker.goal}>
                  <span className="truncate">{worker.goal}</span>
                </Button>
                {sha && <span className="ml-auto shrink-0 font-mono text-muted-foreground">{sha.slice(0, 12)}</span>}
              </div>
            );
          })}
          {conflicts.map((event) => {
            const worker = run.workers.find((w) => w.uuid === event.workerUuid);
            const p = (event.payload ?? {}) as { files?: unknown; detail?: unknown; branch?: unknown };
            const files = Array.isArray(p.files) ? p.files.filter((x): x is string => typeof x === "string") : [];
            return (
              <div key={event.seq} className={cn(SWARM_CALLOUT.RED, "flex min-w-0 flex-col gap-1 px-3 py-2 text-xs", WRAP)} data-testid="swarm-conflict">
                <p className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
                  {t("result.conflict", { worker: worker ? t("workerLabel", { index: worker.index }) : t("aWorker") })}
                  {typeof p.branch === "string" && <span className={cn("font-mono font-normal", WRAP)}>{p.branch}</span>}
                </p>
                <p>{t("ux.conflictNext")}</p>
                {files.length > 0 && <p className="font-mono">{list(files)}</p>}
                {typeof p.detail === "string" && p.detail && <p>{p.detail}</p>}
              </div>
            );
          })}
          {retained.length > 0 && (
            <div className={cn(SWARM_CALLOUT.AMBER, "flex min-w-0 flex-col gap-1 px-3 py-2 text-xs", WRAP)} data-testid="swarm-retained">
              <p className="font-medium">{t("result.retained", { count: retained.length })}</p>
              {retained.map((w) => <p key={w.uuid} className="font-mono">{w.worktreePath ?? w.branch ?? t("workerLabel", { index: w.index })}{t("sep")}{t("ux.retainedOn", { executor: w.executorName ?? w.executorAgentUuid ?? t("agents.group.main") })}</p>)}
            </div>
          )}
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t("result.outputs")}</h3>
        <div className="flex min-w-0 flex-col divide-y divide-border rounded-md border border-border bg-card">
          {run.workers.map((worker) => {
            const delivery = acceptedDelivery(run, worker);
            const health = deriveWorkerState(worker, null, liveAt);
            return (
              <div key={worker.uuid} className="flex min-w-0 flex-col gap-1.5 p-3 text-xs" data-testid="swarm-output-row">
                <div className="flex min-w-0 items-center gap-2">
                  <WorkerStatePill health={health} worker={worker} />
                  <Button
                    variant="link"
                    className="h-auto min-w-0 flex-1 shrink justify-start p-0 text-sm font-medium text-foreground"
                    onClick={() => onSelectWorker(worker.uuid)}
                    title={worker.goal}
                    data-testid="swarm-row-goal"
                  >
                    <span className="truncate">{worker.goal}</span>
                  </Button>
                  <span className="ml-auto shrink-0 text-muted-foreground">{workerDuration(worker, now, f)}</span>
                </div>
                <WorkerExecutorCell worker={worker} mode={run.mode} />
                {delivery ? (
                  <>
                    <p className={cn("line-clamp-3 text-muted-foreground", WRAP)}>{plainPreview(delivery.summary)}</p>
                    <DeliveryCapabilityNote attempt={worker.attempts.find(row => row.attempt === delivery.attempt)} />
                  </>
                ) : worker.failureReason ? (
                  <>
                    <p className={cn("line-clamp-3 text-destructive", WRAP)} title={codeLabel(t, "reason", worker.failureReason)}>{t("worker.failedBecause", { reason: codeLabel(t, "reason", worker.failureReason) })}</p>
                    <DiagnosticBlock diagnostic={latestDiagnostic(events, worker.uuid)} compact />
                  </>
                ) : (
                  <p className="text-muted-foreground">{t("worker.noOutput")}</p>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

// ===== Progress (run still going) =====

function latestProgress(events: SwarmRunEventDTO[], workerUuid: string): SwarmRunEventDTO | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.workerUuid === workerUuid && e.type === "progress" && payloadString(e.payload, "text")) return e;
  }
  return null;
}

function ProgressPane({ openAgentSession, run, events, now, f, agent, onSelectWorker }: {
  openAgentSession: (() => void) | null;
  run: SwarmRunDetailDTO; events: SwarmRunEventDTO[]; now: number; f: SwarmFormat; agent: string; onSelectWorker: (uuid: string) => void;
}) {
  const t = useTranslations("swarm");
  const presence = useAgentPresenceOptional();
  const [planOpen, setPlanOpen] = useState(run.status === "pending_confirmation");
  const liveAt = useLiveAt(now);
  const clientType = presence?.connections.find((c) => c.agentUuid === run.mainAgentUuid)?.clientType ?? null;

  if (run.status === "requested") {
    const expiresIn = f.until(new Date(Date.parse(run.createdAt) + REQUEST_EXPIRY_MS).toISOString(), now);
    return (
      <div className="flex min-w-0 flex-col gap-4 p-5" data-testid="swarm-progress">
        <section className={cn(SWARM_CALLOUT.NEUTRAL, "flex flex-col gap-2 p-3 text-xs")} data-testid="swarm-request-card">
          <p className="flex items-center gap-1.5 font-semibold text-foreground">
            <Hourglass className="h-3.5 w-3.5" />
            {t("progress.waiting", { agent })}
          </p>
          {executorPresence(run.mainAgentUuid, null, presence) === false && <div><p>{t("ux.mainOffline")}</p>{openAgentSession && <Button size="sm" variant="link" onClick={openAgentSession}>{t("ux.session")}</Button>}</div>}
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="font-medium">{t("request.goalLabel")}</dt>
            <dd className={cn("whitespace-pre-wrap text-foreground", WRAP)} data-testid="swarm-request-goal">{run.requestGoal}</dd>
            <dt className="font-medium">{t("request.tier")}</dt>
            <dd className="text-foreground" data-testid="swarm-request-tier-value">{budgetTierLabel(t, run.budgetTier)}</dd>
            {expiresIn && (
              <>
                <dt className="font-medium">{t("progress.expires")}</dt>
                <dd className="text-foreground" data-testid="swarm-request-expiry">{t("progress.expiresIn", { duration: expiresIn })}</dd>
              </>
            )}
          </dl>
        </section>
      </div>
    );
  }

  const finishing = run.status === "aggregating";
  const completedAt = [...events].reverse().find((e) => e.type === "completed")?.createdAt ?? null;
  const autoFinalizeIn = finishing && completedAt
    ? f.until(new Date(Date.parse(completedAt) + AGGREGATION_TTL_MS).toISOString(), now)
    : null;
  const planExpiresIn = run.status === "pending_confirmation"
    ? f.until(new Date(Date.parse(run.updatedAt ?? run.createdAt) + PLAN_EXPIRY_MS).toISOString(), now)
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-5 p-5" data-testid="swarm-progress">
      {finishing && (
        <p className={cn(SWARM_CALLOUT.NEUTRAL, "px-3 py-2 text-xs", WRAP)} data-testid="swarm-finishing">
          {t("ux.summarising")}
          {autoFinalizeIn && <>{t("sep")}{t("progress.autoFinalizeIn", { duration: autoFinalizeIn })}</>}
        </p>
      )}
      {planExpiresIn && <p className="text-xs text-muted-foreground">{t("progress.planExpiresIn", { duration: planExpiresIn })}</p>}

      {run.status !== "pending_confirmation" && run.workers.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t("progress.latest")}</h3>
          <div className="flex min-w-0 flex-col divide-y divide-border rounded-md border border-border bg-card">
            {run.workers.map((worker) => {
              const health = deriveWorkerState(worker, presence?.connections ?? null, liveAt);
              const progress = latestProgress(events, worker.uuid);
              const delivery = acceptedDelivery(run, worker);
              let line: string;
              if (delivery) line = plainPreview(delivery.summary);
              else if (worker.failureReason) line = t("worker.failedBecause", { reason: codeLabel(t, "reason", worker.failureReason) });
              else if (health.reason) line = t(`attention.${health.reason}`, { executor: worker.executorName ?? worker.executorAgentUuid ?? t("agents.group.main") });
              else if (progress) line = payloadString(progress.payload, "text") ?? "";
              else line = t(health.state === "queued" ? "progress.queued" : "progress.working");
              return (
                <div key={worker.uuid} className="flex min-w-0 flex-col gap-1 p-3 text-xs" data-testid="swarm-progress-row">
                  <div className="flex min-w-0 items-center gap-2">
                    <WorkerStatePill health={health} worker={worker} />
                    <Button
                      variant="link"
                      className="h-auto min-w-0 flex-1 shrink justify-start p-0 text-sm font-medium text-foreground"
                      onClick={() => onSelectWorker(worker.uuid)}
                      title={worker.goal}
                      data-testid="swarm-row-goal"
                    >
                      <span className="truncate">{worker.goal}</span>
                    </Button>
                    {health.retries > 0 && <Badge variant="outline" className="text-[10px]">{t("worker.retried", { count: health.retries })}</Badge>}
                    <span className="ml-auto shrink-0 text-muted-foreground">{progress ? f.ago(progress.createdAt, now) : workerDuration(worker, now, f)}</span>
                  </div>
                  <WorkerExecutorCell worker={worker} mode={run.mode} />
                  <p className={cn("line-clamp-2 text-muted-foreground", WRAP)} title={line}>{line}</p>
                  {delivery && <DeliveryCapabilityNote attempt={worker.attempts.find(row => row.attempt === delivery.attempt)} />}
                  {worker.failureReason && <DiagnosticBlock diagnostic={latestDiagnostic(events, worker.uuid)} compact />}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <Collapsible open={planOpen} onOpenChange={setPlanOpen}>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group -ml-2 h-8 w-fit gap-1 px-2 text-sm font-semibold text-foreground" data-testid="swarm-plan-toggle">
            <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
            {t("progress.plan")}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">
          <PlanSummary
            plan={planSummaryFromRun(run)}
            clientType={clientType}
            planVersion={run.planVersion}
            executorsChanged={needsReconfirmation(run, events)}
          />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

// ===== Worker =====

function WorkerPane({ run, worker, events, now, f, revokedAccess, onCancelWorker }: {
  run: SwarmRunDetailDTO; worker: SwarmWorkerDTO; events: SwarmRunEventDTO[]; now: number; f: SwarmFormat;
  revokedAccess: RevokedMergeAccessState; onCancelWorker: () => void;
}) {
  const t = useTranslations("swarm");
  const presence = useAgentPresenceOptional();
  const modal = useSwarmModalOptional();
  const liveAt = useLiveAt(now);
  const health = deriveWorkerState(worker, presence?.connections ?? null, liveAt);
  const delivery = acceptedDelivery(run, worker);
  const current = currentAttemptOf(worker);
  const progress = latestProgress(events, worker.uuid);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const active = !TERMINAL_WORKER.has(worker.status) && !isTerminalRunStatus(run.status);

  const sessionUuid = current?.daemonSessionUuid ?? null;
  const openSession = presence && sessionUuid
    ? () => {
      const connection = current?.connectionUuid ? presence.connections.find((c) => c.uuid === current.connectionUuid) ?? null : null;
      modal?.closeSwarmRun();
      presence.openChatForActiveSession({
        sessionUuid,
        ideaUuid: run.rootIdeaUuid,
        agentUuid: connection?.agentUuid ?? run.mainAgentUuid,
        originConnectionUuid: current?.connectionUuid ?? null,
        activities: new Set(),
        agentName: connection?.agentName ?? null,
        host: connection?.host ?? null,
        cwd: connection?.cwd ?? null,
        connectionAvailable: !!connection,
        canOpen: true,
      });
    }
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-5 p-5" data-testid="swarm-worker-detail">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t("workerLabel", { index: worker.index })}</span>
          <WorkerStatePill health={health} worker={worker} />
          {health.retries > 0 && <Badge variant="outline" className="text-[10px]" data-testid="swarm-retried">{t("worker.retried", { count: health.retries })}</Badge>}
          {workerDuration(worker, now, f) && <span className="tabular-nums">{workerDuration(worker, now, f)}</span>}
        </div>
        <h3 className={cn("whitespace-pre-wrap text-base font-semibold text-foreground", WRAP)} data-testid="swarm-worker-goal">{worker.goal}</h3>
        <p className={cn("text-xs text-muted-foreground", WRAP)}>{t("planSummary.expects", { output: worker.expectedOutput })}</p>
        <WorkerExecutorCell worker={worker} mode={run.mode} className="pt-1" />
        {health.reason && <p className={cn(SWARM_CALLOUT.AMBER, "mt-1 px-3 py-2 text-xs", WRAP)}>{t(`attention.${health.reason}`, { executor: worker.executorName ?? worker.executorAgentUuid ?? t("agents.group.main") })}</p>}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {openSession ? (
            <Button size="sm" variant="outline" onClick={openSession} data-testid="swarm-open-session">
              <MessagesSquare className="mr-1.5 h-3.5 w-3.5" />
              {t("worker.openSession")}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground" data-testid="swarm-no-session">{t("worker.noSession")}</span>
          )}
          {active && (
            <Button size="sm" variant="ghost" className="text-destructive" onClick={onCancelWorker} data-testid="swarm-cancel-worker">
              {t("cancel.worker")}
            </Button>
          )}
        </div>
      </div>

      {worker.revokedBranch && <RevokedBranchCallout run={run} worker={worker} access={revokedAccess} />}

      <section className="flex min-w-0 flex-col gap-2" data-testid="swarm-worker-output">
        <h4 className="text-sm font-semibold text-foreground">{t("worker.output")}</h4>
        {delivery ? (
          <div className={cn("rounded-md border border-border bg-card p-3 text-sm text-foreground", MARKDOWN_LISTS, MARKDOWN_WRAP)} data-testid="swarm-worker-output-body">
            {delivery.outcome !== "succeeded" && <Badge className={cn(SWARM_PILL.RED, "mb-2")}>{t("worker.reportedFailure")}</Badge>}
            <MarkdownContent>{delivery.summary}</MarkdownContent>
            <DeliveryCapabilityNote attempt={worker.attempts.find(row => row.attempt === delivery.attempt)} />
          </div>
        ) : worker.failureReason ? (
          <div className={cn(SWARM_CALLOUT.RED, "flex min-w-0 flex-col gap-1.5 px-3 py-2 text-xs", WRAP)}>
            <p>{t("worker.failedBecause", { reason: codeLabel(t, "reason", worker.failureReason) })}</p>
            <DiagnosticBlock diagnostic={latestDiagnostic(events, worker.uuid)} />
          </div>
        ) : (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <p>{t(TERMINAL_WORKER.has(worker.status) ? "worker.noOutput" : "worker.stillWorking")}</p>
            {progress && (
              <p className={cn("rounded-md border border-border bg-card px-3 py-2 text-foreground", WRAP)} data-testid="swarm-worker-progress">
                {t("worker.latestProgress", { text: payloadString(progress.payload, "text") ?? "", ago: f.ago(progress.createdAt, now) })}
              </p>
            )}
          </div>
        )}
      </section>

      <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group -ml-2 h-8 w-fit gap-1 px-2 text-muted-foreground hover:text-foreground" data-testid="swarm-worker-details-toggle">
            <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
            {t("details.title")}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="flex min-w-0 flex-col gap-4 pt-2" data-testid="swarm-worker-details">
          <WorkerDetails run={run} worker={worker} events={events} now={now} f={f} />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

const LIVENESS_CLASS: Record<Liveness, string> = {
  awaiting_receipt: SWARM_PILL.GREY,
  awaiting_ack: SWARM_PILL.AMBER,
  alive: SWARM_PILL.BLUE,
  stalled: SWARM_PILL.RED,
  ended: SWARM_PILL.GREY,
};

const ATTEMPT_NOTABLE = new Set([
  "delivery_rejected_stale", "late_exit", "delivery_late", "heartbeat_stalled", "attempt_lost", "attempt_timed_out",
  "worktree_busy", "delivery_unverified", "delivery_verified", "retry",
]);

function WorkerDetails({ run, worker, events, now, f }: {
  run: SwarmRunDetailDTO; worker: SwarmWorkerDTO; events: SwarmRunEventDTO[]; now: number; f: SwarmFormat;
}) {
  const t = useTranslations("swarm");
  const list = useListFormat();
  const usage = run.workerUsage?.[worker.uuid];
  const attempts = [...worker.attempts].sort((a, b) => b.attempt - a.attempt);
  const delivery = acceptedDelivery(run, worker);
  return (
    <>
      {attempts.length === 0 && <p className="text-xs text-muted-foreground">{t("worker.noAttempts")}</p>}
      {attempts.map((attempt) => (
        <AttemptCard
          key={attempt.uuid}
          attempt={attempt}
          current={attempt.attempt === worker.currentAttempt}
          deliveries={run.deliveries.filter((d) => d.workerUuid === worker.uuid && d.attempt === attempt.attempt)}
          events={events.filter((e) => e.workerUuid === worker.uuid && e.attempt === attempt.attempt && ATTEMPT_NOTABLE.has(e.type))}
          diagnostic={latestDiagnostic(events, worker.uuid, attempt.attempt)}
          now={now}
          f={f}
        />
      ))}

      <section className={cn("flex flex-col gap-1 rounded-md border border-border p-3 text-[11px] text-muted-foreground", WRAP)} data-testid="swarm-usage-breakdown">
        <p className="text-xs font-medium text-foreground">{t("details.tokens")}</p>
        {usage ? (
          <>
            <p className="tabular-nums">{t("details.budgetCounted", { tokens: f.number(budgetCounted(usage)) })}</p>
            <p className="tabular-nums">
              {t("details.usageBreakdown", {
                input: f.number(usage.knownInputTokens),
                output: f.number(usage.knownOutputTokens),
                cacheRead: f.number(usage.knownCacheReadTokens),
                cacheWrite: f.number(usage.knownCacheCreationTokens),
              })}
            </p>
            {usage.unreportedTurns > 0 && <p>{t("details.unreportedNote", { count: usage.unreportedTurns })}</p>}
          </>
        ) : (
          <p>{t("details.noUsage")}</p>
        )}
        <p>{t("details.caps", { tokens: f.number(run.workerBudgetTokens), usd: run.workerBudgetUsd !== null ? f.usd(run.workerBudgetUsd) : t("none") })}</p>
      </section>

      {(run.mode === "writable" || worker.branch) && (
        <section className={cn("flex flex-col gap-1 rounded-md border border-border p-3 text-[11px] text-muted-foreground", WRAP)} data-testid="swarm-git-details">
          <p className="text-xs font-medium text-foreground">{t("details.git")}</p>
          <Kv k={t("details.branch")} v={worker.branch ?? t("none")} />
          <Kv k={t("details.commit")} v={delivery?.commitSha ? delivery.commitSha.slice(0, 12) : t("none")} />
          {delivery?.shaVerification && <Kv k={t("details.shaCheck")} v={enumLabel(t, "codes.shaVerification", delivery.shaVerification)} />}
          <Kv k={t("details.worktree")} v={worker.worktreeState ? codeLabel(t, "worktree", worker.worktreeState) : t("none")} />
          {worker.worktreePath && <Kv k={t("details.path")} v={worker.worktreePath} />}
          {worker.writeScope.length > 0 && <Kv k={t("plan.writeScope")} v={list(worker.writeScope)} />}
        </section>
      )}
    </>
  );
}

function AttemptCard({ attempt, current, deliveries, events, diagnostic, now, f }: {
  attempt: SwarmAttemptDTO; current: boolean; deliveries: SwarmDeliveryDTO[]; events: SwarmRunEventDTO[];
  diagnostic: ExitDiagnostic | null; now: number; f: SwarmFormat;
}) {
  const t = useTranslations("swarm");
  const presence = useAgentPresenceOptional();
  const [open, setOpen] = useState(current);
  const connection = attempt.connectionUuid ? presence?.connections.find((c) => c.uuid === attempt.connectionUuid) ?? null : null;
  const reported = payloadString(attempt, "executionCapability");
  const capability = reported && ["none", "restricted", "unrestricted"].includes(reported) ? reported : "unconfirmed";
  const liveness = attemptLiveness(attempt, useLiveAt(now));
  const accepted = deliveries.find((d) => d.accepted) ?? null;
  const late = deliveries.filter((d) => !d.accepted);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <section className="flex min-w-0 flex-col gap-3 rounded-md border border-border bg-card p-3" data-testid="swarm-attempt">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group -m-1 h-7 w-fit min-w-0 max-w-full shrink gap-2 px-1">
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-data-[state=open]:rotate-90" />
            <span className="text-sm font-medium text-foreground">{t("worker.attempt", { attempt: attempt.attempt })}</span>
            <Badge className={attemptStatusClass(attempt.status)}>{enumLabel(t, "attemptStatus", attempt.status)}</Badge>
            {current && <Badge variant="outline">{t("worker.current")}</Badge>}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="flex min-w-0 flex-col gap-3">
          <Badge variant="secondary" className="w-fit" data-testid="swarm-attempt-capability">{t("labelValue", { label: t("execution.label"), value: t(`execution.level.${capability}`) })}</Badge>
          {/* Three separate signals — never one combined dot. */}
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-3">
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
                  <span className="text-[11px] text-muted-foreground">{t("signal.lastSeen", { ago: f.ago(connection.lastSeenAt, now) })}</span>
                </>
              )}
            </Signal>
            <Signal title={t("signal.liveness")} testId="swarm-signal-liveness">
              <Badge className={LIVENESS_CLASS[liveness]} data-liveness={liveness}>{t(`liveness.${liveness}`)}</Badge>
              {attempt.ackAt && <span className="text-[11px] text-muted-foreground">{t("signal.lastHeartbeat", { ago: f.ago(attempt.lastHeartbeatAt ?? attempt.ackAt, now) })}</span>}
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

          <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-muted-foreground sm:grid-cols-4 [&>*]:min-w-0">
            <Kv k={t("details.receivedAt")} v={f.time(attempt.receivedAt)} />
            <Kv k={t("details.startedAt")} v={f.time(attempt.ackAt)} />
            <Kv k={t("details.lastHeartbeatAt")} v={f.time(attempt.lastHeartbeatAt)} />
            <Kv k={t("details.deadlineAt")} v={f.time(attempt.deadlineAt)} />
            <Kv k={t("execution.label")} v={t(`execution.level.${capabilityKey(attempt)}`)} />
            <Kv k={t("details.readonlyEnforcement")} v={codeLabel(t, "readonly", attempt.readonlyEnforcement)} />
            <Kv k={t("details.budgetEnforcement")} v={codeLabel(t, "budget", attempt.budgetEnforcement)} />
            <Kv k={t("details.credentialIsolation")} v={codeLabel(t, "isolation", attempt.credentialIsolation)} />
            <Kv k={t("details.endedAt")} v={f.time(attempt.endedAt)} />
          </dl>
          {attempt.failureReason && <p className={cn("text-xs text-destructive", WRAP)}>{t("worker.failedBecause", { reason: codeLabel(t, "reason", attempt.failureReason) })}</p>}
          {diagnostic && <DiagnosticBlock diagnostic={diagnostic} />}

          {late.map((d) => (
            <div key={d.uuid} className="min-w-0 rounded-md border border-dashed border-border p-2 text-xs opacity-80" data-testid="swarm-delivery">
              <Badge className={cn(SWARM_PILL.AMBER, "mb-1")}>{t("delivery.lateOne")}</Badge>
              <p className={cn("line-clamp-4 whitespace-pre-wrap text-foreground", WRAP)}>{d.summary}</p>
              <DeliveryCapabilityNote attempt={attempt} />
            </div>
          ))}

          {events.length > 0 && (
            <ul className="flex min-w-0 flex-col gap-1" data-testid="swarm-attempt-events">
              {events.map((e) => {
                const line = eventLine(t, e.payload);
                return (
                  <li key={e.seq} className="flex min-w-0 items-center gap-2 text-xs">
                    <Badge className={eventToneClass(e.type)}>{enumLabel(t, "eventType", e.type)}</Badge>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{f.time(e.createdAt)}</span>
                    {line && <span className="min-w-0 truncate text-muted-foreground" title={line}>{line}</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** The redacted exit diagnostic: exit code, signal, reason and the (redacted) error summary. */
function DiagnosticBlock({ diagnostic, compact = false }: { diagnostic: ExitDiagnostic | null; compact?: boolean }) {
  const t = useTranslations("swarm");
  if (!diagnostic) return null;
  const facts = [
    diagnostic.exitCode !== null ? t("diagnostic.exitCode", { code: diagnostic.exitCode }) : null,
    diagnostic.signal ? t("diagnostic.signal", { signal: diagnostic.signal }) : null,
    diagnostic.reason ? codeLabel(t, "reason", diagnostic.reason) : null,
  ].filter((x): x is string => !!x);
  return (
    <div className={cn("flex min-w-0 flex-col gap-1 text-[11px]", WRAP)} data-testid="swarm-diagnostic">
      <p className="font-medium text-foreground">
        {t("diagnostic.title")}
        {facts.length > 0 && <span className="font-normal text-muted-foreground">{t("sep")}{facts.join(t("sep"))}</span>}
      </p>
      {diagnostic.summary && (
        <pre
          className={cn(
            "min-w-0 whitespace-pre-wrap rounded bg-secondary px-2 py-1 font-mono text-[11px] text-foreground [overflow-wrap:anywhere]",
            compact && "line-clamp-2",
          )}
          title={compact ? diagnostic.summary : undefined}
          data-testid="swarm-diagnostic-summary"
        >
          {diagnostic.summary}
        </pre>
      )}
    </div>
  );
}

/** The run-level "Allow merge" access: fetched once per run (not per worker), refreshed on relevant events. */
export interface RevokedMergeAccessState {
  error: string | null;
  canConfirm: boolean;
  branches: Map<string, RetainedBranchState>;
  refresh: () => void;
}

const REVOKED_BRANCH_EVENTS = new Set(["executor_revoked", "revoked_branch_head", "revoked_branch_unverified", "revoked_merge_authorized"]);

function useRevokedMergeAccess(run: SwarmRunDetailDTO | null, events: SwarmRunEventDTO[]): RevokedMergeAccessState {
  const [error, setError] = useState<string | null>(null);
  const [canConfirm, setCanConfirm] = useState(false);
  const [branches, setBranches] = useState<Map<string, RetainedBranchState>>(() => new Map());
  const [nonce, setNonce] = useState(0);
  const runUuid = run?.uuid ?? null;
  const hasRevoked = !!run?.workers.some((w) => w.revokedBranch);
  // Re-read only when a retained-branch event arrives (head reported, merge allowed, …).
  const relevant = events.filter((e) => REVOKED_BRANCH_EVENTS.has(e.type)).length;

  useEffect(() => {
    if (!runUuid || !hasRevoked) return;
    let cancelled = false;
    void fetchRevokedMergeAccess(runUuid).then((r) => {
      if (cancelled) return;
      setError(r.ok ? null : r.code);
      if (!r.ok) return;
      setCanConfirm(r.data.canConfirm);
      setBranches(new Map((r.data.branches ?? []).map((b) => [b.workerUuid, b])));
    });
    return () => {
      cancelled = true;
    };
  }, [runUuid, hasRevoked, relevant, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  return useMemo(() => ({ canConfirm, branches, refresh, error }), [canConfirm, branches, refresh, error]);
}

/**
 * A writable branch of an executor whose access was revoked after it started: kept pending
 * verification. Once the executor's daemon reports the branch's final commit, the main agent's
 * owner may "Allow merge" of exactly that commit. That only records the authorisation; the main
 * agent merges the commit itself when it finalizes the run (`confirmRevokedMerge: true`).
 */
function RevokedBranchCallout({ run, worker, access }: { run: SwarmRunDetailDTO; worker: SwarmWorkerDTO; access: RevokedMergeAccessState }) {
  const t = useTranslations("swarm");
  const [allowedSha, setAllowedSha] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const branch = access.branches.get(worker.uuid) ?? null;
  const sha = branch?.verifiedSha ?? null;
  const confirmed = !!branch?.authorized || (!!sha && allowedSha === sha);
  const merged = worker.worktreeState === "merged" || worker.worktreeState === "removed";
  const executor = worker.executorName ?? worker.executorAgentUuid ?? t("executor.unknown");
  const open_ = run.status === "running" || run.status === "aggregating";
  const mergeable = !!sha && branch?.hasCommits !== false;

  const confirm = async () => {
    if (inFlight.current || !sha) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await confirmRevokedMerge(run.uuid, worker.uuid, sha);
      if (result.ok) {
        setAllowedSha(result.data.sha);
        setOpen(false);
        toast.success(t("revoked.confirmed"));
      } else {
        toast.error(swarmErrorText(t, result.code));
      }
      access.refresh();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <section className={cn(SWARM_CALLOUT.AMBER, "flex min-w-0 flex-col gap-2 px-3 py-2 text-xs", WRAP)} data-testid="swarm-revoked-branch">
      <p className="font-medium">{t("revoked.title", { executor })}</p>
      <p>{t("revoked.description", { executor, worker: t("workerLabel", { index: worker.index }), branch: worker.branch ?? t("none") })}</p>
      {!merged && !access.error && (
        <p data-testid="swarm-revoked-sha">
          {sha
            ? branch?.hasCommits === false ? t("revoked.noCommits") : t("revoked.verifiedSha", { sha: sha.slice(0, 12) })
            : t("revoked.pending")}
        </p>
      )}
      {!merged && <p className="text-muted-foreground" data-testid="swarm-revoked-finalize-note">{t("revoked.finalizeNote")}</p>}
      {access.error ? <SwarmRetry message={swarmErrorText(t, access.error)} onRetry={access.refresh} /> : merged ? null : confirmed ? (
        <Badge variant="secondary" className="w-fit" data-testid="swarm-revoked-confirmed">{t("revoked.confirmedBadge")}</Badge>
      ) : access.canConfirm && open_ && mergeable ? (
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setOpen(true)} data-testid="swarm-revoked-merge">
          {t("revoked.merge")}
        </Button>
      ) : !mergeable ? null : (
        <p className="text-muted-foreground" data-testid="swarm-revoked-owner-only">{t(access.canConfirm ? "revoked.closed" : "revoked.ownerOnly")}</p>
      )}
      <AlertDialog open={open} onOpenChange={(o) => !o && !busy && setOpen(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("revoked.confirmTitle", { executor })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("revoked.confirmDescription", { sha: sha ?? t("none") })} {t("ux.keepHint")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t("revoked.keep")}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={(e) => { e.preventDefault(); void confirm(); }} data-testid="swarm-revoked-merge-confirm">
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t("revoked.merge")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function Signal({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md bg-secondary/60 p-2" data-testid={testId}>
      <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

function capabilityKey(attempt?: SwarmAttemptDTO) {
  const value = payloadString(attempt, "executionCapability");
  return value === "none" || value === "restricted" || value === "unrestricted" ? value : "unconfirmed";
}

function DeliveryCapabilityNote({ attempt }: { attempt?: SwarmAttemptDTO }) {
  const t = useTranslations("swarm");
  const capability = capabilityKey(attempt);
  if (capability === "unrestricted") return null;
  return <p className="text-xs text-muted-foreground" data-testid="swarm-delivery-note">{t(`execution.note.${capability}`)}</p>;
}

function Kv({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt>{k}</dt>
      <dd className={cn("font-mono text-foreground", WRAP)}>{v}</dd>
    </div>
  );
}

// ===== Activity =====

/** One plain-language sentence for a notable event (no infrastructure terms). */
export function activitySentence(t: T, event: SwarmRunEventDTO, workerIndex: number | undefined, list: (items: string[]) => string): string {
  const worker = workerIndex !== undefined ? t("workerLabel", { index: workerIndex }) : t("aWorker");
  const reasonCode = payloadString(event.payload, "reason");
  if (event.type === "executor_revoked" || event.type === "candidate_revoked") {
    const name = payloadString(event.payload, "executorAgentName") ?? payloadString(event.payload, "executorAgentUuid");
    if (name) {
      const indexes = (event.payload as { workerIndexes?: unknown }).workerIndexes;
      return event.type === "executor_revoked" && Array.isArray(indexes) && indexes.length
        ? t("execution.executorRevoked", { name, workers: list(indexes.map(String)) }) : t("execution.candidateRevoked", { name });
    }
  }
  const key = `activity.${event.type}`;
  const text = t.has(key) ? t(key, { worker }) : enumLabel(t, "eventType", event.type);
  if (reasonCode && ["retry", "worker_failed", "worker_cancelled", "attempt_lost", "attempt_timed_out", "cancelled", "worktree_retained"].includes(event.type)) {
    return t("activity.withReason", { text, reason: codeLabel(t, "reason", reasonCode) });
  }
  return text;
}

function ActivityPanel({ open, onOpenChange, events, workers, f }: {
  open: boolean; onOpenChange: (open: boolean) => void; events: SwarmRunEventDTO[]; workers: SwarmWorkerDTO[]; f: SwarmFormat;
}) {
  const t = useTranslations("swarm");
  const list = useListFormat();
  const [all, setAll] = useState(false);
  const indexOf = new Map(workers.map((w) => [w.uuid, w.index]));
  const notable = events.filter((e) => NOTABLE_EVENTS.has(e.type));
  const shown = [...(all ? events : notable)].reverse();

  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="flex min-w-0 shrink-0 flex-col border-t border-border">
      <div className="flex min-w-0 items-center gap-2 px-5 py-2">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="group -ml-2 h-8 gap-1.5 px-2 text-sm font-medium text-foreground" data-testid="swarm-activity-toggle">
            <ChevronRight className="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" />
            <ActivityIcon className="h-4 w-4 text-muted-foreground" />
            {t("activityPanel.title", { count: notable.length })}
          </Button>
        </CollapsibleTrigger>
        {open && (
          <div className="ml-auto flex items-center gap-2">
            <Switch id="swarm-activity-all" checked={all} onCheckedChange={setAll} data-testid="swarm-activity-all" />
            <Label htmlFor="swarm-activity-all" className="text-xs font-normal text-muted-foreground">{t("activityPanel.showAll")}</Label>
          </div>
        )}
      </div>
      <CollapsibleContent>
        <ScrollArea className={cn("h-[30vh] min-w-0 border-t border-border", SCROLL_Y)} data-testid="swarm-activity-scroll">
          {shown.length === 0 ? (
            <p className="p-5 text-sm text-muted-foreground">{t("activityPanel.empty")}</p>
          ) : all ? (
            <ol className="flex flex-col divide-y divide-border px-3 py-1" data-testid="swarm-event-log">
              {shown.map((event) => {
                const detail = eventLine(t, event.payload);
                const worker = event.workerUuid ? indexOf.get(event.workerUuid) : undefined;
                return (
                  <li key={event.seq} className="flex min-w-0 flex-col gap-1 px-2 py-2 text-xs" data-seq={event.seq} data-testid="swarm-event">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Badge className={eventToneClass(event.type)}>{enumLabel(t, "eventType", event.type)}</Badge>
                      {worker !== undefined && (
                        <span className="text-muted-foreground">
                          {event.attempt
                            ? t("activityPanel.workerAttempt", { index: worker, attempt: event.attempt })
                            : t("workerLabel", { index: worker })}
                        </span>
                      )}
                      <span className="min-w-0 max-w-full truncate text-foreground" title={event.actorLabel}>{event.actorLabel}</span>
                      <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">{f.dateTime(event.createdAt)}</span>
                    </div>
                    {detail && <p className={cn("line-clamp-4 whitespace-pre-wrap text-muted-foreground", WRAP)} title={detail}>{detail}</p>}
                  </li>
                );
              })}
            </ol>
          ) : (
            <ol className="flex flex-col px-5 py-2" data-testid="swarm-activity">
              {shown.map((event) => (
                <li key={event.seq} className="flex min-w-0 items-start gap-3 py-1.5 text-xs" data-seq={event.seq} data-testid="swarm-activity-item">
                  <span className={cn("mt-1 h-2 w-2 shrink-0 rounded-full", eventDotClass(event.type))} aria-hidden="true" />
                  <span className={cn("flex-1 text-foreground", WRAP)}>{activitySentence(t, event, event.workerUuid ? indexOf.get(event.workerUuid) : undefined, list)}</span>
                  <span className="shrink-0 text-muted-foreground tabular-nums" title={f.dateTime(event.createdAt)}>{f.time(event.createdAt)}</span>
                </li>
              ))}
            </ol>
          )}
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  );
}
