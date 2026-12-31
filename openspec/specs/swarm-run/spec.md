# swarm-run Specification

## Purpose
TBD - created by archiving change add-swarm-run-single-agent. Update Purpose after archive.

## Requirements

### Requirement: SwarmRun attaches to one entity and declares its mode

A SwarmRun SHALL belong to one company and one project, and SHALL attach to exactly one target entity of type `task`, `proposal` or `idea`. The run SHALL record its initiating (main) agent, its `mode` (`readonly` or `writable`), its plan version, and its hard limits: `maxWorkers`, `workerTimeoutSec`, `maxAttemptsPerWorker`, and `spawnDepth`, which SHALL be 0 in this version. A writable run SHALL additionally record a base commit SHA, and every one of its workers SHALL record a write scope.

#### Scenario: Writable run without a base SHA is rejected
- **WHEN** a plan with `mode: writable` and no `baseSha` is submitted
- **THEN** the server rejects it with a validation error and creates no run

#### Scenario: Worker count above the limit is rejected
- **WHEN** a plan declares 5 workers and `maxWorkers: 4`
- **THEN** the server rejects the plan and creates no run

### Requirement: Run state machine

A SwarmRun SHALL move only through these transitions:
- `pending_confirmation → running | cancelled`
- `running → aggregating | cancelled`
- `aggregating → completed | partially_failed | failed`

The state `running` covers dispatching and executing workers. The state `aggregating` starts when every worker has reached a terminal state and lasts until the main agent finishes. Each Worker SHALL move only through these transitions:
- `pending → dispatched`
- `dispatched → running`
- `running → succeeded | failed | cancelled`
- `dispatched | running → retrying → dispatched`
- `pending | dispatched | retrying → failed | cancelled`

`succeeded`, `failed` and `cancelled` SHALL be terminal for a worker. Any other transition SHALL be rejected without a state change. Each run SHALL have `dispatchWaitSec` (default 1800). The wait SHALL be measured from `dispatchWaitStartedAt`. It SHALL be set when the run enters `running` (time in `pending_confirmation` SHALL NOT count) and reset each time the worker enters `retrying`. A worker whose wait exceeds `dispatchWaitSec`, waiting for a capable connection or for the previous attempt's exit confirmation, SHALL become `failed` with `no_capable_daemon_timeout`. A worker that ends without ever running SHALL record a `failureReason`: `budget_exhausted`, `attempts_exhausted`, `no_capable_daemon_timeout` or `run_cancelled`. Ending this way SHALL count toward completion like any other terminal state, and SHALL NOT create another attempt.

#### Scenario: Late confirmation does not expire workers
- **WHEN** an agent-proposed plan waits 2 hours in `pending_confirmation` and is then confirmed
- **THEN** no worker fails with `no_capable_daemon_timeout` on the next sweep, and each worker's dispatch wait starts at the confirmation

#### Scenario: Retrying worker ends when the budget runs out
- **WHEN** W2 is `retrying` and the run's known usage passes the advisory budget, so dispatch stops
- **THEN** W2 becomes `failed` with reason `budget_exhausted` and no new attempt is created
- **AND** W1's accepted delivery is kept, and the run reaches `aggregating` once

#### Scenario: Cancelling one worker leaves the other running
- **WHEN** run R has workers W1 and W2 both `running`
- **AND** the main agent cancels W1
- **THEN** W1 becomes `cancelled`, W2 stays `running`, and R stays `running`

#### Scenario: Terminal state is final
- **WHEN** worker W is `cancelled`
- **AND** a delivery for W arrives
- **THEN** the delivery is recorded as a late event and W stays `cancelled`

### Requirement: Main agent, execution instance and wake anchor are resolved from the target

When a run is created, the server SHALL resolve its main agent, execution instance and completion wake anchor from the target. These values SHALL NOT come from client input:

| Target | Main agent | Completion wake anchor |
|---|---|---|
| Task | the Task's assignee; it must be an agent | `task:<taskUuid>` |
| Idea | the Idea's assignee; it must be an agent | `<ideaUuid>` (the Idea anchor) |
| Proposal | the assignee of the Proposal's input Idea; it must be an agent | `<inputIdeaUuid>` |

The rules:
- **Agent-proposed plan.** The proposing agent SHALL be that main agent; otherwise the server SHALL reject the plan with `not_main_agent`.
- **No agent assignee.** When the target is unassigned or assigned to a human, the server SHALL reject the plan with `no_agent_owner`, and the UI SHALL disable "Use swarm" and give that reason.
- **Execution instance.** The server SHALL use the existing connection-selection precedence (instance pin, then the Idea-session origin, then the project-fixed cwd), restricted to online connections that declare `swarmWorker`. The chosen host and cwd SHALL be fixed on the run when it starts.

#### Scenario: User starts a run on an unassigned task
- **WHEN** a user clicks Start on a plan for task T, and T has no assignee
- **THEN** the server rejects it with `no_agent_owner` and creates no run

#### Scenario: Run on a proposal wakes the Idea session
- **WHEN** a run on proposal P (input Idea I, assigned to agent A) completes
- **THEN** A is woken in session `I`

### Requirement: Plan card authorisation

A run SHALL be created in one of three ways:
- **Goal request from a human user.** The user gives a goal and a budget tier. The submission counts as authorisation for the owner agent to plan and launch the run within that tier and the hard limits.
- **Detailed plan card started by a human user.** The run starts immediately, and the start counts as authorisation.
- **Plan card proposed by an agent.** The run SHALL be created in `pending_confirmation` and SHALL dispatch no worker until a human with write access to the target entity confirms it.

Changing a confirmed or pending plan from `readonly` to `writable`, or raising any budget or limit, SHALL bump the plan version and return the run to `pending_confirmation`. Project-level automatic start is not supported.

#### Scenario: Agent-proposed plan dispatches nothing before confirmation
- **WHEN** a user comments asking the main agent to plan a swarm on task T
- **AND** the agent proposes a plan card
- **THEN** a run exists in `pending_confirmation` with zero dispatched workers

#### Scenario: Raising the budget requires re-confirmation
- **WHEN** a pending plan at version 1 is edited to raise its token budget
- **THEN** the plan version becomes 2, the run stays `pending_confirmation`, and a confirmation of version 1 is rejected as stale

#### Scenario: Goal request is the authorisation
- **WHEN** a user submits the goal "review the auth module from three angles" with the Medium tier on task T
- **THEN** a run exists in `requested` with no workers, and T's assignee agent is woken with a `swarm_requested` wake
- **AND** when that agent launches a three-worker readonly plan, the run goes to `running` and dispatches without any further human confirmation

### Requirement: Start-time re-check and idempotent start

Starting or confirming a run SHALL, in one transaction, re-check:
- the operator's permission on the target entity;
- that the target entity is still in an actionable state (a Task that is not `closed` or `done`, a Proposal that is not `closed`, an Idea that has not been deleted);
- that the confirmed plan version equals the current plan version.

A start request SHALL carry an idempotency key. Repeated or concurrent starts with the same key or for the same plan version SHALL return the same run and SHALL NOT dispatch workers twice.

#### Scenario: Double confirm creates one run
- **WHEN** the user clicks confirm twice and the request is also retried by the network
- **THEN** exactly one run is in `running` and each worker has exactly one attempt

#### Scenario: Target closed before confirmation
- **WHEN** an agent-proposed plan targets task T
- **AND** T is closed before the user confirms
- **THEN** confirmation fails with a reason stating the task is closed, the run becomes `cancelled`, and no worker is dispatched

### Requirement: Only the current attempt's delivery is accepted

Every dispatch of a worker SHALL create a new numbered Attempt. A worker's `currentAttempt` SHALL be the highest attempt number. The server SHALL accept a delivery only when it comes from the worker's current attempt and the worker is not in a terminal state. A delivery that is not accepted SHALL NOT change worker or run state, and SHALL be recorded as a late event through one of these trusted paths:
- **The token is still valid but the delivery no longer applies** (for example, the worker reached a terminal state through cancellation while the attempt was finishing). The delivery is stored with `accepted=false`.
- **The token has already been revoked** (the attempt was superseded or the run was cancelled). The auth layer identifies the credential row by its hash and writes a `delivery_rejected_stale` event that contains only metadata taken from the credential: run, worker, attempt, endpoint, time and body size. The request body is not stored or trusted, and the request returns 401.
- **The daemon reports the exit of a superseded attempt.** The exit is recorded as a `late_exit` event attributed to the connection. A notification redelivery SHALL NOT create a new attempt; only an explicit retry or a timeout-driven retry SHALL. A retry SHALL NOT exceed `maxAttemptsPerWorker`; once it is reached the worker becomes `failed`.

#### Scenario: Late delivery from a superseded attempt
- **WHEN** attempt 1 of worker W stops heartbeating and is retried as attempt 2
- **AND** attempt 1's real process later calls the deliver tool with its now-revoked token
- **THEN** the call returns 401, a `delivery_rejected_stale` event that names attempt 1 appears in the log without the body, attempt 2 stays current, and W's state is unchanged

#### Scenario: Duplicate delivery counted once
- **WHEN** attempt 2 of W delivers the same result twice with the same dedupe key
- **THEN** W records one accepted delivery

### Requirement: Attempt liveness and timeout

Each attempt SHALL record:
- `receivedAt`: the daemon accepted the turn into its queue;
- `ackAt`: the daemon started the process;
- `lastHeartbeatAt`;
- `deadlineAt`, set to `ackAt + workerTimeoutSec` when the process starts.

Timeout rules:
- **Before start.** A queued attempt (`receivedAt` set, `ackAt` null) SHALL NOT time out while its connection is reachable, however long it waits; the queue position is what governs it.
- **Never received.** An attempt that was dispatched but not received within the receipt grace period (60 s), or whose connection has been unreachable longer than the connection grace period, SHALL be treated as lost.
- **After start.** A started attempt SHALL time out only after `deadlineAt`, or once its heartbeat is older than the heartbeat grace period (90 s).

Daemon connection reachability SHALL be used only for undelivered or queued attempts. It SHALL NOT be used to judge whether a started attempt is alive. A timed-out or lost attempt SHALL be retried when attempts remain; otherwise its worker SHALL become `failed`.

Timeouts, retries and completion SHALL be driven by a server-side swarm sweeper. The sweeper SHALL run at least every 15 seconds and SHALL run on only one server instance per tick. Its results SHALL NOT depend on any client having the run open.

#### Scenario: Daemon online but worker stuck
- **WHEN** the daemon connection is online
- **AND** started attempt 1 of W has not heartbeated for longer than the grace period
- **THEN** within the next sweep, attempt 1 is marked timed out and attempt 2 is dispatched, with no browser open

#### Scenario: Queued attempt waits behind a long worker
- **WHEN** a daemon with `maxConcurrency: 1` runs W1 for 10 minutes while W2's attempt 1 sits received but not started
- **THEN** W2's attempt 1 is not timed out, starts after W1 exits, and its deadline counts from its own start

### Requirement: One deduplicated completion event

When every worker of a running run is terminal, the server SHALL move the run to `aggregating` and SHALL emit exactly one completion event. That event SHALL carry a dedupe key `swarm-complete:<runUuid>`, wake the main agent in its resolved wake anchor, and notify the initiating user with a summary of succeeded, failed and cancelled worker counts and known usage.

The completion event SHALL act as an outbox entry. It SHALL record `wakeDeliveredAt`, which is set only after the wake turn and the notification exist. The sweeper SHALL re-drive any completion event whose `wakeDeliveredAt` is null, using the same deterministic notification identity. This guarantees the main agent eventually receives exactly one completion turn, even if the server stops between the commit and the wake. The parent (main agent) session SHALL NOT need to stay alive while workers run. After a cancel, a late delivery SHALL NOT move the run back to a success state.

#### Scenario: Readonly one-success one-failure with a single concurrency slot
- **WHEN** the main agent starts a readonly run with two workers on a daemon with `maxConcurrency: 1` and then its session exits
- **AND** W1 succeeds and W2 fails
- **THEN** the main agent is woken once with a summary that contains W1's delivery and W2's failure reason

#### Scenario: Server restarts between commit and wake
- **WHEN** the transaction that moves run R to `aggregating` commits, and the server process stops before the wake turn is created
- **THEN** after restart the sweeper creates the wake, and the main agent receives exactly one completion turn with no human action

#### Scenario: Completion is not re-emitted
- **WHEN** the completion event is processed twice because of a retry
- **THEN** the main agent receives one wake and the initiator one notification

### Requirement: Main agent finalises the run

While a run is `aggregating`, the main agent SHALL record a final summary and SHALL set the run to `completed`, `partially_failed` or `failed`. Every conclusion in the summary SHALL link to a specific delivery, attempt and, for writable runs, a commit SHA. The summary SHALL NOT approve a Proposal, verify a Task, or answer elaboration on behalf of a human.

#### Scenario: Summary links each conclusion
- **WHEN** the main agent finalises run R with two conclusions
- **THEN** each conclusion references the accepted delivery uuid and attempt number it was drawn from

### Requirement: Run event log with sequence replay

Every run state change and every worker or attempt state change SHALL be written in the same transaction as a SwarmRunEvent. Each event SHALL have a run-scoped, strictly increasing `seq` and a unique `dedupeKey`. The plan, dispatches, progress notes, deliveries (accepted and late), failures, conflicts and the final summary SHALL all be events. Clients SHALL be able to read events with `seq > N`. SSE SHALL only signal that a run changed; it SHALL NOT be the source of truth.

#### Scenario: Browser reconnect replays missed events
- **WHEN** a browser that last saw seq 7 reconnects after events 8–12 were written
- **THEN** it fetches events with `afterSeq=7` and receives 8–12 in order with no gaps

### Requirement: Budget units and no pre-dispatch reservation

A plan MAY set `workerBudgetTokens`, `workerBudgetUsd` and a run-level `budgetTokens`. Token budgets SHALL drive the probe level and the advisory level. A USD budget SHALL be enforced only where the harness supports a native USD cap. On any other harness, a USD-only budget SHALL count as advisory. In line with the elaboration decision, this version SHALL NOT reserve budget before dispatch. The only hard limits SHALL be worker count, timeout and attempt count, and each token or USD budget SHALL be enforced at the level the plan card shows for it.

#### Scenario: USD-only budget on Codex
- **WHEN** a plan sets only `workerBudgetUsd` and runs on Codex
- **THEN** the attempt records `budgetEnforcement: advisory`, and the plan card labels the budget as an estimate, not an enforced limit

### Requirement: Cost reporting distinguishes known from unknown usage

A run SHALL show the known token usage, summed per turn without duplicates across all attempts, including failed and superseded ones. It SHALL also show the count of turns whose usage has not been reported. Unreported usage SHALL NOT be shown as zero and SHALL NOT be labelled as a live bill.

#### Scenario: Missing usage is surfaced
- **WHEN** a run has 5 finished turns and 2 of them have not reported usage
- **THEN** the overview shows the known usage of 3 turns plus "2 turns not reported"

### Requirement: Goal request lifecycle

A goal request SHALL record the goal, the budget tier (`small`, `medium`, `large` or `unlimited`) and the requesting user. Its run status SHALL be `requested`, with no workers.

The allowed run transitions from `requested` SHALL be `running` and `cancelled`.

Only the run's main agent SHALL be able to launch it, using `chorus_swarm_launch`. The launch SHALL:
- re-check that the target is still actionable;
- validate the plan against the existing plan schema and the hard limits;
- replace any budget values in the plan with values derived from the tier;
- move the run to `running` and dispatch its workers.

A repeated launch SHALL return the same run without dispatching again.

The main agent MAY cancel a `requested` run with a reason, and the requesting user SHALL be notified.

A `requested` run that has not launched within 24 hours SHALL be cancelled with reason `request_expired`.

A `requested` run SHALL NOT appear as a pending human action.

#### Scenario: Agent cannot exceed the tier
- **WHEN** the Small tier ($1, 200 000 tokens) is requested and the agent launches two workers whose plan asks for 5 000 000 tokens each
- **THEN** the run records `budgetTokens` 200 000 and `workerBudgetTokens` 100 000, and the launch event shows the tier-derived values

#### Scenario: Only the main agent can launch
- **WHEN** an agent that is not the run's main agent calls `chorus_swarm_launch`
- **THEN** the call is rejected with `not_main_agent`, and the run stays `requested`

#### Scenario: Agent declines
- **WHEN** the main agent decides the goal cannot be split and cancels the request with a reason
- **THEN** the run is `cancelled` with that reason, and the requesting user receives a notification

#### Scenario: Request expires
- **WHEN** a request has not been launched 24 hours after it was created
- **THEN** the sweeper cancels it with `request_expired`

#### Scenario: Double submit and double launch
- **WHEN** the user submits the same request twice with one idempotency key, and the agent calls launch twice
- **THEN** exactly one run exists, and each of its workers has exactly one first attempt
