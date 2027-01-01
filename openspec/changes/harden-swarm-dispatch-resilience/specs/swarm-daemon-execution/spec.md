## ADDED Requirements

### Requirement: Executor daemons clean up after finalise

After a writable run is finalised, either by the main agent or automatically, the server SHALL send a `swarm_cleanup` control command for that run. It SHALL go to the online swarm-capable connections, on the run's execution host, of every agent that executed a worker with a branch in the run, the main agent included, except executors that are revoked for the run (whose unmerged branches are retained revoked branches). A daemon that receives the command SHALL run its worktree cleanup pass for that run only, for the receiving agent's worktrees. That pass removes merged, clean, unused worktrees and keeps the rest, and the daemon SHALL report each removal to the server.

The command SHALL be one-way (no acknowledgement) and SHALL be handled only after the target-connection check. It SHALL NOT be treated as an interrupt. Concurrent cleanup requests for different runs SHALL each run; one SHALL NOT absorb another.

If reporting a removal fails, the daemon SHALL keep a local record of it and SHALL report it again on the next cleanup pass, dropping the record only after the server accepts the report.

The command SHALL be idempotent and best-effort. An offline connection SHALL be skipped, and the cleanup at daemon start SHALL remain the fallback. A daemon that does not know the command SHALL ignore it.

#### Scenario: Executor's merged worktree is removed without a restart
- **WHEN** A finalises writable run R and merges B's verified SHA for worker 2
- **THEN** B's online daemon receives `swarm_cleanup` for R, removes worker 2's worktree, and reports it as `removed`

#### Scenario: Failed removal report is retried
- **WHEN** B removes worker 2's worktree but the `removed` report fails with a network error
- **THEN** B keeps a record and reports `removed` again on its next cleanup pass

#### Scenario: Cleanup never interrupts
- **WHEN** a daemon receives `swarm_cleanup` for run R while it runs a swarm attempt of run R
- **THEN** the attempt keeps running, and only merged, unused worktrees of R are removed

#### Scenario: Revoked executor is not sent cleanup
- **WHEN** a writable run R is finalised and executor B is revoked for R
- **THEN** no `swarm_cleanup` is sent to B, and B's retained revoked branch is kept

#### Scenario: Offline executor cleans up on restart
- **WHEN** B is offline when R is finalised
- **THEN** no command is delivered to B, and B's next daemon start removes the merged worktree

### Requirement: Repository identity is recomputed on reconnect

The daemon SHALL compute the `gitCommonDir` it reports for its served cwd each time it opens or reopens its server connection, not only at process start.

#### Scenario: Repository recreated while the daemon runs
- **WHEN** the repository at the daemon's cwd is deleted and cloned again while the daemon keeps running
- **AND** the daemon reconnects
- **THEN** the connection reports the new clone's `gitCommonDir`

### Requirement: Read-only attempts report their HEAD

When the daemon acknowledges a read-only attempt, it SHALL include the HEAD commit of the worker's runtime cwd, or null when the cwd is not a git repository.

#### Scenario: Read-only ack carries HEAD
- **WHEN** a daemon whose cwd is a git repository at commit def5678 starts a read-only attempt
- **THEN** its ack reports `startHead` def5678
