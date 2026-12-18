"use client";

// Approval / acceptance scope summaries shown inside approve and verify confirm
// dialogs (openspec add-pending-actions-view D7). Shared by the Pending page
// inline dialogs, the proposal detail approve dialog and the task verify dialog.

import { useTranslations } from "next-intl";
import { FileText, ListChecks, CheckCircle2, AlertTriangle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { elapsedBucket } from "@/lib/pending-time";
import type { ApprovalScopeData, AcceptanceScopeData } from "@/lib/approval-scope";

export type { ApprovalScopeData, AcceptanceScopeData } from "@/lib/approval-scope";

const DOC_TYPES = new Set(["prd", "spec", "design", "tech_design", "adr", "guide", "note", "report", "other"]);
const PRIORITIES = new Set(["low", "medium", "high"]);

export function ApprovalScope({ scope, now }: { scope: ApprovalScopeData; now?: number }) {
  const t = useTranslations("pending");
  const updated = elapsedBucket(scope.updatedAt, now);

  return (
    <div data-testid="approval-scope" className="space-y-3 rounded-lg border border-border bg-secondary/50 p-3">
      <div>
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <FileText className="h-3.5 w-3.5 text-muted-foreground" />
          {t("scope.documents", { count: scope.documents.length })}
        </div>
        {scope.documents.length === 0 ? (
          <p className="pl-5 text-xs text-muted-foreground">{t("scope.noDocuments")}</p>
        ) : (
          <ul className="space-y-1 pl-5">
            {scope.documents.map((doc, i) => (
              <li key={`${doc.title}-${i}`} className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate">{doc.title}</span>
                <Badge variant="outline" className="text-[10px]">
                  {DOC_TYPES.has(doc.type) ? t(`docType.${doc.type}`) : doc.type}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <ListChecks className="h-3.5 w-3.5 text-muted-foreground" />
          {t("scope.tasks", { count: scope.tasks.length })}
        </div>
        {scope.tasks.length === 0 ? (
          <p className="pl-5 text-xs text-muted-foreground">{t("scope.noTasks")}</p>
        ) : (
          <ul className="space-y-1 pl-5">
            {scope.tasks.map((task, i) => (
              <li key={`${task.title}-${i}`} className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate">{task.title}</span>
                {task.priority && (
                  <Badge variant="outline" className="text-[10px]">
                    {PRIORITIES.has(task.priority) ? t(`priority.${task.priority}`) : task.priority}
                  </Badge>
                )}
                <span className="shrink-0 text-[10px]">{t("scope.acCount", { count: task.acCount })}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">{t(`scope.updated.${updated.key}`, updated.params)}</p>
    </div>
  );
}

export function AcceptanceScope({ scope }: { scope: AcceptanceScopeData }) {
  const t = useTranslations("pending");
  const blocked = scope.requiredUnmet > 0;

  return (
    <div data-testid="acceptance-scope" className="space-y-1.5 rounded-lg border border-border bg-secondary/50 p-3">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <ListChecks className="h-3.5 w-3.5 text-muted-foreground" />
        {scope.total === 0
          ? t("scope.noCriteria")
          : t("scope.acPassed", { passed: scope.passed, total: scope.total })}
      </div>
      {blocked ? (
        <div className="flex items-center gap-1.5 text-xs text-[#B26A00] dark:text-[#F0B860]">
          <AlertTriangle className="h-3.5 w-3.5" />
          {t("scope.requiredUnmet", { count: scope.requiredUnmet })}
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-xs text-[#2E7D4F] dark:text-[#6FD19A]">
          <CheckCircle2 className="h-3.5 w-3.5" />
          {t("scope.requiredMet")}
        </div>
      )}
    </div>
  );
}
