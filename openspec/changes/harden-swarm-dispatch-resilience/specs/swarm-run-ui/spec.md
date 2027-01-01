## ADDED Requirements

### Requirement: Wait reasons, re-confirmation and HEAD drift are shown

The run modal and the plan card SHALL show each undispatched worker's wait reason as a short label, in both locales:
- `queued`: queued;
- `executor_offline`: waiting for the named executor's daemon;
- `main_place_pending`: waiting for the main agent;
- `exit_confirm`: waiting for the previous attempt to exit.

A queued worker SHALL NOT be shown as needing attention.

While a plan is awaiting confirmation, the plan card SHALL show a re-confirmation prompt when any escalating `plan_updated` event exists after the latest confirmation. The prompt SHALL list every executor change in those events, for example "Worker 2: A → B", resolved to the current worker row by its stable key, and SHALL name pool additions; a pool-only escalation SHALL still show the prompt. It SHALL stay visible until the plan is confirmed, however many later edits there are.

An open plan dialog SHALL refresh both the run and its events when the run changes, SHALL render the summary, the prompt and the confirm action from the same plan version, and SHALL confirm that version. A response for an older version SHALL NOT replace a newer one. A `stale_plan_version` rejection SHALL refresh the dialog and ask the user to review again.

The run health derivation SHALL take the worker's wait reason into account: `queued` SHALL map to a queued (non-attention) state; `executor_offline`, `main_place_pending` and `exit_confirm` SHALL map to waiting states that become attention only after the existing waiting threshold. A worker without a wait reason (rows from before the migration) SHALL keep today's derivation; an unknown non-null wait reason SHALL map to a neutral waiting state, never attention.

The run list and summary SHALL expose per-run counts of waiting workers by reason and an attention count that never includes queued workers. Where workers are not loaded (Idea drawer, entry point), the run health SHALL use that attention count, so a run whose only retrying workers are queued is shown as running, consistently with the run modal. A summary from an older server without the count SHALL keep today's fallback.

The run modal SHALL show a hint on any worker with a `readonly_head_mismatch` event, naming the expected and actual commits, and a run-level hint for a `readonly_head_divergence` event listing the distinct commits.

#### Scenario: Prompt survives a later goal edit
- **WHEN** a pending plan is edited to move worker 2 from A to B
- **AND** it is then edited again to change only worker 1's goal
- **THEN** the plan card still says it must be confirmed again and lists "Worker 2: A → B"

#### Scenario: Dialog follows a concurrent edit
- **WHEN** the plan dialog shows version 3 and another editor saves version 4
- **THEN** the dialog shows version 4's workers and prompt, and its confirm sends version 4

#### Scenario: List and detail agree on a queued retry
- **WHEN** a running run's only non-running worker is `retrying` with wait reason `queued`
- **THEN** the Idea drawer, the entry point and the run modal all show the run as running, not needing attention

#### Scenario: Queued worker is labelled queued
- **WHEN** worker 3 waits only because the run is at `maxWorkers`
- **THEN** the run modal labels worker 3 as queued and the run does not show "needs attention" for it

#### Scenario: Offline executor is labelled with its name
- **WHEN** worker 2's executor B has no capable connection during a retry
- **THEN** the run modal labels worker 2 as waiting for B's daemon, in en and zh
