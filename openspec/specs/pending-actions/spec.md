# pending-actions Specification

## Purpose
TBD - created by archiving change add-pending-actions-view. Update Purpose after archive.

## Requirements

### Requirement: Pending items are derived from source resources
The system SHALL compute the pending list on every request from the current state of Proposals, Tasks, Elaboration rounds, daemon executions, daemon session turns, daemon connections and agents, without persisting a separate wait-item state. An item SHALL exist only while its source resource is in the waiting state, and reading or archiving a notification SHALL NOT remove an item.

#### Scenario: Approved proposal disappears
- **WHEN** a Proposal that was `pending` is approved, rejected, revoked or returned to `draft`
- **THEN** its `proposal_pending` item no longer appears in any user's pending list

#### Scenario: Reading the notification does not resolve the wait
- **WHEN** the handler marks the `proposal_submitted` notification as read while the Proposal is still `pending`
- **THEN** the `proposal_pending` item is still listed

### Requirement: Only the actual handler sees an item
The system SHALL show an item only to users who are its handler and who have access to its project. For Proposal `pending`, Task `to_verify` and Elaboration `pending_answers` items, the handler SHALL be the requester(s) of the source Idea: the Idea creator and the Idea assigner when they are users. A Task with no source Idea SHALL use the Task creator or assigner when they are users. For execution items the handler SHALL be the owner of the agent.

#### Scenario: Requester sees the proposal awaiting approval
- **WHEN** an agent submits a Proposal whose input Idea was assigned by user U
- **THEN** U's pending list contains a `proposal_pending` item for it and other project members' lists do not

#### Scenario: Agent owner sees an interrupted execution
- **WHEN** a DaemonExecution of agent A (owned by user O) becomes `interrupted`
- **THEN** O's pending list contains an `exec_interrupted` item with category `execution`

#### Scenario: No project access
- **WHEN** a user is a resolved handler but no longer has access to the project
- **THEN** the item is not returned to that user

### Requirement: Human waits are distinguished from execution exceptions
Each item SHALL carry a `category` of `human_wait` (proposal_pending, task_to_verify, elaboration_pending) or `execution` (exec_interrupted, exec_failed_turn, agent_offline), and a reason describing why it waits.

#### Scenario: Agent offline with assigned work
- **WHEN** agent A has at least one daemon connection on record, none is effectively online, and A has an assigned Task in `assigned` or `in_progress`
- **THEN** A's owner sees one `agent_offline` item with `stalledItems` equal to A's unfinished assigned Tasks plus Ideas

#### Scenario: Instance-pinned work counts as the agent's work
- **WHEN** agent A is offline and its only unfinished Task is assigned with `assigneeType = agent_instance` to one of A's AgentInstances
- **THEN** A's owner sees an `agent_offline` item with `stalledItems = 1`

#### Scenario: Agent that never used the daemon
- **WHEN** an agent has never registered a daemon connection
- **THEN** no `agent_offline` item is produced for it

#### Scenario: Failed wake superseded by a later turn
- **WHEN** a DaemonSessionTurn has a `wakeError` but a later turn exists in the same session
- **THEN** no `exec_failed_turn` item is produced for the earlier turn

### Requirement: Items show evidence, waiting duration and impact
Each item SHALL include a link to the resource, evidence links, the time it has been waiting, and impact counts: for a Proposal, the number of task and document drafts that approval will materialize; for a Task, the number of downstream tasks that become unblocked when it is accepted; for an Elaboration round, whether answering lets the Idea proceed; for an execution item, the number of stalled items.

#### Scenario: Accepting a task unblocks downstream work
- **WHEN** task T is `to_verify`, task D depends only on T, and task E depends on T and an unfinished task X
- **THEN** T's item reports `unblockedTasks = 1`

#### Scenario: Ordering
- **WHEN** the list is returned
- **THEN** items are ordered by waiting-since ascending, ties broken by total impact descending

### Requirement: Global Pending page
The dashboard SHALL provide a sidebar entry "Pending" with a count badge that opens a cross-project page listing the current user's items, filterable by project and by type group (approvals, elaboration, execution), with all text localized in English and Chinese and rendered correctly in light and dark themes.

#### Scenario: Filter by project
- **WHEN** the user selects a project in the filter
- **THEN** only that project's items are listed and the counts reflect the filter

#### Scenario: Empty state
- **WHEN** the user has no open items
- **THEN** the page shows an empty-state message and the sidebar badge is hidden

### Requirement: Inline actions preserve permissions and reject stale versions
The Pending page SHALL offer approve or reject for Proposals and verify or reopen for Tasks, each behind a confirmation dialog that shows the approval scope (document and task draft titles, or acceptance-criteria status). Inline actions SHALL delegate to the same server actions as the detail pages and SHALL submit the version the user saw; if the resource changed or left its waiting status since then, the action SHALL make no change and report that the item is stale.

#### Scenario: Stale approval refused
- **WHEN** a user opens the approve dialog, the Proposal is then rejected back to draft and edited, and the user confirms
- **THEN** the approval is refused with a stale message and the Proposal is not approved

#### Scenario: Permission unchanged
- **WHEN** a user without the project editor role views an item
- **THEN** the approve and reject actions are not offered and calling the action directly is rejected by the existing permission check

#### Scenario: AC gate unchanged
- **WHEN** the user verifies a Task inline whose required acceptance criteria are not all passed
- **THEN** the existing acceptance-criteria gate rejects the verification exactly as on the task page

### Requirement: Stale notifications are marked
The notification list SHALL indicate when a wait-type notification (proposal submitted, task submitted for verification, elaboration requested) refers to a wait that is no longer open, without changing its read state.

#### Scenario: Proposal already handled
- **WHEN** a user views a `proposal_submitted` notification whose Proposal is no longer `pending`
- **THEN** the notification shows a "No longer pending" badge

### Requirement: Daily pending digest
The system SHALL create at most one in-app `pending_digest` notification per user per project per day, summarizing counts of that user's open items in the project, only when the count is non-zero and the user's `pendingDigest` preference is enabled (default enabled). Exactly one server instance SHALL produce digests per run.

#### Scenario: Idempotent per day
- **WHEN** the digest job runs twice on the same day
- **THEN** each user receives at most one digest notification per project for that day

#### Scenario: Opt-out
- **WHEN** a user turns off the pending digest toggle in notification preferences
- **THEN** no digest notifications are created for that user
