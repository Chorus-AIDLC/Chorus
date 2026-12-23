## MODIFIED Requirements

### Requirement: Use swarm plan card on Task, Idea and Proposal

The Task detail panel, the Idea detail panel actions menu and the Proposal page actions SHALL offer a "Use swarm" action to users with write access to the entity.

By default the action SHALL open a simple form with two fields:
- **Goal:** free text, required.
- **Budget tier:** Small, Medium, Large or Unlimited, each shown with its USD amount. Medium SHALL be preselected.

The form SHALL state that the owner agent decides the number of workers, the mode and the timeouts, and that the hard limits still apply. Submitting the form SHALL create a goal request, using one idempotency key for the life of the dialog.

The detailed plan card SHALL remain available under a collapsed "Advanced" section. The plan card covers:
- the shards, each with a goal, an expected output and, when the run is writable, a write scope;
- the mode;
- `maxWorkers`, the timeout, `maxAttemptsPerWorker` and `dispatchWaitSec`;
- the budget;
- the base SHA when the run is writable.

The plan card SHALL label the enforceable limits separately from the estimated cost. A Claude USD cap SHALL be labelled as enforced but possibly exceeded by one model call. A USD budget that cannot be enforced SHALL be labelled as an estimate. Submitting the plan card SHALL start the run immediately, with an idempotency key.

An agent-proposed plan card in `pending_confirmation` SHALL open in the same dialog with a Confirm action.

#### Scenario: Simple goal request
- **WHEN** a user opens Use swarm on task T, types a goal, keeps the Medium tier and clicks Submit
- **THEN** one run is created in `requested` with no workers, and the drawer shows it as waiting for the agent to plan

#### Scenario: User-started run
- **WHEN** a user expands Advanced, fills a two-shard readonly plan on task T and clicks Start
- **THEN** one run is created in `running` with two dispatched workers

## ADDED Requirements

### Requirement: Requested runs are shown as waiting for the agent

The Idea drawer swarm section and the swarm run modal SHALL show a `requested` run as "Waiting for the agent to plan", together with its goal and budget tier and an action to cancel it. A `requested` run SHALL NOT create a pending-actions item. All new strings SHALL be translated in every locale, and every new surface SHALL render correctly in both themes.

#### Scenario: Waiting state
- **WHEN** a goal request exists and the agent has not launched it yet
- **THEN** the drawer row shows the waiting label, the goal and the tier, and the pending actions view shows nothing for it
