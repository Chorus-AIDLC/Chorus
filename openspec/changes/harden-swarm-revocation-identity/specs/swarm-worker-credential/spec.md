## ADDED Requirements

### Requirement: Worker context carries a server-asserted identity receipt

The worker context, via REST `GET /api/swarm-worker/context` and the MCP worker context tool, SHALL include an `identity` block. Its values come from the run and from the attempt that the authenticated credential resolves to:
- `mainAgentUuid`;
- `executorAgentUuid`, taken from the attempt's executor snapshot, which SHALL equal the authenticated agent;
- optional display names;
- `delegated`, true when the executor is not the main agent;
- the raw `kind`, kept as null when unset;
- `effectiveKind`;
- `executorSource`;
- `recommendReason`.

The block SHALL NOT include API keys, tokens, owner contact details or the candidate pool. It SHALL NOT change the worker's permissions. Values sent by the client SHALL NOT influence it.

#### Scenario: Delegated worker proves its delegation
- **WHEN** worker 2 of A's run, executed by B with source `recommended`, reads its context
- **THEN** the identity block shows A as main agent, B as executor, `delegated: true`, `executorSource: recommended` and the recommend reason

#### Scenario: Self-executed worker
- **WHEN** A executes its own worker
- **THEN** the identity block shows `delegated: false`

#### Scenario: REST and MCP agree
- **WHEN** the same worker token reads its context through REST and through MCP
- **THEN** both return the same identity block

#### Scenario: Unset kind stays null
- **WHEN** a worker has no kind set in the plan
- **THEN** `kind` is null and `effectiveKind` holds the inferred value
