"use client";

import { useState, useEffect, useTransition } from "react";
import { useRouter } from "@/hooks/use-progress-router";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { AssignModal } from "@/components/assign-modal";
import { UserPlus, CheckCircle, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AcceptanceScope } from "@/components/approval-scope";
import type { AcceptanceScopeData } from "@/lib/approval-scope";
import { getTaskAcceptanceScopeAction } from "@/app/(dashboard)/pending/actions";
import { claimTaskAction, claimTaskToAgentAction, claimTaskToUserAction, verifyTaskAction, getDeveloperAgentsAction } from "./actions";

interface Agent {
  uuid: string;
  name: string;
  roles: string[];
  ownerUuid?: string | null;
}

interface CompanyUser {
  uuid: string;
  name: string | null;
  email: string | null;
}

interface TaskActionsProps {
  taskUuid: string;
  projectUuid: string;
  status: string;
  currentUserUuid?: string;
  /** AC status for the verify confirm dialog (D7); loaded on open when omitted. */
  acceptanceScope?: AcceptanceScopeData | null;
}

export function TaskActions({ taskUuid, status, currentUserUuid, acceptanceScope }: TaskActionsProps) {
  const t = useTranslations();
  const router = useRouter();
  const [showAssignModal, setShowAssignModal] = useState(false);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [users, setUsers] = useState<CompanyUser[]>([]);
  const [isPending, startTransition] = useTransition();
  const [verifyDialogOpen, setVerifyDialogOpen] = useState(false);
  const [loadedScope, setLoadedScope] = useState<AcceptanceScopeData | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const scope = acceptanceScope ?? loadedScope;

  useEffect(() => {
    if (!verifyDialogOpen || acceptanceScope) return;
    let cancelled = false;
    getTaskAcceptanceScopeAction(taskUuid)
      .then((r) => {
        if (!cancelled && r.success) setLoadedScope(r.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [verifyDialogOpen, acceptanceScope, taskUuid]);

  useEffect(() => {
    // Load Developer agents and users when modal opens
    if (showAssignModal) {
      getDeveloperAgentsAction().then(({ agents, users }) => {
        setAgents(agents);
        setUsers(users || []);
      });
    }
  }, [showAssignModal]);

  const handleAssignToSelf = async () => {
    return claimTaskAction(taskUuid);
  };

  const handleAssignToAgent = async (agentUuid: string) => {
    return claimTaskToAgentAction(taskUuid, agentUuid);
  };

  const handleAssignToUser = async (userUuid: string) => {
    return claimTaskToUserAction(taskUuid, userUuid);
  };

  const handleVerify = () => {
    startTransition(async () => {
      setVerifyError(null);
      const result = await verifyTaskAction(taskUuid);
      if (result.success) {
        setVerifyDialogOpen(false);
        router.refresh();
      } else {
        setVerifyError(result.error || t("pending.actionFailed"));
      }
    });
  };

  return (
    <div className="flex gap-2">
      {status === "open" && (
        <>
          <Button
            onClick={() => setShowAssignModal(true)}
            className="bg-primary hover:bg-[#B56A42] text-white"
          >
            <UserPlus className="mr-2 h-4 w-4" />
            {t("common.assign")}
          </Button>
          <AssignModal
            open={showAssignModal}
            onOpenChange={setShowAssignModal}
            title={t("tasks.assignTask")}
            agents={agents}
            users={users}
            currentUserUuid={currentUserUuid}
            onAssignToSelf={handleAssignToSelf}
            onAssignToAgent={handleAssignToAgent}
            onAssignToUser={handleAssignToUser}
          />
        </>
      )}
      {status === "to_verify" && (
        <Button
          onClick={() => setVerifyDialogOpen(true)}
          disabled={isPending}
          className="bg-green-600 hover:bg-green-700 text-white"
        >
          {isPending ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <CheckCircle className="mr-2 h-4 w-4" />
          )}
          {isPending ? t("common.processing") : t("common.verify")}
        </Button>
      )}
      <Dialog open={verifyDialogOpen} onOpenChange={setVerifyDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("pending.dialog.verifyTitle")}</DialogTitle>
            <DialogDescription>{t("pending.dialog.verifyDescriptionGeneric")}</DialogDescription>
          </DialogHeader>
          {scope ? (
            <AcceptanceScope scope={scope} />
          ) : (
            <p className="text-xs text-muted-foreground">{t("pending.scope.loading")}</p>
          )}
          {verifyError && (
            <p role="alert" className="text-xs text-[#D32F2F] dark:text-[#F08078]">{verifyError}</p>
          )}
          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              onClick={() => setVerifyDialogOpen(false)}
              className="border-border text-muted-foreground"
            >
              {t("pending.dialog.cancel")}
            </Button>
            <Button
              onClick={handleVerify}
              disabled={isPending}
              className="bg-green-600 hover:bg-green-700 text-white"
            >
              {isPending ? t("pending.dialog.processing") : t("pending.actions.verify")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Button
        variant="outline"
        className="border-border text-muted-foreground"
        onClick={() => router.back()}
      >
        {t("common.back")}
      </Button>
    </div>
  );
}
