## MODIFIED Requirements

### Requirement: Plan card authorisation

A run SHALL be created in one of three ways:
- **Goal request from a human user.** The user gives a goal and a budget tier. The submission counts as authorisation for the owner agent to plan and launch the run within that tier and the hard limits.
- **Detailed plan card started by a human user.** The run starts immediately, and the start counts as authorisation.
- **Plan card proposed by an agent.** The run SHALL be created in `pending_confirmation` and SHALL dispatch no worker until a human with write access to the target entity confirms it.

Changing a confirmed or pending plan from `readonly` to `writable`, or raising any budget or limit, SHALL bump the plan version and return the run to `pending_confirmation`. Project-level automatic start is not supported.

#### Scenario: Agent-proposed plan dispatches nothing before confirmation
- **WHEN** a user comments asking the main agent to plan a swarm on task T
- **AND** the agent proposes a plan card
- **THEN** a run exists in `pending_confirmation` with zero dispatched workers

#### Scenario: Raising the budget requires re-confirmation
- **WHEN** a pending plan at version 1 is edited to raise its token budget
- **THEN** the plan version becomes 2, the run stays `pending_confirmation`, and a confirmation of version 1 is rejected as stale

#### Scenario: Goal request is the authorisation
- **WHEN** a user submits the goal "review the auth module from three angles" with the Medium tier on task T
- **THEN** a run exists in `requested` with no workers, and T's assignee agent is woken with a `swarm_requested` wake
- **AND** when that agent launches a three-worker readonly plan, the run goes to `running` and dispatches without any further human confirmation

## ADDED Requirements

### Requirement: Goal request lifecycle

A goal request SHALL record the goal, the budget tier (`small`, `medium`, `large` or `unlimited`) and the requesting user. Its run status SHALL be `requested`, with no workers.

The allowed run transitions from `requested` SHALL be `running` and `cancelled`.

Only the run's main agent SHALL be able to launch it, using `chorus_swarm_launch`. The launch SHALL:
- re-check that the target is still actionable;
- validate the plan against the existing plan schema and the hard limits;
- replace any budget values in the plan with values derived from the tier;
- move the run to `running` and dispatch its workers.

A repeated launch SHALL return the same run without dispatching again.

The main agent MAY cancel a `requested` run with a reason, and the requesting user SHALL be notified.

A `requested` run that has not launched within 24 hours SHALL be cancelled with reason `request_expired`.

A `requested` run SHALL NOT appear as a pending human action.

#### Scenario: Agent cannot exceed the tier
- **WHEN** the Small tier ($1, 200 000 tokens) is requested and the agent launches two workers whose plan asks for 5 000 000 tokens each
- **THEN** the run records `budgetTokens` 200 000 and `workerBudgetTokens` 100 000, and the launch event shows the tier-derived values

#### Scenario: Only the main agent can launch
- **WHEN** an agent that is not the run's main agent calls `chorus_swarm_launch`
- **THEN** the call is rejected with `not_main_agent`, and the run stays `requested`

#### Scenario: Agent declines
- **WHEN** the main agent decides the goal cannot be split and cancels the request with a reason
- **THEN** the run is `cancelled` with that reason, and the requesting user receives a notification

#### Scenario: Request expires
- **WHEN** a request has not been launched 24 hours after it was created
- **THEN** the sweeper cancels it with `request_expired`

#### Scenario: Double submit and double launch
- **WHEN** the user submits the same request twice with one idempotency key, and the agent calls launch twice
- **THEN** exactly one run exists, and each of its workers has exactly one first attempt
