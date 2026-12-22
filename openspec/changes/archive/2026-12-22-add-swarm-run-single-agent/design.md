# Design: Swarm phase 1 — single-agent, single-host SwarmRun

Source: research document 74cc88a4 (v5) §4–§6.6 and elaboration round 1 (2026-12-21). The decisions from that round:
- one Proposal;
- an opaque, DB-hashed token;
- read-only and budget enforcement as ladders that never prompt the user;
- Claude and Codex as the only v1 backends;
- "Use swarm" on Task, Idea and Proposal;
- a summary in the Idea drawer plus a shell-level modal.

## 1. Architecture

```
 user / main agent ──plan card──▶ swarm-run.service ──tx──▶ SwarmRun/Worker/Attempt + SwarmRunEvent(seq)
                                        │ start/confirm (re-check, idempotent)
                                        ▼
                             swarm-dispatch (per pending worker)
                              ├─ issue chw_ token (swarm-credential.service)
                              └─ createTurn(sessionId="swarm:<w>:<n>", trigger=swarm_worker,
                                            target connection with capability swarmWorker)
                                        │ existing notification → pending-turns → daemon path
                                        ▼
 daemon: EventRouter → WakeQueue key session:swarm:<w>:<n> → Waker.wakeBatch
          ├─ swarm-worktree.mjs   (writable: ensure worktree/branch, report)
          ├─ swarm-env.mjs        (worker env + per-attempt MCP config, readonly/budget ladders)
          └─ spawner (claude / codex) ── worker child ──MCP(chw_)──▶ swarm worker tools
                                                                   (heartbeat / note / deliver)
 server: all workers terminal → run=aggregating → ONE completion notification
         (dedupe swarm-complete:<run>) → wake main agent in its anchored session
         main agent: read deliveries, merge branches, chorus_swarm_finalize
```

Swarm is an orchestration layer. It does **not** change Task ownership: the Task assignee stays the main agent, and workers are executions, not assignees.

## 2. Data model (Prisma, `relationMode = "prisma"`, all company-scoped)

```prisma
model SwarmRun {
  id               Int      @id @default(autoincrement())
  uuid             String   @unique @default(uuid())
  companyUuid      String
  projectUuid      String
  targetType       String   // task | proposal | idea
  targetUuid       String
  rootIdeaUuid     String   // resolved at create; drives drawer grouping + session directIdeaUuid
  mainAgentUuid    String   // resolved from target (§3.0); never client input
  mainSessionId    String   // resolved wake anchor: task:<uuid> | <ideaUuid>
  createdByType    String   // user | agent
  createdByUuid    String
  mode             String   // readonly | writable
  status           String   // pending_confirmation | running | aggregating | completed | partially_failed | failed | cancelled
  goal             String
  planVersion      Int      @default(1)
  confirmedVersion Int?
  confirmedByUuid  String?
  startIdempotencyKey String? @unique
  maxWorkers       Int
  workerTimeoutSec Int
  maxAttemptsPerWorker Int  @default(2)
  dispatchWaitSec  Int      @default(1800)
  budgetTokens     Int?     // run-level, advisory (no pre-dispatch reservation)
  workerBudgetTokens Int?
  workerBudgetUsd  Decimal?
  baseSha          String?
  executionHost    String   // host+cwd of the main agent's connection at start
  executionCwd     String
  summary          Json?    // [{text, deliveryUuid, attempt, sha?}]
  nextEventSeq     Int      @default(1)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  @@index([companyUuid, rootIdeaUuid])
  @@index([companyUuid, targetType, targetUuid])
}

model SwarmWorker {
  id Int @id @default(autoincrement())
  uuid String @unique @default(uuid())
  companyUuid String
  runUuid String
  index Int              // 1-based, stable label "worker n"
  goal String
  input Json             // shard input (text + entity/document refs)
  expectedOutput String
  writeScope String[]    // writable only (globs)
  status String          // pending | dispatched | running | retrying | succeeded | failed | cancelled
  currentAttempt Int @default(0)
  dispatchWaitStartedAt DateTime?  // set when the run enters running (not while pending_confirmation); reset on each retry; cleared at dispatch
  failureReason String?
  branch String?  worktreePath String?  worktreeState String? // active | merged | retained | removed
  acceptedDeliveryUuid String?
  @@unique([runUuid, index])
}

model SwarmAttempt {
  id Int @id @default(autoincrement())
  uuid String @unique @default(uuid())
  companyUuid String
  workerUuid String
  runUuid String
  attempt Int
  sessionId String       // swarm:<workerUuid>:<attempt>
  daemonSessionUuid String?
  connectionUuid String?
  status String          // dispatched | received | running | succeeded | failed | timed_out | lost | cancelled | superseded
  receivedAt DateTime?  ackAt DateTime?  lastHeartbeatAt DateTime?  deadlineAt DateTime?  // deadline = ackAt + timeout
  exitConfirmedAt DateTime?  endedAt DateTime?
  startHead String?      // writable: HEAD recorded under the worktree lock at start
  readonlyEnforcement String?   // harness_sandbox | tool_denylist | credential_only
  budgetEnforcement String?     // harness_native | probe | advisory
  credentialIsolation String?   // full | best_effort
  failureReason String?
  @@unique([workerUuid, attempt])
}

model SwarmDelivery {
  id Int @id @default(autoincrement())
  uuid String @unique @default(uuid())
  companyUuid String
  runUuid String  workerUuid String  attempt Int
  dedupeKey String @unique       // <attemptUuid>:<client dedupe>
  accepted Boolean               // false = late/superseded
  outcome String                 // succeeded | failed
  summary String                 // redacted, shown to project members
  detail Json?                   // structured output; same visibility as summary
  commitSha String?
  createdAt DateTime @default(now())
}

model SwarmRunEvent {
  id Int @id @default(autoincrement())
  uuid String @unique @default(uuid())
  companyUuid String
  runUuid String
  seq Int
  dedupeKey String @unique
  wakeDeliveredAt DateTime?   // completion outbox marker (type=completed only)
  type String       // plan_created | plan_updated | confirmed | dispatched | ack | heartbeat_stalled | progress | delivery_accepted | delivery_late | worker_failed | worker_cancelled | retry | no_capable_daemon | budget_warning | conflict | delivery_rejected_stale | late_exit | worktree_busy | completed | finalized | worktree_retained | cancelled
  workerUuid String?  attempt Int?
  actorType String  actorUuid String  actorLabel String   // "<agent> · worker n" from credential
  payload Json
  createdAt DateTime @default(now())
  @@unique([runUuid, seq])
}

model SwarmWorkerCredential {
  id Int @id @default(autoincrement())
  uuid String @unique @default(uuid())
  companyUuid String  projectUuid String
  runUuid String  workerUuid String  attempt Int
  agentUuid String
  tokenHash String @unique
  tokenPrefix String
  expiresAt DateTime
  revokedAt DateTime?
  @@index([runUuid])
}

// DaemonConnection gains:  capabilities String[] @default([])
```

Heartbeats update `SwarmAttempt.lastHeartbeatAt` directly. They are **not** logged as events, which would make the log huge. Only state changes and the `heartbeat_stalled` / timeout transitions become events.

## 3. Module contracts

### 3.0 Resolution of main agent, instance and wake anchor (`resolveSwarmOwner`)

`resolveSwarmOwner(companyUuid, targetType, targetUuid)` returns `{mainAgentUuid, mainSessionId, rootIdeaUuid, connection}`. Otherwise it throws `no_agent_owner` or `no_capable_daemon`. It is called by `proposePlan`, by `startPlan`, and again inside `confirmPlan`.

| Target | Main agent | `mainSessionId` | `rootIdeaUuid` |
|---|---|---|---|
| Task | `task.assigneeType ∈ {agent, agent_instance}` → its agentUuid | `task:<taskUuid>` (matches `formatSessionAnchor("task")`) | the task's proposal's input Idea, or its direct Idea |
| Idea | the Idea's assignee, which must be an agent | `<ideaUuid>` | the Idea |
| Proposal | the assignee of the proposal's first input Idea, which must be an agent | `<inputIdeaUuid>` (the Idea anchor; proposals have no anchor kind of their own) | that Idea |

- When the target is unassigned or has a human assignee, throw `no_agent_owner`. The UI calls `GET /api/swarm-runs/eligibility?targetType=&targetUuid=` to disable the button and show the reason.
- An agent-proposed plan requires `auth.actorUuid === mainAgentUuid`; otherwise throw `not_main_agent`.
- The connection follows the existing wake precedence (instance pin → Idea-session origin → project-fixed cwd), reusing the same resolver that `notification-turn` uses for `wakeTargetConnectionUuid` (`resolveSwarmCapableConnection`), filtered to `online && capabilities ∋ swarmWorker`. A run started with no capable connection fixes its host and cwd at the first dispatch that finds one. A plan may be proposed with no capable connection; the run then starts but its workers stay `pending` (`no_capable_daemon`). `executionHost` and `executionCwd` are fixed when the run starts.

### Round-1 review fixes (summary)

- **Queued attempts.** Status goes `dispatched → received` (daemon queued it) `→ running` (`ackAt`). `deadlineAt` is set at ack. There is no timeout while the attempt is `received` and its connection is reachable.
- **Sweeper.** `startSwarmSweeper()` is registered in `src/instrumentation.ts` with a 15 s interval and a Postgres advisory lock (the same pattern as `pending-digest.service.ts`), so one instance sweeps per tick.
- **Owner resolution.** See §3.0.
- **Completion outbox.** The `completed` event carries `wakeDeliveredAt`, and the sweeper re-drives completions where it is null.
- **Terminal states without a run.** `pending | dispatched | retrying → failed | cancelled` is allowed, with a reason.
- **Stale-token audit.** Written at the auth layer, metadata only.
- **Single writer per worktree.** The server waits for exit confirmation before retrying a writable worker, and the daemon holds a lock file.

### 3.1 `src/services/swarm-run.service.ts` (single writer of swarm state)

Every mutation runs in `prisma.$transaction`. Each one:
1. checks the allowed transition through `assertTransition(kind, from, to)`;
2. updates the row;
3. calls `appendEvent(tx, run, {type, dedupeKey, …})`, which takes `seq = run.nextEventSeq` and increments `nextEventSeq`;
4. emits `eventBus.emitChange({entityType:"swarm_run", entityUuid, projectUuid})` **after** the commit.

A duplicate `dedupeKey` (a P2002 unique violation) is treated as an idempotent success, and the existing result is returned.

Exports. All take `companyUuid` and an auth context; all return plain DTOs or throw `SwarmError(code)`:
- `proposePlan(auth, {targetType, targetUuid, plan})` creates a run in `pending_confirmation`. It is used by agents.
- `startPlan(auth, {targetType, targetUuid, plan, idempotencyKey})` is used by users: it creates the run and starts it in one call.
- `updatePlan(auth, runUuid, plan)` bumps `planVersion`. If the mode changes to writable or a limit or budget goes up, it clears the confirmation.
- `confirmPlan(auth, runUuid, {planVersion, idempotencyKey})`. User only.
- `cancelRun(auth, runUuid)` and `cancelWorker(auth, workerUuid)`. Both revoke tokens and dispatch interrupt controls.
- `getRun(auth, runUuid)`, `listRunsForIdea(auth, ideaUuid)` (which includes runs on the Idea's Proposals and Tasks) and `listEvents(auth, runUuid, afterSeq, limit)`.
- `listDeliveries(auth, runUuid)` and `finalizeRun(auth, runUuid, {status, summary[], mergedWorkerUuids[]})`. Only the main agent may finalise, and only in `aggregating`.
- Worker-side, for an auth context with `swarmWorker`: `getWorkerContext`, `heartbeat(attemptCtx)`, `progressNote(attemptCtx, text)`, and `deliver(attemptCtx, {outcome, summary, detail, commitSha, dedupeKey})`.
- Daemon-side: `ackAttempt(connectionAuth, attemptUuid, {readonlyEnforcement, budgetEnforcement, credentialIsolation, worktree?})` and `reportAttemptExit(connectionAuth, attemptUuid, {exitReason})`. These are called through daemon REST, authenticated with the agent's own key, and the connection must own the attempt.

The **start-time re-check** happens in `confirmPlan` and `startPlan`. Both validate, in the same transaction:
- the operator has write access to the target;
- the target is actionable (Task not `closed`/`done`; Proposal not `closed`; Idea exists);
- `planVersion === confirmedVersion`;
- for writable runs, `baseSha` matches `/^[0-9a-f]{7,40}$/`.

If the target is no longer actionable, the run becomes `cancelled` with reason `target_not_actionable`, and an event records the reason.

**Acceptance rule (`deliver`).** A delivery is accepted only when:
- `attempt === worker.currentAttempt`;
- the worker is not terminal;
- the credential is not revoked.

An accepted delivery writes `SwarmDelivery(accepted=true)` and moves the worker to `succeeded` or `failed`. A delivery with a still-valid token that no longer applies (the worker is already terminal) writes `SwarmDelivery(accepted=false)` plus a `delivery_late` event and changes no state. A delivery made with a revoked token is handled at the auth layer instead (§3.3).

After each worker reaches a terminal state, `maybeComplete(tx, run)` runs. If every worker is terminal and the run is `running`, it sets the run to `aggregating` (conditional update) and appends a `completed` event (dedupe `swarm-complete:<run>`, `wakeDeliveredAt = null`). After commit, `deliverCompletion(run)` calls `notificationService.createReturningTurn` with action `swarm_run_completed` and then sets `wakeDeliveredAt`. The sweeper calls `deliverCompletion` again for any completion that is still undelivered, which makes it an outbox:
- the recipient is the main agent and the sessionId is `run.mainSessionId`;
- `wakeNotificationUuid` is derived from the dedupe key, so a retried completion produces one turn;
- a second, non-waking notification goes to `createdBy` when that is a user.

### 3.2 `src/services/swarm-dispatch.service.ts`

`dispatchPending(runUuid)` is called after a start, after a retry decision, and from the sweeper.
1. For each `pending` or `retrying` worker, while the number of active attempts is below `maxWorkers`, check the gates and find a connection:
   - **Gates.** Skip the worker if dispatch is stopped for budget; in that case, workers that are `pending` or `retrying` become `failed` with reason `budget_exhausted`. For a writable worker that is `retrying`, also wait until the previous attempt has `exitConfirmedAt` set.
   - **Connection:** the agent is `mainAgentUuid`; the status is online; `capabilities` includes `swarmWorker`; `host` and `cwd` match the run's fixed execution host and cwd.
2. If there is no such connection, write a `no_capable_daemon` event, at most once per run until a connection appears.
3. Otherwise, in one transaction:
   - increment `currentAttempt`;
   - create the `SwarmAttempt` (`status=dispatched`, no deadline yet; the deadline is set at ack to `ackAt + workerTimeoutSec`);
   - revoke the previous attempt's credential;
   - issue a new credential;
   - create a `DaemonSessionTurn` through `createTurnAndResolveTarget` with:
     - `sessionId = swarm:<w>:<n>`, `trigger = swarm_worker`, `wakeTargetConnectionUuid`;
     - `operationPayload = { swarm: { runUuid, workerUuid, attempt, mode, baseSha, branch, writeScope, budget, token } }`.

The token lives **only** in `operationPayload`. The daemon pending-turns route already scopes that payload to the owning connection. Once the daemon has acked, the token is scrubbed from `operationPayload` (`ackAttempt` nulls it).

**Sweeper.** `sweepSwarm()` is started by `startSwarmSweeper()` in `src/instrumentation.ts`. It runs every 15 s, wrapped in `pg_try_advisory_lock(<swarm-sweeper key>)`, and is unref'd. There is no lazy sweep on reads: `getRun` never triggers one. Each tick does five things:
1. **Lost attempts.** An attempt is lost when it is `dispatched` and not `received` within `RECEIPT_GRACE` (60 s), or when it is `dispatched` or `received` and its connection has been unreachable for longer than `CONNECTION_GRACE` (connection `lastSeenAt` older than 120 s).
2. **Timed-out attempts.** An attempt is timed out when it is `running` and either `now > deadlineAt` or `lastHeartbeatAt` (falling back to `ackAt`) is older than `HEARTBEAT_GRACE` (90 s). A `received` attempt whose connection is reachable is **never** timed out.
3. **Retry or fail.** For each lost or timed-out attempt: send an interrupt control and revoke its token. Then either retry (`retrying` → `dispatchPending`, which for writable workers waits for exit confirmation) or, once `maxAttemptsPerWorker` is reached, fail the worker with `attempts_exhausted`.
4. **Dispatch-wait timeout.** A worker that is `pending` or `retrying` with `now - dispatchWaitStartedAt > dispatchWaitSec` (default 1800 s). The clock is set when the run moves to `running`, so time spent in `pending_confirmation` never counts. It is reset when the worker enters `retrying` and cleared when an attempt is dispatched. Such a worker has waited too long for a capable connection, or for exit confirmation of its previous attempt, becomes `failed` with reason `no_capable_daemon_timeout`.
5. **Completion re-drive.** For each `completed` event with `wakeDeliveredAt IS NULL` and older than 5 s, call `deliverCompletion(run)` again.

The sweeper uses `effectiveStatus` only for undelivered or queued attempts, never as a liveness check on a started one.

**Budget (advisory level).** When the sum of known usage over the run's attempt sessions exceeds `budgetTokens`, the sweeper writes a `budget_warning` event and stops dispatching new attempts.

### 3.3 `src/services/swarm-credential.service.ts`

- `issue(tx, {run, worker, attempt, agentUuid})` returns `{raw, row}`. `raw = "chw_" + base64url(32 random bytes)` and `tokenHash = sha256(raw)`.
- `revokeForAttempt` and `revokeForRun` revoke tokens.
- `validateWorkerToken(raw)` returns `{ok: ctx} | {stale: credentialRow} | null`. When the hash matches a revoked or superseded credential, the result is `stale`: the `/api/swarm-worker/*` and MCP worker-tool entry points then call `recordStaleRejection(credentialRow, {endpoint, bodyBytes})`, which writes a metadata-only `delivery_rejected_stale` event, deduplicated per credential and endpoint per minute, and return 401. An unknown hash returns null and writes nothing. For a valid token, the returned `AgentAuthContext & { swarmWorker }` requires:
  - the token is not revoked and not expired;
  - the attempt is current and the worker is not terminal;
  - the agent still exists.

  Permissions in the returned context are the agent's permissions **intersected** with `{idea:read, proposal:read, document:read, task:read, project:read}`. Swarm write operations are not permission bits; they are authorised only by `swarmWorker` matching the target attempt. Reads are **target-bound**: the read tools allowed for workers call `assertInSwarmScope(auth, entityType, uuid)`, which allows only the run's root Idea, its Proposals, its Tasks and its Documents, and returns 403 for anything else.

In `src/lib/auth.ts`, the `chw_` branch sits right after the `cho_` branch and before OIDC. `src/types/auth.ts` adds `swarmWorker?: { runUuid; workerUuid; attempt; workerIndex; credentialUuid }` to `AgentAuthContext`.

A **guard** is added in `registerPermissionedTool` and in `withErrorHandler`-wrapped REST routes: when `auth.swarmWorker` is set, only an allow-list of tools and routes runs. Everything else returns 403 `swarm_worker_forbidden`. This is centralised, so a newly added gate tool is denied by default.

### 3.4 MCP tools: `src/mcp/tools/swarm.ts`

| Tool | Who | Gate |
|---|---|---|
| `chorus_swarm_propose_plan` | main agent | `task:write` (permission-map), and must be the assignee of the target Task, or the Idea / Proposal owner or assignee |
| `chorus_swarm_update_plan` | main agent, only while `pending_confirmation` | same |
| `chorus_swarm_get_run` | main agent or a reader | `task:read` |
| `chorus_swarm_list_events` | main agent or a reader | `task:read` (`afterSeq`) |
| `chorus_swarm_get_deliveries` | main agent | `task:read` |
| `chorus_swarm_cancel` | main agent (run or worker) | `task:write` |
| `chorus_swarm_finalize` | main agent, while `aggregating` | `task:write` |
| `chorus_swarm_worker_context` | worker token only | worker allow-list |
| `chorus_swarm_heartbeat` | worker | worker allow-list |
| `chorus_swarm_progress` | worker | worker allow-list |
| `chorus_swarm_deliver` | worker | worker allow-list |

There is no agent-side `start` or `confirm`; v1 starts a run only through a user action. When `auth.swarmWorker` is set, `createMcpServer` registers **only** the four worker tools and `chorus_get_task` / `chorus_get_document` / `chorus_get_idea` / `chorus_get_proposal`, the latter in read mode.

### 3.5 REST: `src/app/api/swarm-runs/…`

- `POST /api/swarm-runs` takes `{targetType, targetUuid, plan, idempotencyKey}`. A user starts the run immediately; an agent creates a pending run.
- `GET /api/swarm-runs?ideaUuid=` serves the drawer.
- `GET /api/swarm-runs/[uuid]` returns the run, its workers, its attempts and the redacted deliveries.
- `GET /api/swarm-runs/[uuid]/events?afterSeq=&limit=` returns events.
- `PATCH /api/swarm-runs/[uuid]` updates the plan.
- `POST /api/swarm-runs/[uuid]/confirm` and `POST /api/swarm-runs/[uuid]/cancel` (with optional `workerUuid`) confirm and cancel.
- Daemon-only routes, called with the agent key: `POST /api/daemon/swarm-attempts/[uuid]/received`, `POST /api/daemon/swarm-attempts/[uuid]/ack` and `POST /api/daemon/swarm-attempts/[uuid]/exit` (`{exitReason, pidGone: true}` sets `exitConfirmedAt`).
- Worker routes, called with the `chw_` token: `POST /api/swarm-worker/heartbeat|progress|deliver` and `GET /api/swarm-worker/context`. The daemon heartbeats with the worker token on the child's behalf every 30 s, so workers do not need to call heartbeat themselves. `chorus_swarm_heartbeat` is optional.

All routes use `withErrorHandler` and return `success(data)` / `errors.*`.

### 3.6 Session anchor

- Server, `src/lib/session-anchor.ts`: add the kind `{kind:"swarm", sessionId, workerUuid, attempt}`, matched by `/^swarm:([^:\s]+):([1-9]\d*)$/`.
- CLI, `cli/session-anchor.mjs`: `parseScopedAnchor` returns `{kind:"swarm", entityType:"swarm_worker", entityUuid: workerUuid, attempt}`.

Consumers updated:
- `notification-turn.ts`: there is no task/review rewrite for swarm.
- `daemon-session.service.ts`: `directIdeaUuid = run.rootIdeaUuid`.
- Chat `conversation-groups.ts`: label the session "worker n · attempt k" and group it under the Idea.
- `operation-prompts` / scoped prompt: build the worker prompt from `operationPayload.swarm`.

### 3.7 Daemon (`cli/`)

- **Capability.** `sse-listener.mjs` appends `capabilities=swarmWorker` when the selected backend is `claude_code` or `codex`. `parseSelfReport` persists the value.
- **New `cli/swarm-worker.mjs`** provides `prepareSwarmAttempt({payload, creds, cwd, backend})`, which returns `{cwd, env, mcpConfigPath, codexConfigOverrides, extraArgs, levels, cleanup}`.
  - **Env:** `CHORUS_API_KEY=token`, the `CHORUS_SWARM_*` variables, and `CHORUS_DAEMON_HEADLESS=1`. `CHORUS_AGENT_PROFILE` is deleted.
  - **Claude:** `writeMcpConfig({...creds, apiKey: token})`, with `--strict-mcp-config`, so that only the per-attempt Chorus server is loaded.
  - **Codex (verified on codex-cli 0.169.0):**
    - The Chorus block installed by `chorus init` is keyless: `bearer_token_env_var = "CHORUS_API_KEY"` (`cli/init/install-methods.mjs`). Setting the child's `CHORUS_API_KEY` to the worker token is therefore enough.
    - To be robust against a hand-edited config that carries a literal bearer, the daemon sets `CHORUS_SWARM_TOKEN=<chw_>` and adds `"mcp_servers.chorus.bearer_token_env_var": "CHORUS_SWARM_TOKEN"` to the per-thread `config` map. This uses the same dotted-key mechanism as the existing `CHORUS_MCP_APPROVAL_CONFIG`. `codex -c 'mcp_servers.chorus.bearer_token_env_var="X"' mcp get chorus` confirms that the override takes effect.
    - `credentialIsolation` is `best_effort` on Codex, because its read-only sandbox can still read `~/.chorus/daemon.json`.
  - **Read-only ladder (verified on Claude Code 2.1.323):**
    - **Claude.** `--permission-mode plan` is **not usable**: headless, it rejects MCP calls with "Cannot call mcp__chorus__… while in plan mode", so a worker could not deliver. The daemon therefore uses `--restricted --disallowedTools Edit Write NotebookEdit EnterWorktree --permission-mode dontAsk --allowedTools mcp__chorus__*`. Verified behaviour:
      - `--restricted` removes Bash and the other code-running tools plus WebFetch, and confines Read/Glob/Grep to the cwd;
      - the disallowed tools are "disabled for this session, in subagents as well";
      - MCP tool calls still succeed.

      This is recorded as `harness_sandbox`. Because Read is confined to the cwd and there is no shell, the worker also cannot read `~/.chorus/daemon.json`, so `credentialIsolation = full` for readonly Claude workers.
    - **Codex** keeps thread sandbox `read-only`, forced even in yolo mode, and records `harness_sandbox`. Non-yolo Codex wakes already run read-only and call Chorus MCP today.
    - If the operator's backend config forbids flag injection, the level is `tool_denylist` (only `--disallowedTools`) or `credential_only`.
  - **Budget ladder (verified).** Units: tokens drive `probe` and `advisory`; USD is enforced only natively.
    - **Claude `--max-budget-usd`** is a real cap. When it is reached, the run stops after the model call that crossed it, exits 1, and the result frame reports `subtype: "error_max_budget_usd"` with `errors: ["Reached maximum budget ($X)"]`. The overshoot is at most one model call: a $0.004 cap ended at $0.0058. The daemon maps this result to `budget_exceeded`. The plan card labels the USD cap as "enforced, may overshoot by one model call".
    - **Token probe.** Claude assistant frames carry **zero** usage in stream-json, so the probe needs `--include-partial-messages`. Its `stream_event` `message_delta` frames carry real per-call usage (input / output / cache). Swarm attempts add that flag, and the transcript upload hook must ignore `stream_event` frames. Codex sums `thread/tokenUsage/updated` (`probe`). Codex has no native token or USD cap.
    - **Precedence.** When both a USD and a token budget are set on Claude, both apply: native USD plus the token probe. When the total exceeds `workerBudgetTokens`, call `killProcessTree` and report the exit reason `budget_exceeded`. With no signal at all, the level is `advisory`.
- **New `cli/swarm-worktree.mjs`** provides:
  - `ensureWorktree({repoRoot, runShort, index, baseSha})`: idempotent. It runs `git worktree add -b chorus/swarm/<runShort>/w<index> <path> <baseSha>`, or reuses an existing path or branch.
  - `inspect(path)`, returning clean/dirty and HEAD.
  - `removeIfSafe(path, {merged})`.

  The path is `<repoRoot>/.chorus/swarm-worktrees/<runShort>/<index>`. `.chorus/swarm-worktrees/` must be git-ignored; add the entry if it is missing. Cleanup runs when a `swarm_run_completed` or finalize control arrives and on daemon start: it lists the directories and asks the server for each worker's `worktreeState`.
- **Received.** When `EventRouter` enqueues a swarm turn, the daemon POSTs `received`.
- **Restart reconciliation.** On startup, the daemon reads its local `swarm-attempts.json` state file (attempt, pid, worktree) and, for every attempt recorded as started, POSTs `exit` with reason `daemon_restart`. It kills any pid that is still alive before reporting.
- **Worktree lock.** The lock file `<worktree>/.chorus-swarm.lock` holds `{pid, attemptUuid}`. Before a writable attempt starts, the daemon acquires the lock. If a live pid from an earlier attempt holds it, the daemon calls `killProcessTree` and waits up to the kill timeout; if the process is still alive, the start fails with `worktree_busy`. Once the lock is held, the daemon records `startHead`. The server checks that a delivered SHA descends from `startHead`, using `git merge-base --is-ancestor` run by the daemon and reported in the exit or deliver metadata.
  - **Implemented as:** a writable delivery is stored `shaVerification = pending`. The worker's own `descendsFromStartHead` flag is required for `succeeded` but never trusted alone. The exit response returns `verify {deliveryUuid, commitSha, startHead, branch}`; still holding the lock, the daemon resolves that exact commit in the worktree (`rev-parse --verify <sha>^{commit}`), checks `merge-base --is-ancestor <startHead> <sha>` and `merge-base --is-ancestor <sha> refs/heads/<branch>`, and POSTs `/verify`. The server marks the delivery `verified` (`delivery_verified`) or `unverified` (`delivery_unverified`). **Choice:** an unverified delivery does not fail the worker (its result text stays readable), but `finalize` refuses to cite its SHA or to list the worker in `mergedWorkerUuids`. A delivery whose verification never arrives stays `pending` and is likewise not mergeable. A `failed` writable delivery may omit `commitSha`.
- **Waker.** In `Waker.wakeBatch`, when `parseScopedAnchor(sessionId).kind === "swarm"`:
  1. call `prepareSwarmAttempt` (for writable runs this includes the worktree lock);
  2. after spawn, POST `ack` with the levels, worktree info and `startHead`;
  3. start a 30 s heartbeat interval;
  4. on exit, POST `exit`;
  5. clear the interval and delete the temp MCP file.

  Swarm executions register in `waker.executions` under `executionKey("swarm_worker", workerUuid, sessionId)`, so the existing interrupt control can kill them.
- **Plugin hooks.** `public/chorus-plugin/bin/*.sh` (Bash 3.2) exit 0 early when `CHORUS_SWARM_WORKER=1`. The equivalent checks go into the Codex plugin hooks.

### 3.8 Main-agent flow (skill docs)

1. Propose a plan, or receive a user-started run.
2. End the turn.
3. Get woken by `swarm_run_completed` in the Task / Idea session.
4. `chorus_swarm_get_deliveries`.
5. For writable runs, in the main cwd: `git fetch` is not needed (same repo), so `git merge --no-ff` each worker branch into the Task's working branch. On a conflict, stop, report it with a `conflict` event through `chorus_swarm_finalize` (or `progress`), and keep the branches.
6. `chorus_swarm_finalize` with the summary links and `mergedWorkerUuids`.
7. Continue the normal Task flow: report work, then submit for verify.

## 4. UI

- **Drawer section.** Add a `SwarmRunsSection` (in `src/components/swarm/`) to the Overview tab of `P/dashboard/panels/idea-detail-panel.tsx`, after `ReportsList`. It fetches `GET /api/swarm-runs?ideaUuid=` and refreshes with `useRealtimeEntityTypeEvent("swarm_run")`. The legacy `P/ideas/idea-detail-panel.tsx` gets the same section.
- **Modal.** Add `SwarmRunModal` in `src/components/swarm/swarm-run-modal.tsx`, mounted once in `app/(dashboard)/layout.tsx` next to `AgentConnectionsModal`. It opens through a small `SwarmModalContext` (`openSwarmRun(runUuid, {workerUuid?})`) and uses the same `Dialog` (`sm:h-[92vh] sm:w-[min(96vw,1100px)]`) / mobile `Sheet` shell. It has three tabs: Overview, Workers and Message board.
  - The Workers tab lists attempts. For the selected attempt, if the viewer can read the transcript, it fetches `GET /api/daemon-sessions/[daemonSessionUuid]` and renders `TranscriptView`. Otherwise it shows the "visible to agent owner only" placeholder.
  - **Live updates.** The `DashboardEventProvider` stream adds a `swarm_run_changed` event for `{runUuid}` (published by the service after commit and routed to members of the run's project). On each event, and on `STREAM_RESET_EVENT`, the modal calls `listEvents(afterSeq=lastSeq)` and `getRun`.
  - **Signals.** Connection status comes from the existing connection data (`effectiveStatus`, `lastSeenAt`). Attempt liveness comes from `ackAt`, `lastHeartbeatAt` and `deadlineAt`. Delivery status comes from the accepted `SwarmDelivery`. Each has a separate indicator.
- **Plan-card dialog.** Add `SwarmPlanDialog` in `src/components/swarm/swarm-plan-dialog.tsx`. It is reached from:
  - the Task detail panel footer (`task-detail-panel.tsx`) and `task-actions.tsx`;
  - `IdeaActionsMenu`;
  - `ProposalActions`.

  In writable mode the base SHA defaults to blank and is required. "Enforced limits" and "Estimated cost" are two labelled groups. Confirming uses `crypto.randomUUID()` as the idempotency key, kept for the lifetime of the dialog.
- **Pending actions.** Add `PendingItemType.swarm_plan_pending` and the action kinds `confirm_swarm_plan` / `cancel_swarm_plan` in `pending-actions.service.ts`, and handle them in `pending-list.tsx`. The approvals tab includes them.
- **i18n.** Add a `swarm.*` namespace in every `messages/*.json`.
- **Theme.** Use semantic tokens. State pills use explicit `dark:` variants.
- **design.pen.** Add the drawer section, modal tabs, plan dialog and pending item.

## 5. Implementation order

1. Schema plus the swarm-run service (state machine, events, acceptance rules, completion).
2. Credential and auth branch, worker guard.
3. Dispatch, sweeper and anchor (server), REST and MCP tools.
4. Daemon: capability, anchor, worker env and ladders.
5. Daemon writable worktrees.
6. UI: drawer, modal and plan card, plus pending actions.
7. Docs and skills.
8. End-to-end integration.

Tasks 4 and 6 can start once 3's contracts are merged. The UI can run in parallel with 4 and 5.

## 6. Risks and mitigations

| Risk | Mitigation |
|---|---|
| The long-lived key leaks to a worker through `~/.chorus/daemon.json` or the Codex config | Readonly Claude: `--restricted` removes the shell and confines reads to the cwd (`full`). Writable Claude and Codex: env and MCP config carry only `chw_`, and hooks no-op; recorded as `best_effort`. HOME-redirect for `full` is a follow-up. |
| `--permission-mode plan` blocks MCP tools in headless mode | **Confirmed** (Claude Code 2.1.323). Plan mode is not used; `--restricted` plus a deny list is used instead. A daemon startup self-check re-verifies that an MCP call succeeds under the chosen flags and falls back a level if it does not. |
| Codex HTTP MCP bearer override keys are wrong | **Resolved**: the keyless `bearer_token_env_var` plus a per-thread `mcp_servers.chorus.bearer_token_env_var` override, verified with `codex mcp get`. Fallback for unknown future versions: per-attempt `CODEX_HOME`. |
| CLI flag behaviour drifts in later versions | The daemon records `claude --version` / `codex --version` on the attempt. Unit tests pin the parsed frames (`error_max_budget_usd`, `message_delta` usage). |
| Worker waits forever with no capable daemon | Each worker gets `dispatchWaitSec` (default 1800 s, set on the plan card). A worker that is still `pending` or `retrying` with no capable connection past it fails with `no_capable_daemon_timeout`. |
| Event-log `seq` contention | `seq` is allocated inside the run-row transaction (`UPDATE … nextEventSeq+1 RETURNING`). Heartbeats are not events. |
| Completion is woken twice when two final deliveries race | `maybeComplete` uses a conditional update `status=running → aggregating`, plus the unique event dedupe `swarm-complete:<run>` and a deterministic `wakeNotificationUuid`. |
| Queued attempt penalised by single slot | `received` state; deadline from ack; no timeout while queued and the connection is reachable. |
| Hourly-only job tick | A dedicated 15 s advisory-locked swarm sweeper. |
| Two writers in one worktree after a retry | Server waits for exit confirmation; daemon lock file plus kill-and-wait; `worktree_busy`; ancestry check on the delivered SHA. |
| Crash between the completion commit and the wake | Completion outbox (`wakeDeliveredAt`) re-driven by the sweeper with a deterministic notification uuid. |
| Worktree directory clutter | Only merged, clean and idle worktrees are removed. Retained ones are listed in the final event and the modal. |
| Token in `operationPayload` is visible to the transcript reader | `operationPayload` is not part of transcript DTOs, and it is scrubbed on ack. A test asserts no `chw_` appears in any read DTO. |

## 7. Out of scope

Cross-agent delegation, cross-host credentials, Task-level workers, independent verifiers, gate changes, project-level auto-start and worker re-spawning (depth is always 0).
