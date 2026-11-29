## Context

Chorus already records every waiting state on formal resources — `Proposal.status = pending`, `Task.status = to_verify`, `ElaborationRound.status = pending_answers`, `DaemonExecution.status = interrupted`, `DaemonSessionTurn.wakeError`, and `DaemonConnection` liveness (`isEffectivelyOnline` in `src/services/daemon-connection.service.ts`). Notifications (`src/services/notification.service.ts`) are a message stream keyed by `readAt`, which conflates "seen" with "resolved". This change adds a read model over those resources. It does not add a second state machine.

Decisions fixed in elaboration (rounds 1–2):

| Topic | Decision |
|---|---|
| Surface | New global sidebar page `/pending` (cross-project, project filter) |
| Audience | Only items where the current user is the actual handler |
| Types | Proposal pending, Task to_verify, Elaboration pending_answers, daemon execution exceptions, agent offline with work |
| Agent questions | Structured only (Elaboration rounds); comment @-questions excluded |
| Versioning | No schema change on Proposal; derive from status + `updatedAt` |
| Inline actions | Approve / reject / verify / reopen inline with confirm dialog |
| Impact | Show unlock counts |
| Digest | In-app, daily, per-user toggle in notification preferences |
| Handler (approvals) | Source Idea requester (creator / assigner) |
| Handler (exec) | Agent owner |
| Offline rule | Agent has no effectively-online connection AND has assigned unfinished Task/Idea |

## Goals / Non-Goals

**Goals:** accurate, derived list of the user's open waits. Resolved, withdrawn or stale items vanish. Waits on a human are kept apart from execution exceptions. Inline actions keep every existing permission and acceptance-criteria gate.

**Non-Goals:** comment-based question detection; project-wide / admin views; MCP / agent exposure; Proposal revision numbers; dependency-blocked items as their own type; external delivery.

## Decisions

### D1. Pure derivation, no wait-item table

`buildPendingItems(auth, { projectUuids?, types? })` runs a bounded set of queries per call and returns `PendingItem[]`. Items have a stable synthetic key `"<type>:<entityUuid>"` (exec items: `"exec_interrupted:<executionUuid>"`, `"exec_failed_turn:<turnUuid>"`, `"agent_offline:<agentUuid>"`). Because existence = "source still waiting", criteria 2 (handled / withdrawn / stale items disappear) holds by construction.

Alternative considered: materialize `PendingItem` rows on status transitions. Rejected for v1. It duplicates state, needs backfill, and drifts from the source resources.

### D2. Handler resolution

`resolveIdeaRequesters(idea) → userUuid[]`:
- `createdByUuid` resolved against User first. Idea has **no `createdByType`** column, so the creator type is found by a batched lookup: if the UUID matches a User in the company it is a user; an agent creator is not a handler;
- `assignedByType/assignedByUuid` when `assignedByType = user`.
Deduplicated. An item is visible to user U iff U ∈ handlers and U has project access (`accessibleProjectUuids`).

| Type | Source | Handler |
|---|---|---|
| `proposal_pending` | Proposal `status=pending` | requesters of each `inputUuids` Idea (inputType=idea); inputType=document → document creator (user) |
| `task_to_verify` | Task `status=to_verify` | `proposalUuid` → that proposal's input Ideas' requesters; `ideaUuid` (Quick Task linked to an Idea) → Idea requesters; neither → task `createdBy`/`assignedBy` when user |
| `elaboration_pending` | latest ElaborationRound of an Idea with `status=pending_answers` | Idea requesters |
| `exec_interrupted` | DaemonExecution `status=interrupted` | `agent.ownerUuid` |
| `exec_failed_turn` | latest DaemonSessionTurn per DaemonSession where `wakeError IS NOT NULL` and no later turn exists in that session | `agent.ownerUuid` |
| `agent_offline` | Agent that has ≥1 DaemonConnection row ever, zero effectively-online connections, and ≥1 assigned unfinished Task (`assigned`/`in_progress`) or Idea (non-closed, derivedStatus ≠ done). "Assigned to the agent" means `assigneeType = agent` with `assigneeUuid = agent.uuid` **or** `assigneeType = agent_instance` with `assigneeUuid` ∈ that agent's `AgentInstance.uuid`s (resolved in one batched query on `AgentInstance.agentUuid`). Daemon work is normally instance-pinned, so the instance branch is the main case. | `agent.ownerUuid` |

Agents that have never registered a daemon connection (pure plugin/MCP agents) are excluded from `agent_offline`. Without this rule they would always look offline. For Elaboration, "the human waited on" is the requester, which matches the elaboration flow (the PM agent @-mentions the requester).

### D3. Item contract (Module Contract shared by all tasks)

```ts
type PendingItemType =
  | "proposal_pending" | "task_to_verify" | "elaboration_pending"
  | "exec_interrupted" | "exec_failed_turn" | "agent_offline";

interface PendingItem {
  key: string;                 // "<type>:<uuid>"
  type: PendingItemType;
  category: "human_wait" | "execution";   // criterion 3: wait-on-human vs agent exception
  projectUuid: string; projectName: string;
  entity: { type: "proposal" | "task" | "idea" | "agent"; uuid: string; title: string; href: string };
  reason: string;              // i18n key, e.g. "pending.reason.proposalPending"
  reasonParams?: Record<string, string | number>;
  waitingSince: string;        // ISO; source of the wait (see D4)
  version: string;             // source row updatedAt ISO — stale guard token
  actor?: { type: "user" | "agent"; uuid: string; name: string }; // who is waiting on me
  evidence: Array<{ label: string; href: string }>; // AC summary, drafts, session, execution
  impact: PendingImpact;
  actions: PendingActionKind[]; // filtered by the viewer's permission
}
interface PendingImpact { tasks?: number; documents?: number; unblockedTasks?: number; stalledItems?: number; ideaCanProceed?: boolean }
type PendingActionKind = "approve_proposal" | "reject_proposal" | "verify_task" | "reopen_task" | "answer_elaboration" | "open_session" | "open";
```

The REST route `GET /api/pending?projectUuid=&type=` returns `{ success, data: { items, counts: { total, byType, byProject } } }`. Results are sorted by `waitingSince` ascending (oldest first), ties broken by impact (sum of counts) descending.

### D4. waitingSince

- proposal: latest `submitted` activity for that proposal, falling back to `updatedAt`;
- task: latest activity moving it to `to_verify`, falling back to `updatedAt`;
- elaboration: round `createdAt`;
- exec_interrupted: execution `updatedAt`; failed turn: `endedAt ?? createdAt`;
- agent_offline: max `lastSeenAt` across that agent's connections.

### D5. Impact counts

- proposal: `taskDrafts.length`, `documentDrafts.length`.
- task: number of tasks that depend on this task and whose every other dependency is already `done`/`closed`. The `checkDependenciesResolved` logic in `task.service.ts` is reused, and the count is computed in one batched query over `TaskDependency` for all listed tasks.
- elaboration: `ideaCanProceed = true` when this is the only unanswered round.
- exec / offline: `stalledItems` = assigned unfinished Tasks + Ideas of that agent, counting both `agent` and `agent_instance` assignments (offline), or 1 + entity's dependent tasks (interrupted).

Liveness reuses `isEffectivelyOnline` from `daemon-connection.service.ts`. It is currently module-private, so T1 exports it (no behavior change).

### D5b. Action visibility = existing permission model

For user viewers, the existing detail-page actions gate approve/reject/verify/reopen on the **project `editor` role** via `denyUnlessEntityAccess(auth, entityType, uuid, "editor")` (`src/lib/project-access-action`). There is no separate "proposal approval permission" for users. `actions[]` is filtered with the same role check (batched per project), so a viewer-only member sees items but no mutating actions.

### D6. Stale guard for inline actions

New server actions in `src/app/(dashboard)/pending/actions.ts`:
`approveProposalFromPending(uuid, expectedVersion, note?)`, `rejectProposalFromPending(...)`, `verifyTaskFromPending(uuid, expectedVersion)`, `reopenTaskFromPending(uuid, expectedVersion, note?)`.
Each one re-reads the row, compares `updatedAt.toISOString()` with `expectedVersion` and checks that status is still the waiting status. If either check fails it returns `{ success:false, code:"stale" }` and changes nothing. Otherwise it delegates to the **existing** action (`approveProposalAction`, `rejectProposalAction`, `verifyTaskAction`, and for reopen `updateTaskStatusAction(taskUuid, "in_progress")`, the only existing reopen path). `updateTaskStatusAction` has no note parameter and no to_verify status check, so the stale guard is the only "still waiting" protection on reopen. An optional reopen note is posted as a regular comment via the existing comment service after the status change succeeds, so permission checks, AC gate (`checkAcceptanceCriteriaGate`), activity logging, notifications and wakes stay identical (criterion 4). The compare-then-act window is accepted as a small residual race. The existing services already reject on wrong status.

### D7. Approval scope display

The shared `ApprovalScope` component lists the document draft titles + types, the task draft titles + priority + AC count, and "last updated <relative>". It is used in the inline confirm dialog and in the existing Proposal approve dialog (`proposal-actions.tsx`). For tasks, `AcceptanceScope` shows the AC passed/total and the required-unmet count, and is used in the inline dialog and in `task-actions.tsx`.

### D8. Notification staleness badge

`GET /api/notifications` (list) gains a derived `stillPending?: boolean`. It is computed only for actions that represent a wait (`proposal_submitted`, `task_submitted_for_verify` or the equivalent existing action names, `elaboration_requested`), by batch-checking the current source status. The popup renders a muted "No longer pending" badge when `stillPending === false`. Read state is untouched.

### D9. Daily digest

- Trigger: an in-process interval registered from `src/instrumentation.ts` (Node runtime only), firing hourly. The job runs only when `now` is past the configured local hour (`PENDING_DIGEST_HOUR`, default 9, server timezone). Multi-instance safety: the job takes `pg_try_advisory_lock(<constant>)`, so only one instance runs. Per-recipient idempotency: skip if a `pending_digest` Notification already exists for (recipient, project) with `createdAt >= start of today`.
- For each user with `pendingDigest = true` and ≥1 open item, create **one Notification per (user, project)** with `action = "pending_digest"`, `entityType = "project"`, `entityUuid = projectUuid`, a message carrying counts by type, linking to `/pending?project=<uuid>`. `Notification.projectUuid` is required, so the digest is per project. A user with items in one project gets exactly one.
- Digest notifications must not trigger agent wakes (recipients are users only).
- Schema: `NotificationPreference.pendingDigest Boolean @default(true)`; exposed in `getPreferences` / `updatePreferences` and in the preferences form.

### D10. UI

- `src/app/(dashboard)/pending/page.tsx` (server component for initial load) + client list (filters: project Select, type Tabs: All / Approvals / Elaboration / Execution). Each row uses shadcn `Card`/`Badge`/`Button`/`Dialog` and shows type badge, title link, reason, actor, waiting duration (i18n relative time), impact chips, evidence links and action buttons.
- Sidebar: add `{ href: "/pending", label: t("nav.pending"), icon: Inbox }` to `globalNavItems` in `src/app/(dashboard)/layout.tsx`, with a count `Badge` fed by `counts.total`. The badge refreshes on the existing notification SSE event, because resource transitions already emit notifications.
- All strings are i18n (en + zh). Status pills use the light + `dark:` hue pairs per CLAUDE.md. `docs/design.pen` gets the Pending page + dialog frames.

## Risks / Trade-offs

- **Query cost**: the aggregation spans six sources. Mitigation: each source is one indexed query scoped by `companyUuid` and accessible projects, with batched lookups for requesters, impact and activity. No N+1. Add a test asserting the query budget.
- **Handler gaps**: an Idea created and assigned only by agents has no human handler, so its item is invisible. This is accepted for v1 and documented. A project-wide view is a future idea.
- **Offline noise** (offline_with_work was chosen over a threshold): a brief disconnect shows up immediately. The `waitingSince` duration lets the user judge.
- **Version guard granularity**: `updatedAt` changes on any edit (e.g. a comment that touches the row), which can make an action report "stale" unnecessarily. The user refreshes and retries. This is safe, at worst an extra click.
- **Digest scheduler without cron**: an in-process interval is lost if no instance is running at the target hour. It catches up on the next tick the same day; days with no running instance are skipped.

## Migration Plan

One additive migration (`pendingDigest` column, default true). No backfill. Rollback = drop the column + remove nav item.

## Open Questions

None. Handler rule follows the elaboration answer exactly (Idea creator / assigner users). Ideas created and assigned only by agents have no human handler in v1 (see Risks).
