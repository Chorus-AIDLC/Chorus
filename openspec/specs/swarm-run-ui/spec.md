# swarm-run-ui Specification

## Purpose
TBD - created by archiving change add-swarm-run-single-agent. Update Purpose after archive.

## Requirements

### Requirement: Swarm summary in the Idea drawer

The Idea detail panel on the Idea Tracker SHALL show a compact "Swarms" card in its Overview tab when any swarm run is attached to the Idea, to one of its Proposals, or to one of their Tasks. The card SHALL list at most three recent runs, plus a "Show all" control. Each run SHALL be one row containing:
- the run's derived health state;
- the goal on one line;
- a segmented progress bar of worker states;
- "done/total · elapsed · cost".

Cost SHALL be the budget-counted figure. Clicking a row SHALL open the run view. The card SHALL refresh on run-change events.

#### Scenario: Run on a task shows in its idea's drawer
- **WHEN** a run is started on task T of Idea I
- **THEN** I's drawer lists the run with its health, goal and progress

### Requirement: Swarm run modal

The swarm run view SHALL be mounted at the dashboard shell. It SHALL use the same Dialog / bottom-Sheet layout and master-detail structure as the Agent Session modal:
- **Header:** the linked target title, a single derived health state, "done of total · elapsed · budget %", and one state-dependent primary action.
- **Left list:** a Result item (or a Progress item while running), followed by one row per worker. Each worker row is named by its goal and shows one state pill.
- **Right pane:** shows the selected item. The Result SHALL render the run summary, with each item linked to its worker, and, for writable runs, the merged commits, conflicts and retained worktrees. A worker SHALL show its output (the accepted delivery summary or the failure reason) first, with an action that opens its session in the Agent Session modal.

The view SHALL NOT embed transcripts. Attempt history, the connection, liveness and delivery signals, timestamps, enforcement levels, the token breakdown and branch/SHA details SHALL sit under a collapsed "Details" section of the selected worker. Connection, liveness and delivery SHALL remain separate indicators inside Details. The run event log SHALL be available from an "Activity" panel, which shows notable events in plain language by default and all events on request.

After an SSE reconnect, the view SHALL fetch events after its last seen `seq`.

#### Scenario: Offline connection vs stuck attempt
- **WHEN** the daemon connection is online but attempt 1 has had no heartbeat for 2 minutes
- **THEN** the worker row and the header show "Needs attention", and the worker's Details show the connection as online and the attempt as stalled with its last heartbeat time

#### Scenario: Finished run opens on its result
- **WHEN** a user opens a completed run
- **THEN** the Result item is selected and the run summary and worker outputs are visible without opening any tab or disclosure

### Requirement: Redaction boundary

A user with read access to the run's target entity SHALL see the run overview, the event log and redacted delivery summaries. Raw worker transcripts SHALL be readable only under the existing `daemon-session-transcript-read` owner/self rule. The run, Activity and notification surfaces SHALL NOT forward transcript text.

#### Scenario: Non-owner project member
- **WHEN** a project member who is not the agent's owner opens the run modal
- **THEN** they see worker states and delivery summaries, and the transcript area shows that it is visible only to the agent owner

### Requirement: Use swarm plan card on Task, Idea and Proposal

The Task detail panel, the Idea detail panel actions menu and the Proposal page actions SHALL offer a swarm action to users with write access to the entity.

When the target has a non-terminal run, the action SHALL show that run's health and progress and open it, and starting another run SHALL be a secondary option. Otherwise the action SHALL open a single start dialog containing:
- a goal field;
- a budget tier control (Small, Medium, Large, Unlimited, each with its USD amount, Medium preselected);
- one hint line saying the owner agent decides the split, the mode and the worker count (at most 8) and that the run can be cancelled;
- the primary action "Start swarm", which creates a goal request with one idempotency key for the life of the dialog.

A "Plan it yourself" disclosure SHALL expand an editor in the same dialog. The goal and tier stay visible. The editor covers the mode, the list of workers (goal, expected output and, when writable, write scope), the base SHA when writable, collapsed limits with defaults, and a single estimate line. The worker count SHALL be derived from the list. A Claude USD cap SHALL be labelled as enforced but possibly exceeded by one model call, and a USD budget that cannot be enforced SHALL be labelled as an estimate. Submitting a self-written plan SHALL start the run immediately.

An agent-proposed plan in `pending_confirmation` SHALL be reviewed through a shared plan summary (goal, mode, workers, budget, limits) with Confirm and Cancel actions.

#### Scenario: Simple goal request
- **WHEN** a user opens the swarm action on task T, which has no active run, types a goal, keeps the Medium tier and clicks Start swarm
- **THEN** one run is created in `requested` with no workers, and the drawer shows it as waiting for the agent to plan

#### Scenario: User-started run
- **WHEN** a user expands "Plan it yourself", fills a two-worker readonly plan on task T and clicks Start swarm
- **THEN** one run is created in `running` with two dispatched workers

#### Scenario: Active run is reopened, not duplicated
- **WHEN** task T already has a running swarm and the user clicks the swarm action
- **THEN** the existing run opens and no new run is created

### Requirement: Pending plan cards in pending actions

An agent-proposed run in `pending_confirmation` SHALL appear in the pending actions view as a `swarm_plan_pending` item for users who can confirm it. Its confirm dialog SHALL show the full shared plan summary, not only the goal, and SHALL provide confirm, cancel and open-run actions. Confirming SHALL use the same start-time re-check and idempotency as the run view. Swarm notifications and pending items SHALL deep-link to the run view. Worker sessions in the Agent Session modal SHALL link back to their run.

#### Scenario: Confirm from pending view
- **WHEN** a user confirms a pending plan from the pending actions view after reviewing its workers and budget
- **THEN** the run starts, and the item disappears from the list

### Requirement: Localised and themed

Every new UI string SHALL use next-intl keys present in every locale file. Every new surface SHALL render correctly in both the light theme and the dark theme, using semantic tokens or explicit `dark:` variants.

#### Scenario: Dark theme
- **WHEN** the swarm modal is opened with the `.dark` class active
- **THEN** all state pills and the event log use dark variants with readable contrast

### Requirement: Requested runs are shown as waiting for the agent

The Idea drawer card and the run view SHALL show a `requested` run as "Waiting for the agent to plan", together with its goal, its budget tier, the time remaining before it expires, and an action to cancel it. A `requested` run SHALL NOT create a pending-actions item. Default views SHALL NOT show infrastructure terms: ack, heartbeat, unreported turns, dispatch wait, credential isolation or raw attempt codes. Dates SHALL be formatted with the application locale. All new strings SHALL be translated in every locale, and every surface SHALL render correctly in both themes.

#### Scenario: Waiting state
- **WHEN** a goal request exists and the agent has not launched it yet
- **THEN** the drawer row shows the waiting label, the goal and the tier, and the pending actions view shows nothing for it
