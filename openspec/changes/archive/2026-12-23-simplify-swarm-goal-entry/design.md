# Design: goal-based swarm entry

## 1. Flow

```
user: "Use swarm" → goal + tier → POST /api/swarm-runs {request:{goal,budgetTier}, idempotencyKey}
  server: requestRun → SwarmRun(status=requested, requestGoal, budgetTier, createdBy=user)
          event request_created; notification swarm_requested → main agent (wake anchor)
agent (woken in task:<uuid> / Idea session):
  reads goal + target context → decides shards, mode, writeScope, baseSha (writable)
  → chorus_swarm_launch({runUuid, plan})      or   chorus_swarm_cancel({runUuid, reason})
  server: launchRequestedRun → tier budget applied → requested→running → dispatchPending
  agent ends turn; later woken by swarm_run_completed as today
```

## 2. Data

`SwarmRun` gains two nullable columns: `requestGoal String?` (up to 4000 characters) and `budgetTier String?`, which is one of `small | medium | large | unlimited`. A `requested` run has no workers. Its NOT NULL plan columns are filled with placeholders:

| Column | Placeholder |
|---|---|
| `mode` | `readonly` |
| `maxWorkers` | `SWARM_LIMITS.maxWorkers` |
| `workerTimeoutSec` | default |
| `goal` | `requestGoal` |

`launchRequestedRun` overwrites all of them. `planVersion` stays 1 until the launch, which sets it to 2, and `confirmedVersion` becomes 2. This keeps the existing start-time re-check helpers usable.

## 3. Budget tiers (`SWARM_BUDGET_TIERS` in swarm-run.types.ts)

| Tier | Run USD | Run tokens |
|---|---|---|
| small | 1 | 200 000 |
| medium (default) | 5 | 1 000 000 |
| large | 20 | 4 000 000 |
| unlimited | — | — |

At launch, `deriveTierBudgets` runs with `n = plan.workers.length` and `a = plan.maxAttemptsPerWorker`:
- `budgetTokens` = the tier's run tokens;
- `workerBudgetTokens` = floor(tokens / n);
- `workerBudgetUsd` is a per-attempt cap, because every attempt gets the worker's USD budget. The tier's USD is therefore split over every attempt that can run. First the attempts are clamped: `a' = max(1, min(a, floor(usd / (n × 0.05))))`, and the run stores `a'` as `maxAttemptsPerWorker`. Then `workerBudgetUsd` = max(0.05, floor(usd × 100 / (n × a')) / 100). This keeps n × a' × workerBudgetUsd within the tier's USD. With these tiers and at most 8 workers, the clamp only bites for Small with 8 workers (a' ≤ 2).

For `unlimited`, all three budgets are null and the plan's attempts are kept, which leaves only the hard limits. Any budget values in the agent's plan are ignored. The run event records the tier and the derived values.

## 4. Status machine

`RUN_STATUSES` gains `requested`, and `RUN_TRANSITIONS.requested = ["running", "cancelled"]`.

- `requested` is not terminal, has no attempts, and is never swept for attempts.
- The sweeper's new expiry rule applies when `status = requested` and `createdAt < now - 24h`. It cancels the run with reason `request_expired`, appends an event and notifies the creator.

## 5. Contracts

- `requestRun(auth, {targetType, targetUuid, request:{goal, budgetTier}, idempotencyKey})` runs only for users.
  - It reuses `resolveSwarmOwner`, `requireEntityAccess(editor)` and `assertActionable`.
  - It is idempotent on the key.
  - It appends a `request_created` event, then calls `notificationService.createReturningTurn` with action `swarm_requested` to `mainAgentUuid` and session `mainSessionId`. `wakeNotificationUuid` is deterministic from the run uuid.
  - It returns the run detail.
- `launchRequestedRun(auth, runUuid, rawPlan)` runs only for the main agent, under `lockRun`.
  - If the status is `running`, or the run has otherwise already been launched, it returns the current detail; this is the idempotent replay. Any other non-`requested` status fails with `invalid_transition`.
  - It re-checks that the target is still actionable. If it is not, it cancels the run with `target_not_actionable`.
  - It parses the plan with `parsePlan`, applies the tier budgets, creates the workers, sets `requested → running` and `dispatchWaitStartedAt`, appends a `launched` event with the plan payload, tier and derived budgets, and then calls `dispatchPending` after commit.
- `cancelRun` additionally allows the main agent to cancel its own `requested` run, with an optional `reason`. The default reason is `declined_by_agent`. The creator is notified.
- **MCP:** `chorus_swarm_launch` with `{runUuid, plan}` and permission `task:write`. Ownership is checked in the service. It is not available to workers; the worker allow-list is unchanged.
- **REST:** `POST /api/swarm-runs` routes a body with `request` to `requestRun`, and keeps the existing `plan` behaviour (user start, or agent propose).
- **Wake prompt** (`cli/prompts.mjs` `swarm_requested`, mirrored byte for byte in Hermes `prompts.py`, with a parity fixture). It states the goal, tier, target and run uuid, and instructs the agent to:
  - read the target;
  - split the work only if the shards have a clear input, output and aggregator;
  - choose readonly for research or review, and writable with baseSha set to the current HEAD and non-overlapping writeScopes for code;
  - call `chorus_swarm_launch` and end the turn;
  - or call `chorus_swarm_cancel` with a reason when the goal should not be parallelised;
  - never merge into the main branch itself.
- **Pending actions:** a `requested` run produces no item.

## 6. UI

`SwarmPlanDialog` gets a `view` with two values, `simple` (default) and `advanced`.

- **Simple view:**
  - a `Textarea` for the goal (required);
  - a `RadioGroup` (or `Select`) of the four tiers, each showing its USD amount, with Medium preselected;
  - the hint "The agent decides how many workers, read-only vs writable, and timeouts; worker count ≤ 8 and timeouts are always enforced";
  - a Submit button that creates the request with one idempotency key for the life of the dialog.
- **Advanced:** a `Collapsible` that contains the existing plan card unchanged. The confirm mode for agent-proposed plans stays as it is.
- **Status display:** the drawer and the modal show `requested` as "Waiting for the agent to plan" (`swarm.runStatus.requested`), together with the goal and tier, and the cancel action.
- **i18n:** en, zh, ja and ko. Both themes are supported.

## 7. Risks

| Risk | Mitigation |
|---|---|
| The agent tries to escape the budget the user chose | The tier is stored on the run. Launch overwrites the budget fields, and the event logs the derived values. |
| The agent launches a huge writable fan-out | `SWARM_LIMITS.maxWorkers` (8) is still enforced. The agent never merges to main. The Task still goes through the human verify gate. |
| The owner agent is offline | The request waits, and the wake arrives through the normal pending-turn backfill. The request expires after 24 hours. |
| A double submit | The idempotency key makes it one request. A second launch returns the same run. |
