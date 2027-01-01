## MODIFIED Requirements

### Requirement: Read-only enforcement ladder

For a readonly run, the daemon SHALL apply the strongest available level and record it on the attempt as `readonlyEnforcement`:
1. `harness_sandbox`: Codex thread sandbox `read-only`; Claude `--restricted` (no shell or code-running tools, file reads confined to the cwd) plus `--disallowedTools Edit Write NotebookEdit`. Claude `--permission-mode plan` SHALL NOT be used, because it rejects MCP tool calls in headless mode. A daemon self-check SHALL confirm that an MCP call succeeds under the chosen flags before declaring this level.
2. `tool_denylist`: restrict the Claude tool registry to the Chorus MCP tools plus Read, Glob and Grep, and deny the write-capable tools and Bash (`--disallowedTools Edit Write NotebookEdit Bash`). No shell is available.
3. `credential_only`: no harness restriction; only the worker credential limits Chorus writes.

The run SHALL proceed at any level. No enforcement-level warning SHALL block or interrupt the run.

The daemon SHALL also report an `executionCapability` with the attempt's levels: `none`, `restricted` or `unrestricted`. It SHALL derive the value from the backend and the chosen level:
- Claude `harness_sandbox` → `none`;
- Claude `tool_denylist` → `none`;
- Codex `harness_sandbox` (read-only sandbox, no network; shell commands run but cannot write) → `restricted`;
- `credential_only` → `unrestricted`.

The value SHALL be computed from the same posture arguments the daemon passes to the backend, so that a posture change cannot leave the label stale.

The read-only worker prompt SHALL state this capability. It SHALL instruct the worker to report tests it could not run as not run, never as passed.

A readonly run SHALL NOT create a worktree and SHALL use the main agent's shared cwd.

#### Scenario: Claude readonly worker can deliver but not write
- **WHEN** a readonly attempt runs on the Claude backend
- **THEN** its Chorus MCP calls succeed, Edit, Write and the shell are unavailable, reads outside the cwd are refused, and the attempt records `readonlyEnforcement: harness_sandbox`, `credentialIsolation: full` and `executionCapability: none`

#### Scenario: Claude budget cap reached
- **WHEN** a Claude attempt with `workerBudgetUsd` exits with result subtype `error_max_budget_usd`
- **THEN** the attempt fails with reason `budget_exceeded`, and the event log records the reported cost

#### Scenario: Claude tool_denylist worker has no shell
- **WHEN** a readonly Claude attempt falls back to `tool_denylist`
- **THEN** Bash is unavailable, and the attempt records `readonlyEnforcement: tool_denylist` and `executionCapability: none`

#### Scenario: Codex readonly worker
- **WHEN** a readonly attempt runs on the Codex backend
- **THEN** the thread starts with sandbox `read-only`, and the attempt records `readonlyEnforcement: harness_sandbox` and `executionCapability: restricted`

#### Scenario: Prompt tells the worker it cannot run tests
- **WHEN** a readonly attempt starts with `executionCapability: none`
- **THEN** the worker prompt states that code cannot be run and that tests must be reported as not run

## ADDED Requirements

### Requirement: Daemon acknowledges queued stop requests

When the daemon receives an `interrupt` control event that carries a `stopRequestUuid`, it SHALL interrupt the attempt's process tree, or determine that no live process exists for that worker and session, and then call `POST /api/swarm-runs/stop-requests/{stopRequestUuid}/ack` with its agent API key and an `outcome` of `interrupted` or `not_running`. The daemon SHALL handle repeated stops for the same attempt idempotently. It SHALL send an ACK only for an `interrupt` that carries a `stopRequestUuid`. It SHALL dispatch control events by command, with the attempt-ACK fields `startHead` and `executionCapability` both preserved. It SHALL never handle a `swarm_cleanup` or an unknown command or field as an interrupt. The server SHALL accept the ACK only from the stop request's executor agent in the same company, SHALL answer any other caller with 404, and SHALL keep the first acknowledgement time on repeated ACKs.

#### Scenario: Stop for an already-exited attempt
- **WHEN** the daemon receives a re-sent stop for an attempt whose process already exited
- **THEN** it acknowledges the stop with `not_running`, and nothing else is interrupted

#### Scenario: Cleanup command is not an interrupt
- **WHEN** the daemon receives a `swarm_cleanup` control event for a run
- **THEN** it runs worktree cleanup for that run, interrupts nothing and sends no stop ACK

#### Scenario: ACK from another agent
- **WHEN** an agent other than the stop request's executor posts an ACK for it
- **THEN** the server returns 404 and the stop request stays unacknowledged
