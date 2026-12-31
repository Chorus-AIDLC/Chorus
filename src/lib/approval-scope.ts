// src/lib/approval-scope.ts
// Data shapes + pure mappers for the approval / acceptance scope shown in the
// approve and verify confirm dialogs (openspec add-pending-actions-view D7).
// Kept out of the "use client" component module so server pages and server
// actions can call the mappers directly.

export interface ApprovalScopeData {
  documents: Array<{ title: string; type: string }>;
  tasks: Array<{ title: string; priority: string | null; acCount: number }>;
  /** ISO timestamp of the proposal's last update. */
  updatedAt: string;
}

export interface AcceptanceScopeData {
  total: number;
  passed: number;
  requiredUnmet: number;
}

interface DocumentDraftLike {
  title: string;
  type: string;
}

interface TaskDraftLike {
  title: string;
  priority?: string | null;
  acceptanceCriteriaItems?: unknown[] | null;
}

export function toApprovalScope(
  documentDrafts: DocumentDraftLike[] | null | undefined,
  taskDrafts: TaskDraftLike[] | null | undefined,
  updatedAt: Date | string,
): ApprovalScopeData {
  return {
    documents: (documentDrafts ?? []).map((d) => ({ title: d.title, type: d.type })),
    tasks: (taskDrafts ?? []).map((t) => ({
      title: t.title,
      priority: t.priority ?? null,
      acCount: Array.isArray(t.acceptanceCriteriaItems) ? t.acceptanceCriteriaItems.length : 0,
    })),
    updatedAt: typeof updatedAt === "string" ? updatedAt : updatedAt.toISOString(),
  };
}

export function toAcceptanceScope(
  rows: Array<{ required: boolean; status: string }>,
): AcceptanceScopeData {
  return {
    total: rows.length,
    passed: rows.filter((r) => r.status === "passed").length,
    requiredUnmet: rows.filter((r) => r.required && r.status !== "passed").length,
  };
}
