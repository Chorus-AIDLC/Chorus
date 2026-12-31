"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "@/hooks/use-progress-router";
import { toast } from "sonner";
import { X, Loader2, GitFork, CornerLeftUp, CornerDownRight, Link as LinkIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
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
import { useCanEditProject } from "@/contexts/project-access-context";
import { ElaborationView } from "./elaboration-view";
import { ProposalView, type ProposalData } from "./proposal-view";
import { OverviewTimeline } from "./overview-timeline";
import { ReportsList } from "./reports-list";
import { SwarmRunsSection } from "@/components/swarm/swarm-runs-section";
import { IdeaTeamSection } from "@/components/agent-team/idea-team-section";
import { TaskListView } from "./task-list-view";
import { ActivityCommentsView } from "./activity-comments-view";
import { TaskDetailPanel } from "@/app/(dashboard)/projects/[uuid]/tasks/task-detail-panel";
import { DocumentPanel } from "./document-panel";
import { MoveIdeaDialog } from "./move-idea-dialog";
import { SetParentDialog } from "./set-parent-dialog";
import { NewIdeaDialog } from "../new-idea-dialog";
import { deleteIdeaAction, updateIdeaAction } from "@/app/(dashboard)/projects/[uuid]/ideas/actions";
import { getIdeaAction, getTaskAction, getProposalsForIdeaAction, getTasksForProposalAction, getTasksForIdeaAction } from "./actions";
import { getElaborationAction, verifyElaborationAction } from "@/app/(dashboard)/projects/[uuid]/ideas/[ideaUuid]/elaboration-actions";
import { AssignIdeaModal } from "@/app/(dashboard)/projects/[uuid]/ideas/assign-idea-modal";
import type { IdeaResponse } from "@/services/idea.service";
import type { ElaborationResponse } from "@/types/elaboration";
import { canVerifyElaboration } from "@/lib/elaboration-verify";
import { IdeaActionsMenu } from "./idea-actions-menu";
import { ReferencesSection } from "@/components/references-section";
import { ActiveSessionIndicator } from "@/components/active-session-indicator";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { usePinThenWake } from "@/hooks/use-pin-then-wake";
import { WakeCwdPickerDialog } from "@/components/agent-presence/wake-cwd-picker-dialog";
import { reassignIdeaInstanceNoWakeAction } from "@/app/(dashboard)/projects/[uuid]/ideas/[ideaUuid]/actions";
import { clientLogger } from "@/lib/logger-client";
import { formatDateTime } from "@/lib/format-date";

type IdeaWithDerivedStatus = IdeaResponse & {
  derivedStatus: string;
  badgeHint: string | null;
  childProgress?: { done: number; total: number } | null;
};

// Task shape needed by TaskDetailPanel
interface TaskForPanel {
  uuid: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  storyPoints: number | null;
  acceptanceCriteria?: string | null;
  acceptanceCriteriaItems?: {
    uuid: string;
    description: string;
    required: boolean;
    devStatus: string;
    devEvidence: string | null;
    status: string;
    evidence: string | null;
    sortOrder: number;
  }[];
  acceptanceStatus?: string;
  acceptanceSummary?: {
    total: number;
    required: number;
    passed: number;
    failed: number;
    pending: number;
    requiredPassed: number;
    requiredFailed: number;
    requiredPending: number;
  };
  proposalUuid: string | null;
  assignee: {
    type: string;
    uuid: string;
    name: string;
    assignedAt: string | null;
    assignedBy: { type: string; uuid: string; name: string } | null;
    // Present only when type === "agent_instance": the pinned (host, cwd) place +
    // owning agent uuid (used by the Start Development presence gate).
    instance?: { agentUuid: string; host: string; cwd: string | null };
  } | null;
  dependsOn?: { uuid: string; title: string; status: string }[];
  dependedBy?: { uuid: string; title: string; status: string }[];
}

import {
  DERIVED_STATUS_COLORS as derivedStatusColors,
  DERIVED_STATUS_I18N_KEYS as derivedStatusI18nKeys,
  BADGE_HINT_I18N_KEYS,
  type FlatTask,
} from "../utils";
import { ProgressRing } from "@/components/ui/progress-ring";

// Narrow a task row from the list actions to the panel's flat shape.
function toFlatTask(t: unknown): FlatTask {
  const task = t as {
    uuid: string;
    title: string;
    status: string;
    commentCount?: number;
    assignee?: FlatTask["assignee"];
    acceptanceSummary?: FlatTask["acceptanceSummary"];
  };
  return {
    uuid: task.uuid,
    title: task.title,
    status: task.status,
    commentCount: task.commentCount ?? 0,
    assignee: task.assignee ?? null,
    acceptanceSummary: task.acceptanceSummary ?? null,
  };
}

// ===== Tab Types =====
type TabId = "overview" | "elaboration" | "proposal" | "tasks" | "activity";

function getVisibleTabs(
  idea: IdeaWithDerivedStatus,
  proposals: ProposalData[],
  tasks: FlatTask[],
): TabId[] {
  const tabs: TabId[] = ["overview"];
  tabs.push("elaboration");
  if (proposals.length > 0) tabs.push("proposal");
  if (tasks.length > 0) tabs.push("tasks");
  tabs.push("activity");
  return tabs;
}

function getDefaultTab(badgeHint: string | null): TabId {
  switch (badgeHint) {
    case "open":
      return "elaboration";
    case "researching":
    case "answer_questions":
      return "elaboration";
    case "planning":
    case "review_proposal":
      return "proposal";
    case "building":
    case "verify_work":
      return "tasks";
    case "done":
      return "overview";
    default:
      return "overview";
  }
}

interface IdeaDetailPanelProps {
  ideaUuid: string;
  projectUuid: string;
  currentUserUuid: string;
  onClose: () => void;
  // Switch the open panel to another idea (lineage parent/child, post-derive).
  // Wired to the parent's usePanelUrl.openPanel so the panel actually re-renders
  // for the new idea — a bare router.push of ?panel= changes the URL but not the
  // hook's selectedId state, so the panel would never switch.
  onNavigate?: (ideaUuid: string) => void;
}

export function IdeaDetailPanel(props: IdeaDetailPanelProps) {
  // A new URL-selected idea must not inherit another idea's gates or dialogs.
  return <IdeaDetailPanelContent key={props.ideaUuid} {...props} />;
}

function IdeaDetailPanelContent({
  ideaUuid,
  projectUuid,
  currentUserUuid,
  onClose,
  onNavigate,
}: IdeaDetailPanelProps) {
  const t = useTranslations();
  // Project Viewers are read-only: no actions menu (edit / move / delete /
  // develop / verify …) and no reassign.
  const canEdit = useCanEditProject();
  const tTracker = useTranslations("ideaTracker");
  const tStatus = useTranslations("status");
  const tLineage = useTranslations("ideaTracker.lineage");
  const router = useRouter();
  const agentPresence = useAgentPresenceOptional();
  const activeSessions =
    agentPresence?.activeSessionsByIdea.get(ideaUuid) ?? [];

  // Core idea state
  const [idea, setIdea] = useState<IdeaWithDerivedStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Top-level data: proposals and tasks
  const [proposals, setProposals] = useState<ProposalData[]>([]);
  const [tasks, setTasks] = useState<FlatTask[]>([]);
  const [linkedTasks, setLinkedTasks] = useState<FlatTask[]>([]);
  const [loadedProposalSource, setLoadedProposalSource] = useState<string | null>(null);
  const [loadedTaskSource, setLoadedTaskSource] = useState<ProposalData[] | null>(null);
  const proposalRequestRef = useRef(0);
  const taskRequestRef = useRef(0);

  // Tab state
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [visitedTabs, setVisitedTabs] = useState<Set<TabId>>(new Set(["overview"]));
  const [userHasSwitchedTab, setUserHasSwitchedTab] = useState(false);

  // Comment count for activity badge
  const [commentCount, setCommentCount] = useState(0);

  // Modal owners live outside the Actions menu's unmounting content.
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const actionsTriggerRef = useRef<HTMLButtonElement>(null);
  const returnFocusToActions = useCallback((event: Event) => {
    event.preventDefault();
    actionsTriggerRef.current?.focus();
  }, []);

  // Elaboration data — loaded once here and shared between the elaboration tab
  // view and the Actions menu's "Verify Elaborate" gate (no separate fetch each).
  const [elaboration, setElaboration] = useState<ElaborationResponse | null>(null);
  const [isLoadingElaboration, setIsLoadingElaboration] = useState(true);

  // Verify elaboration state
  const [isVerifying, setIsVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);

  // Pin-then-wake for Verify Elaborate — same preview→(pick/auto_pin/direct)
  // flow as the /ideas panel. The idea is `elaborating` here, so the non-waking
  // reassign persists the chosen instance fully before the wake.
  const {
    start: startVerifyPinThenWake,
    pickerState: verifyPickerState,
    confirmPick: confirmVerifyPick,
    cancelPick: cancelVerifyPick,
    isResolving: isResolvingVerify,
  } = usePinThenWake({
    reassignNoWake: reassignIdeaInstanceNoWakeAction,
    previewIdeaUuid: idea?.uuid,
  });

  // Edit mode state
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Container toggle state — freely reversible, independent of edit mode.
  const [isTogglingContainer, setIsTogglingContainer] = useState(false);

  // Move dialog state
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  const [showSetParentDialog, setShowSetParentDialog] = useState(false);
  const [showDeriveDialog, setShowDeriveDialog] = useState(false);

  // Child panel state — only one secondary panel at a time
  const [selectedTaskUuid, setSelectedTaskUuid] = useState<string | null>(null);
  const [selectedTask, setSelectedTask] = useState<TaskForPanel | null>(null);
  const [selectedDoc, setSelectedDoc] = useState<{ title: string; type: string; content: string } | null>(null);

  const openTask = useCallback((taskUuid: string) => {
    setSelectedDoc(null); // Close doc panel when opening task
    setSelectedTaskUuid(taskUuid);
  }, []);

  const openDoc = useCallback((doc: { title: string; type: string; content: string }) => {
    setSelectedTaskUuid(null); // Close task panel when opening doc
    setSelectedTask(null);
    setSelectedDoc(doc);
  }, []);

  // Wide screen detection for side-by-side panels
  const [isWideScreen, setIsWideScreen] = useState(false);
  useEffect(() => {
    const mql = window.matchMedia("(min-width: 960px)");
    setIsWideScreen(mql.matches);
    const handler = (e: MediaQueryListEvent) => setIsWideScreen(e.matches);
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  // Slide-in animation
  const [hasAnimated, setHasAnimated] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setHasAnimated(true), 300);
    return () => clearTimeout(timer);
  }, []);

  // Sync tab to URL query param (replaceState only, no history entry)
  const switchTab = useCallback((tab: string) => {
    const params = new URLSearchParams(window.location.search);
    params.set("tab", tab);
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }, []);

  // Fetch single idea
  const fetchIdea = useCallback(async () => {
    try {
      const result = await getIdeaAction(ideaUuid);
      if (result.success) {
        setIdea(result.data);
        setError(null);
      } else {
        setError(tTracker(result.error === "Not found" ? "panel.notFound" : "panel.loadFailed"));
      }
    } catch {
      setError(tTracker("panel.loadFailed"));
    } finally {
      setIsLoading(false);
    }
  }, [ideaUuid, tTracker]);

  useEffect(() => {
    setIsLoading(true);
    fetchIdea();
  }, [fetchIdea]);

  useRealtimeEntityTypeEvent("idea", fetchIdea);
  // Derived status depends on proposal/task state — refetch idea when they change
  useRealtimeEntityTypeEvent("proposal", fetchIdea);
  useRealtimeEntityTypeEvent("task", fetchIdea);

  // ===== Lift data fetching: Proposals =====
  const ideaUuidForFetch = idea?.uuid;
  const ideaStatusForFetch = idea?.status;
  const proposalSource = `${ideaUuidForFetch}:${ideaStatusForFetch}`;
  const fetchProposals = useCallback(async () => {
    const request = ++proposalRequestRef.current;
    setLoadedProposalSource(null);
    if (!ideaUuidForFetch) return;
    if (ideaStatusForFetch === "open") {
      setProposals([]);
      setLoadedProposalSource(proposalSource);
      return;
    }
    try {
      const result = await getProposalsForIdeaAction(projectUuid, ideaUuidForFetch);
      if (request === proposalRequestRef.current && result.success) {
        setProposals(result.data);
        setLoadedProposalSource(proposalSource);
      }
    } catch (e) {
      clientLogger.error("Failed to fetch proposals:", e);
    }
  }, [projectUuid, ideaUuidForFetch, ideaStatusForFetch, proposalSource]);

  useEffect(() => {
    fetchProposals();
  }, [fetchProposals]);

  useRealtimeEntityTypeEvent("proposal", fetchProposals);

  // ===== Lift data fetching: Tasks (approved proposals + directly linked Quick Tasks) =====
  // `tasks` stays the approved proposals' tasks (Start Development's input);
  // `linkedTasks` are Quick Tasks with Task.ideaUuid === this idea. Display
  // surfaces (tabs, timeline, task list) use the union `allTasks`.
  const fetchTasks = useCallback(async () => {
    const request = ++taskRequestRef.current;
    setLoadedTaskSource(null);
    const approvedProposals = proposals.filter((p) => p.status === "approved");
    try {
      const [proposalResults, linkedResult] = await Promise.all([
        Promise.all(
          approvedProposals.map((p) => getTasksForProposalAction(projectUuid, p.uuid))
        ),
        ideaUuidForFetch
          ? getTasksForIdeaAction(projectUuid, ideaUuidForFetch)
          : Promise.resolve({ success: true as const, data: [] }),
      ]);
      if (
        request !== taskRequestRef.current ||
        proposalResults.some((result) => !result.success) ||
        !linkedResult.success
      ) return;
      const proposalTasks: FlatTask[] = proposalResults.flatMap((result) =>
        result.success && result.data ? result.data.map(toFlatTask) : []
      );
      const proposalTaskUuids = new Set(proposalTasks.map((task) => task.uuid));
      const directTasks: FlatTask[] = (linkedResult.data ?? [])
        .map(toFlatTask)
        .filter((task) => !proposalTaskUuids.has(task.uuid));
      setTasks(proposalTasks);
      setLinkedTasks(directTasks);
      setLoadedTaskSource(proposals);
    } catch (e) {
      clientLogger.error("Failed to fetch tasks:", e);
    }
  }, [projectUuid, proposals, ideaUuidForFetch]);

  const allTasks = useMemo(() => [...tasks, ...linkedTasks], [tasks, linkedTasks]);

  useEffect(() => {
    fetchTasks();
  }, [fetchTasks]);

  useRealtimeEntityTypeEvent("task", fetchTasks);

  // ===== Lift data fetching: Elaboration (shared by tab view + verify gate) =====
  const fetchElaboration = useCallback(async () => {
    if (!ideaUuidForFetch) return;
    const result = await getElaborationAction(ideaUuidForFetch);
    if (result.success && result.data) {
      setElaboration(result.data);
    }
    setIsLoadingElaboration(false);
  }, [ideaUuidForFetch]);

  useEffect(() => {
    fetchElaboration();
  }, [fetchElaboration]);

  useRealtimeEntityTypeEvent("idea", fetchElaboration);

  // ===== Tab visibility & default =====
  const visibleTabs = useMemo(
    () => (idea ? getVisibleTabs(idea, proposals, allTasks) : ["overview" as TabId, "activity" as TabId]),
    [idea, proposals, allTasks],
  );

  // Read initial tab from URL (if present and valid) — consumed once on first auto-select
  const urlTabRef = useRef<string | null>(
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("tab")
      : null
  );

  // Auto-select default tab when idea loads/changes or when visible tabs update,
  // unless user has manually switched
  const desiredTab = idea ? getDefaultTab(idea.badgeHint) : "overview";
  useEffect(() => {
    if (!idea || userHasSwitchedTab) return;
    const urlTab = urlTabRef.current;
    let tab: TabId;
    if (urlTab) {
      if (visibleTabs.includes(urlTab as TabId)) {
        // URL tab is now visible — use it, consume the ref, and lock selection
        tab = urlTab as TabId;
        urlTabRef.current = null;
        setUserHasSwitchedTab(true); // Prevent subsequent auto-routing from overriding
      } else {
        // URL tab not yet visible — don't consume, wait for next visibleTabs update
        return;
      }
    } else {
      if (visibleTabs.includes(desiredTab)) {
        tab = desiredTab;
      } else if (desiredTab === "overview") {
        tab = "overview";
      } else {
        // Desired tab not yet visible (data loading) — wait instead of flashing "overview"
        return;
      }
    }
    setActiveTab(tab);
    setVisitedTabs((prev) => new Set([...prev, tab]));
    switchTab(tab); // Sync URL with auto-selected tab
    // Intentionally omitting userHasSwitchedTab and switchTab — checked/used inside but shouldn't trigger re-runs
  }, [idea?.uuid, desiredTab, visibleTabs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset user switch flag only when switching to a different idea
  // (badgeHint changes mid-view should NOT yank the user to a different tab)
  useEffect(() => {
    setUserHasSwitchedTab(false);
  }, [ideaUuid]);

  // Ensure active tab is still visible (e.g., tasks cleared)
  useEffect(() => {
    if (!visibleTabs.includes(activeTab)) {
      setActiveTab("overview");
    }
  }, [visibleTabs, activeTab]);

  const handleTabChange = (tab: TabId) => {
    setActiveTab(tab);
    setUserHasSwitchedTab(true);
    setVisitedTabs((prev) => new Set([...prev, tab]));
    switchTab(tab);
  };

  // ===== Badge counts =====
  const activeTaskCount = useMemo(
    () => allTasks.filter((t) => t.status === "in_progress" || t.status === "assigned" || t.status === "to_verify").length,
    [allTasks],
  );

  // Fetch task when selected from any tab view
  const fetchSelectedTask = useCallback(() => {
    if (!selectedTaskUuid) {
      setSelectedTask(null);
      return;
    }
    getTaskAction(selectedTaskUuid).then((result) => {
      if (result.success) setSelectedTask(result.data);
    }).catch((e) => clientLogger.error("Failed to load task details:", e));
  }, [selectedTaskUuid]);

  useEffect(() => {
    fetchSelectedTask();
  }, [fetchSelectedTask]);

  // Re-fetch selected task on SSE task events (status changes, AC updates, etc.)
  useRealtimeEntityTypeEvent("task", fetchSelectedTask);

  // Reset edit state when idea changes
  useEffect(() => {
    setIsEditing(false);
    setEditTitle(idea?.title || "");
    setEditContent(idea?.content || "");
    setEditError(null);
  }, [idea?.uuid, idea?.title, idea?.content]);

  const handleStartEdit = () => {
    if (!idea || idea.status === "elaborated") return;
    setEditTitle(idea.title);
    setEditContent(idea.content || "");
    setEditError(null);
    setIsEditing(true);
  };

  // After the derive dialog creates the child, switch the panel to it.
  // router.refresh() repaints the underlying tree/list with the new edge;
  // onNavigate (the parent's openPanel) is what actually swaps the open panel —
  // a bare router.push of ?panel= changes the URL but not the hook's state.
  const handleDerived = (childUuid: string) => {
    toast.success(tLineage("deriveIdea"));
    router.refresh();
    onNavigate?.(childUuid);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditTitle(idea?.title || "");
    setEditContent(idea?.content || "");
    setEditError(null);
  };

  const handleSaveEdit = async () => {
    if (!idea || !editTitle.trim()) {
      setEditError(t("ideas.titleRequired"));
      return;
    }

    setIsSaving(true);
    setEditError(null);

    const result = await updateIdeaAction({
      ideaUuid: idea.uuid,
      projectUuid,
      title: editTitle.trim(),
      content: editContent.trim() || null,
    });

    setIsSaving(false);

    if (result.success) {
      setIsEditing(false);
      await fetchIdea();
      router.refresh();
    } else {
      setEditError(result.error || t("ideas.updateFailed"));
    }
  };

  const handleDelete = async () => {
    if (!idea || isDeleting) return;
    setIsDeleting(true);
    const result = await deleteIdeaAction(idea.uuid, projectUuid);
    setIsDeleting(false);
    if (result.success) {
      onClose();
      router.refresh();
    }
  };

  const runVerifyWake = async () => {
    if (!idea) return;
    setIsVerifying(true);
    setVerifyError(null);

    const result = await verifyElaborationAction(idea.uuid);

    setIsVerifying(false);

    if (result.success) {
      // Idea → elaborated; derived display status becomes `planning` and the
      // assigned daemon agent is woken (or backfilled when offline) to write
      // the proposal. Agent liveness isn't known client-side, so a single
      // queued hint covers both online + offline.
      setVerified(true);
      await fetchIdea();
      router.refresh();
    } else {
      setVerifyError(result.error || t("elaboration.verifyFailed"));
    }
  };

  const handleVerify = () => {
    if (!idea || idea.isContainer || !canVerify || verified || isLoadingElaboration || isVerifying || isResolvingVerify || isTogglingContainer) return;
    // Route through pin-then-wake: `pick` opens the cwd picker before waking.
    startVerifyPinThenWake({ ideaUuid: idea.uuid, wake: runVerifyWake });
  };

  // Toggle the container flag. Freely reversible; passes the current
  // title/content through unchanged (updateIdeaAction requires them) plus the
  // new isContainer value. Optimistic-then-refetch so the UI flips instantly.
  const handleToggleContainer = async (next: boolean) => {
    if (!idea) return;
    setIsTogglingContainer(true);
    setIdea({ ...idea, isContainer: next });
    const result = await updateIdeaAction({
      ideaUuid: idea.uuid,
      projectUuid,
      title: idea.title,
      content: idea.content ?? null,
      isContainer: next,
    });
    setIsTogglingContainer(false);
    if (result.success) {
      await fetchIdea();
      router.refresh();
    } else {
      // Revert optimistic flip on failure and surface the error.
      setIdea({ ...idea, isContainer: !next });
      toast.error(result.error || t("ideas.updateFailed"));
    }
  };

  const status = idea?.derivedStatus || "todo";
  const isContainer = idea?.isContainer === true;
  const canAssign = idea !== null && canEdit;
  // Shared enable-predicate (same helper as the /ideas idea-detail panel) so
  // the two surfaces never drift.
  const canVerify = canVerifyElaboration({
    ideaStatus: idea?.status,
    elaborationStatus: idea?.elaborationStatus,
    elaboration,
  });

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/20"
        onClick={onClose}
      />

      {/* Panel */}
      <div
        className={`fixed right-0 top-14 md:top-0 z-50 flex h-[calc(100%-3.5rem)] md:h-full w-full md:w-[480px] flex-col border-l border-border bg-card shadow-xl ${
          hasAnimated ? "" : "animate-in slide-in-from-right duration-300"
        }`}
      >
        {/* Header — a theme reads through the leading TYPE eyebrow (see below),
            not a whole-panel tint, keeping the head calm and uncluttered. */}
        <div className="flex items-center justify-between border-b border-secondary px-6 py-5">
          <div className="flex-1 min-w-0">
            {isLoading ? (
              <div className="h-5 w-40 animate-pulse rounded bg-secondary" />
            ) : idea ? (
              isEditing ? (
                <h2 className="text-base font-semibold text-foreground">
                  {t("ideas.editIdea")}
                </h2>
              ) : (
                <>
                  {/* TYPE eyebrow — the single signal that carries "this is a
                      theme": THEME (accent) vs IDEA (muted), above the title. */}
                  <span
                    className={`text-[11px] font-semibold uppercase tracking-wider ${
                      isContainer ? "text-primary" : "text-muted-foreground"
                    }`}
                  >
                    {isContainer ? tLineage("typeTheme") : tLineage("typeIdea")}
                  </span>
                  <h2 className="text-base font-semibold text-foreground truncate">
                    {idea.title}
                  </h2>
                  <div className="mt-1.5 flex min-w-0 items-center gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                      <Badge
                        className={
                          derivedStatusColors[status] || derivedStatusColors.todo
                        }
                      >
                        {idea.badgeHint
                          ? tTracker(`badge.${BADGE_HINT_I18N_KEYS[idea.badgeHint] || "open"}`)
                          : tStatus(derivedStatusI18nKeys[status] || "todo")}
                      </Badge>
                      {isContainer && idea.childProgress && idea.childProgress.total > 0 && (
                        // Theme rollup: x/y ring reflecting child completion, so the
                        // header shows real progress rather than a stuck "elaborated".
                        <span
                          className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary"
                          title={tLineage("childrenDone", {
                            done: idea.childProgress.done,
                            total: idea.childProgress.total,
                          })}
                        >
                          <ProgressRing done={idea.childProgress.done} total={idea.childProgress.total} size={13} stroke={2} />
                          {idea.childProgress.done}/{idea.childProgress.total}
                        </span>
                      )}
                      <span
                        className="min-w-0 truncate whitespace-nowrap text-xs text-muted-foreground"
                        title={formatDateTime(idea.createdAt)}
                      >
                        {formatDateTime(idea.createdAt)}
                      </span>
                    </div>
                    {activeSessions.length > 0 && agentPresence && (
                      <ActiveSessionIndicator
                        sessions={activeSessions}
                        onSelect={agentPresence.openChatForActiveSession}
                        surface="sidebar"
                        className="shrink-0"
                      />
                    )}
                  </div>
                </>
              )
            ) : (
              <h2 className="text-base font-semibold text-foreground">
                {tTracker("panel.notFound")}
              </h2>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 ml-3">
            {idea && !isLoading && !isEditing && canEdit && (
              <IdeaActionsMenu
                onAssign={canAssign ? () => setShowAssignModal(true) : undefined}
                key={idea.uuid}
                ideaUuid={idea.uuid}
                ideaTitle={idea.title}
                projectUuid={projectUuid}
                assignee={idea.assignee}
                assigneeName={idea.assignee?.name}
                proposals={proposals}
                tasks={tasks}
                linkedTasks={linkedTasks}
                elaborationStatus={idea.elaborationStatus}
                triggerRef={actionsTriggerRef}
                busy={isDeleting || isVerifying || isResolvingVerify || isSaving || isTogglingContainer || verifyPickerState !== null}
                stageReason={isContainer ? tLineage("containerHint") : undefined}
                stageDataReason={loadedProposalSource !== proposalSource || loadedTaskSource !== proposals ? tTracker("panel.actions.loadingStage") : undefined}
                verifyReason={isLoadingElaboration ? tTracker("loading") : verified ? t("elaboration.verifiedQueuedHint") : !canVerify ? tTracker("panel.actions.verifyUnavailable") : undefined}
                editReason={idea.status === "elaborated" ? tTracker("panel.actions.editUnavailable") : undefined}
                onVerify={handleVerify}
                onDerive={() => setShowDeriveDialog(true)}
                onSetParent={() => setShowSetParentDialog(true)}
                onMove={() => setShowMoveDialog(true)}
                onEdit={handleStartEdit}
                onDelete={() => setShowDeleteDialog(true)}
                onStarted={fetchIdea}
                onCloseAutoFocus={returnFocusToActions}
              />
            )}
            <Button
              variant="outline"
              size="icon"
              className="h-8 w-8 border-border"
              onClick={isEditing ? handleCancelEdit : onClose}
              aria-label={t("common.close")}
            >
              <X className="h-4 w-4 text-muted-foreground" />
            </Button>
          </div>
        </div>

        {/* Tab Bar */}
        {idea && !isLoading && !isEditing && (
          <div className="border-b border-secondary px-6">
            <div className="flex gap-0 -mb-px">
              {visibleTabs.map((tab) => (
                <button
                  key={tab}
                  onClick={() => handleTabChange(tab)}
                  className={`relative flex items-center gap-1.5 px-3 py-2.5 text-[13px] font-medium transition-colors cursor-pointer ${
                    activeTab === tab
                      ? "text-primary border-b-2 border-primary"
                      : "text-muted-foreground hover:text-muted-foreground"
                  }`}
                >
                  {tTracker(`panel.tabs.${tab}`)}
                  {tab === "tasks" && activeTaskCount > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#E3F2FD] dark:bg-[#13253a] text-[#1976D2] dark:text-[#5AA9F0] text-[10px] font-semibold leading-none">
                      {activeTaskCount}
                    </span>
                  )}
                  {tab === "activity" && commentCount > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-secondary text-muted-foreground text-[10px] font-semibold leading-none">
                      {commentCount}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Body */}
        <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
          <div className="flex min-h-full flex-col px-6 py-5">
            {isLoading ? (
              <div className="flex flex-1 items-center justify-center py-12">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
                <span className="ml-2 text-sm text-muted-foreground">
                  {tTracker("loading")}
                </span>
              </div>
            ) : error ? (
              <div className="flex flex-1 items-center justify-center py-12">
                <p className="text-sm text-muted-foreground">{error}</p>
              </div>
            ) : idea ? (
              isEditing ? (
                <div className="space-y-5">
                  {editError && (
                    <div className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
                      {editError}
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label htmlFor="edit-title" className="text-[13px] font-medium text-foreground">
                      {t("ideas.titleLabel")}
                    </Label>
                    <Input
                      id="edit-title"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="border-border text-sm focus-visible:ring-primary"
                      autoFocus
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="edit-content" className="text-[13px] font-medium text-foreground">
                      {t("common.content")}
                    </Label>
                    <Textarea
                      id="edit-content"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      rows={8}
                      className="border-border text-sm resize-none focus-visible:ring-primary"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-3">
                    <Button variant="outline" onClick={handleCancelEdit} disabled={isSaving}>
                      {t("common.cancel")}
                    </Button>
                    <Button onClick={handleSaveEdit} disabled={isSaving || !editTitle.trim()}>
                      {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      {t("common.save")}
                    </Button>
                  </div>
                </div>
              ) : (
                /* Tab Content with visitedTabs caching */
                <>
                  {verified && <p role="status" className="mb-4 text-xs text-muted-foreground">{t("elaboration.verifiedQueuedHint")}</p>}
                  {verifyError && <p role="alert" className="mb-4 text-xs text-destructive">{verifyError}</p>}
                  {isContainer && <p className="mb-4 text-xs text-muted-foreground">{tLineage("containerHint")}</p>}
                  {/* Overview Tab */}
                  {visitedTabs.has("overview") && (
                    <div style={{ display: activeTab === "overview" ? "block" : "none" }}>
                      {/* Container toggle — freely reversible. A container idea
                          groups derived children, may elaborate, but cannot
                          create a proposal (its proposal CTAs are hidden). */}
                      <div className="mb-5 flex items-start justify-between gap-3 rounded-lg border border-[#EFEBE3] dark:border-[#2a2a2e] bg-background px-3.5 py-3">
                        <div className="min-w-0 space-y-0.5">
                          <Label
                            htmlFor="container-toggle"
                            className="flex items-center gap-1.5 text-[13px] font-medium text-foreground"
                          >
                            <GitFork className="h-3.5 w-3.5 text-primary" aria-hidden />
                            {tLineage("container")}
                          </Label>
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {tLineage("containerDescription")}
                          </p>
                        </div>
                        <Switch
                          id="container-toggle"
                          checked={isContainer}
                          disabled={isTogglingContainer || !canEdit}
                          onCheckedChange={handleToggleContainer}
                          aria-label={tLineage("makeContainer")}
                        />
                      </div>
                      <OverviewTimeline
                        idea={idea}
                        proposals={proposals}
                        tasks={allTasks}
                        hasLinkedTasks={linkedTasks.length > 0}
                        onSelectTask={openTask}
                      />

                      {/* Lineage section — parent breadcrumb + derived children.
                          Parent assignment lives in the unified Actions surface. */}
                      <div className="mt-5 space-y-2">
                        <div className="flex items-center">
                          <div className="flex items-center gap-1.5">
                            <GitFork className="h-3.5 w-3.5 text-primary" />
                            <span className="text-[12px] font-semibold text-foreground/80">{tLineage("title")}</span>
                          </div>
                        </div>

                        {/* Parent breadcrumb */}
                        {idea.parent ? (
                          <button
                            type="button"
                            onClick={() => onNavigate?.(idea.parent!.uuid)}
                            className="flex w-full items-center gap-2 rounded-lg bg-background px-3 py-2.5 text-left transition-colors hover:bg-secondary"
                          >
                            <CornerLeftUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="shrink-0 text-[12px] text-muted-foreground">{tLineage("derivedFrom")}</span>
                            {/* min-w-0 flex-1 so a long parent title truncates
                                instead of stretching the breadcrumb past the panel. */}
                            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground/80">{idea.parent.title}</span>
                          </button>
                        ) : (
                          <p className="px-1 text-[12px] text-muted-foreground">{tLineage("noParent")}</p>
                        )}

                        {/* Derived children list */}
                        {idea.children && idea.children.length > 0 && (
                          <>
                            <div className="flex items-center justify-between px-1 pt-1">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[12px] font-medium text-foreground/80">{tLineage("derivedIdeas")}</span>
                                <span className="text-[11px] text-muted-foreground">{idea.children.length}</span>
                              </div>
                              {/* Read-only child-completion rollup with a Linear-style
                                  x/y progress ring. Direct children only. */}
                              {(() => {
                                const done = idea.children.filter((c) => c.derivedStatus === "done").length;
                                const total = idea.children.length;
                                return (
                                  <span
                                    className="flex items-center gap-1.5 text-[12px] text-muted-foreground"
                                    title={tLineage("childrenDone", { done, total })}
                                  >
                                    <ProgressRing done={done} total={total} size={14} stroke={2} />
                                    {done}/{total}
                                  </span>
                                );
                              })()}
                            </div>
                            <div className="overflow-hidden rounded-lg border border-[#EFEBE3] dark:border-[#2a2a2e]">
                              {idea.children.map((child, idx) => (
                                <div key={child.uuid}>
                                  {idx > 0 && <div className="h-px bg-[#F0EEEA] dark:bg-[#1f1e1c]" />}
                                  <button
                                    type="button"
                                    onClick={() => onNavigate?.(child.uuid)}
                                    className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-background"
                                  >
                                    <span className="flex min-w-0 items-center gap-2">
                                      <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                                      <span className="truncate text-[12px] text-foreground">{child.title}</span>
                                    </span>
                                    <Badge className={`shrink-0 border-0 text-[10px] ${derivedStatusColors[child.derivedStatus] || derivedStatusColors.todo}`}>
                                      {tStatus(derivedStatusI18nKeys[child.derivedStatus] || "todo")}
                                    </Badge>
                                  </button>
                                </div>
                              ))}
                            </div>
                          </>
                        )}
                      </div>

                      <ReportsList
                        projectUuid={projectUuid}
                        ideaUuid={idea.uuid}
                        proposals={proposals}
                        onDocClick={openDoc}
                      />

                      <IdeaTeamSection ideaUuid={idea.uuid} />

                      <SwarmRunsSection ideaUuid={idea.uuid} />

                      {/* References Section — external evidence linked to the
                          idea (add/edit/delete), mirroring the task panel. */}
                      <div className="mt-5 space-y-2">
                        <div className="flex items-center gap-1.5">
                          <LinkIcon className="h-3.5 w-3.5 text-primary" />
                          <span className="text-[12px] font-semibold text-foreground/80">
                            {t("references.title")}
                          </span>
                        </div>
                        <ReferencesSection
                          targetType="idea"
                          targetUuid={idea.uuid}
                          canWrite
                          compact
                        />
                      </div>
                    </div>
                  )}

                  {/* Elaboration Tab */}
                  {visibleTabs.includes("elaboration") && visitedTabs.has("elaboration") && (
                    <div style={{ display: activeTab === "elaboration" ? "block" : "none" }}>
                      <ElaborationView
                        idea={idea}
                        elaboration={elaboration}
                        isLoading={isLoadingElaboration}
                        onRefresh={async () => {
                          await fetchElaboration();
                          await fetchIdea();
                        }}
                        onReassign={() => setShowAssignModal(true)}
                        canReassign={canAssign}
                      />
                    </div>
                  )}

                  {/* Proposal Tab */}
                  {visibleTabs.includes("proposal") && visitedTabs.has("proposal") && (
                    <div style={{ display: activeTab === "proposal" ? "block" : "none" }}>
                      <ProposalView
                        idea={idea}
                        projectUuid={projectUuid}
                        onTaskClick={openTask}
                        onDocClick={openDoc}
                        initialProposals={proposals}
                      />
                    </div>
                  )}

                  {/* Tasks Tab */}
                  {visibleTabs.includes("tasks") && visitedTabs.has("tasks") && (
                    <div style={{ display: activeTab === "tasks" ? "block" : "none" }}>
                      <TaskListView
                        tasks={allTasks}
                        projectUuid={projectUuid}
                        proposalUuids={proposals.filter((p) => p.status === "approved").map((p) => p.uuid)}
                        ideaUuid={linkedTasks.length > 0 ? idea.uuid : null}
                        onSelectTask={openTask}
                      />
                    </div>
                  )}

                  {/* Activity Tab */}
                  {visitedTabs.has("activity") && (
                    <div style={{ display: activeTab === "activity" ? "block" : "none" }}>
                      <ActivityCommentsView
                        ideaUuid={idea.uuid}
                        currentUserUuid={currentUserUuid}
                        commentCount={commentCount}
                        onCommentCountChange={setCommentCount}
                      />
                    </div>
                  )}
                </>
              )
            ) : null}
          </div>
        </ScrollArea>

        {/* Confirmation is owned by the panel, never the menu content. */}
        {idea && (
          <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
            <AlertDialogContent onCloseAutoFocus={returnFocusToActions}>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("ideas.deleteIdea")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("ideas.deleteIdeaConfirm", { title: idea.title })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={handleDelete} disabled={isDeleting}>
                  {t("common.delete")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>

      {/* Move to Project Dialog */}
      <MoveIdeaDialog
        open={showMoveDialog}
        onOpenChange={setShowMoveDialog}
        onCloseAutoFocus={returnFocusToActions}
        ideaUuid={ideaUuid}
        projectUuid={projectUuid}
        onMoved={() => onClose()}
      />

      {/* Set Parent (lineage) Dialog */}
      {idea && (
        <SetParentDialog
          open={showSetParentDialog}
          onOpenChange={setShowSetParentDialog}
          ideaUuid={idea.uuid}
          ideaTitle={idea.title}
          projectUuid={projectUuid}
          currentParentUuid={idea.parentUuid ?? null}
          descendantUuids={idea.descendantUuids ?? []}
          onChanged={fetchIdea}
          onCloseAutoFocus={returnFocusToActions}
        />
      )}

      {/* Derive child idea — reuses the create-idea dialog, scoped to this parent */}
      {idea && (
        <NewIdeaDialog
          open={showDeriveDialog}
          onOpenChange={setShowDeriveDialog}
          onCloseAutoFocus={returnFocusToActions}
          projectUuid={projectUuid}
          parentUuid={idea.uuid}
          parentTitle={idea.title}
          onCreated={handleDerived}
        />
      )}

      {/* Assign Idea Modal */}
      {showAssignModal && idea && (
        <AssignIdeaModal
          idea={{
            uuid: idea.uuid,
            title: idea.title,
            content: idea.content,
            status: idea.status,
            assignee: idea.assignee ? { type: idea.assignee.type, uuid: idea.assignee.uuid, name: idea.assignee.name } : null,
          }}
          projectUuid={projectUuid}
          currentUserUuid={currentUserUuid}
          onClose={() => {
            setShowAssignModal(false);
            fetchIdea();
          }}
        />
      )}

      {/* Verify Elaborate cwd picker — pin-then-wake `pick` outcome. */}
      <WakeCwdPickerDialog
        open={verifyPickerState !== null}
        onCloseAutoFocus={returnFocusToActions}
        agentName={idea?.assignee?.name ?? ""}
        instances={verifyPickerState?.instances ?? []}
        onConfirm={confirmVerifyPick}
        onCancel={cancelVerifyPick}
      />

      {/* Task Detail Panel */}
      {selectedTaskUuid && selectedTask && (
        <TaskDetailPanel
          task={selectedTask}
          projectUuid={projectUuid}
          currentUserUuid={currentUserUuid}
          mode={isWideScreen ? "sidebyside" : "overlay"}
          onClose={() => {
            setSelectedTaskUuid(null);
            setSelectedTask(null);
          }}
          onBack={() => {
            setSelectedTaskUuid(null);
            setSelectedTask(null);
          }}
        />
      )}

      {/* Document Panel */}
      {selectedDoc && (
        <DocumentPanel
          title={selectedDoc.title}
          type={selectedDoc.type}
          content={selectedDoc.content}
          mode={isWideScreen ? "sidebyside" : "overlay"}
          onClose={() => setSelectedDoc(null)}
          onBack={() => setSelectedDoc(null)}
        />
      )}
    </>
  );
}
