## Why

Chorus agents today can only parallelise inside one CLI session (Claude background agents, Codex subagents, agy swarm). In headless daemon mode those in-session subagents are unreliable: a killed Claude background task is reported as failed, Codex never synthesises approvals, and agy only reports the final turn's result plus exit code. None of them proves that a background sub-task actually delivered. The research document "Chorus 外置蜂群（Swarm）调研与设计结论" (v5, §1–§6.6) therefore concludes that Chorus should act as an **external swarm scheduler**: the server persists a `SwarmRun` with its `Worker`s, the daemon runs each worker as its own first-class session, and Chorus collects the results and wakes the initiating agent exactly once.

This change delivers **phase 1**: one agent (the "main agent") swarms on one host, in either read-only or writable mode. Cross-agent delegation (phase 2) and cross-host credentials, Task-level workers and gate changes (phase 3) are out of scope.

## What Changes

- **SwarmRun / Worker / Attempt persistence and state machine.** A run attaches to a Task, Proposal or Idea, declares `mode: readonly | writable`, and has hard limits for worker count, per-worker timeout, max attempts and spawn depth (always 0 in v1). Each worker is a shard with an input and an expected output. Each attempt is one execution of a worker, and only the current attempt's delivery is accepted.
- **Plan card + authorisation.** A plan card (goal, shards, mode, limits, budget, timeout, plus base SHA and write scopes when writable) is created either by a user clicking "用蜂群 / Use swarm" on a Task, Idea or Proposal, or by the main agent through MCP (e.g. after a user asks in a comment). A card the user fills in and starts is authorised immediately. An agent-proposed card waits in `pending_confirmation`, and no worker is dispatched until a human confirms. Raising the budget or switching to writable invalidates an earlier confirmation. When a run starts, the server re-checks the operator's permission, the entity's state and the plan version, and starting is idempotent.
- **Worker credentials.** The server issues a short-lived, revocable opaque token per attempt and stores only its SHA-256 hash. The token is bound to run, worker, attempt, executing agent and allowed operations. A worker can read its declared inputs and report its own result. It cannot approve, verify, resolve elaboration or spawn further workers, whatever the run mode. Revocation updates a DB row and is checked on every request. Audit identity is derived from the credential ("host agent · worker n").
- **Swarm session anchor + daemon execution.** A new `swarm:<workerUuid>:<attempt>` session anchor is parsed explicitly on both server and CLI. Swarm work is dispatched only to daemons that declare the `swarmWorker` capability, which in v1 means the Claude Code and Codex backends. The worker child process receives the worker credential instead of the agent's long-lived API key.
- **Read-only enforcement ladder.** For each attempt the daemon uses the strongest mechanism the harness offers: (1) the harness read-only sandbox (Codex sandbox `read-only`; Claude `--restricted` plus a write-tool deny list, because plan mode blocks MCP calls headlessly — verified on Claude Code 2.1.323), (2) a write-tool deny list, (3) plain execution limited only by the credential. No user-facing warning is shown, but the level actually applied is recorded on the attempt.
- **Budget enforcement ladder.** Worker count, timeout and attempt count are always hard limits. For token or cost budgets the daemon (a) passes a harness-native cap when one exists (e.g. Claude `--max-budget-usd`), otherwise (b) probes usage while the attempt runs and terminates it when over budget, otherwise (c) treats the budget as a warning and stops further dispatch. Cost is shown as "known usage + N turns not yet reported".
- **Writable runs.** The daemon creates one git worktree per worker from the main agent's base SHA on its own branch and records the worker, base SHA, branch and path. A redispatch or restart reuses the same directory. The worker delivers a commit SHA. The main agent merges the worker branches and reports conflicts; nothing is merged automatically into the main branch. Only merged, clean and unused worktrees are cleaned up; failed, unmerged or dirty ones are kept and reported.
- **Completion.** The parent session exits right after dispatching. Once every worker is succeeded, failed or cancelled, the server emits one deduplicated completion event that wakes the main agent and sends the initiator a summary. A late delivery from a superseded or cancelled attempt cannot change the run's outcome.
- **Event log + observability.** Each state change and its run event are written in the same transaction, with a per-run sequence number and a dedupe key. SSE only signals "refresh"; clients replay by sequence after reconnecting. The UI shows three distinct signals: daemon reachability, attempt liveness (execution ack / heartbeat / deadline) and server-accepted delivery.
- **UI.** A swarm summary section in every Idea drawer on the Idea Tracker lists runs attached to the Idea, its Proposals and its Tasks. Clicking it opens a modal styled like the Agent Session modal, containing the run overview (cancellable per run and per worker), worker detail grouped by attempt (reusing the transcript view) and the message board. The "Use swarm" button and plan-card form appear on Task, Idea and Proposal detail views. A pending agent-proposed plan card appears in the pending-actions view. Project members see a redacted delivery summary, while raw transcripts stay owner/self-only.
- **MCP tools + skill docs.** New tools for the main agent (propose / update a plan, read run status, events and deliveries, cancel, finalise with merged-branch report — starting is a human action) and for workers (read own input, heartbeat, deliver). Both skill doc trees and `docs/MCP_TOOLS.md` are updated.

## Capabilities

### New Capabilities

- `swarm-run`: SwarmRun / Worker / Attempt model, state machine, plan card and authorisation, hard limits, attempt acceptance rules, one-shot completion event, run event log with sequence replay.
- `swarm-worker-credential`: per-attempt opaque hashed token, scope, expiry, revocation, audit attribution.
- `swarm-daemon-execution`: swarm anchor, `swarmWorker` capability, credential isolation for the child process, read-only ladder, budget ladder, writable worktree lifecycle.
- `swarm-run-ui`: Idea drawer summary, run modal (overview / worker attempts / message board), "Use swarm" plan card on Task / Idea / Proposal, pending-confirmation surfacing, redaction boundary.

### Modified Capabilities

- `daemon-session-anchor`: adds a requirement for the `swarm:` anchor kind on the server and CLI parsers (existing requirements unchanged).

## Impact

- **Prisma**: new models `SwarmRun`, `SwarmWorker`, `SwarmAttempt`, `SwarmDelivery`, `SwarmRunEvent`, `SwarmWorkerCredential`, plus `DaemonConnection.capabilities`, plus a migration. All UUID-first and company-scoped.
- **Server**: new `swarm-run.service.ts` and `swarm-credential.service.ts`. `getAuthContext` gains a worker-token branch, giving a new `AuthContext.type = "swarm_worker"`. Wake dispatch gains swarm wakes. `src/lib/session-anchor.ts` changes. New REST routes under `/api/swarm-runs/*` and new MCP tool module `src/mcp/tools/swarm.ts` with `permission-map.ts` entries.
- **CLI daemon**: `cli/session-anchor.mjs`, the wake → spawn path, the Claude and Codex spawners (credential env, sandbox / permission-mode / budget flags), a new worktree manager, and a usage probe.
- **Frontend**: Idea Tracker drawer section, run modal, plan-card dialog, pending-actions item, i18n keys (en + zh), light and dark themes, plus a `docs/design.pen` update.
- **Docs**: `docs/MCP_TOOLS.md`, `public/skill/`, `public/chorus-plugin/skills/chorus/`.
- **No change** to human gates. The Task assignee (the main agent) merges and submits as before, a human still verifies the Task, and a run on a Proposal does not approve its Tasks.
