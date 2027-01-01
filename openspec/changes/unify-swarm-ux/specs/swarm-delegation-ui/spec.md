## MODIFIED Requirements

### Requirement: Agent multi-select in the swarm request form

The swarm request form SHALL show an Agents multi-select to the owner of the main agent, and only to that owner. Other requesters SHALL see no selector, and their run SHALL use the default pool.

The selector SHALL list the owner's agents in groups:
1. the main agent (the target's assignee agent), labelled "Main agent" / 主 Agent, fixed and always selected;
2. Team Swarm executors (the `worker` role), labelled "Swarm executor" / Swarm 执行;
3. Team development;
4. Team review;
5. Team product;
6. other same-owner agents.

Each row SHALL show the agent's online state, swarm capability and load. Offline or incapable agents SHALL be disabled, with a short inline reason label and the full reason in a tooltip. In writable mode, agents with a mismatched repository SHALL be hidden.

Online, swarm-capable members of the Team `worker` role SHALL be preselected. No other agent SHALL be preselected; recommended agents SHALL only be highlighted. The form hint SHALL explain this default selection.

#### Scenario: Default selection
- **WHEN** the owner opens the request form, and the Team has an online, capable Swarm executor member W and a development member Leo
- **THEN** the main agent and W are selected, and Leo is listed but not selected

#### Scenario: Main agent group label
- **WHEN** a zh owner opens the request form
- **THEN** the first group is labelled 主 Agent, and neither 负责人 nor Assignee appears in the selector

#### Scenario: Non-owner requester
- **WHEN** a project editor who does not own the main agent opens the form
- **THEN** the Agents selector is not shown

### Requirement: Executor column in plan card and run modal

The plan card and the run modal's Workers table SHALL show each worker's executor with these attributes:
- avatar and name;
- Team role tag;
- assignment source: set in plan, recommended or default;
- read-only and budget enforcement level;
- for non-terminal workers, the executor's online state.

**Online state.** Online SHALL mean "has an effectively online, swarm-capable connection" on both the server and the client. The online state SHALL come from a server snapshot (`executorOnline`). Client presence SHALL override it only when presence is loaded, its last poll succeeded, and the executor is one of the viewer's own agents; the live value SHALL use the same swarm-capable rule. Otherwise the snapshot SHALL be kept. An unknown state (snapshot `null` and no valid live value, including for a non-owner viewer, while loading or after an error) SHALL render nothing rather than "offline". Online state SHALL be a labelled secondary attribute and SHALL NOT use a health tone. When a worker has no explicit executor, the plan card SHALL show "Main agent".

**Tag distinction.** The worker kind tag SHALL carry a "Kind" prefix, so that it is distinguishable from the Team role tag.

**Re-confirmation.** When a pending plan needs re-confirmation, the plan card SHALL show that and render the complete ordered executor-change list supplied by the dispatch-resilience change, naming each changed worker, for example "Worker 2: Clay → Leo".

#### Scenario: Recommended executor is labelled
- **WHEN** a worker's executor was filled by the recommendation
- **THEN** its row shows the executor's name with a "Recommended" chip

#### Scenario: Offline executor of a running worker
- **WHEN** a running worker's executor has no live connection
- **THEN** its executor cell shows a grey dot labelled "Offline", and when the executor reconnects the dot turns green without reopening the modal

#### Scenario: Only a non-swarm daemon is online
- **WHEN** a running worker's executor has an online connection that is not swarm-capable, and no swarm-capable one
- **THEN** its executor cell shows "Offline", both from the snapshot and after a live presence update

#### Scenario: Viewer is not the owner
- **WHEN** a user who does not own the executor opens the run modal and the snapshot is `null`
- **THEN** no presence dot is shown, and no "Offline" label appears

#### Scenario: Presence poll fails
- **WHEN** the presence poll errors after the modal opened
- **THEN** the executor cell keeps the server snapshot value rather than a stale live value

#### Scenario: Finished worker is not marked offline
- **WHEN** a worker has succeeded and its executor is now offline
- **THEN** no presence dot is shown for that worker

### Requirement: Worker role in Team settings

Team settings SHALL offer the `worker` role under the display name "Swarm executor" / 「Swarm 执行」, with a description stating that its members are used only as swarm executors. The internal role value SHALL stay `worker`.

#### Scenario: Add a worker member
- **WHEN** the owner adds an agent to the Swarm executor role and saves
- **THEN** the member appears under Swarm executor, and swarm request forms preselect that agent when it is online

## ADDED Requirements

### Requirement: Agent pool error and empty states

The agent multi-select SHALL be hidden only when the server answers `forbidden` or `not_main_agent`. Any other load failure SHALL show an inline error with a Retry action, while the default pool still applies.

**Empty pool.** When the main agent is the only candidate, the selector SHALL say that every worker runs on the main agent and link to agent and Team settings.

**Hint line.** The hint SHALL explain:
- that Swarm executors are preselected;
- that recommended agents are only highlighted;
- for goal requests, that a writable plan uses only agents that can write to this repository.

**Unavailable agents.** Offline and incapable agents SHALL show a short inline reason label.

#### Scenario: Executors request fails
- **WHEN** the executors request fails with a network error
- **THEN** the form shows an inline error with Retry instead of silently hiding the selector

#### Scenario: Only the main agent
- **WHEN** the owner has no other eligible agents
- **THEN** the selector shows the empty-pool message with links to settings
