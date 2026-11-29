"use client";

// Shared "Verify task" confirm dialog (openspec add-pending-actions-view D7):
// shows the AcceptanceScope (AC passed/total, required unmet) before the
// caller's verify action runs. Used by the Pending page inline verify and the
// task detail panel's "Mark as verified" button. The caller supplies the action
// so each surface keeps its own server path; this component only confirms.

import { useEffect, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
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

export interface VerifyTaskResult {
  success: boolean;
  error?: string;
  code?: string;
}

interface VerifyTaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskUuid: string;
  taskTitle?: string;
  /** Pre-computed scope; when omitted it is loaded on open. */
  scope?: AcceptanceScopeData | null;
  onConfirm: () => Promise<VerifyTaskResult>;
  onSuccess?: () => void;
  /** Called instead of showing an error when the result carries code "stale". */
  onStale?: () => void;
}

export function VerifyTaskDialog({
  open,
  onOpenChange,
  taskUuid,
  taskTitle,
  scope,
  onConfirm,
  onSuccess,
  onStale,
}: VerifyTaskDialogProps) {
  const t = useTranslations("pending");
  const [loaded, setLoaded] = useState<AcceptanceScopeData | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const effective = scope ?? loaded;

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
    if (scope) return;
    let cancelled = false;
    setLoadFailed(false);
    getTaskAcceptanceScopeAction(taskUuid)
      .then((r) => {
        if (cancelled) return;
        if (r.success) setLoaded(r.data);
        else setLoadFailed(true);
      })
      .catch(() => !cancelled && setLoadFailed(true));
    return () => {
      cancelled = true;
    };
  }, [open, scope, taskUuid]);

  const confirm = () => {
    setError(null);
    startTransition(async () => {
      const result = await onConfirm();
      if (result.success) {
        onOpenChange(false);
        onSuccess?.();
        return;
      }
      if (result.code === "stale" && onStale) {
        onStale();
        return;
      }
      setError(result.error || t("actionFailed"));
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="verify-task-dialog">
        <DialogHeader>
          <DialogTitle>{t("dialog.verifyTitle")}</DialogTitle>
          <DialogDescription>
            {taskTitle ? t("dialog.verifyDescription", { title: taskTitle }) : t("dialog.verifyDescriptionGeneric")}
          </DialogDescription>
        </DialogHeader>
        {effective ? (
          <AcceptanceScope scope={effective} />
        ) : loadFailed ? (
          <p className="text-xs text-muted-foreground">{t("scope.loadFailed")}</p>
        ) : (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("scope.loading")}
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border text-muted-foreground">
            {t("dialog.cancel")}
          </Button>
          <Button
            onClick={confirm}
            disabled={isPending}
            data-testid="verify-task-confirm"
            className="bg-[#5A9E6F] hover:bg-[#4A8E5F] text-white dark:bg-[#3F7A52] dark:hover:bg-[#4A8E5F]"
          >
            {isPending ? t("dialog.processing") : t("actions.verify")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
