# Swarm dispatch resilience + executor worktree cleanup

## Why

Swarm phase 2 (PR #669) shipped same-owner cross-agent delegation. Its known limitations, confirmed by a read-only swarm review of `develop@08e7c824`, make delegated runs fragile:

- **Retries after a disconnect always fail.** A delegated worker whose executor drops off is retried in the same sweep tick, finds no online connection, and fails with the non-retryable `no_capable_daemon`. `maxAttemptsPerWorker` is never useful for delegated workers.
- **Queued workers are killed.** Every worker starts its dispatch-wait clock when the run starts. A worker held back only by `maxWorkers` keeps that clock running and is failed with `no_capable_daemon_timeout` after `dispatchWaitSec`, even though its daemon is online. This contradicts the current `swarm-run` spec, which counts only waits for a capable connection or an exit confirmation.
- **Wait reasons are misattributed.** The run-level `no_capable_daemon` event does not say who is waiting, and the UI shows "waiting for daemon" for workers that are only queued.
- **Read-only retries are pinned to the first cwd.** A read-only worker has no worktree, yet a retry demands the exact host and cwd of attempt 1.
- **Executor worktrees linger.** Only the main agent is woken on completion, so executor B's merged worktrees are cleaned up only when B's daemon restarts.
- **Smaller integrity gaps.** `mainRepoReference` may read a stale `gitCommonDir` from an offline connection row, and the daemon never recomputes it on reconnect. The candidate-pool cap is checked before normalisation and only on some entry points. The re-confirm prompt disappears after a second edit or a reorder, and a pure reorder counts as an escalation on the server.
- **Read-only cross-machine drift is silent.** A read-only worker runs in its daemon's cwd without checking out any base commit. On another machine it may read different code and nothing says so.

## What Changes

- **Retry grace for delegated workers.** A delegated worker in `retrying` whose executor has no capable connection waits for a grace period (240 s, measured from when it went offline, never past its total `dispatchWaitSec` wait) instead of failing at once. First dispatch with the executor offline still fails immediately with `no_capable_daemon`. When the grace period ends, the worker fails with `no_capable_daemon_timeout`. **This changes the phase-2 rule "a delegated executor never waits".**
- **Worker-level wait reason.** A new nullable `SwarmWorker.waitReason` column (`queued`, `executor_offline`, `main_place_pending`, `exit_confirm`) is written on every dispatch pass. Only the non-`queued` reasons count toward the dispatch timeout, and only classified workers can time out; each sweep classifies before it evaluates timeouts, so rows from before the upgrade are safe. The wait event names the executor and the reason. The unused `DispatchResult.waiting` field is removed.
- **Read-only workers are not pinned to their last place.** For a read-only retry, the place of the previous attempt is a preference, not a constraint: a dedicated selector falls back to the executor's other capable connections, and the move is logged as an event. An explicit instance pin still wins, and the shared wake selection is unchanged.
- **Fresh repository identity.** The writable repository check prefers the main agent's online connection row. The daemon recomputes `gitCommonDir` on every (re)connect.
- **One candidate-pool cap.** The cap of 50 agents (main agent included) is checked once, after normalisation, on every path that creates, edits, confirms or launches a plan. The agent picker stops accepting selections at the cap.
- **Re-confirm prompt from the server.** Escalation matches workers by identity (the same goal + kind match `updatePlan` already uses), so a reorder alone is not an escalation. `plan_updated` events carry the executor changes. The prompt stays until the plan is confirmed. The plan dialog refreshes the run and its events together and confirms exactly the version it shows.
- **List-state health.** The run summary exposes per-reason waiting counts and an attention count that excludes queued workers, so the drawer and the entry point agree with the run modal.
- **Read-only HEAD drift warning.** The daemon reports the cwd's HEAD in a read-only attempt's ack. Read-only plans now keep an optional `baseSha` (today the server drops it). The server compares each HEAD with `baseSha` and records a `readonly_head_mismatch` warning; without `baseSha` it records a `readonly_head_divergence` warning when workers report different HEADs, without blaming any of them. The run modal shows a hint and the completion summary includes the warning. It never fails the worker.
- **Executor worktree cleanup.** A new server→daemon control command `swarm_cleanup` is sent after a writable run is finalised (by the main agent or automatically) to the online connections of every executor that ran workers in the run. The daemon runs its existing per-run cleanup. Restart cleanup remains the fallback.
- **Two-machine read-only delegation test.** A non-gating manual verification on two machines, with its evidence attached to the Idea. Without a second machine the task closes as deferred, with a follow-up recorded on the Idea, so it never blocks the Idea from completing.
- **Interfaces with sibling changes.** The design fixes the `ControlEvent` union, the attempt ack fields, the list aggregation and the re-confirm change list that `harden-swarm-revocation-identity` and `unify-swarm-ux` build on. This change lands first.

## Capabilities

### New Capabilities

_None._

### Modified Capabilities

- `swarm-delegation`: retry grace, read-only place preference, wait-reason attribution, fresh repository identity, the pool cap, identity-based escalation and the read-only HEAD warning.
- `swarm-run`: dispatch-wait semantics with `waitReason`; queued workers do not time out.
- `swarm-daemon-execution`: the `swarm_cleanup` command, `gitCommonDir` recomputation and the read-only HEAD report.
- `swarm-run-ui`: wait-reason labels, the persistent re-confirm prompt and the HEAD-drift hint.

## Impact

- **Schema**: `SwarmWorker.waitReason String?`, `SwarmWorker.offlineSince DateTime?`, `SwarmWorker.waitSeq Int @default(0)` (migration, no backfill).
- **Server**: `src/services/swarm-dispatch.service.ts` (place resolution, `dispatchPending`, `sweepDispatchWaits`, `mainRepoReference`, `ackAttempt`, the new cleanup notification); `src/services/swarm-run.service.ts` (`failWorker` guard, `delegationEscalated`, `finalizeRun` / `autoFinalizeStaleRuns`, pool validation); `src/services/swarm-executor.service.ts`; `src/lib/event-bus.ts` (`ControlEvent.command`); `src/mcp/tools/swarm.ts` (pool schema).
- **Daemon**: `cli/control-handler.mjs`, `cli/daemon.mjs`, `cli/sse-listener.mjs`, `cli/swarm-worker.mjs`.
- **UI**: `src/components/swarm/swarm-health.ts`, `executor-chip.tsx`, `plan-summary.tsx`, `swarm-plan-dialog.tsx`, `agent-pool-select.tsx`, `swarm-run-modal.tsx`, plus en/zh i18n. The visual style is left to the sibling change `unify-swarm-ux`.
- **Docs**: the "never waits" wording in `public/skill/develop-chorus/SKILL.md`, `public/chorus-plugin/skills/develop/SKILL.md`, `public/agy-plugin/skills/chorus-develop/CONTINUED.md`, `public/kiro-plugin/.kiro/skills/chorus-develop/SKILL.md`, `docs/SELF_HOST.md`, `docs/MCP_TOOLS.md`, `packages/chorus-hermes/chorus/skills/develop/SKILL.md`, `packages/openclaw-plugin/skills/develop/SKILL.md`, `packages/chorus-dsh/skills/develop-chorus/SKILL.md` and `packages/chorus-pi/skills/develop/SKILL.md`.
- **Compatibility**: an older daemon ignores `swarm_cleanup` (restart cleanup still runs) and reports no read-only HEAD (no warning is recorded). An older server never sends the command.
