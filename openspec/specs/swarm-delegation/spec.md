# swarm-delegation Specification

## Purpose
Same-owner cross-agent swarm delegation (swarm phase 2): a SwarmRun's main agent can dispatch individual workers to other agents of the same owner. Covers the per-worker executor and candidate pool, per-executor dispatch and repository identity for writable runs, executor-bound worker credentials, revocation, retained-branch merge authorisation, audit attribution, per-executor usage and redacted failure diagnostics.

## Requirements

### Requirement: Per-worker executor within the owner's agents

Each SwarmWorker SHALL record an `executorAgentUuid`: the agent whose daemon runs the worker. It defaults to the run's main agent. A plan MAY assign different executors to different workers. Every executor SHALL have the same owner as the main agent and SHALL be in the run's candidate pool. The server SHALL validate this on propose, update, start, confirm and launch, checking the same-owner rule first, then pool membership, then eligibility, and rejecting a violation with `executor_not_same_owner`, `executor_not_in_pool` or `executor_ineligible` respectively. Every agent in the candidate pool SHALL itself share the main agent's owner; a pool naming another owner's agent SHALL be rejected with `executor_not_same_owner`. The server SHALL never substitute a different executor silently.

#### Scenario: Mixed executors in one run
- **WHEN** a confirmed plan assigns worker 1 to the main agent A and worker 2 to agent B, and A and B have the same owner
- **THEN** worker 1 is dispatched to A's daemon and worker 2 to B's daemon
- **AND** the completion wake goes to A once both workers are terminal

#### Scenario: Other owner's agent is rejected
- **WHEN** a plan names an executor whose owner differs from the main agent's owner
- **THEN** the request fails with `executor_not_same_owner`, and the server creates no worker and no attempt

#### Scenario: Executor outside the pool is rejected
- **WHEN** a launch plan names a same-owner agent that is not in the run's candidate pool
- **THEN** the launch fails with `executor_not_in_pool`

#### Scenario: No executor means phase-1 behaviour
- **WHEN** a plan has no candidate pool and no executors
- **THEN** every worker runs on the main agent's daemon and waits on it exactly as in phase 1

### Requirement: Executor change is an escalation

Changing a worker's executor, or adding an agent to the candidate pool, SHALL count as a plan escalation and clear any earlier confirmation.

#### Scenario: Reassigning a confirmed plan
- **WHEN** a confirmed, not yet started plan is updated to move worker 2 from A to B
- **THEN** the plan returns to `pending_confirmation`, and the server dispatches nothing until a human confirms again

### Requirement: Per-executor dispatch and immediate failure

The dispatcher SHALL resolve each worker's execution place from that worker's executor, and SHALL record the host and cwd on the worker at first dispatch. If a delegated executor (one that is not the main agent) has no capable daemon connection, the worker SHALL fail immediately with the non-retryable reason `no_capable_daemon`, and other workers SHALL be unaffected. A worker whose executor is the main agent SHALL keep the phase-1 dispatch-wait semantics. A retry SHALL use the same executor.

#### Scenario: Offline delegated executor
- **WHEN** worker 2's executor B has no online swarm-capable connection at dispatch
- **THEN** worker 2 fails with `no_capable_daemon` in the same dispatch pass, without waiting `dispatchWaitSec`
- **AND** worker 1 on A is dispatched normally

#### Scenario: Retry stays on the executor
- **WHEN** B's attempt 1 times out and the worker is retried
- **THEN** attempt 2 is dispatched to B again, never to another agent

### Requirement: Writable delegation requires same host and repository

In a writable run, a delegated executor's connection SHALL be on the run's execution host. It SHALL also report the same `gitCommonDir` (realpath) as the main agent's connection. Otherwise the worker SHALL fail with the non-retryable reason `executor_repo_mismatch`. A missing `gitCommonDir` on either side SHALL count as a mismatch. Read-only runs SHALL have no host or cwd constraint for executors.

#### Scenario: Linked worktree passes
- **WHEN** B's daemon cwd is a linked worktree of A's repository on the same host
- **THEN** B's worker gets its worktree and branch in the shared repository, and A can merge B's verified SHA

#### Scenario: Separate clone fails fast
- **WHEN** B's daemon cwd is a separate clone with a different git common dir
- **THEN** B's worker fails with `executor_repo_mismatch` and is not retried

### Requirement: Credential, session and worktree report are bound to the executor

A delegated attempt's worker token, daemon session and worktree-state report SHALL belong to the executor. The token's agent SHALL be the executor. The session's agent SHALL be the executor. Worktree-state reports SHALL be accepted only from the executor.

#### Scenario: B's daemon claims the turn
- **WHEN** worker 2's executor is B
- **THEN** the `swarm:<worker>:<n>` session is owned by B, and B's daemon claims and runs the turn with a token whose agent is B

### Requirement: Worker reads use the executor's full read access

A worker token SHALL carry every `:read` permission of its executor, and SHALL be able to read any entity that the executor can read in projects the executor can access. The phase-1 restriction to the run's root Idea subtree SHALL no longer apply, for single-agent runs too. Worker tokens SHALL still be refused every write, approval, verification, elaboration, claim, comment and swarm-spawn operation. There SHALL be no intersection with the main agent's permissions.

#### Scenario: Worker reads a document outside the Idea
- **WHEN** a worker reads a project document that is not linked to the run's root Idea, and its executor can read that document
- **THEN** the read succeeds

#### Scenario: Writes stay forbidden
- **WHEN** a worker token calls a task update, a comment or a proposal approval
- **THEN** the call is rejected with `swarm_worker_forbidden`

### Requirement: Project access is checked on every worker request

Token validation SHALL reject a worker token as stale, with reason `project_access_lost`, when the main agent's owner or the executor's owner no longer has at least viewer access to the run's project. This SHALL apply to all worker tools, including context, heartbeat, progress and deliver.

#### Scenario: Deliver after access loss
- **WHEN** B's owner loses access to the project while B's worker is running, and the worker then calls deliver
- **THEN** the call returns 401, and the server writes a `delivery_rejected_stale` event with reason `project_access_lost`

### Requirement: Revocation stops the executor's workers

When any of the following events happens, the server SHALL revoke the affected executor's live worker tokens in the same transaction. It SHALL fail those workers with `executor_revoked`, record an `executor_revoked` event naming the source, and interrupt the attempts after commit. The events are:
- the main agent's owner or the executor's owner loses project access;
- the executor agent is deleted;
- the executor's owner is deleted or deactivated;
- an API key of the executor is revoked.

The server SHALL NOT reassign those workers. It SHALL keep accepted deliveries. Removal from a Team SHALL NOT be a revocation.

#### Scenario: Revoked worker can no longer read
- **WHEN** B is deleted while B's worker is running
- **THEN** B's worker fails with `executor_revoked`, its process is interrupted, and any further request with its token returns 401
- **AND** workers on other executors keep running

#### Scenario: Team removal is not revocation
- **WHEN** B is removed from the owner's Team while B's worker is running
- **THEN** the worker continues unaffected

### Requirement: Retained branch after revocation needs confirmation to merge

A writable worker that failed with `executor_revoked` after committing SHALL keep its branch and worktree, and SHALL be marked as a retained revoked branch. Finalize SHALL refuse to list such a worker as merged unless the request explicitly confirms the revoked merge.

#### Scenario: Finalize without confirmation
- **WHEN** the main agent finalizes and lists a revoked worker's SHA as merged without the confirmation flag
- **THEN** finalize fails, and the branch stays retained

### Requirement: Delegation audit attribution

SwarmWorker and SwarmAttempt SHALL store the executor agent. Run events and Activities from a delegated worker SHALL use the executor as actor. They SHALL be labelled `<executor> · worker n (delegated by <main agent>)`, and SHALL include the initiator and the executor in their value. The server SHALL write a `swarm_delegation_dispatched` event each time an attempt is dispatched to an executor other than the main agent.

#### Scenario: Activity shows both agents
- **WHEN** B's worker delivers
- **THEN** the Activity row is attributed to B, its label names A as the delegator, and its value carries both agent UUIDs

### Requirement: Usage counts every executor against the run budget

Run usage SHALL include the turns of every attempt, whichever agent executed it. It SHALL expose a per-executor breakdown. The advisory run budget SHALL be checked against this total.

#### Scenario: Delegated usage is counted
- **WHEN** B's attempt reports 10k budget-counted tokens on a run whose budget is 8k
- **THEN** the run total includes them, a budget warning is raised, and further dispatch stops

### Requirement: Running runs survive an assignee change

A run that has started SHALL continue when the target entity's assignee changes. Its completion SHALL wake the run's recorded main agent. Requested runs SHALL keep the existing cancel-on-assignee-change rule.

#### Scenario: Handoff during a run
- **WHEN** a Team handoff reassigns the Idea while its swarm run is running
- **THEN** the run's workers finish, and the completion wake goes to the original main agent

### Requirement: Failure events carry redacted exit diagnostics

When an attempt ends as failed, timed out, lost or revoked, its run event SHALL include a redacted exit diagnostic: exit code, signal, failure reason and a short error summary. Before the summary is stored, the daemon and the server SHALL strip token values, environment variables and absolute paths outside the worktree, and SHALL truncate it to 500 characters. Project members who can see the run SHALL be able to read the diagnostic. Raw transcripts SHALL remain visible only to the owner and the agent itself.

#### Scenario: Initiator diagnoses a delegated failure
- **WHEN** B's worker process exits with code 1 and an error message that contains a `chw_` token and a home-directory path
- **THEN** the run's failure event shows the exit code and the error summary, with the token and the path redacted, and A can read it through the run event log
