# swarm-daemon-execution Specification

## Purpose
TBD - created by archiving change add-swarm-run-single-agent. Update Purpose after archive.

## Requirements

### Requirement: Daemon declares the swarmWorker capability

A daemon connection SHALL declare its capabilities in the connection self-report as a comma-separated `capabilities` query parameter. The server SHALL persist them on the connection. The `swarmWorker` capability SHALL be declared only by daemon versions that implement this change, and only for the Claude Code and Codex backends. The server SHALL dispatch swarm attempts only to an online connection that belongs to the run's executing agent, declares `swarmWorker`, and matches the run's fixed execution host and cwd. When no such connection exists, workers SHALL stay `pending`, the run SHALL show "no capable daemon", and no attempt SHALL be created.

A daemon in the `chorus` permission mode (the default; `--chorus-only` or `CHORUS_CHORUS_ONLY=1`) SHALL declare `swarmReadonlyOnly` next to `swarmWorker`. A daemon in `yolo` mode SHALL declare `swarmWorker` alone. `swarmReadonlyOnly` means the connection runs readonly attempts only. Under the chorus posture a worker has no file-edit or shell tools, so it cannot commit, and the daemon SHALL NOT escalate its permissions for a swarm. The server SHALL NOT dispatch a writable attempt to a connection that declares `swarmReadonlyOnly`; for a writable run, such a connection counts as not capable. If such a daemon receives a writable attempt anyway, it SHALL refuse to start it, with exit reason `writable_requires_yolo`. Normal (non-swarm) wakes SHALL be unaffected in both modes.

#### Scenario: agy connection is not used
- **WHEN** the main agent's only online connection is an agy backend
- **THEN** starting a run leaves all workers `pending`, with a "no capable daemon" event

#### Scenario: Chorus-mode daemon gets readonly attempts only
- **WHEN** the main agent's only capable connection is a daemon started without `--yolo`
- **THEN** it self-reports `capabilities=swarmWorker,swarmReadonlyOnly`
- **AND** a readonly run dispatches to it, while a writable run treats it as not capable

### Requirement: Swarm attempt is its own top-level session

Each attempt SHALL be delivered as a daemon session turn whose sessionId is the swarm anchor `swarm:<workerUuid>:<attempt>`, and whose trigger is `swarm_worker`. The daemon SHALL queue it under `session:<anchor>` so that workers run in parallel up to the connection's `maxConcurrency`. A redelivery of the same attempt SHALL resume the same backend session. A new attempt SHALL start a new backend session.

The daemon SHALL report:
- `received` when the turn enters its queue;
- `ack` (process started) when the worker process actually starts, which can be later if the turn has to wait for a free slot;
- a heartbeat at least every 30 seconds while the process is alive.

After a daemon restart, the daemon SHALL report every swarm attempt it had started as exited, with reason `daemon_restart`, so the server retries it as a new attempt and does not wait for the heartbeat grace period.

A recorded pid alone SHALL NOT be enough to kill a process, because the record survives a crash and a reboot and the pid may since belong to another process. For each started worker, the daemon SHALL record the process start time and the host boot id, both in `swarm-attempts.json` and in the worktree lock record:
- Linux: `/proc/<pid>/stat` field 22, and `/proc/sys/kernel/random/boot_id`.
- macOS and other POSIX systems: `ps -o lstart=`, run with `TZ=UTC LC_ALL=C` and parsed into epoch seconds, and the numeric `sec.usec` of `sysctl kern.boottime`.

A start time that cannot be parsed into this canonical form SHALL count as unreadable, never as a different process.
- Windows (best-effort): `Win32_Process.CreationDate` and `Win32_OperatingSystem.LastBootUpTime`, read through PowerShell CIM.

Restart reconciliation SHALL kill a recorded attempt, readonly or writable, only when all of these hold:
- its pid is alive;
- the live start time and boot id equal the recorded ones;
- the command check passes;
- for a writable attempt, the worktree lock still names that attempt.

The other cases SHALL be handled as follows:
- An entry recorded in a different boot SHALL be discarded without killing anything, and reported as `daemon_restart` with `pidGone`.
- A live pid whose start time differs has been reused. It SHALL NOT be killed, and the recorded worker SHALL be reported as gone.
- An identity that cannot be read SHALL be treated as unconfirmed: the process SHALL NOT be killed, and SHALL NOT be reported as gone.

#### Scenario: Reused pid after a reboot
- **WHEN** the daemon crashed with a readonly attempt recorded, the host rebooted, and an interactive `claude` now has the recorded pid
- **THEN** the restarted daemon kills nothing, and reports the attempt exited with `daemon_restart` and `pidGone: true`

#### Scenario: Two workers share one daemon
- **WHEN** a run with two workers starts on a daemon with `maxConcurrency: 4`
- **THEN** both attempts run concurrently in separate sessions `swarm:W1:1` and `swarm:W2:1`

#### Scenario: Single slot does not deadlock
- **WHEN** `maxConcurrency` is 1 and the main agent's session dispatches a two-worker run and exits
- **THEN** W1 then W2 run in turn and the run completes

### Requirement: Worker process receives only the worker credential

For a swarm attempt, the daemon SHALL start the child process with the worker token as `CHORUS_API_KEY`, and with `CHORUS_SWARM_WORKER=1` plus `CHORUS_SWARM_RUN_UUID`, `CHORUS_SWARM_WORKER_UUID` and `CHORUS_SWARM_ATTEMPT`. It SHALL NOT set `CHORUS_AGENT_PROFILE`. The MCP configuration handed to the child SHALL carry the worker token as its bearer:
- Claude: a per-attempt `--mcp-config` file.
- Codex: a per-attempt configuration override, so that the user's `~/.codex/config.toml` Chorus entry is not used.

Chorus plugin hooks SHALL no-op when `CHORUS_SWARM_WORKER=1`. The daemon SHALL record on the attempt whether credential isolation was `full` or `best_effort`. `best_effort` covers the case where the host still lets the child read the long-lived key from disk.

#### Scenario: Worker child environment
- **WHEN** the daemon spawns a Claude worker attempt
- **THEN** the child's environment has a `chw_` value in `CHORUS_API_KEY`, has no `CHORUS_AGENT_PROFILE`, and its MCP config bearer is the same `chw_` token

### Requirement: Read-only enforcement ladder

For a readonly run, the daemon SHALL apply the strongest available level and record it on the attempt as `readonlyEnforcement`:
1. `harness_sandbox`: Codex thread sandbox `read-only`; Claude `--restricted` (no shell or code-running tools, file reads confined to the cwd) plus `--disallowedTools Edit Write NotebookEdit`. Claude `--permission-mode plan` SHALL NOT be used, because it rejects MCP tool calls in headless mode. A daemon self-check SHALL confirm that an MCP call succeeds under the chosen flags before declaring this level.
2. `tool_denylist`: deny the write-capable tools (Claude `--disallowedTools Edit Write NotebookEdit` plus a restricted shell).
3. `credential_only`: no harness restriction; only the worker credential limits Chorus writes.

The run SHALL proceed at any level. No warning SHALL be shown to the user. A readonly run SHALL NOT create a worktree and SHALL use the main agent's shared cwd.

#### Scenario: Claude readonly worker can deliver but not write
- **WHEN** a readonly attempt runs on the Claude backend
- **THEN** its Chorus MCP calls succeed, Edit, Write and the shell are unavailable, reads outside the cwd are refused, and the attempt records `readonlyEnforcement: harness_sandbox` and `credentialIsolation: full`

#### Scenario: Claude budget cap reached
- **WHEN** a Claude attempt with `workerBudgetUsd` exits with result subtype `error_max_budget_usd`
- **THEN** the attempt fails with reason `budget_exceeded`, and the event log records the reported cost

#### Scenario: Codex readonly worker
- **WHEN** a readonly attempt runs on the Codex backend
- **THEN** the thread starts with sandbox `read-only` and the attempt records `readonlyEnforcement: harness_sandbox`

### Requirement: Budget enforcement ladder

Worker count, the per-worker timeout and the attempt count SHALL always be hard limits. The daemon SHALL terminate an attempt at `deadlineAt`. When the plan sets a token or cost budget per worker, the daemon SHALL apply the first level that is available and record it as `budgetEnforcement`:
1. `harness_native`: pass the harness's own cap (Claude `--max-budget-usd`). A result frame with subtype `error_max_budget_usd` SHALL be mapped to failure reason `budget_exceeded`. The cap MAY be exceeded by at most one model call.
2. `probe`: read usage while the attempt runs (Claude `stream_event` `message_delta` usage, enabled by `--include-partial-messages`; Codex `thread/tokenUsage/updated`), and kill the process tree when the budget is exceeded, reporting failure reason `budget_exceeded`.
3. `advisory`: no in-flight signal.

Under `advisory`, the server SHALL warn on the run and stop dispatching further attempts once the known usage exceeds the run budget.

#### Scenario: Probe stops an over-budget Codex worker
- **WHEN** a Codex attempt's live token usage exceeds the worker budget
- **THEN** the daemon kills the attempt, and the attempt fails with `budget_exceeded`

### Requirement: Writable worktree lifecycle

For a writable run, the daemon SHALL create one git worktree per worker at `<repo-root>/.chorus/swarm-worktrees/<runShort>/<workerIndex>`. Each worktree SHALL be on a new branch `chorus/swarm/<runShort>/w<workerIndex>` created from the run's base SHA. The daemon SHALL report the worker, base SHA, branch and path to the server. A redelivery, a new attempt or a daemon restart SHALL reuse the existing directory and branch, subject to the single-writer rule. The worker SHALL deliver a commit SHA reachable from its branch. Nothing SHALL be merged into any other branch by the daemon.

The daemon SHALL remove a worktree only when all of these hold:
- the server marks the worker's branch as merged by the main agent;
- the tree is clean;
- no execution is using it.

Failed, unmerged or dirty worktrees SHALL be kept, and they SHALL be listed in the run's final event as retained.

The removal SHALL hold a claim on the worktree lock from its clean check until `git worktree remove` completes. The claim SHALL NOT interrupt a live holder. A writer that tries to start during the removal SHALL see the lock as held, and SHALL wait or fail with `worktree_busy`.

#### Scenario: Two workers edit different files
- **WHEN** W1 edits `a.ts` and W2 edits `b.ts` in a writable run
- **THEN** each delivers a distinct SHA on its own branch, and neither worktree contains the other's change

#### Scenario: Failed worker's worktree is retained
- **WHEN** W2 fails after editing files
- **THEN** its worktree and branch are kept and reported as retained in the run summary

#### Scenario: Restart reuses the worktree
- **WHEN** the daemon restarts while W1's attempt 1 is running
- **THEN** the daemon reports attempt 1 as exited with reason `daemon_restart`, and the server dispatches attempt 2
- **AND** attempt 2 runs in the same worktree path and on the same branch, and no second worktree is created

### Requirement: Single writer per worktree

Each writable worktree SHALL have at most one live writer process at any time.
- **Server side.** The server SHALL NOT dispatch a new attempt of a writable worker until the previous attempt's exit has been confirmed, either by a daemon exit report or by the connection's restart reconciliation.
- **Daemon side.** Before starting an attempt in a worktree, the daemon SHALL hold the worktree lock: a lock file recording the pid and the attempt. The lock file SHALL live outside the worker-writable tree (in the repository's git common dir), SHALL be created atomically across daemon processes, and a missing lock file SHALL NOT override a live holder known to the daemon process. If the lock is held by a live process from an earlier attempt, the daemon SHALL interrupt that process and wait for it to exit. If it is still alive after the kill timeout, the daemon SHALL fail the start with `worktree_busy` and SHALL NOT start a second writer. A second start of the same attempt while it is still running (a redelivered wake) SHALL NOT start a second writer and SHALL NOT report an exit for that attempt.
- **Start state.** Under the lock, the daemon SHALL refuse to start in a tree with uncommitted or untracked changes (`worktree_dirty`; the files are kept, never stashed or reset), and SHALL refuse a HEAD that does not descend from the run's base SHA (`start_head_diverged`).
- **Late commits.** Commits made by an earlier attempt after its successor took over the lock SHALL NOT be counted as the successor's delivery. The successor SHALL start from a recorded HEAD, and its delivered SHA SHALL be checked to descend from that HEAD.
- **Delivered-SHA verification.** The daemon SHALL check a delivered commit against the `startHead` and branch it recorded for that attempt. If the server supplies a different value, the check SHALL fail (`start_head_mismatch` / `branch_mismatch`). The verify report SHALL be retried with bounded backoff on 408, 429, 5xx and network errors. The attempt's `swarm-attempts.json` entry SHALL be removed only after the verify succeeds or gets a final answer. While a delivery is still pending, every exit report, including a repeated one, SHALL return its `verify` again, so the restart reconciliation can complete a verify that did not settle. The next daemon start is the only later retry; until then the delivery stays `pending`, and finalize does not cite it.
- **Daemon git calls.** No configuration that a worker can write SHALL be able to run code in the daemon's git checks. Every git command the daemon runs SHALL:
  - pass `-c core.fsmonitor=false -c core.hooksPath=<null device> -c core.attributesFile=<null device>`;
  - drop every inherited `GIT_*` environment variable, then set `GIT_CONFIG_NOSYSTEM=1` and `GIT_ATTR_NOSYSTEM=1`.

  Some commands compare or write worktree content (status, worktree add and remove, and similar) and could run a filter driver. Before each one, the daemon SHALL read the `filter.*` configuration together with its scopes, which runs nothing. For every driver that a worker-writable scope (`local` or `worktree`) defines, the daemon SHALL override `clean`, `smudge` and `process` with the operator's global value, or with an empty value, which git treats as no filter. It SHALL also override `required` with the global value, or with `false`. The operator's own global drivers, such as git-lfs, therefore keep working.

  `status` SHALL run with `--ignore-submodules=all`. This protects the verification results; it is not an identity boundary.

#### Scenario: Delayed interrupt of the old writer
- **WHEN** attempt 1 of writable worker W stops heartbeating but its process is still alive and writing
- **AND** attempt 2 is requested
- **THEN** attempt 2 is not dispatched until attempt 1's exit is confirmed
- **AND** if the daemon cannot stop attempt 1 within the kill timeout, attempt 2 fails to start with `worktree_busy` and no two processes write the worktree at the same time

#### Scenario: Retry over a dirty tree
- **WHEN** attempt 1 of writable worker W exits leaving uncommitted changes in its worktree
- **AND** attempt 2 starts
- **THEN** attempt 2 fails to start with `worktree_dirty` and the changes stay in the worktree

### Requirement: Cancel reaches the worker process

Cancelling a run or a worker SHALL revoke the affected tokens. It SHALL also send an interrupt control for each affected live attempt. The daemon SHALL kill the attempt's process tree. A delivery that arrives after the cancellation SHALL be recorded only as a late event.

An interrupt can arrive for an attempt that the daemon has not queued or started yet, for example before its `received` report completes. The daemon SHALL record that interrupt, keyed by the attempt's own session anchor, for a bounded time. If the attempt's wake still arrives, it SHALL NOT be spawned, and it SHALL be reported as exited with reason `interrupted`.

#### Scenario: Cancel then late report
- **WHEN** worker W is cancelled while its process is finishing
- **AND** the process posts a delivery before it exits
- **THEN** the delivery is rejected (revoked token) or logged as late, and W stays `cancelled`
