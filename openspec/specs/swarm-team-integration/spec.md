# swarm-team-integration Specification

## Purpose
How Agent Team feeds swarm delegation: the Team `worker` role, Team-aware executor recommendation by worker kind and load, swarm attempts counted in agent load, the `chorus_swarm_list_executors` tool, and the rule that swarm review output is evidence rather than a Team review round.

## Requirements

### Requirement: Team worker role

Agent Team templates and project Teams SHALL support a fifth role, `worker`. Its minimum permissions SHALL be the five `:read` bits. Members of the `worker` role SHALL be candidates only for swarm execution. The server SHALL NOT use the role for orchestration, product delegation, review routing or handoff.

#### Scenario: Worker member is not routed for review
- **WHEN** a Team has agent W only in the `worker` role, and a review recommendation is requested
- **THEN** W is never returned as the reviewer

### Requirement: Team-aware executor recommendation

At propose and start time, the server SHALL fill each worker that has no executor by running `recommendSwarmExecutors` on the owner's project Team, whether or not the Idea is Team-managed.

The worker's kind selects a role pool:
- `research` → product;
- `development` → development;
- `review` → review;
- an unset kind counts as `development` for writable runs and `research` for read-only runs;
- `worker` members join every role pool.

Candidates SHALL be: the candidate pool ∩ the role pool ∩ eligible ∩ online ∩ swarm-capable for the run mode. If the role pool yields no candidate, candidates SHALL fall back to the online, capable members of the candidate pool. The worker SHALL be assigned to the candidate with the unique lowest load. A tie or no candidate SHALL assign the main agent. Each assignment SHALL add one to that agent's load for the rest of the plan. When the Team is paused, or the owner has no Team on the project, every unfilled worker SHALL get the main agent. The source of each assignment (plan, recommended or default) and its reason SHALL be recorded. A recommendation SHALL NOT change after confirmation.

#### Scenario: In-plan load accounting
- **WHEN** a writable plan has two unassigned workers, and the pool contains development members Leo (load 0) and Tom (load 1)
- **THEN** worker 1 is assigned to Leo (source `recommended`)
- **AND** Leo's load becomes 1, ties with Tom, so worker 2 is assigned to the main agent (source `default`)

#### Scenario: Paused Team
- **WHEN** the owner's Team is paused
- **THEN** every unassigned worker is assigned to the main agent with source `default`

#### Scenario: Unmanaged Idea still recommends
- **WHEN** the run's Idea is not Team-managed, but the owner has a Team on the project
- **THEN** recommendations are computed from that Team

### Requirement: Swarm attempts count toward agent load

An agent's live swarm attempts as executor SHALL count toward its liveness `activeCount`, across Team recommendation, @mention ranking and presence. The rule that an offline agent's count is zero SHALL still apply.

#### Scenario: Busy executor ranks lower
- **WHEN** B is running two swarm workers and C is idle
- **THEN** B's activeCount is 2, and C is recommended first

### Requirement: List executors tool

The main agent SHALL be able to call the read-only MCP tool `chorus_swarm_list_executors` for a target. It SHALL return the main agent's same-owner agents. For each agent it SHALL include:
- its Team roles;
- eligibility, online state, swarm and writable capability;
- its load;
- whether it is in the default pool.

It SHALL also return the per-kind recommendation and the Team state (`none`, `active` or `paused`). Any caller other than the target's main agent, or that agent's owner over REST, SHALL be rejected.

#### Scenario: No Team
- **WHEN** the owner has no Team on the project
- **THEN** the tool lists the owner's agents with `teamState: "none"` and a null recommendation

### Requirement: Swarm review output is evidence, not a review round

A swarm worker SHALL NOT post a VERDICT. Swarm review output SHALL NOT count toward the Team review round cap or re-review affinity. The skill docs SHALL state one exception: when Team review routing returns `review_orchestrator_subagent_fallback`, the orchestrator may use swarm review workers as its reviewer sub-agent and post the VERDICT itself.

#### Scenario: Pre-review swarm does not consume a round
- **WHEN** a developer runs a read-only review swarm before submitting a Task, and then a Team reviewer posts a VERDICT
- **THEN** that VERDICT counts as round 1
