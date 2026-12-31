# Design: swarm dispatch resilience + executor worktree cleanup

Code locations below are on `develop@08e7c824`.

## Context

Phase 2 chose "a delegated executor never waits" (archived `add-swarm-cross-agent-delegation/design.md` §5) so that an offline delegate fails fast. On a retry that choice backfires. `retryOrFailInTx` moves the worker to `retrying` and resets `dispatchWaitStartedAt`. In the same sweep tick (`sweepAttempts → sweepDispatchWaits → sweepDispatch`, `swarm-dispatch.service.ts:1392-1394`), `delegatedPlace` finds no online connection. The executor has already been stale for 90 s by then (`STALE_THRESHOLD_MS`). So the worker fails with the non-retryable `no_capable_daemon` (`:303`, `:309`).

Separately, the dispatch-wait clock starts for every pending worker at run start (`swarm-run.service.ts:538`, reset on confirm at `:1260`). `sweepDispatchWaits` (`:1336-1347`) then fails any worker past `dispatchWaitSec`, including workers that wait only because `dispatchOneInTx` hit `maxWorkers` (`:501`).

## Goals / Non-Goals

**Goals**
- Delegated retries survive a short executor disconnect.
- No worker is failed for waiting in the concurrency queue.
- Every wait has an attributed, displayable reason.
- Executor worktrees are cleaned up promptly after finalise.
- Fix the stale repository identity, the pool-cap gaps and the re-confirm prompt.
- Make read-only cross-machine drift visible.

**Non-Goals**
- Revocation, identity receipts and the read-only shell / test runner (sibling change `harden-swarm-revocation-identity`).
- Visual language, terminology and the executor online dot (sibling change `unify-swarm-ux`).
- Checking out `baseSha` for read-only workers. The decision was to warn only.
- A grace period for first dispatch.

## Decisions

### D1. Wait reasons and the dispatch-wait clock

Add a nullable `SwarmWorker.waitReason`. `dispatchPending` sets it for every undispatched worker on each pass and clears it when the worker is dispatched or ends.

| `waitReason` | Set when | Counts toward the dispatch timeout |
|---|---|---|
| `queued` | A place is ready but `maxWorkers` active attempts already exist | no |
| `executor_offline` | No capable connection for the worker's executor (the main agent, or a delegate in retry grace) | yes |
| `main_place_pending` | A writable delegate waits for the main agent's place (`:316`) | yes |
| `exit_confirm` | A writable retry waits for the previous writer's exit confirmation (`:511-517`) | yes |

Two clocks, so a reason change never shortens or erases a deadline:
- `dispatchWaitStartedAt`: the start of the continuous *counting* wait. It is null while a worker is `queued`. It is set to `now` when the worker moves from `queued` or null into a counting reason, kept while it stays in counting reasons (including changes between them), and reset on entering `retrying`.
- `offlineSince` (new nullable column): set to `now` when the worker enters `executor_offline`, kept while it stays there, and cleared on any other reason. This is the start of the grace window.

The worker's deadline is the earlier of:
- `dispatchWaitStartedAt + dispatchWaitSec` (total bound, every counting reason);
- `offlineSince + graceSec`, only for a delegated worker in `retrying` with `waitReason = 'executor_offline'`.

So a delegate that waited 300 s on `exit_confirm` and then lost its connection still gets the full 240 s grace from the moment it went offline, unless the total `dispatchWaitSec` bound comes first. The timeout query is:

```sql
WHERE w."waitReason" IN ('executor_offline', 'main_place_pending', 'exit_confirm')
  AND w."dispatchWaitStartedAt" IS NOT NULL
  AND ( w."dispatchWaitStartedAt" + make_interval(secs => r."dispatchWaitSec") <= :now
     OR ( w."executorAgentUuid" <> r."mainAgentUuid" AND w."status" = 'retrying'
          AND w."waitReason" = 'executor_offline' AND w."offlineSince" IS NOT NULL
          AND w."offlineSince" + make_interval(secs => :graceSec) <= :now ) )
```

The `failWorker` `dispatchWaitExpiredAt` guard (`swarm-run.service.ts:1852-1856`) re-evaluates the same predicate under the run lock, from the locked row, with the same `now`. A worker whose `waitReason` is null or `queued` is never selected and never passes the guard.

**Legacy rows and the first sweep.** Rows from before the migration have `waitReason = null` and may hold an expired `dispatchWaitStartedAt`. Because the timeout query only accepts the three classified counting reasons, such a row cannot be failed until a dispatch pass has classified it. The sweep order changes from `sweepAttempts → sweepDispatchWaits → sweepDispatch` (`swarm-dispatch.service.ts:1392-1394`) to `sweepAttempts → sweepDispatch → sweepDispatchWaits`, so every pending/retrying worker is classified (and its clock reset if it is `queued`) in the same tick before timeouts are evaluated. A classification that moves a null row into a counting reason sets `dispatchWaitStartedAt = now` (it never inherits the legacy timestamp).

A writable delegated retry waiting on `exit_confirm` while its executor is online keeps the total `dispatchWaitSec` bound only; a slow process-tree exit does not fail it early.

Alternatives considered:
- One shared clock with a per-reason bound (round-2 design). Rejected: a reason change from `exit_confirm` to `executor_offline` applied the 240 s bound to a clock that had already run, leaving no grace at all.
- Keep refreshing the clock while a worker is queued, with no column. Rejected: the UI could not tell "queued" from "offline".
- Drop the dispatch timeout entirely. Rejected: a truly offline daemon would then fail only after the run timeout.

### D2. Retry grace for delegated workers

`delegatedPlace` returns `wait` (with `waitReason = executor_offline`) instead of failing when both hold:
- `worker.status === "retrying"`;
- `worker.currentAttempt >= 1`.

First dispatch (`pending`, attempt 0) keeps the immediate `no_capable_daemon` failure. The grace period is `DELEGATED_RETRY_GRACE_MS = 240_000`, capped by `dispatchWaitSec`. It is a constant in this change, not a plan field.

Expiry fails the worker with `no_capable_daemon_timeout` and payload `{ executorAgentUuid, waitReason, deadline: "grace" | "total" }`. The grace window starts at `offlineSince`, not at the start of the counting wait (see D1).

### D3. Read-only relocation selector

`resolveSwarmCapableConnection` (`notification-turn.ts:796-850`) is the shared wake/swarm selector. It applies the instance pin first and returns null when the pin matches no online capable connection, even if the same agent has another online one (`:790`, `:832`, `:847`). That behaviour is correct for wakes and is **not changed**.

Two different things are distinguished:
- **Explicit pin**: an instance pin the user set (task override, own idea, root idea), as resolved by `resolvePinnedTarget`.
- **Last-dispatch place**: the host/cwd the dispatcher recorded on the worker at its previous attempt (`fixPlaceInTx`).

A new selector `resolveReadonlyRetryConnection({ run, worker, executorAgentUuid })` in `swarm-dispatch.service.ts` is used only for read-only retries (`worker.status === "retrying"`, `run.mode === "readonly"`):
1. If an explicit pin applies to the executor, behave exactly like `resolveSwarmCapableConnection`: use the pinned connection if it is online and capable, otherwise wait (`executor_offline`). A pin is never overridden.
2. Otherwise prefer the online capable connection at the last-dispatch place.
3. Otherwise take the executor's online capable connection by the remaining precedence (idea-session origin, project owner cwd, online-first), i.e. `resolveSwarmCapableConnection` with the pin step skipped. This is exposed as an option `{ ignoreRecordedPlace: true }` on an internal helper that shares the precedence code, not by changing the exported function's default.

When the chosen place differs from the recorded one, `fixPlaceInTx` overwrites the worker's place and emits `worker_place_changed` `{ workerUuid, attempt, from: {host, cwd}, to: {host, cwd} }`. The run's `executionHost/Cwd` is updated only when the run has no place yet. First dispatch and writable runs keep today's selection and pinning (single writer per worktree).

D2 and D3 ship together, otherwise a delegate that reconnects from another cwd still fails.

### D4. Attributed wait events

`recordNoCapableDaemon` becomes `recordWorkerWait(run, worker, reason)`. It writes one `worker_waiting` event per actual reason transition, payload `{ workerUuid, executorAgentUuid, attempt, waitReason, seq }`. `seq` is a per-(worker, attempt) transition counter stored with the reason; the dedupe key is `wait:<workerUuid>:<attempt>:<seq>`. A sweep that finds the same reason as stored writes nothing, so `queued → executor_offline → queued` produces three events and repeated sweeps produce none.

The legacy run-level `no_capable_daemon` event (no worker payload) is kept for existing consumers, but is now emitted **only when at least one main-agent worker is actually waiting with `executor_offline`**, and it gains `executorAgentUuid`. The start/confirm/launch paths (`swarm-run.service.ts:1010`, `:1270`, `:1641`) stop emitting it merely because the main agent has no connection; a fully delegated run with the main agent offline emits none.

`executor_repo_mismatch` is no longer folded into `no_capable_daemon`. `DispatchResult.waiting` has no production reader (`:1026`, `:1370`, `swarm-run.service.ts:135`, `:1029`) and is removed. The real-Postgres tests that assert it (`swarm-dispatch.database.integration.test.ts:269`, `:558` and similar) are rewritten to assert the persisted `waitReason` / `failureReason`.

### D5. Fresh repository identity

- **Server.** `mainRepoReference` (`:213-216`) picks, among the main agent's capable rows at the run's place, the online one with the newest `lastSeenAt`. If none is online it uses the newest row and logs a diagnostic. In that case a writable delegate returns `wait` (`main_place_pending`) instead of comparing against a stale `gitCommonDir`. The executor candidate query (`swarm-executor.service.ts:237-247`) uses the same preference.
- **Daemon.** `SseListener` takes a `getConnectParams()` getter instead of the fixed `gitCommonDir` (`cli/sse-listener.mjs:154`). `cli/daemon.mjs:592` passes a getter that calls `resolveGitCommonDir(cwd)` on each connect.

### D6. Candidate-pool cap

`MAX_CANDIDATE_AGENTS = 50` includes the main agent. A single helper, `assertPoolSize(pool)`, runs after `normalizePool` inside `resolveDelegation` / `assertExecutorsValid`. Those cover propose, update, start, confirm (including a main-agent change), launch and request.

The Team default pool, used when a plan sends no pool, goes through the same check. Over the cap it is rejected with `invalid_plan` ("At most 50 candidate agents"); it is not truncated. The zod `.max()` on raw input becomes a loose abuse bound of 200, shared by `swarm-run.types.ts` and `src/mcp/tools/swarm.ts:89`. `listSwarmExecutors` reuses the helper. `AgentPoolSelect` disables unchecked rows once 49 non-main agents are selected and shows a hint.

### D7. Identity-based escalation, a persistent prompt and version-consistent confirm

**Server.** `delegationEscalated` (`swarm-run.service.ts:798-802`) stops comparing by position. It uses the worker matching `updatePlan` already computes (goal + kind, then same position with the same kind; `:1074-1091`). The delegation part escalates on any of:
- a matched worker's executor changes;
- an unmatched new worker has a non-main executor;
- the pool gains an agent.

A reorder alone is not a delegation escalation. Only the delegation comparison is replaced: the existing mode / limit / budget rules of `isPlanEscalation` (`:805-823`) are kept unchanged.

The `plan_updated` payload adds the **executor change list** contract (see Interfaces I-4):

```ts
executorChanges: Array<{ workerKey: string; workerIndex: number; goal: string; from: string; to: string }>;
poolAdded: string[];
escalationKeys: Array<"executor_changed" | "delegate_added" | "pool_added" | "mode" | "limits" | "budget">;
```

`workerKey` is the worker's persisted **plan key**, not its row UUID (`updatePlan` deletes and recreates every worker row, `swarm-run.service.ts:1148` / `createWorkers` `:528`, so row UUIDs do not survive an edit). The key is stored in a new nullable column `SwarmWorker.planKey`:
- `createWorkers` writes `planKey` for every row: a fresh `crypto.randomUUID()` for a worker with no match, or the matched stored row's `planKey` for a worker that the existing `updatePlan` matcher (goal + kind, then same position with the same kind; `:1074-1091`) matched. The matcher already runs before the delete, so it carries the key across.
- A new worker never reuses a key: keys are random, never derived from an index, and a key consumed by a match is not handed to a second row. A worker removed in one edit and re-added later gets a new key.
- Legacy rows with `planKey = null` receive a fresh key on the next edit (or on read in the DTO as `legacy:<uuid>`, which is never persisted or matched).
- `toWorkerDTO` exposes `planKey`, so the client resolves `executorChanges[].workerKey` to the current row by `planKey`, never by index. If no current row has the key (the worker was removed), the prompt still shows the change using the stored `workerIndex` / `goal` from that version, marked as removed.

`workerIndex` and `goal` are the values at that edit's `planVersion`. They are only display fallbacks; resolution is by key.

**Client.** `needsReconfirmation(run, events)` replaces `executorsChangedInLatestPlan`'s two-version comparison. It returns the ordered union of `executorChanges` / `poolAdded` / `escalationKeys` from every `plan_updated` with `escalated: true` after the latest `confirmed` event (or `plan_created`), resolving each change to the current row by `workerKey`. A pool-only escalation (no `executorChanges`) still produces a prompt. This proposal owns the helper, its i18n keys and a neutral rendering; `unify-swarm-ux` restyles it and renders it once in `plan-summary.tsx`.

**Version consistency.** `SwarmPlanDialog` (`swarm-plan-dialog.tsx:488-518`) refetches **both** the run and its events on the run-changed SSE signal (`use-swarm-refresh`), and renders the summary, the prompt and the confirm button from the same snapshot. Confirm sends that snapshot's `planVersion`. A response for an older `planVersion` never overwrites a newer snapshot (responses carry the version; the dialog keeps the highest). If the server answers `stale_plan_version` (`swarm-run.service.ts:1224`), the dialog refetches, shows "The plan changed — review it again", and keeps the dialog open.

Note on the premise: a plan cannot be edited after confirm. `confirmPlan` moves the run to `running` atomically (`:1235`) and `updatePlan` accepts only `pending_confirmation` (`:1123`). The prompt therefore concerns edits made while the plan is pending — including edits from another editor (the agent via MCP, or another tab) while a human has the dialog open.

### D8. Read-only HEAD drift warning

- **Daemon.** For read-only attempts, `cli/swarm-worker.mjs` runs `git rev-parse HEAD` in the runtime cwd and sends it as `startHead` in the ack. The field already exists in `AckInput`. Outside a git repository it sends `null`.
- **Persist `baseSha` for read-only plans.** Today `planRunData` drops it: `baseSha: plan.mode === "writable" ? plan.baseSha ?? null : null` (`swarm-run.service.ts:504`). This change keeps an optional `baseSha` for read-only plans too, on every path that writes the run (propose, update, start, confirm, launch of a goal request), in `planPayload`, and in the run DTO. Writable runs keep their existing `baseSha` validation. For read-only plans `baseSha` stays optional; a value must still be 7-40 hex characters.
- **Server, with `baseSha`.** `ackAttempt` compares the attempt's `startHead` with `run.baseSha`. On a mismatch it appends a `readonly_head_mismatch` event `{ workerUuid, attempt, executorAgentUuid, expected, actual, source: "baseSha" }`, deduped per attempt.
- **Server, without `baseSha`.** No single HEAD is treated as correct. When a read-only run's attempts have reported two or more distinct HEADs, the server appends one `readonly_head_divergence` event per newly seen distinct HEAD `{ heads: [{ head, workerUuids }] }`, deduped per (run, head). The event names the groups and blames none of them.
- **Comparison.** By prefix, because `baseSha` may be 7-40 hex characters. A `null` HEAD records nothing. The worker is never failed.
- **Visibility.** The completion wake summary lists mismatches and divergences, so the main agent can weigh the results. The skill docs advise setting `baseSha` on read-only plans whose conclusions depend on the code version.

### D9. `swarm_cleanup` control command

- **Command.** Added to the `ControlEvent` union as specified in Interfaces I-1.
- **Trigger.** After `finalizeRun` and `autoFinalizeStaleRuns` commit, `notifyExecutorCleanup(run)` runs for writable runs. It collects the distinct `executorAgentUuid`s of workers with a branch (including the main agent, which also closes the "wake before finalise" gap). It SHALL exclude every executor for which the revocation predicate of `harden-swarm-revocation-identity` (its D1, "revoked for the run") is true: their unmerged branches are retained revoked branches awaiting the owner, and their daemon usually cannot authenticate. Those daemons clean merged trees on their next startup pass. Until that sibling lands, the exclusion set is empty. For each, it emits to that agent's online capable connections on the worker's `executionHost`, reusing the `interruptAttempts` emission path (`:138-155`).
- **Daemon.** `cli/control-handler.mjs` handles `swarm_cleanup` in its own branch after Check 1 (connection-uuid match), calls the cleanup callback and `return`s; it never reaches the interrupt path (`:238`). The callback routes to the worktree manager of the connection's agent and calls `cleanup({ rest, runUuid })` (`cli/swarm-worktree.mjs:1112`, already filtered by run).
- **Per-run coalescing.** `cli/daemon.mjs:216` coalesces all cleanup triggers into one global in-flight promise, which would swallow a second run's request. It becomes a map keyed by `runUuid` (`null` for the full startup pass): a request for run X joins only an in-flight pass for X or a full pass that started after the request.
- **Transient failures.** Today the manager drops the local record after removing the tree without checking the `reportWorktree` result (`cli/swarm-worktree.mjs:1144`; `cli/swarm-worker.mjs:426` returns `{ ok: false }` on network errors). The record is now kept, marked `removed_unreported`, when the report fails; the next cleanup pass re-sends `removed` and drops the record only after `ok: true`. A 404 for the run still keeps the tree (`state_unavailable`).
- **Failure.** The command is best-effort and idempotent. Offline connections are skipped, and restart cleanup remains the fallback. Retained worktrees are left alone.

## Interfaces with sibling changes

These contracts are binding for `harden-swarm-revocation-identity` (C) and `unify-swarm-ux` (D). **Merge order: this change lands first; C and D rebase onto it.**

**I-1. `ControlEvent` discriminated union** (`src/lib/event-bus.ts:77`, `cli/control-handler.mjs`).

```ts
type ControlEvent =
  | { type: "control"; command: "swarm_cleanup"; targetConnectionUuid: string;
      entityType: "swarm_run"; entityUuid: string /* runUuid */ }
  | { type: "control"; command: "interrupt"; targetConnectionUuid: string;
      entityType: "task" | "idea" | "proposal" | "document" | "daemon_session" | "swarm_worker";
      entityUuid: string; sessionId?: string; stopRequestUuid?: string /* added by C */ }
  | { type: "control"; command: "resume"; /* unchanged */ }
  | { type: "control"; command: "deliver_turn"; /* unchanged */ };
```

- `swarm_cleanup` is one-way: no ACK, no `stopRequestUuid`, no `sessionId`.
- `interrupt` on `swarm_worker` carrying `stopRequestUuid` requires the stop ACK defined by C; without it, behaviour is unchanged.
- The daemon validates the target connection (Check 1) for every command, then dispatches on `command` with an explicit `return` per branch. `swarm_cleanup` never falls into the interrupt default.
- Older daemons log and ignore unknown commands (`control-handler.mjs:130`), and ignore unknown fields.
- A protocol test, owned by whichever of A/C lands second, asserts that after both merge, `swarm_cleanup` never interrupts and an interrupt with `stopRequestUuid` never triggers cleanup.

**I-2. Attempt ACK body.** `cli/waker.mjs:1226` spreads `prepared.levels` into the ack. The ack body is a flat object whose fields are all optional and additive: this change owns `startHead`; C adds `executionCapability` (inside the levels it reports). Neither side may rebuild the body from a fixed field list, and `ackAttempt` parses each field independently, so neither clobbers the other. C's migration adds its own `SwarmAttempt` column; `startHead` already exists.

**I-3. List-state aggregation.** The run list / summary DTO (`countStatuses`, `swarm-run.service.ts:2728`) gains

```ts
waitingCounts: { queued: number; executor_offline: number; main_place_pending: number; exit_confirm: number };
attentionCount: number; // workers whose derived state is attention; queued workers never count
```

`deriveSwarmHealth` (`swarm-health.ts:139-161`) uses `attentionCount` when workers are not loaded, instead of "any `retrying` raises attention" (`:158`). A run whose only retrying workers are `queued` is `running`, not `attention`, in the drawer (`swarm-runs-section.tsx:153`), the entry (`use-swarm-button.tsx:142`) and the detail modal alike. A list DTO from an older server (no `attentionCount`) shows the neutral `running` tone on list surfaces rather than guessing attention (matching `unify-swarm-ux`). In the detail, a null `waitReason` is legacy compatibility (today's derivation); an unknown non-null value maps to a neutral waiting state, never attention.

**I-4. Re-confirm change list.** This change outputs `executorChanges` / `poolAdded` / `escalationKeys` (D7) and the `needsReconfirmation` helper with its i18n keys under `swarm.plan.reconfirm.*`. D renders the list once in `plan-summary.tsx` and does not re-derive it.

## Risks / Trade-offs

- **Longer failure signal for an offline delegate on retry.** Up to 240 s. Accepted: it buys the retry.
- **Migration.** Two nullable columns (`waitReason`, `offlineSince`) and a transition counter, no backfill. Legacy rows with `waitReason = null` cannot time out until a dispatch pass classifies them, and the sweep now classifies before it evaluates timeouts (D1).
- **Clock flapping.** A worker alternating between `queued` and `executor_offline` restarts its clocks each time it leaves `queued`. Leaving `queued` means a place existed, so this cannot hide a truly offline executor for long.
- **Sweep reorder.** Dispatching before timeouts means a worker whose executor reappears in the same tick is dispatched rather than failed. This is the desired outcome.
- **A wrong `swarm_cleanup` target is harmless.** Cleanup removes only worktrees that are merged, clean and unlocked.

## Migration Plan

1. Prisma migration adding `SwarmWorker.waitReason String?`, `SwarmWorker.offlineSince DateTime?` and `SwarmWorker.waitSeq Int @default(0)`.
2. Ship the server and the daemon together in one release. Each side degrades gracefully against the other's older version, as described in the proposal.
3. Update the skill docs ("never waits" becomes "fails at once on first dispatch; a retry waits up to 240 s").

## Implementation sequencing

D1/D2/D3 (wait semantics), D5/D6 (repository identity, pool cap) and D7 (escalation) all edit `swarm-dispatch.service.ts` and `swarm-run.service.ts`. The tasks are serialised: wait semantics first, then repository identity and pool cap, then escalation. D8 (HEAD drift) builds on the `baseSha` persistence and follows escalation, because both touch the plan-write paths in `swarm-run.service.ts`. D9 (`swarm_cleanup`) is independent of these.

The wait-reason labels, the health derivation (`swarm-health.ts`), the list aggregation (I-3) and the re-confirm change list (I-4) are owned here. The sibling change `unify-swarm-ux` only restyles those surfaces; it does not change which state a worker is in.

## Open Questions

- Should the grace period become a plan field later? Not in this change.
- The two-machine test is closable as deferred when no second machine is available; its outcome is recorded on the Idea either way. It may show that read-only workers need `baseSha` checkouts after all. That would be a follow-up.
