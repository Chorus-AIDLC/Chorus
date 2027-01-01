"use client";

import { SwarmMark } from "@/components/swarm/swarm-mark";

// Client list for the global Pending page (openspec add-pending-actions-view D10).
// Filters: project Select + type-group Tabs. Each row shows type, title link,
// reason, actor, waiting duration, impact chips, evidence links and the actions
// the viewer may perform (the service already filtered `actions` by the
// project editor role, D5b). Mutating actions open a confirm dialog with the
// approval / acceptance scope (D7) and submit the version the user saw (D6).

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Bot, User, Inbox, Clock, ExternalLink, Check, X, RotateCcw, MessageSquareMore, MonitorPlay, Loader2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { ApprovalScope, AcceptanceScope } from "@/components/approval-scope";
import { VerifyTaskDialog } from "@/components/verify-task-dialog";
import type { ApprovalScopeData, AcceptanceScopeData } from "@/lib/approval-scope";
import { elapsedBucket } from "@/lib/pending-time";
import { authFetch } from "@/lib/auth-client";
import { usePendingCount } from "@/contexts/pending-count-context";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import type { PendingItem, PendingItemType, PendingActionKind } from "@/services/pending-actions.service";
import {
  approveProposalFromPending,
  rejectProposalFromPending,
  verifyTaskFromPending,
  reopenTaskFromPending,
  getProposalScopeAction,
  getTaskAcceptanceScopeAction,
  confirmSwarmPlanFromPending,
  cancelSwarmPlanFromPending,
  type PendingActionResult,
} from "./actions";
import { fetchSwarmEligibility, fetchSwarmRun, newIdempotencyKey, replaySwarmEvents, swarmErrorText, swarmEventsCaughtUp } from "@/components/swarm/swarm-client";
import { needsReconfirmation } from "@/components/swarm/executor-chip";
import { STREAM_RESET_EVENT, useDashboardEventsOptional } from "@/contexts/dashboard-event-context";
import { useSwarmModalOptional } from "@/components/swarm/swarm-modal-context";
import { PlanSummary, planSummaryFromRun } from "@/components/swarm/plan-summary";
import { SwarmRetry } from "@/components/swarm/swarm-retry";
import { SwarmStatusBadge } from "@/components/swarm/swarm-status-badge";
import { SWARM_CONFIRM_BUTTON, SWARM_TONE } from "@/components/swarm/swarm-status";
import type { SwarmRunDetailDTO, SwarmRunEventDTO, SwarmTargetType } from "@/services/swarm-run.types";

export type PendingTab = "all" | "approvals" | "elaboration" | "execution";

// Mirrors PENDING_TYPE_GROUPS in the service (value import would pull prisma
// into the client bundle).
const TAB_TYPES: Record<Exclude<PendingTab, "all">, PendingItemType[]> = {
  approvals: ["proposal_pending", "task_to_verify", "swarm_plan_pending"],
  elaboration: ["elaboration_pending"],
  execution: ["exec_interrupted", "exec_failed_turn", "agent_offline"],
};
const TABS: PendingTab[] = ["all", "approvals", "elaboration", "execution"];
const ALL_PROJECTS = "__all__";

// Status pills: light hue + dark: pair (CLAUDE.md dark-theme rules).
const TYPE_BADGE_CLASS: Record<PendingItemType, string> = {
  proposal_pending: "bg-[#E3F2FD] text-[#1565C0] dark:bg-[#132536] dark:text-[#7DB8F0]",
  task_to_verify: "bg-[#F3E5F5] text-[#7B1FA2] dark:bg-[#2A1830] dark:text-[#CE93D8]",
  elaboration_pending: "bg-[#FFF3E0] text-[#B26A00] dark:bg-[#33240f] dark:text-[#F0B860]",
  exec_interrupted: "bg-[#FFEBEE] text-[#C62828] dark:bg-[#331619] dark:text-[#F08078]",
  exec_failed_turn: "bg-[#FFEBEE] text-[#C62828] dark:bg-[#331619] dark:text-[#F08078]",
  agent_offline: "bg-[#ECEFF1] text-[#546E7A] dark:bg-[#22282b] dark:text-[#A7B6BE]",
  swarm_plan_pending: SWARM_TONE.needs_confirmation.pill,
};

// Optional ICU params get a sentinel so the select clause always resolves.
const REASON_DEFAULTS: Record<string, Record<string, string | number>> = {
  "pending.reason.execFailedTurn": { errorCode: "none", agentName: "" },
  "pending.reason.execInterrupted": { interruptedReason: "unknown", agentName: "" },
};

type DialogKind = "approve_proposal" | "reject_proposal" | "verify_task" | "reopen_task" | "confirm_swarm_plan" | "cancel_swarm_plan";
type SwarmDialogKind = "confirm_swarm_plan" | "cancel_swarm_plan";
// verify_task uses the shared VerifyTaskDialog, swarm plans use SwarmPlanPendingDialog;
// the rest use PendingActionDialog.
type NoteDialogKind = Exclude<DialogKind, "verify_task" | SwarmDialogKind>;
const DIALOG_KINDS = new Set<PendingActionKind>(["approve_proposal", "reject_proposal", "verify_task", "reopen_task", "confirm_swarm_plan", "cancel_swarm_plan"]);
const isSwarmKind = (kind: DialogKind): kind is SwarmDialogKind => kind === "confirm_swarm_plan" || kind === "cancel_swarm_plan";

export function filterPendingItems(items: PendingItem[], projectUuid: string | null, tab: PendingTab): PendingItem[] {
  return items.filter(
    (i) => (!projectUuid || i.projectUuid === projectUuid) && (tab === "all" || TAB_TYPES[tab].includes(i.type)),
  );
}

function entityHref(item: PendingItem): string {
  // Elaboration items deep-link into the idea panel's Elaboration tab.
  return item.type === "elaboration_pending" ? `${item.entity.href}?tab=elaboration` : item.entity.href;
}

interface PendingListProps {
  initialItems: PendingItem[];
  initialProjectUuid?: string | null;
}

export function PendingList({ initialItems, initialProjectUuid = null }: PendingListProps) {
  const t = useTranslations();
  const { generation, refresh: refreshCount } = usePendingCount();
  const [items, setItems] = useState<PendingItem[]>(initialItems);
  const [projectUuid, setProjectUuid] = useState<string | null>(initialProjectUuid);
  // A same-route navigation (e.g. clicking a digest notification while already on
  // /pending) re-renders with a new ?project= but keeps this client component
  // mounted, so adopt the new initial project when the prop changes.
  const [seenInitialProject, setSeenInitialProject] = useState(initialProjectUuid);
  if (initialProjectUuid !== seenInitialProject) {
    setSeenInitialProject(initialProjectUuid);
    setProjectUuid(initialProjectUuid);
  }
  const [tab, setTab] = useState<PendingTab>("all");
  const [dialog, setDialog] = useState<{ item: PendingItem; kind: DialogKind } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const reload = useCallback(async () => {
    try {
      const res = await authFetch("/api/pending");
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success && Array.isArray(data.data?.items)) {
        setItems(data.data.items);
        setNow(Date.now());
      }
    } catch {
      // Keep the current list; the next notification event retries.
    }
  }, []);

  // Re-fetch whenever the shell sees a notification SSE event (skip first render:
  // the server already provided the initial list).
  const firstGeneration = useRef(generation);
  useEffect(() => {
    if (generation === firstGeneration.current) return;
    void reload();
  }, [generation, reload]);

  // Keep waiting durations fresh.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const projects = useMemo(() => {
    const map = new Map<string, string>();
    for (const i of items) map.set(i.projectUuid, i.projectName);
    if (projectUuid && !map.has(projectUuid)) map.set(projectUuid, t("pending.filter.unknownProject"));
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items, projectUuid, t]);

  const projectItems = useMemo(() => filterPendingItems(items, projectUuid, "all"), [items, projectUuid]);
  const visible = useMemo(() => filterPendingItems(projectItems, null, tab), [projectItems, tab]);
  const tabCount = (value: PendingTab) => filterPendingItems(projectItems, null, value).length;

  const onDone = useCallback(() => {
    setDialog(null);
    void reload();
    refreshCount();
  }, [reload, refreshCount]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <Tabs value={tab} onValueChange={(v) => setTab(v as PendingTab)}>
          <TabsList>
            {TABS.map((value) => (
              <TabsTrigger key={value} value={value} data-testid={`pending-tab-${value}`}>
                {t(`pending.tabs.${value}`)}
                <span className="ml-1.5 text-xs text-muted-foreground tabular-nums">{tabCount(value)}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <Select
          value={projectUuid ?? ALL_PROJECTS}
          onValueChange={(v) => setProjectUuid(v === ALL_PROJECTS ? null : v)}
        >
          <SelectTrigger className="w-full md:w-[240px]" aria-label={t("pending.filter.project")}>
            <SelectValue placeholder={t("pending.filter.allProjects")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_PROJECTS}>{t("pending.filter.allProjects")}</SelectItem>
            {projects.map(([uuid, name]) => (
              <SelectItem key={uuid} value={uuid}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {visible.length === 0 ? (
        <Card data-testid="pending-empty">
          <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
            <Inbox className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">{t("pending.empty.title")}</p>
            <p className="text-xs text-muted-foreground">
              {items.length === 0 ? t("pending.empty.description") : t("pending.empty.filtered")}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {visible.map((item) => (
            <PendingRow
              key={item.key}
              item={item}
              now={now}
              onAction={(kind) => setDialog({ item, kind })}
            />
          ))}
        </div>
      )}

      {dialog?.kind === "verify_task" && (
        <VerifyTaskDialog
          open
          onOpenChange={(open) => !open && setDialog(null)}
          taskUuid={dialog.item.entity.uuid}
          taskTitle={dialog.item.entity.title}
          onConfirm={() => verifyTaskFromPending(dialog.item.entity.uuid, dialog.item.version)}
          onSuccess={() => {
            toast.success(t("pending.toast.verify_task"));
            onDone();
          }}
          onStale={() => {
            toast.warning(t("pending.stale"));
            onDone();
          }}
        />
      )}
      {dialog && isSwarmKind(dialog.kind) && (
        <SwarmPlanPendingDialog
          item={dialog.item}
          kind={dialog.kind}
          onOpenChange={(open) => !open && setDialog(null)}
          onDone={onDone}
        />
      )}
      {dialog && dialog.kind !== "verify_task" && !isSwarmKind(dialog.kind) && (
        <PendingActionDialog
          item={dialog.item}
          kind={dialog.kind as NoteDialogKind}
          onOpenChange={(open) => !open && setDialog(null)}
          onDone={onDone}
          onStale={onDone}
        />
      )}
    </div>
  );
}

// ===== Row =====

function PendingRow({ item, now, onAction }: { item: PendingItem; now: number; onAction: (kind: DialogKind) => void }) {
  const t = useTranslations();
  const presence = useAgentPresenceOptional();
  const swarmModal = useSwarmModalOptional();
  const waiting = elapsedBucket(item.waitingSince, now);
  const reasonParams = { ...(REASON_DEFAULTS[item.reason] ?? {}), ...(item.reasonParams ?? {}) };
  const ActorIcon = item.actor?.type === "agent" ? Bot : User;
  const chips = impactChips(item, t);

  return (
    <Card data-testid="pending-item" data-type={item.type} className="gap-0 py-0">
      <CardContent className="flex min-w-0 flex-col gap-2.5 p-4 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {item.type === "swarm_plan_pending" ? <SwarmStatusBadge health="needs_confirmation" label={t(`pending.type.${item.type}`)} /> : <Badge className={TYPE_BADGE_CLASS[item.type]}>{t(`pending.type.${item.type}`)}</Badge>}
          <span className="min-w-0 truncate text-muted-foreground" title={item.projectName}>{item.projectName}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground" title={item.waitingSince}>
            <Clock className="h-3.5 w-3.5" />
            {t(`pending.waiting.${waiting.key}`, waiting.params)}
          </span>
        </div>

        <Link href={entityHref(item)} className="text-sm font-medium text-foreground hover:text-primary hover:underline">
          {item.entity.title || t("pending.untitled")}
        </Link>

        <p className="text-sm text-muted-foreground">{t(item.reason, reasonParams)}</p>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {item.actor && (
            <span className="flex items-center gap-1">
              <ActorIcon className="h-3.5 w-3.5" />
              {t("pending.actor", { name: item.actor.name || t("pending.unknownActor") })}
            </span>
          )}
          {chips.map((chip) => (
            <Badge key={chip} variant="secondary" className="text-[11px]">
              {chip}
            </Badge>
          ))}
        </div>

        {item.evidence.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span className="text-muted-foreground">{t("pending.evidenceLabel")}</span>
            {item.evidence.map((ev, i) => (
              <Link
                key={`${ev.label}-${i}`}
                href={ev.href}
                className="flex items-center gap-1 text-primary hover:underline"
              >
                <ExternalLink className="h-3 w-3" />
                {t(ev.label)}
              </Link>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {item.actions.map((action) => {
            if (DIALOG_KINDS.has(action)) {
              return <ActionButton key={action} action={action as DialogKind} onClick={() => onAction(action as DialogKind)} />;
            }
            if (action === "answer_elaboration") {
              return (
                <Button key={action} asChild size="sm" className="gap-1.5">
                  <Link href={`${item.entity.href}?tab=elaboration`}>
                    <MessageSquareMore className="h-4 w-4" />
                    {t("pending.actions.answerElaboration")}
                  </Link>
                </Button>
              );
            }
            if (action === "open_session") {
              const agentUuid = item.actor?.type === "agent" ? item.actor.uuid : null;
              if (!presence || !agentUuid) return null;
              return (
                <Button
                  key={action}
                  size="sm"
                  variant="outline"
                  className="gap-1.5"
                  onClick={() => presence.openChatForAgent(agentUuid)}
                >
                  <MonitorPlay className="h-4 w-4" />
                  {t("pending.actions.openSession")}
                </Button>
              );
            }
            if (action === "open") {
              return (
                <Button key={action} asChild size="sm" variant="ghost" className="gap-1.5 text-muted-foreground">
                  <Link href={entityHref(item)}>{t("pending.actions.open")}</Link>
                </Button>
              );
            }
            return null;
          })}
          {item.swarmRun && swarmModal && (
            <Button
              size="sm"
              variant="ghost"
              className="gap-1.5 text-muted-foreground"
              onClick={() => swarmModal.openSwarmRun(item.swarmRun!.uuid)}
              data-testid="pending-open-swarm"
            >
              <SwarmMark className="h-4 w-4" />
              {t("pending.actions.openSwarm")}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function impactChips(item: PendingItem, t: ReturnType<typeof useTranslations>): string[] {
  const { impact } = item;
  const chips: string[] = [];
  if (impact.tasks !== undefined) chips.push(t("pending.impact.tasks", { count: impact.tasks }));
  if (impact.documents !== undefined) chips.push(t("pending.impact.documents", { count: impact.documents }));
  if (impact.unblockedTasks) chips.push(t("pending.impact.unblockedTasks", { count: impact.unblockedTasks }));
  if (impact.stalledItems) chips.push(t("pending.impact.stalledItems", { count: impact.stalledItems }));
  if (impact.ideaCanProceed) chips.push(t("pending.impact.ideaCanProceed"));
  if (impact.workers) chips.push(t("pending.impact.workers", { count: impact.workers }));
  return chips;
}

const ACTION_STYLE: Record<DialogKind, { icon: typeof Check; className: string; variant: "default" | "outline" }> = {
  approve_proposal: { icon: Check, variant: "default", className: "bg-[#5A9E6F] hover:bg-[#4A8E5F] text-white dark:bg-[#3F7A52] dark:hover:bg-[#4A8E5F]" },
  verify_task: { icon: Check, variant: "default", className: "bg-[#5A9E6F] hover:bg-[#4A8E5F] text-white dark:bg-[#3F7A52] dark:hover:bg-[#4A8E5F]" },
  reject_proposal: { icon: X, variant: "outline", className: "text-[#D32F2F] dark:text-[#F08078]" },
  reopen_task: { icon: RotateCcw, variant: "outline", className: "" },
  confirm_swarm_plan: { icon: SwarmMark, variant: "default", className: SWARM_CONFIRM_BUTTON },
  cancel_swarm_plan: { icon: X, variant: "outline", className: "text-destructive" },
};

const ACTION_LABEL: Record<DialogKind, string> = {
  approve_proposal: "pending.actions.approve",
  reject_proposal: "pending.actions.reject",
  verify_task: "pending.actions.verify",
  reopen_task: "pending.actions.reopen",
  confirm_swarm_plan: "pending.actions.confirmSwarm",
  cancel_swarm_plan: "pending.actions.cancelSwarm",
};

function ActionButton({ action, onClick }: { action: DialogKind; onClick: () => void }) {
  const t = useTranslations();
  const style = ACTION_STYLE[action];
  const Icon = style.icon;
  return (
    <Button size="sm" variant={style.variant} className={`gap-1.5 ${style.className}`} onClick={onClick} data-testid={`pending-action-${action}`}>
      <Icon className="h-4 w-4" />
      {t(ACTION_LABEL[action])}
    </Button>
  );
}

// ===== Confirm dialog =====

const DIALOG_COPY: Record<NoteDialogKind, { title: string; description: string }> = {
  approve_proposal: { title: "pending.dialog.approveTitle", description: "pending.dialog.approveDescription" },
  reject_proposal: { title: "pending.dialog.rejectTitle", description: "pending.dialog.rejectDescription" },
  reopen_task: { title: "pending.dialog.reopenTitle", description: "pending.dialog.reopenDescription" },
};

export function PendingActionDialog({
  item,
  kind,
  onOpenChange,
  onDone,
  onStale,
}: {
  item: PendingItem;
  kind: NoteDialogKind;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
  onStale: () => void;
}) {
  const t = useTranslations();
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [approvalScope, setApprovalScope] = useState<ApprovalScopeData | null>(null);
  const [acceptanceScope, setAcceptanceScope] = useState<AcceptanceScopeData | null>(null);
  const [scopeError, setScopeError] = useState(false);
  const isProposal = kind === "approve_proposal" || kind === "reject_proposal";
  const noteRequired = kind === "reject_proposal";

  useEffect(() => {
    let cancelled = false;
    const load = isProposal
      ? getProposalScopeAction(item.entity.uuid).then((r) => {
          if (cancelled) return;
          if (r.success) setApprovalScope(r.data);
          else setScopeError(true);
        })
      : getTaskAcceptanceScopeAction(item.entity.uuid).then((r) => {
          if (cancelled) return;
          if (r.success) setAcceptanceScope(r.data);
          else setScopeError(true);
        });
    load.catch(() => !cancelled && setScopeError(true));
    return () => {
      cancelled = true;
    };
  }, [isProposal, item.entity.uuid]);

  const run = () => {
    setError(null);
    startTransition(async () => {
      let result: PendingActionResult;
      const trimmed = note.trim() || undefined;
      switch (kind) {
        case "approve_proposal":
          result = await approveProposalFromPending(item.entity.uuid, item.version, trimmed);
          break;
        case "reject_proposal":
          result = await rejectProposalFromPending(item.entity.uuid, item.version, trimmed);
          break;
        case "reopen_task":
          result = await reopenTaskFromPending(item.entity.uuid, item.version, trimmed);
          break;
      }
      if (result.success) {
        toast.success(t(`pending.toast.${kind}`));
        if (result.warning === "noteFailed") toast.warning(t("pending.toast.noteFailed"));
        onDone();
        return;
      }
      if (result.code === "stale") {
        toast.warning(t("pending.stale"));
        onStale();
        return;
      }
      setError(result.error || t("pending.actionFailed"));
    });
  };

  const scopeReady = isProposal ? approvalScope : acceptanceScope;
  const copy = DIALOG_COPY[kind];

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="pending-action-dialog">
        <DialogHeader>
          <DialogTitle>{t(copy.title)}</DialogTitle>
          <DialogDescription>{t(copy.description, { title: item.entity.title })}</DialogDescription>
        </DialogHeader>

        {scopeError ? (
          <p className="text-xs text-muted-foreground">{t("pending.scope.loadFailed")}</p>
        ) : !scopeReady ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("pending.scope.loading")}
          </div>
        ) : approvalScope ? (
          <ApprovalScope scope={approvalScope} />
        ) : acceptanceScope ? (
          <AcceptanceScope scope={acceptanceScope} />
        ) : null}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="pending-note" className="text-xs text-muted-foreground">
            {noteRequired ? t("pending.dialog.reasonLabel") : t("pending.dialog.noteLabel")}
          </Label>
          <Textarea
            id="pending-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={noteRequired ? t("pending.dialog.reasonPlaceholder") : t("pending.dialog.notePlaceholder")}
            className="min-h-[80px] border-border"
          />
        </div>

        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border text-muted-foreground">
            {t("pending.dialog.cancel")}
          </Button>
          <Button
            onClick={run}
            disabled={isPending || (noteRequired && !note.trim())}
            variant={kind === "reject_proposal" ? "destructive" : "default"}
            className={ACTION_STYLE[kind].variant === "default" ? ACTION_STYLE[kind].className : ""}
            data-testid="pending-dialog-confirm"
          >
            {isPending ? t("pending.dialog.processing") : t(ACTION_LABEL[kind])}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ===== Swarm plan confirm / cancel (add-swarm-run-single-agent §4) =====

export function SwarmPlanPendingDialog({
  item,
  kind,
  onOpenChange,
  onDone,
}: {
  item: PendingItem;
  kind: SwarmDialogKind;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const t = useTranslations();
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  // Same idempotency contract as the plan-card dialog: one key per dialog lifetime.
  const [idempotencyKey] = useState(newIdempotencyKey);
  const runUuid = item.swarmRun?.uuid ?? item.key.replace(/^swarm_plan_pending:/, "");
  const confirming = kind === "confirm_swarm_plan";
  // Synchronous double-click guard (isPending only flips after the next render).
  const inFlight = useRef(false);
  const swarmModal = useSwarmModalOptional();
  // The full plan (workers, budget, limits) — the user confirms what will run, not only the goal.
  // Same snapshot contract as the plan-card dialog (swarm-plan-dialog ConfirmPlanDialog): the
  // run AND its events at one plan version; the summary, the re-confirm change list and the
  // confirmed planVersion all come from it, and confirm waits for events up to lastEventSeq.
  const [loadCode, setLoadCode] = useState<string | null>(null);
  const [loadTick, setLoadTick] = useState(0);
  const [snapshot, setSnapshot] = useState<{ run: SwarmRunDetailDTO; events: SwarmRunEventDTO[]; eventsOk: boolean } | null>(null);
  const detail = snapshot?.run ?? null;
  const events = snapshot?.events ?? [];
  const [clientType, setClientType] = useState<string | null>(null);
  const eligibilityLoaded = useRef(false);
  const versionRef = useRef(-1);
  const dashboard = useDashboardEventsOptional();
  const [refreshTick, setRefreshTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadCode(null);
    void Promise.all([fetchSwarmRun(runUuid), replaySwarmEvents(runUuid, 0)]).then(([r, e]) => {
      if (cancelled) return;
      if (!r.ok || !Array.isArray(r.data?.workers)) {
        if (versionRef.current < 0) setLoadCode(r.ok ? "invalid_response" : r.code);
        return;
      }
      // Never replace a newer plan version with an older response.
      if (r.data.planVersion < versionRef.current) return;
      versionRef.current = r.data.planVersion;
      setSnapshot((current) => ({ run: r.data, events: e.ok ? e.data : current?.events ?? [], eventsOk: e.ok }));
      if (!eligibilityLoaded.current) {
        eligibilityLoaded.current = true;
        void fetchSwarmEligibility(r.data.targetType as SwarmTargetType, r.data.targetUuid).then((el) => {
          if (!cancelled && el.ok) setClientType(el.data.connection?.clientType ?? null);
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [runUuid, loadTick, refreshTick]);
  // Another editor saved a newer version: reload the run and its events together.
  useEffect(() => {
    if (!dashboard) return;
    return dashboard.subscribe((event) => {
      if (event.type === STREAM_RESET_EVENT || (event.type === "swarm_run_changed" && event.runUuid === runUuid)) setRefreshTick((value) => value + 1);
    });
  }, [dashboard, runUuid]);

  const reconfirm = detail ? needsReconfirmation(detail, events) : null;
  const eventsReady = !!detail && swarmEventsCaughtUp(detail, events, snapshot?.eventsOk ?? false);
  // The version sent is the one rendered (falls back to the row's only for a cancel before load).
  const shownVersion = detail ? String(detail.planVersion) : item.version;

  const run = () => {
    if (isPending || inFlight.current || (confirming && (!detail || !eventsReady))) return;
    inFlight.current = true;
    setError(null);
    startTransition(async () => {
      const result = await (confirming
        ? confirmSwarmPlanFromPending(runUuid, shownVersion, idempotencyKey)
        : cancelSwarmPlanFromPending(runUuid, shownVersion)
      ).finally(() => { inFlight.current = false; });
      if (result.success) {
        toast.success(t(`pending.toast.${kind}`));
        onDone();
        return;
      }
      if (result.code === "stale") {
        toast.warning(t("pending.stale"));
        onDone();
        return;
      }
      setError(result.swarmCode ? swarmErrorText(t, result.swarmCode, "swarm.") : t("pending.actionFailed"));
    });
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] min-w-0 flex-col sm:max-w-xl" data-testid="pending-swarm-dialog">
        <DialogHeader className="min-w-0 shrink-0 [overflow-wrap:anywhere]">
          <DialogTitle className="flex items-center gap-2"><SwarmMark size={20} />{t(confirming ? "pending.dialog.swarmConfirmTitle" : "pending.dialog.swarmCancelTitle")}</DialogTitle>
          <DialogDescription className="line-clamp-3" title={item.entity.title}>
            {t(confirming ? "pending.dialog.swarmConfirmDescription" : "pending.dialog.swarmCancelDescription", { title: item.entity.title })}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden [overflow-wrap:anywhere]" data-testid="pending-swarm-body">
          {loadCode ? (
            <SwarmRetry message={swarmErrorText(t, loadCode, "swarm.")} onRetry={() => setLoadTick((value) => value + 1)} />
          ) : detail ? (
            <div className="flex min-w-0 flex-col gap-3">
              <PlanSummary plan={planSummaryFromRun(detail)} clientType={clientType} planVersion={detail.planVersion} executorsChanged={reconfirm} />
              {confirming && !eventsReady && (
                <div data-testid="pending-swarm-events-retry">
                  <SwarmRetry message={t("swarm.plan.eventsBehind")} onRetry={() => setLoadTick((value) => value + 1)} />
                </div>
              )}
            </div>
          ) : item.swarmRun ? (
            <div className="flex flex-col gap-2">
              <p className="whitespace-pre-wrap rounded-md bg-secondary px-3 py-2 text-sm text-foreground">{item.swarmRun.goal}</p>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("swarm.loading")}
              </p>
            </div>
          ) : null}
        </div>
        {error && (
          <p role="alert" className="shrink-0 text-xs text-destructive [overflow-wrap:anywhere]">
            {error}
          </p>
        )}
        <DialogFooter className="shrink-0 gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border text-muted-foreground">
            {t("pending.dialog.cancel")}
          </Button>
          {swarmModal && (
            <Button
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => {
                onOpenChange(false);
                swarmModal.openSwarmRun(runUuid);
              }}
              data-testid="pending-dialog-open-swarm"
            >
              {t("pending.actions.openSwarm")}
            </Button>
          )}
          <Button
            onClick={run}
            disabled={isPending || (confirming && (!detail || !eventsReady))}
            variant={confirming ? "default" : "destructive"}
            className={confirming ? ACTION_STYLE.confirm_swarm_plan.className : ""}
            data-testid="pending-dialog-confirm"
          >
            {isPending ? t("pending.dialog.processing") : t(ACTION_LABEL[kind])}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
