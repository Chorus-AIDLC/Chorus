## Why

Reading a notification is not the same as resolving the work behind it. Today a maintainer has to scroll notification history and chat to find which Proposals are waiting for approval, which Tasks are waiting for acceptance, which Ideas are waiting for elaboration answers, and which of their agents have failed or gone offline mid-work. Marking a notification read hides it, even though the wait is still open; and nothing tells the maintainer what an answer would unblock.

Inspiration: TMates `humanwait` summarizes outstanding human waits (who is waited on, why) instead of relying on chat and notification history (reference: `tmates-multica/server/internal/company/humanwait/digest.go`). We adopt the idea inside Chorus's existing Idea → Proposal → Task → Verify lifecycle without a new task state machine.

## What Changes

- New **derived "Pending" list** service: a query-only aggregation over Proposal, Task, ElaborationRound, DaemonExecution / DaemonSessionTurn, DaemonConnection and Agent rows. No new wait-item table; an item exists only while its source resource is still in the waiting state, so handled / withdrawn / superseded items disappear by construction. Reading a notification never closes an item.
- **Scope: only items where the current user is the actual handler** (decided in elaboration):
  - Proposal `pending`, Task `to_verify`, Elaboration round `pending_answers` → handler is the **requester of the source Idea** (Idea creator and/or assigner when they are users). Quick Tasks without a source Idea → Task creator / assigner (user).
  - Execution exceptions → handler is the **owner of the agent**: interrupted daemon executions, failed wake turns, and "agent offline with unfinished assigned Task/Idea".
- Each item shows: wait type, reason, handler, waiting-since duration, project, evidence links, and **impact counts** (approve → N tasks / M documents materialize; accept → K downstream tasks become unblocked; answer → Idea can proceed to Proposal; agent recovery → J stalled items).
- New **global "Pending" page** in the sidebar (cross-project, filterable by project and type) with a count badge.
- **Inline actions** with confirmation dialogs: approve / reject Proposal, accept / reopen Task (verify), open elaboration panel, and jump to the agent / session for execution exceptions. Inline actions call the same server actions and service functions as the detail pages (same permission and AC gates), and carry the `updatedAt` the user saw; the server refuses if the resource has changed ("stale — refresh") so an approval always applies to the version the user saw.
- Proposal approval and Task acceptance dialogs (inline and detail page) show the **approval scope**: the document drafts and task drafts (titles, count) being approved / the AC summary being accepted, plus the last-updated time.
- Notifications whose underlying wait is no longer open (e.g. `proposal_submitted` for a Proposal now back in `draft` / revoked / approved) are shown as **"no longer pending"** in the notification popup instead of looking actionable.
- **Daily in-app digest**: once per day per user per project, if the user has open items, create one `pending_digest` Notification summarizing counts (deduplicated per person + project + day; no repeat for the same day). A new notification-preference toggle `pendingDigest` (default on) turns it off.

## Capabilities

### New Capabilities

- `pending-actions`: derived pending-item model, handler resolution, impact counts, stale guard, global Pending page, inline actions, notification staleness badge, daily digest.

### Modified Capabilities

_None in existing spec files; notification preferences gain one toggle (documented in the new capability)._

## Impact

- **Services**: new `src/services/pending-actions.service.ts` (+ digest job); reads `proposal.service`, `task.service` (dependencies / `getUnblockedTasks` logic), `elaboration`, `daemon-connection.service` (`isEffectivelyOnline`), `notification.service`.
- **API / actions**: `GET /api/pending` (user auth); server actions wrapping existing `approveProposalAction` / `rejectProposalAction` / `verifyTaskAction` / task reopen with an `expectedUpdatedAt` guard.
- **UI**: `src/app/(dashboard)/pending/` page, sidebar nav item + badge in `src/app/(dashboard)/layout.tsx`, approval-scope section in proposal / task confirmation dialogs, "no longer pending" badge in `notification-popup.tsx`, digest toggle in `notification-preferences-form.tsx`. i18n keys in `messages/en.json` + `messages/zh.json`; light + dark themes; `docs/design.pen` updated.
- **Schema**: one additive column `NotificationPreference.pendingDigest Boolean @default(true)` (migration). No Proposal revision field — staleness is derived from status + `updatedAt` (elaboration decision).
- **Out of scope (v1)**: questions agents ask in comments (only structured Elaboration waits count), dependency-blocked tasks as standalone items, project-wide / admin view, agent-facing MCP exposure, external (email/Slack) delivery, Proposal revision numbers.
