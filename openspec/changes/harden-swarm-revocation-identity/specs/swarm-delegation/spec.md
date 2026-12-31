## MODIFIED Requirements

### Requirement: Project access is checked on every worker request

Token validation SHALL reject a worker token as stale, with reason `project_access_lost`, when the main agent's owner or the executor's owner no longer has at least viewer access to the run's project. This SHALL apply to all worker tools, including context, heartbeat, progress and deliver.

On the first confirmed access loss, the server SHALL do the following in one transaction under the run lock, and only if the credential's attempt is still the worker's current attempt and the worker is not terminal:
- terminate the matching worker and attempt as `executor_revoked` with source `project_access`;
- revoke and scrub the credential;
- keep a started writable branch retained;
- write one event;
- complete the run if this was its last live worker.

It SHALL interrupt the attempt after commit. The triggering request SHALL still be rejected with `project_access_lost`. A database or network error during the access check SHALL NOT be treated as access loss. When the main agent's owner lost access, the other workers of the run SHALL be revoked through the durable executor revocation.

#### Scenario: Deliver after access loss
- **WHEN** B's owner loses access to the project while B's worker is running, and the worker then calls deliver
- **THEN** the call returns 401, and the server writes a `delivery_rejected_stale` event with reason `project_access_lost`
- **AND** the worker is `failed` with reason `executor_revoked` and source `project_access` immediately, without waiting for a timeout or sweeper

#### Scenario: Concurrent requests after access loss
- **WHEN** B's worker sends a heartbeat and a deliver concurrently after B's owner lost access
- **THEN** exactly one termination event is written, the attempt is interrupted once, and both requests are rejected

#### Scenario: Superseded attempt does not end the new attempt
- **WHEN** a stale request made with attempt 1's token detects access loss after attempt 2 started
- **THEN** attempt 2 is not terminated by that request

### Requirement: Revocation stops the executor's workers

When any of the following events happens, the server SHALL revoke the affected executor's swarm work:
- the main agent's owner or the executor's owner loses project access;
- the executor agent is deleted;
- the executor's owner is deleted or deactivated;
- an API key of the executor is revoked.

Revoking any key of an executor SHALL affect all of that executor's swarm work that exists at revocation time.

The triggering change SHALL commit together with a durable executor revocation record, and SHALL NOT depend on worker cleanup succeeding. Examples of the triggering change are the key's `revokedAt` and the agent deletion. Worker cleanup SHALL run in a separate idempotent transaction:
- immediately after commit;
- again from the swarm sweeper until the record is processed.

The record SHALL be able to carry every revocation scope: one executor agent, every agent of an owner, an owner's access loss on given projects, and a project-wide access recompute.

An agent SHALL be revoked for a run when an agent-scoped record for that agent, or an owner-scoped record for its owner, has a revocation time at or after the run's creation time. This SHALL hold whether or not the record has been processed. The comparison SHALL use the run's creation time, never the credential's creation time. Revoking any one of an agent's keys SHALL make the agent revoked for every run created at or before that revocation, even if its other keys stay valid.

For a run, the following SHALL apply when either the executor of an attempt or the run's main agent is revoked for that run:
- every worker token of the run's affected workers SHALL be rejected as stale `executor_revoked`. When the main agent is revoked, this covers every worker of the run, whatever its executor;
- this check SHALL run before the project access check, so the rejection reason does not depend on cleanup progress or on a deleted agent row;
- dispatch SHALL NOT start a new attempt: a worker whose executor is revoked SHALL fail with `executor_revoked` in the dispatch transaction, and a run whose main agent is revoked SHALL start no attempt.

Project-scoped records SHALL NOT reject tokens or block dispatch on their own; the per-request project access check SHALL decide, so tokens in unaffected projects keep working. Runs created after the revocation SHALL NOT be affected. Repeating a revocation SHALL NOT create a second record or move the revocation time.

A stuck revocation record SHALL be retried by the sweeper with exponential backoff capped at one attempt per 30 minutes, and SHALL be reported in the server log once it has failed 10 times.

Cleanup SHALL handle every non-terminal run stage:
- `requested`:
  - a revoked main agent cancels the request with reason `main_agent_revoked`, and the requester is notified;
  - a revoked delegate is removed from the candidate pool, with a `candidate_revoked` event.
- `pending_confirmation`:
  - a revoked main agent cancels the run;
  - for a revoked delegate, the workers keep their recorded executor, the delegate is removed from the candidate pool, and an `executor_revoked` event names the affected workers; confirming the plan SHALL fail with `executor_ineligible` until the plan is updated with an eligible executor for those workers, which requires a new confirmation.
- `running`:
  - a revoked delegate's live workers fail with `executor_revoked`, an `executor_revoked` event names the source, and the attempts are interrupted after commit;
  - a revoked main agent fails every live worker of the run, whatever its executor, and the run is auto-finalized.
- `aggregating`: attempts of the executor that have not confirmed exit are interrupted, and accepted deliveries are kept.

Launching a requested run and confirming a plan SHALL re-check the eligibility of the main agent and every executor under the run lock, in the transaction that changes the run status. Proposing and updating a plan SHALL apply the same check in their plan-writing transaction. For these checks, an agent SHALL be ineligible when its owner is inactive, when it cannot read the run's project, or when it is revoked for the run. An ineligible executor or candidate SHALL be rejected with `executor_ineligible`. This check SHALL take precedence over the candidate-pool membership check. An ineligible main agent SHALL cancel a confirm or launch with reason `main_agent_revoked`, and SHALL reject a plan proposal or update with `main_agent_revoked`.

When a run whose main agent is revoked is auto-finalized, the post-finalize executor worktree cleanup notification SHALL NOT be sent to executors that are revoked for that run, so that their retained branches are kept.

The server SHALL NOT reassign workers. It SHALL keep accepted deliveries. Removal from a Team SHALL NOT be a revocation.

#### Scenario: Revoked worker can no longer read
- **WHEN** B is deleted while B's worker is running
- **THEN** B's worker fails with `executor_revoked`, its process is interrupted, and any further request with its token returns 401
- **AND** workers on other executors keep running

#### Scenario: Team removal is not revocation
- **WHEN** B is removed from the owner's Team while B's worker is running
- **THEN** the worker continues unaffected

#### Scenario: Worker cleanup failure does not un-revoke the key
- **WHEN** an API key of B is revoked and the worker cleanup transaction throws
- **THEN** the key stays revoked and returns 401
- **AND** B's existing worker tokens are rejected as `executor_revoked`
- **AND** the sweeper retries cleanup until B's workers are terminal

#### Scenario: Main agent revoked while cleanup keeps failing
- **WHEN** an API key of main agent A is revoked while B's worker runs in A's run, and the worker cleanup transaction throws on every attempt
- **THEN** B's worker heartbeat and deliver are rejected with `executor_revoked`, and no new attempt is dispatched for the run

#### Scenario: Retry dispatched while cleanup is pending
- **WHEN** B's key is revoked, cleanup has not yet run, and the sweeper would retry B's worker in a run created before the revocation
- **THEN** the dispatch fails that worker with `executor_revoked` and creates no attempt or credential

#### Scenario: One of several keys revoked
- **WHEN** B has two API keys, one of them is revoked, and the main agent then updates a pending plan of an older run to assign a worker to B
- **THEN** the update fails with `executor_ineligible`, while a run created after the revocation may still use B

#### Scenario: Main agent deleted
- **WHEN** A is deleted while B's worker runs in A's run
- **THEN** B's worker is rejected with `executor_revoked`, not `project_access_lost`, and is terminated with source `agent_deleted`

#### Scenario: Process exits between the two phases
- **WHEN** the server process exits after the key revocation committed but before cleanup ran
- **THEN** after restart the sweeper processes the pending record, and exactly one termination event is written per affected worker

#### Scenario: Replay does not touch later work
- **WHEN** a pending revocation of B is processed after a new run was dispatched to B using another valid key
- **THEN** the new run's workers keep running

#### Scenario: Delegate revoked before confirmation
- **WHEN** B is deleted while a plan that assigns worker 2 to B is pending confirmation
- **THEN** worker 2 still records B as its executor, B leaves the candidate pool, and an `executor_revoked` event names worker 2
- **AND** confirming the current plan fails with `executor_ineligible`
- **AND** after the main agent updates worker 2 to an eligible executor, the plan needs a new confirmation

#### Scenario: Pending project-access record does not reject other projects
- **WHEN** an access-loss revocation for B's owner on project X is still unprocessed
- **THEN** B's worker in project Y keeps working, and B's worker in project X is rejected by the live access check only if access was really lost

#### Scenario: Main agent revoked while running
- **WHEN** A's key is revoked while A's run has live workers on A and on B
- **THEN** all live workers of the run fail with `executor_revoked`, and the run completes and is auto-finalized

#### Scenario: Revocation races confirm
- **WHEN** a human confirms a plan at the same moment B's key is revoked
- **THEN** either the confirm fails because B is not eligible, or B's dispatched workers are revoked; no B worker keeps running

### Requirement: Retained branch after revocation needs confirmation to merge

Any writable worker of a revoked executor that has a started branch and is not yet merged SHALL keep its branch and worktree, and SHALL be marked as a retained revoked branch, whatever the run stage. This SHALL include workers that already succeeded while the run was aggregating. A succeeded worker SHALL keep its status and accepted delivery. Finalize SHALL refuse to list such a worker as merged unless the request explicitly confirms the revoked merge, and the owner has authorised that exact verified SHA.

#### Scenario: Finalize without confirmation
- **WHEN** the main agent finalizes and lists a revoked worker's SHA as merged without the confirmation flag
- **THEN** finalize fails, and the branch stays retained

#### Scenario: Revocation during aggregation
- **WHEN** B's key is revoked while the run is aggregating and B's writable worker has succeeded but is not merged
- **THEN** the worker stays `succeeded` with its delivery, it is marked as a retained revoked branch, and it can be merged only after the owner's exact-SHA authorisation

## ADDED Requirements

### Requirement: Project deletion reliably stops live workers

Deleting a project, or deleting a project group together with its projects, SHALL do the following:
- **Before the cascade**, in the delete transaction and after the project or group locks, lock every run of those projects with the run lock that dispatch also takes, then record a durable stop request for every dispatched attempt in those projects that has not confirmed exit. The stop request SHALL be keyed by executor, connection, session, worker and attempt. It SHALL carry no token, and SHALL NOT be deleted by the project cascade. A dispatch waiting on the run lock SHALL find the run gone after the delete commits and SHALL abort without starting a process.
- **After commit**, send each stop to its connection.
- **On daemon reconnect and from the sweeper**, re-send unacknowledged stops until the daemon acknowledges them or they expire.

A rolled-back delete SHALL send nothing. A stop SHALL only be sent to the connection that holds the attempt, including on resend. Resends SHALL be rate-limited. A stop that is never acknowledged, for example because the executor was revoked and cannot authenticate, SHALL be re-sent until it expires, and SHALL NOT be reported as an error. Local unmerged worktrees SHALL NOT be deleted.

#### Scenario: Delete while a worker runs
- **WHEN** a project is deleted while a worker of one of its runs is running on B's daemon
- **THEN** B's daemon receives a stop for that attempt after the delete commits, and the worker process is interrupted

#### Scenario: Daemon offline at delete time
- **WHEN** B's daemon is offline when the project is deleted, and reconnects later
- **THEN** the stop is re-sent on reconnect and the stale process is interrupted

#### Scenario: Server restart after delete
- **WHEN** the server restarts after the delete committed but before the stop was sent
- **THEN** the sweeper sends the pending stop

#### Scenario: Rolled-back delete
- **WHEN** a project delete transaction fails and rolls back
- **THEN** no stop is sent and the workers keep running

#### Scenario: Dispatch races the delete
- **WHEN** a dispatch into a run of the project is in progress while the project is deleted
- **THEN** either the dispatched attempt is in the stop snapshot and is stopped, or the dispatch aborts without starting a process

#### Scenario: No cross-daemon stop
- **WHEN** two daemons hold attempts of different deleted runs
- **THEN** each daemon receives only the stops for its own attempts
