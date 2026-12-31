## Why

Swarm phase 2 (PR #669) let a main agent A delegate workers to another agent B of the same owner. The phase-2 review run and a follow-up read-only research swarm (run `edf43960`, baseline `08e7c824`) found gaps in how B's workers are stopped and identified:

- `revokeApiKey` revokes the key and stops B's workers in one transaction (`src/services/agent.service.ts:324`). If worker cleanup throws, the key revocation rolls back, so the key stays valid.
- Executor revocation only scans `running` runs (`src/services/swarm-revocation.service.ts:115`, `:176`, `:207`). A `requested` or `pending_confirmation` run can still be launched or confirmed with a delegate that has lost access. An `aggregating` run can still have attempts whose processes have not confirmed exit.
- Deleting a project, or a project group with `deleteProjects`, cascades the runs, workers and attempts away (`src/services/project.service.ts:303`, `src/services/project-group.service.ts:213`). The connection, session and attempt identities needed to interrupt a live process are lost. Only the worker's next heartbeat (401 → kill) stops it, and only if the daemon is online.
- A first `project_access_lost` rejection only revokes the credential, best effort (`src/services/swarm-credential.service.ts:254`, `:318`). The worker and the attempt stay non-terminal until a sweeper or a timeout catches up.
- The worker context (`getWorkerContext`, `src/services/swarm-run.service.ts:2990`) returns the assignment but not who delegated it. A worker cannot state "I am B, delegated by A" from a server-asserted source.
- The plan card shows only the run mode. A read-only Claude worker has no shell at all (both `--restricted` and the `tool_denylist` registry deny Bash), and a Codex one runs in a read-only, network-less sandbox. The human confirming the plan is never told that tests may not run.

## What Changes

- **Identity receipt.** `GET /api/swarm-worker/context` and the MCP worker context tool return a server-asserted `identity` block:
  - `mainAgentUuid` and `executorAgentUuid`;
  - `delegated` (true when they differ);
  - `kind` (raw, nullable) and `effectiveKind`;
  - `executorSource` and `recommendReason`.

  The block takes the attempt's executor snapshot from the authenticated credential. It does not expand permissions or expose keys or owner contact details. The worker prompt points the worker at it.
- **Honest read-only capability label.** For read-only runs, the plan card and the worker prompt say that executing code or tests is "not guaranteed", or "unconfirmed" until an attempt reports its enforcement level. "Not executed" is never shown as "passed". No shell or test-command allowlist is added. A controlled test runner is explicitly out of scope and left to a future Idea.
- **Key revocation decoupled from worker cleanup.** Revoking an API key, deleting an agent, deactivating an owner or changing project access commits the triggering change together with a durable executor-revocation record in the same short transaction. The record stores the same scope `revokeForExecutor` accepts today: one agent, every agent of an owner, an owner on given projects, or a project-wide recompute. Worker cleanup then runs in its own idempotent transaction, after commit and again from the swarm sweeper until done. A cleanup failure never un-revokes the key. Scope stays "all of the executor's swarm work at revocation time". One predicate decides whether an agent is revoked for a run. An agent- or owner-scoped record counts, processed or not, when its revocation time is at or after **the run's** creation time. Revoking one of several keys counts. The predicate is checked for both the token's executor and **the run's main agent**, in token validation, in dispatch, and in propose, update, confirm and launch. So:
- a revoked main agent's delegates stop immediately, even while cleanup keeps failing;
- a retry dispatched while cleanup is pending cannot escape;
- a revoked delegate cannot be picked again for an older run (`executor_ineligible`).

Project-scoped records rely on the existing live per-request access check, so tokens in unrelated projects are never rejected.
- **Stage-aware revocation.** Revocation handles every non-terminal run stage, not only `running`:
  - `requested`: the request is cancelled when the main agent itself is revoked; a revoked delegate is removed from the candidate pool.
  - `pending_confirmation`: a revoked main agent cancels the run; for a revoked delegate the workers keep their recorded executor, confirm is rejected with `executor_ineligible`, and the main agent must pick a new executor via plan update, which needs re-confirmation. No silent reassignment.
  - `running`: a revoked delegate's workers are terminated precisely; a revoked main agent terminates every live worker of the run, which is then auto-finalized.
  - `aggregating`: only attempts that have not confirmed exit are stopped. Accepted deliveries are kept.

  Launch and confirm re-check executor eligibility under the run lock.
- **Retained work needs owner authorisation.** A writable worker of a revoked executor that delivered but was not merged keeps its branch as a retained revoked branch, whatever the run stage. It merges only with the owner's existing exact-SHA authorisation (`swarm-revoked-merge.service.ts`). Successful workers are never rewritten as failed.
- **Durable stop on project / group delete.** Before the cascade, the delete path locks every affected run (`lockRun`, the lock dispatch already takes) so no dispatch can slip past the snapshot, then snapshots the interrupt target of every dispatched attempt that has not confirmed exit. It writes these targets to a new `SwarmStopRequest` table that is not cascaded by the project. After commit it sends them, and it re-sends on daemon reconnect, deduplicated per attempt, until the daemon acknowledges (an agent-key-authenticated ACK accepted only from the attempt's executor) or the record expires. Rollback sends nothing. Local unmerged worktrees are not deleted.
- **`project_access_lost` terminates the attempt.** On the first confirmed access loss, the server locks the run and atomically terminates the matching current worker and attempt as `executor_revoked`, with source `project_access`. It revokes and scrubs the credential, keeps a started writable branch retained, and runs `maybeComplete`. After commit it interrupts the attempt. The triggering request is still rejected with `project_access_lost`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `swarm-delegation`: revocation is decoupled from key commit, covers every run stage, applies to retained branches in any stage, and adds durable stop on delete. `project_access_lost` terminates the attempt.
- `swarm-worker-credential`: the worker context returns a server-asserted identity receipt, and tokens fail closed while an executor revocation is pending.
- `swarm-run-ui`: the plan card and run detail show the honest read-only execution-capability label.

## Impact

- **Services**:
  - `src/services/agent.service.ts` (`revokeApiKey`);
  - `src/services/swarm-revocation.service.ts` (stage-aware scan, single-worker termination primitive, pending-revocation processing);
  - `src/services/swarm-credential.service.ts` (fail-closed check, access-lost termination);
  - `src/services/swarm-run.service.ts` (worker context identity, launch/confirm re-check);
  - `src/services/project.service.ts` and `src/services/project-group.service.ts` (stop snapshot);
  - `src/services/swarm-dispatch.service.ts` (sweeper hook, stop-queue send and resend on reconnect).
- **Schema**: two new models, `SwarmExecutorRevocation` and `SwarmStopRequest`, neither cascaded by Project. Migration required.
- **API / MCP**: additive fields on the worker context (REST + MCP). No new tools, no permission changes.
- **Daemon**: the prompt references the identity receipt and the capability statement (`cli/swarm-prompt.mjs`). The existing control `interrupt` command is reused for queued stops, with an optional `stopRequestUuid`; the daemon ACKs it through a new agent-key REST endpoint. The daemon reports `executionCapability`.
- **UI**: `src/components/swarm/plan-summary.tsx` and the run modal Details. Proposal `unify-swarm-ux` restyles the same files; this change only adds the label content and leaves styling to that proposal.
- **Docs**: skill docs (`public/skill/`, `public/chorus-plugin/skills/chorus/`) describing worker identity and revocation semantics.
- **Out of scope**: a controlled test runner or shell allowlist; dispatch reliability and worktree cleanup (`harden-swarm-dispatch-resilience`); visual and wording unification (`unify-swarm-ux`).
