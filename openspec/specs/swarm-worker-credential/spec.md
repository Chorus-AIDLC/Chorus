# swarm-worker-credential Specification

## Purpose
TBD - created by archiving change add-swarm-run-single-agent. Update Purpose after archive.

## Requirements

### Requirement: Per-attempt opaque worker token

On each attempt dispatch the server SHALL issue a new random opaque token with the prefix `chw_`, and SHALL store only its SHA-256 hash, together with a short display prefix, `expiresAt`, `revokedAt`, and its bindings: company, project, run, worker, attempt number and executing agent. The raw token SHALL be returned only in the dispatch payload delivered to the executing daemon connection, and SHALL NOT appear in any REST, MCP, Activity, notification or event-log response.

#### Scenario: Token never appears in readable surfaces
- **WHEN** a project member reads the run overview, its event log and the Activity stream
- **THEN** no `chw_` token value or hash is present in any response

### Requirement: Token authentication and expiry

`getAuthContext` SHALL recognise a bearer token with the `chw_` prefix. It SHALL resolve the token by its hash and accept it only when it is not revoked, not expired, its attempt is still the worker's current attempt, and the worker is not terminal. The resolved context SHALL be an agent context for the executing agent that carries a `swarmWorker` descriptor `{runUuid, workerUuid, attempt}`. Its expiry SHALL be the attempt deadline plus a grace period.

#### Scenario: Superseded attempt's token stops working
- **WHEN** attempt 1 of worker W is retried as attempt 2
- **THEN** attempt 1's token is revoked, and requests that use it return 401
- **AND** a request to a worker delivery endpoint made with that token writes one metadata-only `delivery_rejected_stale` run event, whose run, worker and attempt are resolved from the credential row; a request for an unknown hash writes nothing

#### Scenario: Revocation takes effect across instances
- **WHEN** a run is cancelled on server instance A
- **THEN** the next request made with any of that run's worker tokens to server instance B returns 401

### Requirement: Worker scope is fixed and narrow

A request authenticated with a worker token SHALL be limited to these operations, whatever the run mode:
- reading its own worker input and the run's plan;
- reading the run's target entity, its root Idea, and that Idea's Proposals, Tasks and Documents, at the executing agent's read permission level; a read of any entity outside that set SHALL be rejected with 403, even when the agent itself could read it;
- posting heartbeats and progress notes for its own attempt;
- delivering its own attempt's result.

It SHALL be rejected for any other operation, including:
- approving, rejecting or submitting proposals;
- verifying, submitting or claiming tasks;
- answering or resolving elaboration;
- creating ideas, proposals, tasks or documents;
- posting comments;
- creating, starting, confirming or cancelling swarm runs;
- reading another worker's input or deliveries.

The MCP server built for a worker token SHALL expose only the worker tools.

#### Scenario: Worker cannot read outside the run
- **WHEN** a worker of a run on task T (Idea I) calls `chorus_get_task` for a task that belongs to another Idea
- **THEN** the call is rejected with 403

#### Scenario: Worker cannot spawn
- **WHEN** a worker calls the run-propose tool or `POST /api/swarm-runs`
- **THEN** the call is rejected and no run is created

#### Scenario: Worker cannot verify the task
- **WHEN** a writable worker tries to verify the run's target task
- **THEN** the call is rejected with 403, and the task state is unchanged

### Requirement: Audit identity derives from the credential

Every action made with a worker token SHALL be attributed in Activity and in the run event log as the executing agent, with session name `<agent name> · worker <n>` and the run, worker and attempt identifiers. The attribution SHALL be derived from the credential row and never from client-supplied fields.

#### Scenario: Delivery attribution
- **WHEN** worker 2 of run R, attempt 1, delivers a result
- **THEN** the event log entry shows actor `<agent> · worker 2`, attempt 1, regardless of any name sent in the request body
