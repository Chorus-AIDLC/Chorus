## Context

Phase 2 (`add-swarm-cross-agent-delegation`, archived 2026-12-29) introduced:
- executor revocation (`revokeForExecutor`);
- per-request project-access checks on `chw_` worker tokens;
- the retained-revoked-branch merge confirmation.

A read-only research swarm (run `edf43960`, baseline `08e7c824`) found where those mechanisms leak. The decisions below follow the Idea's resolved elaboration:
- q3 `label_only`: capability is labelled, no shell is opened.
- q4 `all_executor_work`: revoking any key affects all of the executor's swarm work.
- q5 `owner_auth`: merging work from a revoked executor always needs the owner's exact-SHA authorisation.
- q6 `delete_then_stop`: the project is deleted first, then the stop is sent through a durable queue.

Current code facts this design relies on:
- `revokeApiKey` (`src/services/agent.service.ts:324`) updates `apiKey.revokedAt` and calls `revokeForExecutor` inside one `$transaction`. A throw in the worker scan rolls back the key.
- `revokeForExecutor` and `liveRunOwners` filter `status: "running"` (`src/services/swarm-revocation.service.ts:115`, `:176`). The loop re-checks `run.status !== "running"` under lock (`:207`).
- `validateWorkerToken` already returns `run_not_running` for any non-running run (`src/services/swarm-credential.service.ts`). Tokens of `requested`, `pending_confirmation` and `aggregating` runs therefore already fail. The aggregating gap is process exit and unmerged branches, not token validity.
- On `project_access_lost`, `revokeLostAccessCredential` revokes the attempt credential best effort and returns `stale`. The worker and attempt status are untouched.
- `deleteProject` (`src/services/project.service.ts:303`) and `deleteGroup` with `deleteProjects` (`src/services/project-group.service.ts:213`) hard-delete. Run, worker and attempt rows cascade (`prisma/schema.prisma:1141`, `:1211`, `:1255`). `interruptAttempts` addresses `{connectionUuid, workerUuid, sessionId}` of each attempt (SwarmAttempt also stores `daemonSessionUuid`) (`src/services/swarm-dispatch.service.ts:138`).
- `getWorkerContext` (`src/services/swarm-run.service.ts:2990`) returns run and worker assignment only. SwarmWorker already stores `executorAgentUuid`, `kind`, `executorSource` and `recommendReason`. SwarmAttempt snapshots `executorAgentUuid`.
- The daemon records `readonlyEnforcement` (`harness_sandbox | tool_denylist | credential_only`) at ACK (`cli/swarm-worker.mjs:291-341`). The plan card has no capability statement (`src/components/swarm/plan-summary.tsx:129`).

## Goals / Non-Goals

**Goals:**
- Key revocation always commits, and workers are always eventually stopped. A key that is revoked but whose workers are not yet cleaned up never lets those workers continue.
- Every non-terminal run stage has a defined revocation outcome.
- Deleting a project or group always attempts to stop live worker processes, including across server restarts and daemon reconnects.
- The first confirmed access loss leaves the worker and attempt terminal in the database.
- A worker can read a server-asserted statement of who delegated it, and in what role.
- A human confirming a read-only plan knows that test execution is not guaranteed.

**Non-Goals:**
- A shell allowlist, a test-command allowlist, or a controlled test runner. A future Idea will cover these.
- Narrowing revocation to the workers derived from one key (q4 keeps "all executor work").
- Dispatch reliability, retry grace, wait reasons and worktree cleanup (proposal `harden-swarm-dispatch-resilience`).
- Visual and wording unification of swarm surfaces (proposal `unify-swarm-ux`).
- Deleting local unmerged worktrees on project delete.

## Decisions

### D1. Two-phase executor revocation with a durable, scope-complete record

New model `SwarmExecutorRevocation`. It stores exactly the scope that `revokeForExecutor` accepts today (`ExecutorRevocationScope`, `src/services/swarm-revocation.service.ts:35-52`), so every existing caller can persist its revocation:

| Field | Meaning |
|---|---|
| `uuid` | Identifier. |
| `companyUuid` | Tenant. |
| `scopeKind` | `agent` \| `owner` \| `owner_projects` \| `project_recompute`. Derived from the fields below and stored for indexing and for the fail-closed rule. |
| `agentUuid` | Nullable. Set for `agent` (key revocation, agent delete). |
| `ownerUuid` | Nullable. Set for `owner` (owner delete / deactivate) and `owner_projects` (an owner's access loss on given projects). |
| `projectUuids` | Nullable `String[]`. Set for `owner_projects` and `project_recompute` (a project-wide ACL recompute: group ungroup, visibility change; neither agent nor owner). |
| `source` | Existing `ExecutorRevocationSource`: `api_key_revoked` \| `agent_deleted` \| `owner_ineligible` \| `project_access`. |
| `cutoffAt` | When the revocation was requested. |
| `processedAt` | Nullable. Set once cleanup finished. |
| `processAttempts` | Number of processing attempts so far. |
| `lastAttemptAt` | Nullable. Time of the last processing attempt, for the sweeper backoff. |
| `lastError` | Nullable. |

There is no relation to Project, so the record survives deletes. The scope fields map 1:1 back to an `ExecutorRevocationScope`, so phase 2 calls the existing `revokeForExecutor` unchanged in shape.

Callers and their scope:

| Caller | Scope kind | Fields |
|---|---|---|
| `revokeApiKey` (`agent.service.ts:324`) | `agent` | `agentUuid`, `source: api_key_revoked` |
| agent delete | `agent` | `agentUuid`, `source: agent_deleted` |
| owner delete / deactivate (`local-user.service.ts:264`, `:282`) | `owner` | `ownerUuid`, `source: owner_ineligible` |
| member removal / role downgrade (owner loses access on projects) | `owner_projects` | `ownerUuid`, `projectUuids`, `source: project_access` |
| group delete with `deleteProjects=false` (`project-group.service.ts:223`), visibility / group move | `project_recompute` | `projectUuids`, `source: project_access` |
| D5, main agent A lost access | `owner_projects` | A's `ownerUuid`, the run's `projectUuid` |

- **Phase 1**, inside the caller's transaction: authorise, perform the triggering change (for example set `apiKey.revokedAt`), and insert the record. Phase 1 never scans runs. Repeating a revoke on an already-revoked key is a no-op: it creates no new record and does not move `cutoffAt`.
- **Phase 2** runs `processExecutorRevocation(recordUuid)` in its own transaction. It rebuilds the scope, calls `revokeForExecutor` (now stage-aware, D2) restricted to runs created at or before `cutoffAt`, sets `processedAt`, and returns the `afterCommit` interrupts. It runs immediately after the phase-1 commit. The swarm sweeper (`sweepSwarm`) also picks up records with `processedAt = null`. If processing fails, phase 2 logs the error and increments `processAttempts`. It never touches the triggering change.
- **Sweeper backoff and alerting.** The next retry of an unprocessed record is due at `lastAttemptAt + min(30 s × 2^(processAttempts−1), 30 min)`, so the ceiling is one attempt per 30 minutes. Once `processAttempts` reaches 10, every further failure writes a structured error log tagged `swarm.revocation.stuck` (record uuid, scope kind, `lastError`). Each sweeper tick that finds such records also logs one summary line with their count (`swarm.revocation.stuck_count`), so log-based alerting can trigger on it. There is no metrics system to add to. Fail-closed (below) already makes a stuck record visible to users as rejected workers; the log and the count make it visible to an operator.

#### The revocation predicate

There is one predicate, used by every check below:

> `isRevokedForRun({ companyUuid, agentUuid, runCreatedAt })` is true when at least one `SwarmExecutorRevocation` record — **processed or not** — has `cutoffAt >= runCreatedAt` and matches the agent:
> - `scopeKind = agent` and `agentUuid` equals the agent; or
> - `scopeKind = owner` and `ownerUuid` equals the agent's owner.

Properties:
- **The cutoff is compared against the run, not the credential.** This is the same boundary phase 2 uses ("runs created at or before `cutoffAt`"). A retry attempt dispatched into a pre-cutoff run while cleanup is still pending gets a new credential, but its run is still pre-cutoff, so it is still covered.
- **Any one key counts.** Revoking one of an agent's several keys writes an `agent` record (q4, "all of the executor's work at revocation time"). The agent is therefore revoked for every run created at or before that revocation, even though its other keys stay valid for authentication. Runs created after the revocation are unaffected, so the agent can be picked again in new runs.
- **Project-scoped records never match.** `owner_projects` and `project_recompute` records are not used. Those revocations are conditional: the owner may still have access through a public project, another membership or a group role (`swarm-revocation.service.ts:41-44`). They are also project-scoped. The existing live per-request project-access check (`project_access_lost`) already rejects exactly the tokens that really lost access, in exactly the affected project. A pending access record therefore never rejects tokens in unrelated projects, nor before access was really lost.
- **Cost.** It is one indexed `findFirst` on `(companyUuid, scopeKind, agentUuid, cutoffAt)` or `(companyUuid, scopeKind, ownerUuid, cutoffAt)`. The `cutoffAt >= runCreatedAt` bound keeps the scanned set small.
- **Retention.** A processed record is deleted by the sweeper once it is older than 30 days and no non-terminal run has `createdAt <= cutoffAt`.

#### Where the predicate is enforced

| Site | Subjects checked | Outcome when revoked |
|---|---|---|
| `validateWorkerToken` (`swarm-credential.service.ts:292-321`), before the owner-eligibility and project-access checks | the credential's agent **and** `run.mainAgentUuid` (and so both owners) | `stale("executor_revoked")` |
| `dispatchOneInTx` (`swarm-dispatch.service.ts:496`), under the run lock, before `startAttemptInTx` | `run.mainAgentUuid`, then each candidate worker's `executorAgentUuid` | main agent revoked: start nothing for this run (phase 2 terminates or cancels it). Executor revoked: fail that worker as `executor_revoked` in the same transaction and continue with the next worker. No attempt or credential is created. |
| `confirmPlan`, `launchRequestedRun`, `updatePlan`, `proposePlan`: inside the status-changing / plan-writing transaction, after `lockRun` | the main agent; every executor and every candidate-pool member other than the main agent | main agent revoked: confirm/launch cancel the run with reason `main_agent_revoked`; update/propose fail with `main_agent_revoked` (409). Executor or pool member revoked: fail with `executor_ineligible` naming the worker index or agent. |
| `assertExecutorsValid` (`swarm-run.service.ts:593`), the pre-transaction check | delegated executors and pool members | `executor_ineligible`, checked **before** the pool-membership check, so a revoked delegate that was removed from the pool reports `executor_ineligible`, not `executor_not_in_pool` |

`isAgentOwnerEligible` stays owner-based and unchanged. "Ineligible" for swarm purposes is now `!isAgentOwnerEligible(agent) || !canAccessProject || isRevokedForRun(...)`.

Consequences:
- **Main agent revoked, cleanup pending or failing.** B's worker in A's run is rejected on its next heartbeat or deliver with `executor_revoked`, because `run.mainAgentUuid` matches. No worker keeps running "for nobody" while phase 2 retries.
- **A deleted.** The `agent_deleted` record on A matches before the project-access check runs. B's workers in A's run are therefore rejected as `executor_revoked`, and phase 2 terminates them with source `agent_deleted`, not with `project_access_lost` / `project_access`. The missing agent row would otherwise make `canActorAccessProject` fail first.
- **Re-picking a revoked delegate.** `update_plan` on a pre-cutoff run that names B again (as executor or pool member) fails with `executor_ineligible`.

**Rationale.** Two separate calls without a durable record could leak forever after a crash. The record plus the sweeper gives at-least-once cleanup. The per-worker termination is already idempotent: terminal workers are skipped. Keeping processed records for the predicate, rather than relying only on phase 2 having run, makes the outcome independent of cleanup timing.

### D2. Stage-aware revocation

`revokeForExecutor` and `liveRunOwners` scan runs whose status is `requested`, `pending_confirmation`, `running` or `aggregating`. Each run is handled under its run lock:

| Stage | Main agent revoked | Delegate B revoked |
|---|---|---|
| `requested` | Cancel the request with reason `main_agent_revoked`, and notify the requester. | Remove B from `candidateAgentUuids`. Write a `candidate_revoked` event. No cancel. |
| `pending_confirmation` | Cancel the run with reason `main_agent_revoked`. | Keep the workers' `executorAgentUuid` = B unchanged (the column is required, `schema.prisma:1229`, and reassigning would be silent). Remove B from `candidateAgentUuids`. Write one `executor_revoked` event with `{executorAgentUuid, workerIndexes, source}`. The plan is thereby blocked: `confirmPlan` re-validates executors under the run lock with the revocation predicate (D1) and rejects with `executor_ineligible` naming the workers. The main agent must call `chorus_swarm_update_plan` with a new executor for those workers; that is an escalation, producing a new `planVersion` and the normal re-confirmation. |
| `running` | Terminate **all** non-terminal workers of the run (A's and every delegate's) as `executor_revoked`, interrupt after commit. The run then completes via `maybeComplete` and is auto-finalized, because A can no longer finalize. | Terminate B's live workers only; other workers keep running. |
| `aggregating` | Workers are already terminal. Interrupt attempts with `exitConfirmedAt = null`. Mark B's unmerged writable branches as retained revoked (D3). Finalize stays with the recorded main agent; if A was revoked, auto-finalize handles the run. | Same as the left column, for B's attempts and branches. |

"Main agent revoked" means an `agent` scope on A, an `owner` scope on A's owner, or an `owner_projects` scope where A's owner lost access to the run's project. In `running`, this makes the main-agent case consistent with `requested` / `pending_confirmation`: a run whose main agent is revoked never keeps delegates working for nobody.

`launchRequestedRun` and `confirmPlan` re-check main-agent and executor eligibility, including the revocation predicate (D1), under the run lock in the same transaction that changes status. `updatePlan` and `proposePlan` apply the same predicate inside their plan-writing transaction. This closes the window between the check and the write (`swarm-run.service.ts:1191`, `:1216`, `:1588`). The confirm check reads the candidate pool from the locked run row, not from the pre-transaction read (`swarm-run.service.ts:1206-1210`, `:1250`), so a confirm racing a revocation cannot write the revoked delegate back into the pool.

**Auto-finalize and executor worktree cleanup.** When A is revoked and the run is auto-finalized, the post-finalize `swarm_cleanup` notification (owned by `harden-swarm-dispatch-resilience`) SHALL skip every executor for which the revocation predicate is true for this run. Two reasons:
- their unmerged branches are retained revoked branches (D3) and must stay until the owner decides;
- their daemon usually cannot authenticate anyway (key revoked or agent deleted).

The server never deletes such worktrees. Merged worktrees of a revoked executor are cleaned by that daemon's existing startup cleanup (`cleanupSwarmWorktrees`, `cli/daemon.mjs:695`) the next time it runs with a valid key. Executors that are not revoked still receive the notification as usual.

### D3. Retained revoked branches in any stage

The retained-revoked-branch rule applies to any writable worker of a revoked executor that has a started branch and is not yet merged. This covers succeeded workers in `aggregating`, not just workers failed as `executor_revoked`. A succeeded worker keeps `status: succeeded` and its accepted delivery, and gains `revokedBranch: true`. Finalize already refuses to list it as merged without `confirmRevokedMerge` and the owner's exact-SHA authorisation (`swarm-revoked-merge.service.ts:117`). That mechanism is reused unchanged.

### D4. Durable stop queue for project / group delete

New model `SwarmStopRequest`:

| Field | Meaning |
|---|---|
| `uuid` | Identifier, also sent to the daemon. |
| `companyUuid` | Tenant. |
| `executorAgentUuid` | Agent running the attempt (`SwarmAttempt.executorAgentUuid`). |
| `connectionUuid` | Daemon connection to address (`SwarmAttempt.connectionUuid`). |
| `sessionId` | The attempt's session business id (`SwarmAttempt.sessionId`, what `interruptAttempts` sends). |
| `daemonSessionUuid` | Nullable, `SwarmAttempt.daemonSessionUuid`, for diagnostics. |
| `workerUuid` | Worker. |
| `attempt` | Attempt number. |
| `reason` | `project_deleted` \| `group_deleted`. |
| `createdAt` | When the request was written. |
| `lastSentAt` | Nullable. |
| `sendCount` | Number of sends so far. |
| `ackedAt` | Nullable. |
| `expiresAt` | Default `createdAt` + 24h. |

The table is unique on `(workerUuid, attempt)`. It stores no token and has no relation to Project.

1. **Lock and fence.** `deleteProject` already takes `lockProjectManagement` (→ `lockProjectAccess`, `project.service.ts:70`, `:303`). `deleteProjectGroup` takes `lockGroups` then `lockProjects` (`project-group.service.ts:201-204`). Neither lock is taken by swarm code, so they do not fence dispatch. The fence is the run lock: dispatch already runs every attempt creation under `lockRun` (`swarm-dispatch.service.ts:496`, `dispatchOneInTx`). Inside the delete transaction, after the project/group locks and before the cascade, the delete path calls `lockRun` on every run of the doomed projects, in `uuid` ascending order. Then:
   - a dispatch that committed earlier is visible to the snapshot below;
   - a dispatch that is waiting on `lockRun` resumes after the delete committed, finds the run gone (`lockRun` throws `not_found`, `swarm-run.service.ts:247-252`), and aborts without emitting a control event. `dispatchPending` and the sweeper treat that `not_found` as a quiet skip.

   Lock order is project/group locks → run locks (uuid asc), the same order the existing access-change revocation uses, so no new deadlock cycle.
2. **Snapshot.** Still inside the transaction: select attempts of the doomed projects that were dispatched (`connectionUuid` not null) and have `exitConfirmedAt = null`; insert one stop request per attempt.
3. **After commit:** for each request, emit the existing `interrupt` control event to its connection (same shape as `interruptAttempts`), plus the new optional `stopRequestUuid` field; set `lastSentAt` and increment `sendCount`. Rollback discards the rows, so nothing is sent.

   **ControlEvent shape (shared with `harden-swarm-dispatch-resilience`).** `ControlEvent` (`src/lib/event-bus.ts:77-89`) becomes a discriminated union on `command`. That proposal lands first and adds the `swarm_run` entity type and the `swarm_cleanup` member. This proposal only adds an optional field to the existing interrupt member:

   | `command` | `entityType` | `entityUuid` | Extra fields | ACK |
   |---|---|---|---|---|
   | `interrupt` | `swarm_worker` | worker uuid | `sessionId`; optional `stopRequestUuid` (this proposal) | only when `stopRequestUuid` is present |
   | `swarm_cleanup` | `swarm_run` | run uuid | none | never (one-way, owned by `harden-swarm-dispatch-resilience`) |
   | `resume`, `deliver_turn` | unchanged | | | never |

   The daemon control handler (`cli/control-handler.mjs`) checks that the event targets its own connection, then dispatches on `command` with an explicit branch per member. `swarm_cleanup` returns from its own branch and never falls into the interrupt path. An unknown command or an unknown field is ignored, never treated as an interrupt. A protocol test, run after both proposals are merged, sends each member and asserts that it reaches only its own handler.
4. **Resend:** on daemon (re)connect for that connection's agent, and from the sweeper, re-send unacked, unexpired requests.
   - **Target.** A resend goes to the stored `connectionUuid` only, never broadcast to the agent's other connections. Connection rows are upserted per `(agentUuid, clientType, host, cwd)` (`daemon-connection.service.ts:742-749`), so a daemon that restarts or reconnects with the same identity gets the same `connectionUuid` and receives the resend. A daemon that comes back with a different cwd or client type is a different connection. The stop then expires undelivered. The old process, if it is still alive, is stopped by its own next heartbeat: the run is gone, so the token is rejected (`worker_missing`) and the daemon kills it on 401 (`cli/waker.mjs:1236`).
   - **Cheap resends.** The sweeper re-sends a request at most once per `min(2^sendCount minutes, 30 min)`. A reconnect of the target connection re-sends immediately. Each send is one in-memory control event with no database read beyond the pending-row query.
   - **Revoked executors cannot ACK.** If the executor's key was revoked or the agent deleted, its daemon's SSE connection and the ACK call are both rejected. The request is then never acknowledged and is re-sent cheaply until `expiresAt`. This is expected, not an error. The process itself is stopped by the heartbeat 401 path above.
5. **ACK contract.**
   - Transport: the daemon calls `POST /api/swarm-runs/stop-requests/{stopRequestUuid}/ack`, authenticated with its agent API key (`cho_`), the same auth it uses for `GET /api/swarm-runs/{uuid}`. Body: `{ "outcome": "interrupted" | "not_running" }`.
   - The daemon sends it once its control handler has killed the attempt's process tree, or found no live process for that `sessionId`, keyed by `entityUuid` (worker) + `sessionId`.
   - Auth: the server updates the row only where `uuid` matches, `companyUuid = auth.companyUuid` and `executorAgentUuid = auth.actorUuid`. Any other caller gets 404, so existence is not revealed. The update is idempotent: a second ACK keeps the first `ackedAt`.
   - A daemon that does not know `stopRequestUuid` ignores the field and never ACKs; it keeps receiving resends until expiry, which is harmless because interrupting a gone session is a no-op.
6. A sweep deletes expired or acked rows older than 7 days.

The `deleteProjects=false` group path keeps its current revocation, now persisted as a `project_recompute` record through D1.

**Alternatives rejected.**
- Sending inside the transaction: it kills processes even when the transaction rolls back.
- An in-memory list sent after commit: it is lost on server restart.
- Blocking the hard delete while workers live (q6): an offline daemon would block the user.
- Taking the project lock in dispatch: dispatch would need a project lock on every attempt; the run lock is already there.

### D5. `project_access_lost` terminates the matching attempt

Extract `terminateWorkerForRevocation(tx, {run, worker, attempt, source})` from the running branch of `revokeForExecutor`. On the first confirmed access loss in `validateWorkerToken`:

1. Open a transaction and lock the run.
2. Re-check that the worker's `currentAttempt` equals the credential's attempt and that the worker is non-terminal.
3. Call the primitive with `source: project_access`. It fails the worker as `executor_revoked`, ends the attempt, revokes and scrubs the token, retains a started writable branch, writes one event, and runs `maybeComplete`.
4. After commit, interrupt the attempt.

The triggering request is still rejected with `project_access_lost`. If the transaction itself fails, the request is still rejected. The credential is revoked in the same transaction, so a retry cannot revive the token. Later requests see `executor_revoked` via the existing marker. A database or network error during the access check is never treated as access loss.

**Check order.** `validateWorkerToken` evaluates the revocation predicate (D1) for the credential's agent and the run's main agent **before** the project-access check. When A was deleted, its `agent_deleted` record therefore decides first. B's workers are rejected as `executor_revoked` and terminated by phase 2 with source `agent_deleted`; they are not reported as `project_access_lost` / `project_access`. Without this order, the missing agent row would make `canActorAccessProject` fail first. A test covers this case.

When the lost access is the main agent's (A), the run-level scope revocation (`revokeForExecutor` with `projectUuid`) is enqueued through D1 for the other workers of the run. B losing access affects only B's workers.

### D6. Identity receipt in the worker context

`SwarmWorkerContextDTO` gains an `identity` block. Its values come from the run and the attempt row resolved via the authenticated credential:

```ts
identity: {
  mainAgentUuid: string;            // run.mainAgentUuid
  mainAgentName: string | null;     // display only
  executorAgentUuid: string;        // attempt.executorAgentUuid; asserted === auth.actorUuid
  executorAgentName: string | null; // display only
  delegated: boolean;               // executor !== main
  kind: "research" | "development" | "review" | null; // raw, null kept
  effectiveKind: "research" | "development" | "review"; // existing inference
  executorSource: "plan" | "recommended" | "default";
  recommendReason: string | null;
}
```

- If the executor in the attempt snapshot differs from the authenticated actor, the context call fails with `attempt_not_found`. This never happens in practice; it is an invariant guard.
- Human requester identity is not included. It is not needed to prove A → B.
- The REST route and the MCP worker context tool share the DTO, so both return the block.
- The worker prompt (`cli/swarm-prompt.mjs`) tells the worker to read its identity from the context tool, and not to trust prompt text for it.

### D7. Honest read-only execution capability

- **Plan stage.** The run's mode is known, but the attempt's enforcement level is not. For `readonly` runs, the plan card shows one line: "Read-only: running code or tests is not guaranteed; request a separate verification step if you need test evidence."
- **Attempt stage.** The daemon adds `executionCapability` to the ACK `levels` it already sends. The value is derived locally from the backend and the chosen level:

  | Backend and level | `executionCapability` |
  |---|---|
  | Claude `harness_sandbox` (`--restricted`: no Bash or code-running tools, `cli/swarm-worker.mjs:97-99`) | `none` |
  | Claude `tool_denylist` (`--tools` limited to Chorus MCP + Read/Glob/Grep and `Bash` disallowed, `cli/swarm-worker.mjs:101-104`) | `none` |
  | Codex `harness_sandbox` (thread sandbox `read-only`, `networkAccess: false`, `cli/codex-spawner.mjs:364`, `:433`): shell commands run, but writes and network are blocked, so most test runners fail | `restricted` |
  | Claude `credential_only` (no harness restriction) | `unrestricted` |
  | Older daemon | missing, stored as `null` |

  The value is computed by one pure function `executionCapabilityFor(backend, level)` in `cli/swarm-worker.mjs`, next to `claudeReadonlyArgs`. Its unit test derives the expected value from the actual posture: for each Claude level it inspects `claudeReadonlyArgs(level)` and asserts `none` exactly when `Bash` is absent from `--tools` or present in `--disallowedTools` (or `--restricted` is set); for Codex it asserts against the sandbox policy the spawner builds. A future change to the posture that changes the capability then fails the test instead of silently mislabelling.

  The run modal Details shows the value: "cannot run code", "limited (read-only sandbox)", "not restricted", or "unconfirmed" for `null`.
- **Worker test claims are never rendered as verified.** Deliveries are free-form Markdown, so the server does not parse test claims. Instead, the run modal shows a fixed localised note next to each delivery, keyed by the attempt's capability. `none`: "This worker could not run code. Test results in its report were not executed by it." `restricted`: "This worker ran in a read-only sandbox with limited capability. Test results in its report were not independently verified by Chorus." The `restricted` note deliberately does not claim the tests were not run: a Codex read-only sandbox can still execute commands (`cli/codex-spawner.mjs:433`), so "not executed" would be a false statement. For `null`, the note says that the capability is unconfirmed and results were not independently verified. No swarm surface derives a "tests passed" badge or status from a delivery.
- **Older daemons.** An attempt ACKed by a daemon that does not send `executionCapability` stores `null`. The run modal Details show "unconfirmed" and the delivery note above uses the unconfirmed wording. The plan card line is the same for every daemon version, because the plan stage never knows the capability.
- **Prompt.** The worker prompt for read-only attempts states the same capability. It instructs the worker to report tests as "not run" rather than "passed" when it could not execute them.
- No new enforcement is added; this is labelling only.

## Module Contracts

- `processExecutorRevocation(recordUuid) → { workerUuids, afterCommit }`. It is idempotent: a second call on a processed record returns `NOOP`. It is used by `revokeApiKey`, agent delete, owner deactivate, the group-ungroup path, D5 (A's loss), and the sweeper.
- `terminateWorkerForRevocation(tx, { run, worker, attempt, source }) → AttemptRef | null`. The caller holds the run lock. It returns null when the worker is already terminal or the attempt is superseded.
- `enqueueStopRequests(tx, { companyUuid, projectUuids, reason }) → SwarmStopRequest[]` and `sendStopRequests(requests)`. Both delete paths call them; reconnect and the sweeper call `resendPendingStops(agentUuid?)`.
- Worker context: an additive `identity` field. Existing fields are unchanged. Old daemons ignore it.
- ACK `levels.executionCapability`: optional. The server accepts it if absent and stores it on SwarmAttempt as a nullable `executionCapability`. The attempt ACK also carries `startHead`, added by `harden-swarm-dispatch-resilience`. Both fields are optional and additive: the daemon sends both, the ACK parser in `ackAttempt` keeps both (the current wire spreads `levels`, `cli/waker.mjs:1226`), and neither proposal's migration drops the other's column.
- `isRevokedForRun({ companyUuid, agentUuid, runCreatedAt }, tx?) → boolean` (D1). New `SwarmError` code `main_agent_revoked` (409), thrown by `updatePlan` / `proposePlan` when the main agent is revoked for the run. It is used by `validateWorkerToken`, `dispatchOneInTx`, `assertExecutorsValid` and the confirm/launch/update/propose transactions.
- Stop ACK: `POST /api/swarm-runs/stop-requests/{uuid}/ack`, agent API key auth, body `{outcome}`, accepted only from the request's `executorAgentUuid` in the same company, idempotent, 404 otherwise. `ControlEvent` gains optional `stopRequestUuid`, only on the `interrupt` / `swarm_worker` member and only for interrupts sent from the stop queue (see the union table in D4).
- `executionCapabilityFor(backend, level) → "none" | "restricted" | "unrestricted"` (daemon, pure).
- Names: `main_agent_revoked` is a **run cancel reason** (not an event type); `candidate_revoked` and `executor_revoked` are **event types**; `executor_revoked` is also the existing worker failure reason; `project_access` and `owner_ineligible` are existing revocation sources.

## Risks / Trade-offs

- **[The revocation predicate adds a query per token validation and per dispatch]** → It is one indexed `findFirst`, bounded by `cutoffAt >= run.createdAt`, usually over an empty set. It could be cached per request if profiling shows a cost.
- **[Stop ACK is a new daemon message]** → Older daemons do not send it, so they get resends until expiry. Interrupting an already-gone session is a no-op on the daemon, so this is harmless.
- **[Invalidating a pending plan surprises the human]** → The `executor_revoked` event plus the existing re-confirmation prompt explain it. Silently reassigning work would be worse.
- **[Aggregating runs gain retained branches after success]** → This is intended (q5). Finalize already has the confirmation path. The UI copy for it is owned by `unify-swarm-ux`.
- **[Two new tables need migration]** → Both are additive, with no backfill.

## Migration Plan

1. Add the Prisma models `SwarmExecutorRevocation`, `SwarmStopRequest` and `SwarmAttempt.executionCapability`, then run `pnpm db:migrate:dev`.
2. Deploy server changes. Old daemons keep working because all new fields are optional.
3. Release the daemon in the next CLI version, adding `executionCapability` and the stop ACK.

Rollback: revert the code. The new tables can stay and are unused.

## Open Questions

- Stop-request expiry: is 24h enough for long-offline laptops? Default is 24h; changing it is a constant.
