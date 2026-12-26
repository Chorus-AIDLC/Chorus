## ADDED Requirements

### Requirement: Swarm attempt anchor

Server and CLI anchor parsers SHALL recognise `swarm:<workerUuid>:<attempt>` (where `attempt` is a positive integer) as an explicit anchor kind `swarm`, and SHALL NOT classify it as `adhoc`. A swarm session SHALL keep `directIdeaUuid` set to the run's root Idea, so that it is grouped under that Idea in the chat UI. The scoped wake prompt for a swarm session SHALL be the worker prompt: the shard goal, the expected output, the mode, the write scope, the heartbeat and delivery instructions, and the prohibition on gate actions. The backend session id SHALL be derived from `(agentUuid, anchor)` as for other anchors, so each attempt gets a distinct backend session.

#### Scenario: Parsing
- **WHEN** `parseSessionAnchor("swarm:3f2a…:2")` is called on the server, and `parseScopedAnchor` with the same value on the CLI
- **THEN** both return kind `swarm` with worker uuid `3f2a…` and attempt 2

#### Scenario: Retry gets a fresh backend session
- **WHEN** worker W is retried from attempt 1 to attempt 2
- **THEN** the backend session ids derived from `swarm:W:1` and `swarm:W:2` differ
