## ADDED Requirements

### Requirement: Canonical swarm and Team glossary

User-facing strings SHALL use these terms:

| Concept | en | zh |
|---|---|---|
| Idea/Task assignee | Assignee | 负责人 |
| Team lead role | Lead | 牵头人 |
| Swarm main agent | Main agent | 主 Agent |
| Swarm shard | Worker | 工作者 |
| Agent running a worker | Executor | 执行 Agent |
| Team `worker` role | Swarm executor | Swarm 执行 |
| Local agent process | daemon | 守护进程 |
| The feature | Swarm | Swarm |
| Executor source | Set in plan / Recommended / Default | 计划指定 / 推荐 / 默认 |

The internal role enum `worker`, the API fields and the MCP tool names SHALL remain unchanged.

#### Scenario: Lead and assignee are distinguishable in zh
- **WHEN** a zh user views an Idea's assignee and the project Team's lead role
- **THEN** the assignee is labelled 负责人 and the lead role is labelled 牵头人

#### Scenario: Swarm main agent is never called assignee
- **WHEN** a user opens the swarm request form's agent pool
- **THEN** the fixed first group is labelled "Main agent" / 主 Agent

#### Scenario: Daemon wording
- **WHEN** a swarm worker waits because an executor's daemon is offline
- **THEN** the zh copy says that executor's 守护进程 is offline, and does not use 智能体电脑 or Agent 电脑

### Requirement: Terminology guard test

A unit test SHALL walk every leaf string, in both locales, under exactly these key prefixes:
- `swarm.*`;
- `notifications.types.swarm_*`;
- the `pending.*` keys whose name contains `swarm` (case-insensitive);
- `daemonChat.triggerSwarm*`;
- `settings.teams.roles.worker.*`.

Before matching, it SHALL parse each string as ICU, drop argument identifiers and selector keywords (for example `{worker}`, `count`, `plural`, `=0`, `other`), and keep the literal text of every plural/select branch, recursively. It SHALL fail when that text matches one of these:
- zh: 负责人, 集群, 智能体, Agent 电脑, or `worker` as a bare Latin word;
- en: `Assignee`, or `agent computer` (case-insensitive).

It SHALL also fail when the lead-role display name differs from Lead / 牵头人.

#### Scenario: Placeholders are ignored
- **WHEN** a zh swarm string contains the placeholder `{worker}`
- **THEN** the terminology test does not treat it as a bare Latin `worker`

#### Scenario: Banned word inside a plural branch
- **WHEN** a zh swarm string is `{count, plural, other {# 个集群}}`
- **THEN** the terminology test fails, because plural branch text is checked

#### Scenario: Legacy en term
- **WHEN** an en swarm string says "your agent computer is offline"
- **THEN** the terminology test fails

#### Scenario: Regression is caught
- **WHEN** a contributor adds a zh swarm string containing 集群
- **THEN** the terminology test fails and names the offending key
