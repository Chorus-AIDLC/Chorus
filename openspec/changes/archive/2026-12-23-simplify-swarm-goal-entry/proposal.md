## Why

Felix tested swarm phase 1 and found the plan card too heavy. Before anything runs, it makes the user fill in shards, mode, worker counts, timeouts and budgets. He wants the swarm to be a YOLO-style choice instead. The user states the goal in plain language and picks a budget. The agent that owns the work then configures the swarm itself and starts it with its own tools, the same way conversational Idea creation hands the work to an agent (Idea comment b8d6457f, 2026-12-22).

Elaboration round 2 (2026-12-23) settled four points, all on the recommended option:
- Submitting the goal is the authorisation.
- The agent decides between read-only and writable.
- Budget comes as three tiers plus an unlimited option.
- The detailed plan card stays, but moves behind an "Advanced" section. Agent-proposed plans still wait for human confirmation.

## What Changes

- **Goal request.** "Use swarm" now opens a simple form with two fields: the goal (free text) and a budget tier (Small, Medium, Large or Unlimited; Medium is the default). Submitting creates a run in a new `requested` status. The run has no workers yet, and it records the goal, the tier and the requesting user as the authoriser. The idempotency key is used as it is today.
- **Owner wake.** Creating a request wakes the target's owner agent in that agent's resolved wake anchor. The owner agent is resolved by the existing `resolveSwarmOwner`: the Task assignee for a Task, the Idea assignee for an Idea or Proposal. The wake uses a new `swarm_requested` notification. Its prompt tells the agent to plan the shards, choose the mode, and launch the run with the new tool, or decline with a reason.
- **Agent launch tool.** The new tool `chorus_swarm_launch({ runUuid, plan })` is available only to the run's main agent, and only while the run is `requested`. The server:
  - validates the plan with the existing schema;
  - overrides the plan's budget fields with values derived from the tier, so the agent cannot raise the budget;
  - enforces the existing hard limits (at most 8 workers, timeout, attempts, dispatch wait);
  - moves the run `requested → running` and dispatches it, with no human confirmation, because the user's request already authorised it.

  The tool is idempotent: a second launch returns the same run.
- **Decline and expiry.** The main agent may cancel a `requested` run with a reason; the requesting user is notified. A request that has not launched within 24 hours is cancelled with reason `request_expired`.
- **UI.** The simple form is the default view, and the existing plan card moves under a collapsed "Advanced" section, unchanged. The drawer and the modal show `requested` as "Waiting for the agent to plan", with a cancel action. A `requested` run is not a pending human action.
- **Unchanged.** User-started detailed runs (Advanced), agent-proposed plans (`pending_confirmation` and confirmation), workers, credentials, daemon execution, completion and finalize all stay as they are.
- **Docs.** `docs/MCP_TOOLS.md` and the develop skill docs in every tree describe the `swarm_requested` wake and `chorus_swarm_launch`.

## Capabilities

### Modified Capabilities

- `swarm-run`: a new `requested` status and transitions; goal-request authorisation; `chorus_swarm_launch`; budget tiers; request expiry.
- `swarm-run-ui`: the simple goal and budget form becomes the default entry, with the detailed plan card under Advanced; `requested` state display.

## Impact

- **Prisma:** `SwarmRun` gains `requestGoal String?` and `budgetTier String?`, plus a migration. Plan columns hold placeholders until launch.
- **Server:** `swarm-run.types.ts` (status, transitions, tier table, request schema); `swarm-run.service.ts` (`requestRun`, `launchRequestedRun`, cancel by the main agent while `requested`, expiry in the sweeper); `POST /api/swarm-runs` accepts `{ request: { goal, budgetTier } }`; a new MCP tool plus a permission-map entry; the `swarm_requested` notification action, turn trigger and wake prompt in `cli/prompts.mjs` and the Hermes mirror.
- **UI:** `SwarmPlanDialog` (simple and advanced), drawer and modal status labels, and i18n in all four locales.
- **No change** to worker credentials, the daemon or worktrees.
