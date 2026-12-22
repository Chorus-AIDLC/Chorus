# swarm-run-ui Specification

## Purpose
TBD - created by archiving change add-swarm-run-single-agent. Update Purpose after archive.

## Requirements

### Requirement: Swarm summary in the Idea drawer

The Idea detail panel on the Idea Tracker SHALL show a swarm section in its Overview tab when any swarm run is attached to the Idea, to one of its Proposals, or to one of their Tasks. Each run row SHALL show:
- the target entity;
- the mode;
- the run state;
- worker counts by state;
- known usage plus the number of unreported turns.

Clicking a row SHALL open the swarm run modal for that run. The section SHALL refresh on run-change events.

#### Scenario: Run on a task shows in its idea's drawer
- **WHEN** a run is started on task T of Idea I
- **THEN** I's drawer lists the run with T's title as the target

### Requirement: Swarm run modal

The swarm run modal SHALL be mounted at the dashboard shell and SHALL use the same Dialog / bottom-Sheet layout as the Agent Session modal. It SHALL contain three views:
1. **Overview:**
   - the run state;
   - one row per worker, with goal, state, attempt count, duration, known usage, and branch / SHA for writable runs;
   - budget progress;
   - cancel controls for the run and for each worker.
2. **Worker detail:** attempts grouped by attempt number. Each attempt shows `ackAt`, `lastHeartbeatAt`, `deadlineAt`, the enforcement levels and the accepted or late deliveries. Users allowed to read the transcript also see it in the existing `TranscriptView`.
3. **Message board:** the run event log in `seq` order.

The modal SHALL show daemon reachability ("connection offline" with the last-seen time), attempt liveness ("awaiting execution ack" / last heartbeat) and server-accepted delivery as separate indicators. It SHALL NOT use one combined status dot. After an SSE reconnect it SHALL fetch events after its last seen `seq`.

#### Scenario: Offline connection vs stuck attempt
- **WHEN** the daemon connection is online but attempt 1 has no heartbeat for 2 minutes
- **THEN** the connection indicator shows online, and the attempt shows its last heartbeat time with a stalled state

### Requirement: Redaction boundary

A user with read access to the run's target entity SHALL see the run overview, the event log and redacted delivery summaries. Raw worker transcripts SHALL be readable only under the existing `daemon-session-transcript-read` owner/self rule. The run, Activity and notification surfaces SHALL NOT forward transcript text.

#### Scenario: Non-owner project member
- **WHEN** a project member who is not the agent's owner opens the run modal
- **THEN** they see worker states and delivery summaries, and the transcript area shows that it is visible only to the agent owner

### Requirement: Use swarm plan card on Task, Idea and Proposal

The Task detail panel, the Idea detail panel actions menu and the Proposal page actions SHALL offer a "Use swarm" action to users with write access to the entity. The action SHALL open a plan-card dialog for:
- the goal;
- the shards, each with a goal, an expected output and, when the run is writable, a write scope;
- the mode;
- `maxWorkers`, the timeout, `maxAttemptsPerWorker` and `dispatchWaitSec`;
- the budget;
- the base SHA when the run is writable.

The dialog SHALL label the enforceable limits separately from the estimated cost. A Claude USD cap SHALL be labelled as enforced but possibly exceeded by one model call. A USD budget that cannot be enforced SHALL be labelled as an estimate. Submitting it SHALL start the run immediately with an idempotency key. An agent-proposed plan card in `pending_confirmation` SHALL open in the same dialog with a Confirm action.

#### Scenario: User-started run
- **WHEN** a user fills a two-shard readonly plan on task T and clicks Start
- **THEN** one run is created in `running` with two dispatched workers

### Requirement: Pending plan cards in pending actions

An agent-proposed run in `pending_confirmation` SHALL appear in the pending actions view as a `swarm_plan_pending` item for users who can confirm it, with actions to confirm or cancel. Confirming from there SHALL use the same start-time re-check and idempotency as the plan-card dialog.

#### Scenario: Confirm from pending view
- **WHEN** a user confirms a pending plan from the pending actions view
- **THEN** the run starts, and the item disappears from the list

### Requirement: Localised and themed

Every new UI string SHALL use next-intl keys present in every locale file. Every new surface SHALL render correctly in both the light theme and the dark theme, using semantic tokens or explicit `dark:` variants.

#### Scenario: Dark theme
- **WHEN** the swarm modal is opened with the `.dark` class active
- **THEN** all state pills and the event log use dark variants with readable contrast
