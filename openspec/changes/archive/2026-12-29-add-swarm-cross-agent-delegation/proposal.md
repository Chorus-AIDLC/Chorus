## Why

Phase 1 (`add-swarm-run-single-agent`, #667) lets one agent — the run's *main agent* — split a goal into workers that all run on **its own** daemon. The research document "Chorus 外置蜂群（Swarm）调研与设计结论" (§4.5, §6) plans a phase 2 in which a run started by agent A sends workers to **other agents' daemons**, so one owner's agents can share a parallel job, with Agent Team as the candidate pool. Five elaboration rounds on Idea `d04f0513` (2026-12-27) fixed the scope:
- **Same owner, same host only.** Being the same owner counts as authorization.
- **Executor chosen per worker.**
- **Worker credential widened.** It reads with the executor's full read permissions.
- **Team-aware executor recommendation**, including a new Team `worker` role.

Phase 1 also has three gaps that block delegation, and this change fixes them:
1. Usage rollup matches sessions by `mainAgentUuid`, so turns run by another agent go uncounted.
2. The four worker tools (context / heartbeat / progress / deliver) do not check project access.
3. A worker cannot read anything outside the run's root Idea subtree. This run's own research workers could not read the research document.

## What Changes

- **Per-worker executor.** `SwarmWorker.executorAgentUuid` names the agent whose daemon runs the worker; it defaults to the main agent. One run can mix several executors.
  - Only agents of the main agent's owner can be executors. A run that names any other agent is rejected with `executor_not_same_owner`.
  - The plan card and `chorus_swarm_propose_plan` / `chorus_swarm_launch` carry `executorAgentUuid` and an optional `kind` (`research | development | review`) per worker.
  - Changing a worker's executor counts as an escalation and clears an earlier confirmation.
- **Candidate pool.** A run records the agents its workers may be dispatched to: the main agent plus the agents the human selected. The pool comes from the swarm request form, or from the user's own plan card. An executor outside the pool is rejected with `executor_not_in_pool`.
- **Per-executor dispatch.**
  - Each worker's execution place is the executor's swarm-capable connection, and each worker records its own host and cwd.
  - When a **delegated** executor (not the main agent) has no capable daemon, the worker fails **immediately** with `no_capable_daemon`; it does not wait `dispatchWaitSec`. Workers on the main agent keep phase-1 wait semantics. Other workers are unaffected, and retries stay on the same executor.
  - In a writable run the executor must be on the run's host and share A's git common dir. The daemon reports `gitCommonDir`, and a mismatch fails the worker with the non-retryable `executor_repo_mismatch`. Read-only runs have no host or cwd constraint.
- **Executor-bound credential and wider reads.**
  - The `chw_` token, the worker session and the worktree report are bound to the executor.
  - The token carries all of the executor's `:read` permissions and its project access. The root-Idea-subtree restriction is lifted for every run, phase-1 single-agent runs included.
  - Writes, approvals, verification and re-spawning stay forbidden.
  - There is no intersection with the initiator's permissions.
- **Revocation.** The executor's live worker tokens are revoked and its attempts interrupted when:
  - the main agent's owner or the executor's owner loses project access;
  - the executor or its owner is deleted or deactivated;
  - the executor's API key is revoked.

  The worker then fails with `executor_revoked`. Token validation and the four worker tools also check project access, so revocation holds even if an event hook is missed. Accepted deliveries are kept. A committed but unmerged writable branch is retained and marked `revoked_executor`, and is merged only after confirmation. Removal from a Team is not a revocation.
- **Audit and usage.**
  - `SwarmWorker` / `SwarmAttempt` get an `executorAgentUuid` column.
  - Events from a delegated worker are attributed to the executor and labelled `B · worker n (delegated by A)`.
  - New events: `swarm_delegation_dispatched` and `executor_revoked`.
  - Usage rolls up per attempt session, so every executor's usage counts toward the one run budget, and the DTO adds a `byExecutor` breakdown. Budgets stay advisory and run-level.
- **Team-aware executor recommendation.**
  - A new `recommendSwarmExecutors` service fills unassigned workers at propose time. It draws from the candidate pool ∩ the role pool for the worker's kind. Kind maps to role as research → product, development → development and review → review, and `worker` role members can take any kind.
  - It then keeps eligible, online, swarm-capable agents and picks the lowest load. Ties fall back to the main agent. It reads the owner's project Team directly, whether or not the Idea is Team-managed.
  - Load = `DaemonExecution` activeCount + the agent's live swarm attempts as executor + workers already assigned in the same plan.
  - When the Team is paused, the server does not recommend. With no Team, there is no recommendation and the main agent is the default.
  - Delegated attempts also count toward the executor's `activeCount` in Team liveness.
- **Team `worker` role.** A fifth Team role, `worker`, needs only the five `:read` bits. Its members are swarm executors only: they are not used for orchestration, review routing, product delegation or handoff.
- **MCP.** A new read-only tool, `chorus_swarm_list_executors`, returns candidates with Team roles, online / capability / load, and the recommendation. The worker schema in the propose / launch tools gains `executorAgentUuid` and `kind`.
- **UI.**
  - **Swarm request form.** Adds a grouped agent multi-select:
    - Groups: idea assignee (fixed), Team roles, then other same-owner agents.
    - Online members of the Team `worker` role are preselected.
    - Unavailable agents are greyed out with a reason.
    - The multi-select is shown only to the main agent's owner.
  - **Plan card and run modal.** Show a per-worker executor column with a role tag and the executor's source (plan / recommended / default).
  - **Idea panel.** Gains a compact Team section above Swarm runs.
  - Team settings accept the `worker` role.
- **Skill docs and terminology.**
  - Use three distinct terms: Chorus Team (role configuration), sub-agent (in-host), swarm worker (daemon). The develop skill no longer calls Claude Code Agent Teams "swarm mode".
  - Document when to use Team delegation and when to use a swarm.
  - Explain how the orchestrate / develop / yolo skills choose executors, and that swarm review workers produce evidence, not VERDICTs.

## Capabilities

### New Capabilities

- `swarm-delegation`:
  - per-worker executor and candidate pool;
  - per-executor dispatch, immediate `no_capable_daemon` for delegated executors, writable repo-identity check;
  - executor-bound credential with widened reads and project-access checks;
  - revocation sources;
  - audit attribution and per-executor usage;
  - runs continue after an assignee change.
- `swarm-team-integration`: Team `worker` role, `recommendSwarmExecutors` and load accounting, `chorus_swarm_list_executors`, review-evidence rule.
- `swarm-delegation-ui`: grouped agent multi-select in the swarm request form, per-worker executor column, Idea panel Team section, i18n and themes.

### Modified Capabilities

Expressed as ADDED requirements in the capabilities above; on archive they supersede:
- `swarm-worker-credential` — "Worker scope is fixed and narrow": the root-subtree read limit is lifted.
- `swarm-run` — "Main agent, execution instance and wake anchor are resolved from the target": the execution place is now per worker.
- `agent-team-templates` — "Fixed roles": adds `worker`.

## Impact

- **Prisma**:
  - `SwarmWorker.executorAgentUuid`, `kind`, `executorSource`, `executionHost`, `executionCwd`;
  - `SwarmAttempt.executorAgentUuid`;
  - `SwarmRun.candidateAgentUuids`;
  - the `worker` value for `AgentTeamMember.role`;
  - one migration that backfills existing rows to `mainAgentUuid`.
- **Server**:
  - `swarm-run.service.ts`: plan schema, validation, escalation, usage rollup, `byExecutor`;
  - `swarm-dispatch.service.ts`: per-worker place, immediate failure, worktree-report authorization;
  - `swarm-credential.service.ts`: executor binding, `project_access_lost` / `executor_revoked`, `revokeForExecutor`;
  - `swarm-scope.service.ts`: project-wide reads;
  - `swarm-owner.service.ts`;
  - new `swarm-executor.service.ts`;
  - `mention.service.ts`: liveness counting of swarm attempts;
  - `agent-team-roles.ts`;
  - revocation hooks in the project-membership, agent and API-key services.
- **MCP**: `src/mcp/tools/swarm.ts` gains the new tool and schema fields; update `permission-map.ts`.
- **CLI daemon**: report `gitCommonDir` in connection capabilities; carry the executor identity in the swarm turn payload.
- **Frontend**:
  - `swarm-plan-dialog.tsx` request form;
  - plan card / run modal Workers table;
  - `idea-detail-panel.tsx` Team section;
  - Team settings role list;
  - en + zh i18n, light + dark themes, `docs/design.pen`.
- **Docs**: `docs/MCP_TOOLS.md`; the chorus / develop / orchestrate / yolo skills in `public/chorus-plugin/skills/` and `public/skill/`, plus the other host copies (Kiro and others).
- **Unchanged**:
  - Human gates stay the same.
  - The main agent is still the target's assignee.
  - Agent-proposed plans still need confirmation, also under YOLO.
  - A run without executors or a pool behaves exactly as in phase 1, except for the wider worker reads.
