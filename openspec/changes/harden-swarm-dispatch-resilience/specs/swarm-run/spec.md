## MODIFIED Requirements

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

`succeeded`, `failed` and `cancelled` SHALL be terminal for a worker. Any other transition SHALL be rejected without a state change.

Each undispatched worker (`pending` or `retrying`) of a running run SHALL record a wait reason on every dispatch pass:

| Wait reason | Meaning | Counts toward the dispatch wait |
|---|---|---|
| `queued` | A capable place exists, but the run already has `maxWorkers` active attempts | no |
| `executor_offline` | The worker's executor has no capable connection | yes |
| `main_place_pending` | A writable delegated worker waits for the main agent's place | yes |
| `exit_confirm` | A writable retry waits for the previous attempt's exit confirmation | yes |

The wait reason SHALL be cleared when the worker is dispatched or ends.

Dispatch-wait timing:
- Each run SHALL have `dispatchWaitSec` (default 1800).
- The wait SHALL be measured from `dispatchWaitStartedAt`.
- `dispatchWaitStartedAt` SHALL be set when the worker first enters a counting wait reason, kept across changes between counting reasons, and reset each time the worker enters `retrying`. It SHALL be null while the worker is `queued`.
- Time in `pending_confirmation` SHALL NOT count, and time spent `queued` SHALL NOT count.
- A worker whose counted wait exceeds `dispatchWaitSec` SHALL become `failed` with `no_capable_daemon_timeout`. A delegated retry MAY fail earlier under the retry grace period in `swarm-delegation`, which is measured from when the worker went offline, not from `dispatchWaitStartedAt`.
- Only workers with a classified counting wait reason (`executor_offline`, `main_place_pending`, `exit_confirm`) SHALL be eligible for the dispatch-wait timeout. A worker with no wait reason or with `queued` SHALL NOT time out. Each sweep SHALL classify undispatched workers before it evaluates dispatch-wait timeouts.

A worker that ends without ever running SHALL record a `failureReason`: `budget_exhausted`, `attempts_exhausted`, `no_capable_daemon_timeout` or `run_cancelled`. Ending this way SHALL count toward completion like any other terminal state, and SHALL NOT create another attempt.

#### Scenario: Late confirmation does not expire workers
- **WHEN** an agent-proposed plan waits 2 hours in `pending_confirmation` and is then confirmed
- **THEN** no worker fails with `no_capable_daemon_timeout` on the next sweep, and each worker's dispatch wait starts no earlier than the confirmation

#### Scenario: Queued worker outlives the dispatch wait
- **WHEN** a run has `maxWorkers: 1`, `dispatchWaitSec: 600` and two workers on an online daemon
- **AND** W1 runs for 20 minutes
- **THEN** W2 stays `pending` with wait reason `queued` and does not fail, and it is dispatched after W1 ends

#### Scenario: Legacy row is not failed on the first sweep after upgrade
- **WHEN** a worker created before the migration has no wait reason and a `dispatchWaitStartedAt` older than `dispatchWaitSec`
- **AND** the run is at `maxWorkers` with an online daemon
- **THEN** the first sweep after the upgrade classifies it as `queued` and does not fail it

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
