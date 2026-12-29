# swarm-delegation-ui Specification

## Purpose
User-facing surfaces for swarm delegation: the agent multi-select in the swarm request form, the per-worker executor column in the plan card and run modal, the Team section on the Idea panel, and the `worker` role in Team settings.

## Requirements

### Requirement: Agent multi-select in the swarm request form

The swarm request form SHALL show an Agents multi-select to the owner of the main agent, and only to that owner. Other requesters SHALL see no selector, and their run SHALL use the default pool.

The selector SHALL list the owner's agents in groups:
1. the idea's assignee, fixed and always selected;
2. Team `worker`;
3. Team development;
4. Team review;
5. Team product;
6. other same-owner agents.

Each row SHALL show the agent's online state, swarm capability and load. Offline or incapable agents SHALL be disabled, with the reason given. In writable mode, agents with a mismatched repository SHALL be hidden.

Online, swarm-capable members of the Team `worker` role SHALL be preselected. No other agent SHALL be preselected; recommended agents SHALL only be highlighted.

#### Scenario: Default selection
- **WHEN** the owner opens the request form, and the Team has an online, capable worker member W and a development member Leo
- **THEN** the assignee and W are selected, and Leo is listed but not selected

#### Scenario: Non-owner requester
- **WHEN** a project editor who does not own the main agent opens the form
- **THEN** the Agents selector is not shown

### Requirement: Executor column in plan card and run modal

The plan card and the run modal's Workers table SHALL show each worker's executor with these attributes:
- avatar and name;
- Team role tag;
- assignment source: assigned, recommended or default;
- read-only and budget enforcement level.

Changing an executor on a confirmed plan SHALL show that re-confirmation is required.

#### Scenario: Recommended executor is labelled
- **WHEN** a worker's executor was filled by the recommendation
- **THEN** its row shows the executor's name with a "Recommended" chip

### Requirement: Team section on the Idea panel

The Idea detail panel SHALL show a compact Team section above the swarm runs to the viewer whose Team governs the Idea's project. The section SHALL show the orchestrator, the product delegate, the active or paused state with its reason, and the online count for each role. It SHALL be hidden when the viewer has no Team on the project.

#### Scenario: Paused Team is visible
- **WHEN** the owner's Team is paused with reason `orchestrator_ineligible`
- **THEN** the section shows the paused state with that reason

### Requirement: Worker role in Team settings

Team settings SHALL offer the `worker` role, with a description stating that its members are used only as swarm executors.

#### Scenario: Add a worker member
- **WHEN** the owner adds an agent to the `worker` role and saves
- **THEN** the member appears under Worker, and swarm request forms preselect that agent when it is online

### Requirement: Localised and themed

All new strings SHALL use i18n keys in both en and zh. Role chips and source chips SHALL use semantic tokens or hue-matched `dark:` variants, and SHALL render correctly in light and dark themes.

#### Scenario: Dark theme chips
- **WHEN** the run modal is viewed in dark theme
- **THEN** the role and source chips have dark variants and readable contrast
