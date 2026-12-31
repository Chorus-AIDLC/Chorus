## MODIFIED Requirements

### Requirement: Executor change is an escalation

Changing a worker's executor, or adding an agent to the candidate pool, SHALL count as a plan escalation and clear any earlier confirmation. Workers SHALL be compared by identity: a worker matches the stored worker with the same goal and kind, or, when the list keeps its length, the stored worker at the same position with the same kind. An escalation SHALL be one of these:
- the executor of a matched worker changes;
- a new, unmatched worker has an executor other than the main agent;
- the pool gains an agent.

Reordering workers without any of these changes SHALL NOT be a delegation escalation. The existing escalation rules for mode, limits and budgets SHALL be unchanged. Each `plan_updated` event SHALL carry `escalated`, the ordered list of executor changes (each with a stable worker key, the worker's index and goal at that version, `from` and `to`), the agents added to the pool, and the escalation kinds.

A plan SHALL only be editable while it is `pending_confirmation`; confirmation starts the run.

Each worker SHALL carry a persisted plan key that survives plan edits: a worker matched to a stored worker keeps that worker's key, and a new worker gets a fresh key that has never been used in the run. Executor changes SHALL identify the worker by this key.

#### Scenario: Re-confirm prompt follows the worker across edits
- **WHEN** a pending plan is updated to move worker "audit" from A to B, then updated again to reorder the workers and edit another worker's text
- **THEN** after each update the stored "audit" worker keeps the same plan key, and the re-confirm prompt still names the "audit" worker with "A → B", now at its new position
- **AND** the prompt disappears only after the plan is confirmed

#### Scenario: A new worker never inherits a key
- **WHEN** a worker is removed in one edit and a worker with a different goal is added at the same position in a later edit
- **THEN** the added worker gets a new plan key, and no earlier executor change resolves to it

#### Scenario: Reassigning a confirmed plan
- **WHEN** a plan awaiting confirmation is updated to move worker 2 from A to B
- **THEN** the plan stays in `pending_confirmation` with any earlier confirmation cleared, and the server dispatches nothing until a human confirms the new version
- **AND** the `plan_updated` event lists the change "worker 2: A → B"
- **AND** a plan that a human has already confirmed has started running and can no longer be updated

#### Scenario: Another editor reassigns a worker while a human reviews
- **WHEN** a plan is `pending_confirmation` and a human has the plan dialog open at version 3
- **AND** the main agent updates the plan to move worker 2 from A to B (version 4)
- **THEN** the `plan_updated` event is escalating and lists "worker 2: A → B"
- **AND** the dialog refreshes to version 4 and its prompt lists the change; confirming sends version 4
- **AND** a confirm that still carries version 3 is rejected with `stale_plan_version` and dispatches nothing

#### Scenario: Pool-only escalation
- **WHEN** a pending plan is updated only to add agent C to the candidate pool
- **THEN** the update is escalating with no executor changes and the pool addition C

#### Scenario: Reorder alone is not an escalation
- **WHEN** a pending plan is updated only to swap the order of worker 1 (on A) and worker 2 (on B)
- **THEN** the update is not an escalation

### Requirement: Per-executor dispatch and immediate failure

The dispatcher SHALL resolve each worker's execution place from that worker's executor.
- **First dispatch.** If a delegated executor (one that is not the main agent) has no capable daemon connection when its worker is first dispatched, the worker SHALL fail immediately with the non-retryable reason `no_capable_daemon`. Other workers SHALL be unaffected.
- **Retry grace.** A delegated worker in `retrying` whose executor has no capable connection SHALL wait with wait reason `executor_offline`. The grace period of 240 seconds SHALL be measured from the moment the worker entered `executor_offline`. The worker SHALL fail with `no_capable_daemon_timeout` at the earlier of the end of the grace period and the end of its total dispatch wait (`dispatchWaitSec` from `dispatchWaitStartedAt`). A writable retry waiting on the previous writer's exit confirmation while its executor is online SHALL be bound only by the total dispatch wait.
- **Main agent.** A worker whose executor is the main agent SHALL keep the dispatch-wait semantics of `swarm-run`.
- **Same executor.** A retry SHALL use the same executor.

Place pinning:
- **Writable run.** The dispatcher SHALL record the worker's host and cwd at first dispatch, and later attempts SHALL use that place.
- **Read-only run.** An explicit instance pin that applies to the executor SHALL always win: a retry SHALL use the pinned connection or wait. Without a pin, the recorded place of the previous attempt SHALL be a preference only: a retry SHALL prefer it, and SHALL otherwise use the executor's capable connection by the normal precedence. A changed place SHALL be recorded with a `worker_place_changed` event. The shared wake selection SHALL NOT change.

Every wait event SHALL name the waiting worker, its executor and its wait reason.

#### Scenario: Offline delegated executor
- **WHEN** worker 2's executor B has no online swarm-capable connection at first dispatch
- **THEN** worker 2 fails with `no_capable_daemon` in the same dispatch pass, without waiting `dispatchWaitSec`
- **AND** worker 1 on A is dispatched normally

#### Scenario: Retry stays on the executor
- **WHEN** B's attempt 1 times out and the worker is retried
- **THEN** attempt 2 is dispatched to B again, never to another agent

#### Scenario: Delegate reconnects within the grace period
- **WHEN** B's daemon loses its network while B runs worker 2's attempt 1
- **AND** attempt 1 is marked `heartbeat_stalled` and worker 2 enters `retrying`
- **AND** B's daemon reconnects 2 minutes later
- **THEN** worker 2 stays `retrying` with wait reason `executor_offline` until B is back, and attempt 2 is then dispatched to B

#### Scenario: Grace period ends
- **WHEN** worker 2 is `retrying` on B and B stays offline for longer than 240 seconds
- **THEN** worker 2 fails with `no_capable_daemon_timeout`, and the event payload names B and `executor_offline`

#### Scenario: Offline after waiting on exit confirmation still gets the grace
- **WHEN** writable worker 2 on B waits 300 seconds as `exit_confirm` with `dispatchWaitSec` 1800
- **AND** B then loses its connection
- **THEN** worker 2 waits as `executor_offline` for 240 seconds from that moment
- **AND** if B reconnects within that time, attempt 2 is dispatched to B

#### Scenario: Read-only retry respects an explicit pin
- **WHEN** read-only worker 2's executor B is pinned to cwd1 by the Idea's instance pin
- **AND** B is online only at cwd2 during the retry
- **THEN** worker 2 waits as `executor_offline` and is not moved to cwd2

#### Scenario: Read-only retry moves to another cwd
- **WHEN** read-only worker 2's attempt 1 ran on B at cwd1, with no instance pin for B
- **AND** B is retried while B is online only at cwd2
- **THEN** attempt 2 is dispatched to B at cwd2, and a `worker_place_changed` event records the move

### Requirement: Writable delegation requires same host and repository

In a writable run, a delegated executor's connection SHALL be on the run's execution host. It SHALL also report the same `gitCommonDir` (realpath) as the main agent's connection. Otherwise the worker SHALL fail with the non-retryable reason `executor_repo_mismatch`. A missing `gitCommonDir` on either side SHALL count as a mismatch. Read-only runs SHALL have no host or cwd constraint for executors.

The main agent's reference `gitCommonDir` SHALL come from its online capable connection at the run's place, the newest by `lastSeenAt`. If the main agent has no online connection there, the delegated worker SHALL wait (reason `main_place_pending`) instead of comparing against an offline row.

#### Scenario: Linked worktree passes
- **WHEN** B's daemon cwd is a linked worktree of A's repository on the same host
- **THEN** B's worker gets its worktree and branch in the shared repository, and A can merge B's verified SHA

#### Scenario: Separate clone fails fast
- **WHEN** B's daemon cwd is a separate clone with a different git common dir
- **THEN** B's worker fails with `executor_repo_mismatch` and is not retried

#### Scenario: Stale offline row is ignored
- **WHEN** A has an offline connection row at the run's place reporting an old `gitCommonDir`
- **AND** A has a newer online row at the same place reporting the current one
- **THEN** B's worker is compared with the online row's `gitCommonDir`

## ADDED Requirements

### Requirement: Candidate pool size is checked after normalisation

A run's candidate pool SHALL hold at most 50 agents, the main agent included. The limit SHALL be checked once, after de-duplication and after the main agent is added, on every path that sets or changes the pool:
- propose, update, start, confirm (including a confirm that changes the main agent), launch and request;
- the Team default pool used when no pool is given.

An oversized pool SHALL be rejected with `invalid_plan`. It SHALL NOT be truncated. Raw input lists MAY be longer than 50 before de-duplication, up to an abuse bound of 200.

#### Scenario: Duplicates do not count
- **WHEN** a plan names 60 candidate UUIDs that de-duplicate to 40 agents
- **THEN** the plan is accepted with a pool of 41 including the main agent

#### Scenario: Main agent pushes the pool over the limit
- **WHEN** a plan names 50 distinct agents other than the main agent
- **THEN** the plan is rejected with `invalid_plan`

### Requirement: Read-only HEAD drift is reported, not enforced

A read-only plan MAY carry a `baseSha` of 7-40 hex characters, and the server SHALL persist it on the run. A read-only plan without `baseSha` SHALL remain valid.

For a read-only attempt, the daemon SHALL report the HEAD commit of the worker's runtime cwd when it acknowledges the attempt. A comparison SHALL treat a shorter SHA as a prefix. An attempt that reports no HEAD SHALL be skipped. A mismatch or divergence SHALL NOT fail or retry the worker, and SHALL be included in the completion summary.

When the run has a `baseSha`, the server SHALL record one `readonly_head_mismatch` event per attempt whose HEAD differs from it, naming the worker, the attempt, the executor, and the expected and actual commits.

When the run has no `baseSha`, the server SHALL NOT treat any reported HEAD as the reference. Once attempts of the run have reported two or more distinct HEADs, it SHALL record a `readonly_head_divergence` event listing each distinct HEAD with the workers that reported it, recording each newly seen HEAD once.

#### Scenario: Read-only plan keeps baseSha
- **WHEN** a read-only plan is proposed with `baseSha` abc1234
- **THEN** the run's `baseSha` is abc1234 after propose, update and confirm

#### Scenario: Executor machine is one commit behind
- **WHEN** a read-only run has `baseSha` abc1234
- **AND** B's daemon on a second machine reports HEAD def5678 for worker 2's attempt 1
- **THEN** a `readonly_head_mismatch` event is recorded for worker 2, attempt 1, with expected abc1234 and actual def5678

#### Scenario: Divergence without baseSha blames nobody
- **WHEN** a read-only run has no `baseSha`
- **AND** worker 1 on A's machine reports HEAD abc1234 and worker 2 on B's machine reports def5678, in either order
- **THEN** one `readonly_head_divergence` event lists abc1234 with worker 1 and def5678 with worker 2
- **AND** no `readonly_head_mismatch` event is recorded
