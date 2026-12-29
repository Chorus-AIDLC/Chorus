# Design: Swarm phase 2 — same-owner cross-agent delegation

Source Idea `d04f0513`, elaboration rounds 1–5 (2026-12-27). Builds on phase 1 (`add-swarm-run-single-agent`).

## 1. Terms

| Term | Meaning |
|---|---|
| **Main agent (A)** | The target entity's assignee agent (unchanged from phase 1). It plans, launches, aggregates and finalizes. It receives the completion wake. |
| **Executor (B)** | The agent whose daemon runs one worker. Defaults to A. |
| **Candidate pool** | The agents a run's workers may be assigned to. It is always A plus the agents selected in the request form or plan card. |
| **Chorus Team** | The owner's per-project role configuration (product / development / review / lead / **worker**). |
| **sub-agent** | An in-host child agent (Claude Code Agent Teams, Codex subagents). It is not a Chorus concept. |
| **swarm worker** | One daemon-executed shard of a SwarmRun. |

Rules:
- A and every executor share one owner (`Agent.ownerUuid`).
- "Same owner" is the authorization. There is no grant table and no opt-in switch.

## 2. Data model (one migration)

```prisma
model SwarmRun {
  // + agents the workers may be assigned to; always contains mainAgentUuid
  candidateAgentUuids String[] @default([])
}
model SwarmWorker {
  // + defaults to run.mainAgentUuid
  executorAgentUuid String
  kind              String?  // research | development | review
  executorSource    String   @default("default") // plan | recommended | default
  executionHost     String?  // fixed at first dispatch (moved from run level)
  executionCwd      String?
  revokedBranch     Boolean  @default(false)     // committed branch retained after executor_revoked
  @@index([runUuid, executorAgentUuid])
  @@index([executorAgentUuid, status])
}
model SwarmAttempt {
  // + copied at attempt creation; audit + usage + liveness
  executorAgentUuid String
  @@index([executorAgentUuid, status])
}
```

- **Backfill:** set `executorAgentUuid = run.mainAgentUuid` and copy the run's host/cwd onto its workers.
- `SwarmRun.executionHost/Cwd` keep A's place. The UI and phase-1 readers still use them.
- `AgentTeamMember.role` is a string. Adding the `worker` value is a code-only change in `src/lib/agent-team-roles.ts`, with minimum permissions = the five `:read` bits.

## 3. Plan schema, validation and escalation

`swarmWorkerPlanSchema` (swarm-run.types.ts) accepts `executorAgentUuid?: uuid` and `kind?: enum`. `swarmPlanSchema` accepts `candidateAgentUuids?: uuid[]`. The comment that "execution placement is server-only" is updated.

**Validation** (`assertExecutorsValid`) runs in propose, update, start, confirm and launch. Every pool member must share A's owner, else `executor_not_same_owner`. For each worker it checks the executor, in this order:
1. It shares A's owner, else `executor_not_same_owner`.
2. It is in `run.candidateAgentUuids`, else `executor_not_in_pool`.
3. The agent exists, its owner is eligible, and the owner has project access (`canActorAccessProject`), else `executor_ineligible`.
4. For writable runs it has a non-readonly-only swarm connection on the run host, else `writable_requires_yolo` / `executor_host_mismatch`.

There are no silent swaps.

**Pool source:**
- A request run (`requestRun`, UI) stores the human-selected pool plus A.
- A user-authored plan card stores its own selection.
- An agent `propose` without a pool on a requested run uses the request's pool. Otherwise the pool is `[A]` plus the owner's Team `worker` members. In that case they were never human-selected, so the plan stays pending until confirmation, which shows them.

**Escalation:** `isPlanEscalation` returns true when any worker's executor changes or the pool grows. This clears confirmation, as raising the budget does.

`planPayload` and the worker DTOs expose `executorAgentUuid`, `executorName`, `kind`, `executorSource` and `recommendReason`.

## 4. Executor recommendation (`swarm-executor.service.ts`)

```
recommendSwarmExecutors({ companyUuid, ownerUuid, projectUuid, mode, pool, workers })
  team = getProjectAgentTeam(owner, project)   // owner's binding; ignores Idea managed state
  if !team or team.paused: every unassigned worker -> A (source default)
  load[a] = activeCount(a)  // DaemonExecution running|queued
          + count(SwarmAttempt where executorAgentUuid=a and status in live)
  for worker in workers by index where executorAgentUuid is null:
    kind = worker.kind ?? (mode=writable ? development : research)
    rolePool = members(role(kind)) ∪ members(worker)
    cands = pool ∩ rolePool ∩ eligible ∩ online ∩ swarmCapable(mode)
    if empty: cands = pool ∩ online ∩ swarmCapable(mode)  // fallback, not orchestrator
    pick unique min load; tie or empty -> A
    load[pick] += 1      // in-plan virtual accounting
    set source = recommended | default, reason
```

- **Kind → role:** research → product, development → development, review → review. `lead` is never used.
- `swarmCapable(mode)`: an online connection declares `swarmWorker`. A writable run also requires a non-`swarmReadonlyOnly` connection on `run.executionHost` (or A's host).
- **When it runs:** only at propose / start time. It runs only for workers that have no executor. Later Team changes never rewrite a confirmed plan.
- **Ownership check:** it does not call `recommendIdeaTeamRole`, which is owner-only, returns `manual` on unmanaged Ideas, and has orchestrator fallbacks. The service checks itself that the caller is A, A's owner, or a server path.

**Team liveness:** `enrichAgentLiveness` (`mention.service.ts`) adds a second count — the agent's live `SwarmAttempt` rows as executor — to `activeCount`. This counter sits outside the snapshot path, because `cli/waker.mjs` deliberately excludes swarm turns from the DaemonExecution snapshot. The existing rule that offline means 0 still applies.

## 5. Dispatch (`swarm-dispatch.service.ts`)

- **Execution place:**
  - `findExecutionPlace(run)` becomes `findWorkerPlace(run, worker)`. It is cached per executor within one `dispatchPending` pass.
  - It looks up `agentUuid: worker.executorAgentUuid`, and the worker's host/cwd once they are fixed.
  - When fixing, it writes the place to the worker. For the main agent it also writes the run fields, for compatibility.
- **No capable daemon:**
  - If the executor ≠ A and no capable connection exists, the worker fails in the same pass with the non-retryable `no_capable_daemon`, plus an event.
  - If the executor = A, the worker keeps the phase-1 `dispatchWaitSec` wait.
  - `NON_RETRYABLE_EXIT_REASONS` adds `no_capable_daemon`, `executor_repo_mismatch` and `executor_revoked`.
- **Writable runs:**
  - The executor connection must be on the run's host and report the same `gitCommonDir` as A's connection.
  - `DaemonConnection.capabilities.gitCommonDir` is the realpath of `git rev-parse --git-common-dir` for the daemon cwd. It is reported by `cli/daemon.mjs` at connect time.
  - If either side does not report it, writable delegation fails with `executor_repo_mismatch`, so a mismatch is never silent.
- **`startAttemptInTx`:**
  - `issue(... agentUuid: worker.executorAgentUuid)`.
  - `resolveOrCreateSession({ agentUuid: executor })`.
  - `runtimeCwd = worker.executionCwd`.
  - A `swarm_delegation_dispatched` event when executor ≠ A.
  - It sets `attempt.executorAgentUuid`.
- **`reportWorktreeState`:** allows `auth.actorUuid === worker.executorAgentUuid`, which replaces the `mainAgentUuid` check.
- **Retries:** they reuse `worker.executorAgentUuid`. Nothing switches executor.
- **Daemon side:** the worktree manager is already keyed by the daemon's own agent, so it needs no change. The swarm turn payload already carries the token and adds `executorAgentUuid` for logging.

## 6. Credential scope, project access and revocation

**Scope (`swarm-scope.service.ts`):**
- `assertInSwarmScope` drops the root-subtree comparison.
- Worker reads go through the normal project-access wrapper with the executor's identity, so anything the executor can read in any project it can access is readable.
- `assertInSwarmScope` is kept as a no-op hook for a future scoped mode.
- The read-tool allow-list is unchanged: the five `:read`-gated read tools plus the four worker tools. Every write, approve, verify and spawn tool stays forbidden.
- This applies to phase-1 runs too (s2).

**Validation (`validateWorkerToken`):** adds two stale reasons, checked on every request. Both apply to the main agent's owner and to the executor's owner.
- `project_access_lost`: the owner no longer has ≥ viewer access to `run.projectUuid`.
- `executor_revoked`: a revocation marker (below) exists for this attempt.

The four worker tools inherit this check, because they authenticate through it. So deliver can no longer write back after project access is lost.

**Revocation hook** — `revokeForExecutor(tx, { companyUuid, agentUuid?, ownerUuid?, projectUuid?, source })`:
1. Revokes and scrubs the live credentials of matching attempts.
2. Transitions those workers to `failed` with reason `executor_revoked`, and sets `revokedBranch=true` when the worker has a committed, unmerged branch.
3. Writes an `executor_revoked` event with `{ source }`.
4. After commit, calls `interruptAttempts`.

Call sites, each in the same transaction as the triggering change:

| Source | Call site |
|---|---|
| `project_access` | ProjectMember / ProjectGroupMember removal or demotion below viewer. Matches by `ownerUuid` + project, covering both A's and B's owner. |
| `agent_deleted` | Agent deletion |
| `owner_ineligible` | Owner deletion or deactivation |
| `api_key_revoked` | Revocation of any of the executor's API keys |

Removal from a Team is not a source.

**Merge:**
- Every writable worker revoked after it started is conservatively marked `revokedBranch=true`, even with no delivery. Its branch and worktree are retained (`worktreeState=retained`) pending verification.
- The executor's daemon reports the branch's final HEAD once the writer exited (`revoked_branch_head`). That, or a daemon-verified delivery, is the branch's only verifiable SHA.
- The owner (main agent's owner, project editor) chooses "Allow merge" in the UI. That records `revoked_merge_authorized` for that SHA; it merges nothing.
- `finalizeRun`, inside the run lock, accepts the worker as merged only with `confirmRevokedMerge: true`, the owner's authorisation of the current verifiable SHA, and merged SHA == that SHA. Otherwise it returns 409 and the branch stays retained.

**Assignee change:**
- A running run whose target assignee changes continues. Completion still wakes the run's recorded `mainAgentUuid` (t14).
- A requested run keeps the existing cancel rule.

## 7. Audit and usage

- **Labels and actors:**
  - `swarmWorkerLabel` becomes `"<executor> · worker n"`, plus `" (delegated by <A>)"` when the executor ≠ A.
  - The event actor is the executor (`actorUuid` from the credential).
  - Activity `value` adds `{ initiatorAgentUuid, executorAgentUuid }`.
- **Usage** (`computeUsageForRuns`):
  - Links sessions by `attempt.daemonSessionUuid`.
  - The fallback key becomes `attempt.executorAgentUuid` + the session id `swarm:<worker>:<n>`, replacing `run.mainAgentUuid`.
  - Adds `byExecutor: Record<agentUuid, SwarmUsageBreakdown>`.
  - The budget check uses the run total, which now includes every executor. It stays advisory.

**Exit diagnostics:** failure, timeout, lost and revoked events gain `diagnostic: { exitCode, signal, reason, summary }`. The daemon sends `wakeError` (stderr tail) with its exit report. The server's `redactDiagnostic` strips `chw_` / `cho_` tokens, `KEY=value` env pairs and absolute paths outside the worktree, then truncates to 500 chars. The diagnostic is part of the redacted run view (q9).

## 8. MCP

- **`chorus_swarm_list_executors({ targetType, targetUuid, mode? })`:**
  - Main agent only; read-only, gated like `chorus_swarm_propose_plan`.
  - Returns the owner's same-owner agents, each with `{ teamRoles[], eligible, online, swarmCapable, writableCapable, load, inDefaultPool }`.
  - Also returns the per-kind recommendation and `teamState: none | active | paused`.
- **Propose / launch / update:** the worker items accept `executorAgentUuid` and `kind`. The plan accepts `candidateAgentUuids`. Responses include the executor fields.
- **Docs:** `docs/MCP_TOOLS.md` and both skill trees are updated.

## 9. UI

- **Swarm request form** (`swarm-plan-dialog.tsx`):
  - A new "Agents" multi-select, shown only when the viewer is the owner of the main agent. It is fed by a REST twin of list_executors.
  - **Groups:** idea assignee (fixed, checked, disabled), Team · worker, Team · development, Team · review, Team · product, other same-owner agents.
  - **Rows:** avatar, name, online dot, swarm-capable badge, load.
  - **Unavailable agents:** offline or non-capable agents are disabled with a tooltip giving the reason. In writable mode, repo-mismatched agents are hidden.
  - **Defaults:** online, capable `worker` members are checked. Nothing else is checked by default; recommended agents are only highlighted.
- **Plan card and run modal Workers table:**
  - An executor column: avatar, name, role tag, source chip (Assigned / Recommended / Default), readonly / budget enforcement level.
  - Changing an executor on a confirmed card shows a re-confirm notice.
- **Idea detail panel:**
  - A compact "Team" section above `SwarmRunsSection`: orchestrator, product delegate, active / paused (with reason), online count per role.
  - It is hidden when the viewer's owner has no Team on the project.
  - It reads `getIdeaTeamContext` through a REST route. It is visible to the owner only, matching the existing private-routing rule.
- **Team settings:** the role list includes `worker`, with a description.
- **Conventions:** i18n en + zh, semantic tokens, and dark-mode variants for the role and source chips. `docs/design.pen` is updated.

## 10. Skills

- Fix the develop skill line that calls Claude Code Agent Teams "swarm mode" so it says "sub-agents". Add a three-term table (§1) to the chorus skill.
- **Decision rule:** if one party must own the work end to end, use Team delegation (assign / delegate). If several parties should work in parallel and the main agent merges, use a swarm. The two nest: a Team-assigned developer may swarm its own Task.
- **Choosing executors:** call `chorus_swarm_list_executors`. Use a unique recommendation when there is one, otherwise leave the executor empty (= self). Prefer development / worker members for writable workers (skill rule only). Never reassign inside a run; finalize first, then start a new run.
- **Reviews:** swarm review workers produce evidence, never a VERDICT, and do not count toward the 3-round cap. In the `review_orchestrator_subagent_fallback` case only, the orchestrator may use them as its reviewer sub-agent and post the VERDICT itself.
- **YOLO:** it does not auto-confirm agent-proposed plans.
- Update every host copy: `public/skill/`, `public/chorus-plugin/skills/`, the Kiro steering and any other ports that carry the swarm section.

## 11. Risks

- **Wider reads for every run.** A worker can now read anything its executor can. This was chosen by the owner (s2). Credential isolation from the long-lived key still holds.
- **`gitCommonDir`.** It depends on the daemon reporting it. Older daemons cannot be writable executors for other agents; they fail fast with a clear reason.
- **Revocation hooks** span several services. The per-request `project_access_lost` check backs them up, so a missed hook still blocks reads and deliveries. It only delays the interrupt until the attempt next calls Chorus or times out.

## 12. Test plan

- **Unit tests:**
  - executor validation errors;
  - escalation on executor change;
  - recommendation: kind mapping, worker role, ties, paused, no Team, in-plan load;
  - per-worker place and immediate failure;
  - credential binding and the new stale reasons;
  - `revokeForExecutor` from each source;
  - usage `byExecutor` and the fallback;
  - the `revokedBranch` merge guard;
  - liveness count.
- **Regression:** the phase-1 swarm suites pass unchanged, except where the subtree-scope tests are rewritten for project-wide reads.
- **E2E:**
  - isolated dev server, one daemon serving two agents of one owner;
  - a readonly run with workers on A and B;
  - a writable run with B in a linked worktree;
  - revoke project access mid-run.
