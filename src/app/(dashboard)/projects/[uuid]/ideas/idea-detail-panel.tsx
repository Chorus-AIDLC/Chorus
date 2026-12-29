"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "@/hooks/use-progress-router";
import { useTranslations } from "next-intl";
import { X, User, CheckCircle2, Loader2, Pencil, Check, Trash2, ArrowRightLeft } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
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
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { UserIdentityAvatar as UserAvatar } from "@/components/user-identity-avatar";
import { AgentAvatar } from "@/components/ui/agent-avatar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { AssigneeInstanceLine } from "@/components/agent-presence";
import { isAssignedToActor, isAgentAssignee } from "@/lib/assignee-identity";
import { UnifiedComments } from "@/components/unified-comments";
import { getIdeaActivitiesAction } from "./[ideaUuid]/activity-actions";
import { updateIdeaAction, deleteIdeaAction } from "./actions";
import type { ActivityResponse } from "@/services/activity.service";
import { MarkdownContent } from "@/components/markdown-content";
import { ContentWithMentions } from "@/components/mention-renderer";
import { AssignIdeaModal } from "./assign-idea-modal";
import { MoveIdeaDialog } from "@/app/(dashboard)/projects/[uuid]/dashboard/panels/move-idea-dialog";
import { ElaborationPanel } from "@/components/elaboration-panel";
import { getElaborationAction, skipElaborationAction, verifyElaborationAction } from "./[ideaUuid]/elaboration-actions";
import { getProposalsForIdeaAction, getTasksForProposalAction, getTasksForIdeaAction } from "@/app/(dashboard)/projects/[uuid]/dashboard/panels/actions";
import { clientLogger } from "@/lib/logger-client";
import { StartDevelopmentButton } from "@/components/start-development-button";
import { YoloButton } from "@/components/yolo-button";
import { ReferencesSection } from "@/components/references-section";
import { SwarmRunsSection } from "@/components/swarm/swarm-runs-section";
import { IdeaTeamSection } from "@/components/agent-team/idea-team-section";
import { usePinThenWake } from "@/hooks/use-pin-then-wake";
import { WakeCwdPickerDialog } from "@/components/agent-presence/wake-cwd-picker-dialog";
import { FixedCwdAnchor } from "@/components/agent-presence/fixed-cwd-anchor";
import { reassignIdeaInstanceNoWakeAction } from "./[ideaUuid]/actions";
import { useRealtimeEntityTypeEvent, useRealtimeEntityEvent } from "@/contexts/realtime-context";
import { useCanEditProject } from "@/contexts/project-access-context";
import type { ElaborationResponse } from "@/types/elaboration";
import { canVerifyElaboration } from "@/lib/elaboration-verify";
import { motion } from "framer-motion";
import { fadeIn } from "@/lib/animation";
import { formatDateTime } from "@/lib/format-date";

interface Idea {
  uuid: string;
  title: string;
  content: string | null;
  status: string;
  elaborationStatus?: string;
  assignee: {
    type: string;
    uuid: string;
    name: string;
    avatarSeed?: string | null;
    assignedAt: string | null;
    assignedBy: { type: string; uuid: string; name: string } | null;
    // Present only when type === "agent_instance": the pinned (host, cwd) place +
    // owning agent uuid (for rendering the instance and the ownership check).
    instance?: { agentUuid: string; host: string; cwd: string | null };
  } | null;
  createdAt: string;
}

interface IdeaDetailPanelProps {
  idea: Idea;
  projectUuid: string;
  currentUserUuid: string;
  isUsedInProposal: boolean;
  onClose: () => void;
  onDeleted?: () => void;
}

// Status color configuration
const statusColors: Record<string, string> = {
  open: "bg-[#FFF3E0] dark:bg-[#3a2a12] text-[#E65100] dark:text-[#F0A050]",
  elaborating: "bg-[#E3F2FD] dark:bg-[#13253a] text-[#1976D2] dark:text-[#5AA9F0]",
  elaborated: "bg-[#E0F2F1] dark:bg-[#12292a] text-[#00796B] dark:text-[#4FD1C0]",
};

const statusI18nKeys: Record<string, string> = {
  open: "open",
  elaborating: "elaborating",
  elaborated: "elaborated",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatRelativeTime(dateString: string, t: any): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return t("time.justNow");
  if (diffMins < 60) return t("time.minutesAgo", { minutes: diffMins });
  if (diffHours < 24) return t("time.hoursAgo", { hours: diffHours });
  if (diffDays < 7) return t("time.daysAgo", { days: diffDays });
  return formatDateTime(date);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatActivityMessage(activity: ActivityResponse, t: any): string {
  const { action, actorName } = activity;

  switch (action) {
    case "created":
    case "idea_created":
      return t("activity.ideaCreated", { actor: actorName });
    case "assigned":
    case "idea_assigned":
      return t("activity.ideaAssigned", { actor: actorName });
    case "claimed":
    case "idea_claimed":
      return t("activity.ideaClaimed", { actor: actorName });
    case "released":
    case "idea_released":
      return t("activity.ideaReleased", { actor: actorName });
    case "status_changed":
    case "idea_status_changed":
      return t("activity.ideaStatusChanged", { actor: actorName });
    case "edited":
    case "idea_edited":
      return t("activity.ideaEdited", { actor: actorName });
    case "reparented":
    case "idea_reparented":
      return t("activity.ideaReparented", { actor: actorName });
    case "elaboration_started":
      return t("activity.elaborationStarted", { actor: actorName });
    case "elaboration_answered":
      return t("activity.elaborationAnswered", { actor: actorName });
    case "elaboration_skipped":
      return t("activity.elaborationSkipped", { actor: actorName });
    case "elaboration_resolved":
      return t("activity.elaborationResolved", { actor: actorName });
    // elaboration_followup is no longer emitted; retained for legacy rows.
    case "elaboration_followup":
      return t("activity.elaborationFollowup", { actor: actorName });
    default:
      return `${actorName}: ${action}`;
  }
}

export function IdeaDetailPanel({
  idea,
  projectUuid,
  currentUserUuid,
  isUsedInProposal,
  onClose,
  onDeleted,
}: IdeaDetailPanelProps) {
  const t = useTranslations();
  const router = useRouter();
  // Project Viewers are read-only: no move / edit / footer actions.
  const canMutate = useCanEditProject();
  const [activities, setActivities] = useState<ActivityResponse[]>([]);
  const [isLoadingActivities, setIsLoadingActivities] = useState(true);
  const [showAssignModal, setShowAssignModal] = useState(false);

  // Elaboration state
  const [elaboration, setElaboration] = useState<ElaborationResponse | null>(null);
  const isLoadingElaboration = false; // Loaded via useRealtimeEvent

  // Reload elaboration data (called on mount + SSE events)
  const reloadElaboration = useCallback(async () => {
    const result = await getElaborationAction(idea.uuid);
    if (result.success && result.data) {
      setElaboration(result.data);
    }
  }, [idea.uuid]);

  // Load elaboration on mount
  useEffect(() => {
    reloadElaboration();
  }, [reloadElaboration]);

  // Subscribe to SSE events to refresh elaboration when idea changes
  useRealtimeEntityTypeEvent("idea", reloadElaboration);

  // Start-Development gating data (add-stage-advance-start-development). This
  // panel doesn't otherwise load proposals/tasks, so fetch just the statuses the
  // shared predicate needs — only once the idea is elaborated (before that no
  // approved proposal can exist, so the fetch is skipped entirely).
  const [sdProposals, setSdProposals] = useState<{ status: string }[]>([]);
  const [sdTasks, setSdTasks] = useState<{ status: string }[]>([]);
  // Quick Tasks linked directly to the idea (Task.ideaUuid) — can exist at any
  // native status, so they are loaded regardless of elaboration (Yolo gating).
  const [sdLinkedTasks, setSdLinkedTasks] = useState<{ status: string }[]>([]);
  const reloadStartDevData = useCallback(async () => {
    try {
      const linked = await getTasksForIdeaAction(projectUuid, idea.uuid);
      if (linked.success && linked.data) {
        setSdLinkedTasks(linked.data.map((task) => ({ status: (task as { status: string }).status })));
      }
    } catch (e) {
      clientLogger.error("Failed to load linked tasks:", e);
    }
    if (idea.status !== "elaborated") {
      setSdProposals([]);
      setSdTasks([]);
      return;
    }
    try {
      const result = await getProposalsForIdeaAction(projectUuid, idea.uuid);
      if (!result.success || !result.data) return;
      setSdProposals(result.data.map((p) => ({ status: p.status })));
      const approved = result.data.filter((p) => p.status === "approved");
      const taskResults = await Promise.all(
        approved.map((p) => getTasksForProposalAction(projectUuid, p.uuid))
      );
      setSdTasks(
        taskResults.flatMap((r) =>
          r.success && r.data ? r.data.map((task) => ({ status: (task as { status: string }).status })) : []
        )
      );
    } catch (e) {
      clientLogger.error("Failed to load start-development gating data:", e);
    }
  }, [idea.uuid, idea.status, projectUuid]);

  useEffect(() => {
    reloadStartDevData();
  }, [reloadStartDevData]);

  // Task/proposal state changes (approve, claim, verify) shift the button's
  // preconditions — refresh on their SSE events.
  useRealtimeEntityTypeEvent("proposal", reloadStartDevData);
  useRealtimeEntityTypeEvent("task", reloadStartDevData);

  // Skip elaboration state
  const [showSkipDialog, setShowSkipDialog] = useState(false);
  const [skipReason, setSkipReason] = useState("");
  const [isSkipping, setIsSkipping] = useState(false);
  const [skipError, setSkipError] = useState<string | null>(null);

  // Verify elaboration state
  const [isVerifying, setIsVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);

  // Pin-then-wake for Verify Elaborate: verifying an elaboration wakes the
  // assigned agent to write the proposal, so it goes through the same
  // preview→(pick/auto_pin/direct) flow as Start Development / Yolo. The idea is
  // `elaborating` here, so the non-waking reassign persists the pin fully.
  const {
    start: startVerifyPinThenWake,
    pickerState: verifyPickerState,
    confirmPick: confirmVerifyPick,
    cancelPick: cancelVerifyPick,
    isResolving: isResolvingVerify,
    fixedTarget,
  } = usePinThenWake({
    reassignNoWake: reassignIdeaInstanceNoWakeAction,
    previewIdeaUuid: idea.uuid,
  });

  // Edit mode state
  const [isEditing, setIsEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(idea.title);
  const [editContent, setEditContent] = useState(idea.content || "");
  const [isSaving, setIsSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Move-to-project dialog open state. The dialog itself owns project list +
  // preview + execute logic — see MoveIdeaDialog under dashboard/panels/.
  const [showMoveDialog, setShowMoveDialog] = useState(false);

  // Track whether the initial slide-in animation has completed
  // so that server re-renders don't replay the entrance animation
  const [hasAnimated, setHasAnimated] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setHasAnimated(true), 300);
    return () => clearTimeout(timer);
  }, []);

  // Shared enable-predicate (also used by the dashboard idea-tracker panel) so
  // the two surfaces never drift. Computed from the elaboration data already
  // loaded into this panel — no extra fetch.
  const canVerify = canVerifyElaboration({
    ideaStatus: idea.status,
    elaborationStatus: idea.elaborationStatus,
    elaboration,
  });
  const canSkipElaboration =
    idea.status === "elaborating" &&
    (!idea.elaborationStatus || idea.elaborationStatus !== "resolved") &&
    // Ownership fixed (add-agent-instance-addressing): compare type AND uuid via
    // the shared helper, not uuid alone. A user-facing panel: an agent_instance
    // assignment (instance uuid) is correctly never "mine" here.
    isAssignedToActor(idea.assignee ?? null, { type: "user", uuid: currentUserUuid });
  const canEdit = canMutate && idea.status !== "elaborated";

  useEffect(() => {
    async function loadActivities() {
      setIsLoadingActivities(true);
      const result = await getIdeaActivitiesAction(idea.uuid);
      setActivities(result.activities);
      setIsLoadingActivities(false);
    }
    loadActivities();
  }, [idea.uuid]);

  // Reset edit state when idea changes
  useEffect(() => {
    setIsEditing(false);
    setEditTitle(idea.title);
    setEditContent(idea.content || "");
    setEditError(null);
  }, [idea.uuid, idea.title, idea.content]);

  const handleStartEdit = () => {
    setEditTitle(idea.title);
    setEditContent(idea.content || "");
    setEditError(null);
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditTitle(idea.title);
    setEditContent(idea.content || "");
    setEditError(null);
  };

  const handleSaveEdit = async () => {
    if (!editTitle.trim()) {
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
      router.refresh();
    } else {
      setEditError(result.error || t("ideas.updateFailed"));
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    const result = await deleteIdeaAction(idea.uuid, projectUuid);
    setIsDeleting(false);

    if (result.success) {
      onDeleted?.();
      onClose();
      router.refresh();
    }
  };

  // The actual verify wake — fired directly (direct/auto_pin) or after the human
  // picks a cwd (pick).
  const runVerifyWake = async () => {
    setIsVerifying(true);
    setVerifyError(null);

    const result = await verifyElaborationAction(idea.uuid);

    setIsVerifying(false);

    if (result.success) {
      // The Idea is now `elaborated`; its derived display status becomes
      // `planning` and the assigned daemon agent is woken (or backfilled when
      // offline) to write the proposal. We can't tell agent liveness apart
      // client-side, so we surface a single queued hint that covers both.
      setVerified(true);
      router.refresh();
    } else {
      setVerifyError(result.error || t("elaboration.verifyFailed"));
    }
  };

  const handleVerify = () => {
    // Route through pin-then-wake: on `pick` it opens the cwd picker (persisting
    // the chosen instance before waking), else wakes immediately.
    startVerifyPinThenWake({ ideaUuid: idea.uuid, wake: runVerifyWake });
  };

  const handleSkipElaboration = async () => {
    if (!skipReason.trim()) {
      setSkipError(t("elaboration.skipReasonRequired"));
      return;
    }

    setIsSkipping(true);
    setSkipError(null);

    const result = await skipElaborationAction(idea.uuid, skipReason.trim());

    setIsSkipping(false);

    if (result.success) {
      setShowSkipDialog(false);
      setSkipReason("");
      router.refresh();
    } else {
      setSkipError(result.error || t("common.genericError"));
    }
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/20"
        onClick={onClose}
      />

      {/* Panel */}
      <div className={`fixed right-0 top-14 md:top-0 z-50 flex h-[calc(100%-3.5rem)] md:h-full w-full md:w-[480px] flex-col bg-card shadow-xl border-l border-border ${hasAnimated ? "" : "animate-in slide-in-from-right duration-300"}`}>
        {/* Panel Header */}
        <div className="flex items-center justify-between border-b border-secondary px-6 py-5">
          <div className="flex-1 min-w-0">
            {isEditing ? (
              <h2 className="text-base font-semibold text-foreground">
                {t("ideas.editIdea")}
              </h2>
            ) : (
              <>
                <h2 className="text-base font-semibold text-foreground truncate">
                  {idea.title}
                </h2>
                <div className="mt-1.5 flex items-center gap-2">
                  <Badge className={statusColors[idea.status] || ""}>
                    {t(`status.${statusI18nKeys[idea.status] || idea.status}`)}
                  </Badge>
                  <span className="text-xs text-[#9A9A9A]">
                    {formatDateTime(idea.createdAt)}
                  </span>
                </div>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 ml-4">
            {canMutate && !isEditing && (
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8 border-border"
                onClick={() => setShowMoveDialog(true)}
                title={t("ideas.actions.move")}
                aria-label={t("ideas.actions.move")}
              >
                <ArrowRightLeft className="h-4 w-4 text-muted-foreground" />
              </Button>
            )}
            {canEdit && !isEditing && (
              <Button
                variant="outline"
                size="icon"
                className="h-8 w-8 border-border"
                onClick={handleStartEdit}
              >
                <Pencil className="h-4 w-4 text-muted-foreground" />
              </Button>
            )}
            <Button
              variant="outline"
              size="icon"
              className="h-8 w-8 border-border"
              onClick={isEditing ? handleCancelEdit : onClose}
            >
              <X className="h-4 w-4 text-muted-foreground" />
            </Button>
          </div>
        </div>

        {/* Panel Body - Scrollable */}
        <ScrollArea className="flex-1 min-h-0 [&_[data-slot=scroll-area-viewport]>div]:!block">
          <div className="flex min-h-full flex-col px-6 py-5">
            {isEditing ? (
              /* Edit Mode */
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
              </div>
            ) : (
              /* View Mode */
              <motion.div variants={fadeIn} initial="initial" animate="animate">
                {/* Assignee Section */}
                <div>
                  <label className="text-[11px] font-medium uppercase tracking-wider text-[#9A9A9A]">
                    {t("common.assignee")}
                  </label>
                  <div className="mt-2 flex items-center gap-2.5 rounded-lg bg-background p-3">
                    {idea.assignee ? (
                      <>
                        {isAgentAssignee(idea.assignee) ? (
                          <AgentAvatar name={idea.assignee.name} size={28} className="rounded-full" />
                        ) : (
                          <UserAvatar userUuid={idea.assignee.uuid} name={idea.assignee.name} avatarSeed={idea.assignee.avatarSeed} size={28} decorative />
                        )}
                        <div className="min-w-0">
                          <div className="text-sm font-medium text-foreground">
                            {idea.assignee.name}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {isAgentAssignee(idea.assignee)
                              ? `${t("common.agent")} • ${idea.assignee.assignedAt ? formatDateTime(idea.assignee.assignedAt) : ""}`
                              : t("common.user")}
                          </div>
                          {/* Pinned (host, cwd) place for an agent_instance assignee. */}
                          {idea.assignee.type === "agent_instance" && idea.assignee.instance && (
                            <div className="mt-1">
                              <AssigneeInstanceLine
                                cwd={idea.assignee.instance.cwd}
                                host={idea.assignee.instance.host}
                              />
                            </div>
                          )}
                        </div>
                      </>
                    ) : (
                      <span className="text-sm text-[#9A9A9A]">{t("common.unassigned")}</span>
                    )}
                  </div>
                </div>

                {/* Elaboration Section */}
                {!isLoadingElaboration && elaboration && elaboration.rounds.length > 0 && (
                  <div className="mt-5">
                    <ElaborationPanel
                      ideaUuid={idea.uuid}
                      elaboration={elaboration}
                      onRefresh={async () => {
                        const result = await getElaborationAction(idea.uuid);
                        if (result.success && result.data) {
                          setElaboration(result.data);
                        }
                      }}
                    />
                  </div>
                )}

                {/* Content Section */}
                <div className="mt-5">
                  <label className="text-[11px] font-medium uppercase tracking-wider text-[#9A9A9A]">
                    {t("common.content")}
                  </label>
                  <div className="mt-2">
                    {idea.content ? (
                      <div className="prose prose-sm max-w-none text-[13px] leading-relaxed text-foreground">
                        <MarkdownContent>{idea.content}</MarkdownContent>
                      </div>
                    ) : (
                      <p className="text-sm italic text-[#9A9A9A]">{t("common.noContent")}</p>
                    )}
                  </div>
                </div>

                {/* Activity Section */}
                <div className="mt-5 flex-1">
                  <label className="text-[11px] font-medium uppercase tracking-wider text-[#9A9A9A]">
                    {t("common.activity")}
                  </label>
                  <div className="mt-2 space-y-3">
                    {isLoadingActivities ? (
                      <div className="flex items-center justify-center py-4">
                        <Loader2 className="h-4 w-4 animate-spin text-[#9A9A9A]" />
                      </div>
                    ) : activities.length === 0 ? (
                      <p className="text-sm text-[#9A9A9A] italic">{t("common.noActivity")}</p>
                    ) : (
                      activities.map((activity) => (
                        <div key={activity.uuid} className="flex items-start gap-2.5">
                          <div className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[#9A9A9A]" />
                          <div className="flex-1">
                            <p className="text-[13px] text-foreground">
                              {formatActivityMessage(activity, t)}
                            </p>
                            <p className="text-[11px] text-[#9A9A9A]">{formatRelativeTime(activity.createdAt, t)}</p>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <IdeaTeamSection ideaUuid={idea.uuid} />

                <SwarmRunsSection ideaUuid={idea.uuid} />

                {/* References Section — external evidence linked to the idea. */}
                <div className="mt-5">
                  <label className="text-[11px] font-medium uppercase tracking-wider text-[#9A9A9A]">
                    {t("references.title")}
                  </label>
                  <div className="mt-2">
                    <ReferencesSection
                      targetType="idea"
                      targetUuid={idea.uuid}
                      canWrite
                      compact
                    />
                  </div>
                </div>

                {/* Comments Section */}
                <div className="mt-5">
                  <label className="text-[11px] font-medium uppercase tracking-wider text-[#9A9A9A]">
                    {t("comments.title")}
                  </label>
                  <div className="mt-2">
                    <UnifiedComments
                      targetType="idea"
                      targetUuid={idea.uuid}
                      currentUserUuid={currentUserUuid}
                      compact
                    />
                  </div>
                </div>
              </motion.div>
            )}
          </div>
        </ScrollArea>

        {/* Panel Footer */}
        <div className="border-t border-secondary px-6 py-4">
          <div className="flex items-center justify-between gap-3">
            {isEditing ? (
              <>
                <Button
                  variant="outline"
                  className="border-border"
                  onClick={handleCancelEdit}
                  disabled={isSaving}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  className="bg-primary hover:bg-[#B56A42] text-white"
                  onClick={handleSaveEdit}
                  disabled={isSaving || !editTitle.trim()}
                >
                  {isSaving ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      {t("common.saving")}
                    </>
                  ) : (
                    <>
                      <Check className="mr-2 h-4 w-4" />
                      {t("ideas.saveChanges")}
                    </>
                  )}
                </Button>
              </>
            ) : !canMutate ? null : (
              <>
                {/* Icon-only (Option C — declutter the action row): the (re)assign
                    label rides a shadcn Tooltip (+ aria-label for a11y) so the
                    stage primary CTA stays the only full-text button. */}
                <TooltipProvider delayDuration={300}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="outline"
                        size="icon"
                        className="shrink-0 h-8 w-8 border-border"
                        onClick={() => setShowAssignModal(true)}
                        aria-label={idea.assignee ? t("common.reassign") : t("common.assign")}
                      >
                        <User className="h-4 w-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {idea.assignee ? t("common.reassign") : t("common.assign")}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
                {/* Middle area: help text or action buttons */}
                <div className="flex-1 min-w-0 flex flex-wrap items-center gap-2">
                  {canSkipElaboration && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="border-border"
                      onClick={() => {
                        setSkipReason("");
                        setSkipError(null);
                        setShowSkipDialog(true);
                      }}
                    >
                      {t("elaboration.skipButton")}
                    </Button>
                  )}
                  {/* Verify Elaborate — the human "elaboration is confirmed, the
                      agent should write the proposal" action. Replaces the old
                      idea-panel "Create Proposal" button. No manual
                      create-proposal fallback is offered here. */}
                  {fixedTarget && <FixedCwdAnchor target={fixedTarget} />}
                  {canVerify && !verified && (
                    <Button
                      className="bg-primary hover:bg-[#B56A42] text-white"
                      onClick={handleVerify}
                      disabled={isVerifying || isResolvingVerify}
                    >
                      {isVerifying ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          {t("elaboration.verifying")}
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="mr-2 h-4 w-4" />
                          {t("elaboration.verifyButton")}
                        </>
                      )}
                    </Button>
                  )}
                  {verified && (
                    <span className="text-[11px] text-[#00796B] dark:text-[#4FD1C0]">
                      {t("elaboration.verifiedQueuedHint")}
                    </span>
                  )}
                  {verifyError && (
                    <span className="text-[11px] text-destructive">{verifyError}</span>
                  )}
                  {/* Start Development — human "the plan is approved, go build
                      it" action (add-stage-advance-start-development). Same
                      shared-predicate contract as Verify Elaborate; presence
                      gating + per-error-code toasts live in the component. */}
                  <StartDevelopmentButton
                    ideaUuid={idea.uuid}
                    assignee={idea.assignee}
                    assigneeName={idea.assignee?.name}
                    proposals={sdProposals}
                    tasks={sdTasks}
                    onStarted={() => {
                      router.refresh();
                    }}
                  />
                  {/* Yolo — human "drive this whole idea to done via the yolo
                      skill" action (add-stage-advance-yolo). Fed the same
                      gating arrays as Start Development; shows at any incomplete
                      stage. */}
                  <YoloButton
                    ideaUuid={idea.uuid}
                    assignee={idea.assignee}
                    assigneeName={idea.assignee?.name}
                    proposals={sdProposals}
                    tasks={sdTasks}
                    linkedTasks={sdLinkedTasks}
                    elaborationStatus={idea.elaborationStatus}
                    onStarted={() => {
                      router.refresh();
                    }}
                  />
                </div>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      className="shrink-0 h-8 w-8 border-border text-[#EF4444] dark:text-[#F0897E] hover:bg-[#FFEBEE] dark:hover:bg-[#331619] hover:text-[#EF4444] hover:border-[#EF4444]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>{t("ideas.deleteIdea")}</AlertDialogTitle>
                      <AlertDialogDescription>
                        {t("ideas.deleteIdeaConfirm", { title: idea.title })}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                      <AlertDialogAction
                        variant="destructive"
                        onClick={handleDelete}
                        disabled={isDeleting}
                      >
                        {isDeleting ? (
                          <>
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                            {t("common.delete")}
                          </>
                        ) : (
                          t("common.delete")
                        )}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Skip Elaboration Dialog */}
      <AlertDialog open={showSkipDialog} onOpenChange={setShowSkipDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("elaboration.skipConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("elaboration.skipConfirmDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="skip-reason" className="text-[13px] font-medium text-foreground">
              {t("elaboration.skipReasonLabel")}
            </Label>
            <Input
              id="skip-reason"
              value={skipReason}
              onChange={(e) => {
                setSkipReason(e.target.value);
                if (skipError) setSkipError(null);
              }}
              placeholder={t("elaboration.skipReasonPlaceholder")}
              className="border-border text-sm focus-visible:ring-primary"
              autoFocus
            />
            {skipError && (
              <p className="text-xs text-destructive">{skipError}</p>
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isSkipping}>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleSkipElaboration();
              }}
              disabled={isSkipping || !skipReason.trim()}
              className="bg-primary hover:bg-[#B56A42] text-white"
            >
              {isSkipping ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  {t("common.processing")}
                </>
              ) : (
                t("elaboration.skipButton")
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Move to Project Dialog — shared component handles preview + execute. */}
      <MoveIdeaDialog
        open={showMoveDialog}
        onOpenChange={setShowMoveDialog}
        ideaUuid={idea.uuid}
        projectUuid={projectUuid}
        onMoved={() => {
          // After a successful move the idea no longer belongs to this project,
          // so collapse the panel and let the parent list re-render.
          onClose();
        }}
      />

      {/* Assign Idea Modal */}
      {showAssignModal && (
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
            onClose();
          }}
        />
      )}

      {/* Verify Elaborate cwd picker — pin-then-wake `pick` outcome. */}
      <WakeCwdPickerDialog
        open={verifyPickerState !== null}
        agentName={idea.assignee?.name ?? ""}
        instances={verifyPickerState?.instances ?? []}
        onConfirm={confirmVerifyPick}
        onCancel={cancelVerifyPick}
      />
    </>
  );
}
