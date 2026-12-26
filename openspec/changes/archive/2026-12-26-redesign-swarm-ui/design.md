# Design: simple, result-first swarm UI

Inputs: swarm research run 97dc2a13. W4's audit of the current UI was checked against the code. W1–W3 surveyed closed-source agent products, open-source agent UIs and CI/job-run UIs; their answers came from model knowledge because the read-only sandbox had no web access, so their product details are unverified but their patterns agree.

## 1. What is wrong today (W4 audit, summarised)

| Job | Today | Problem |
|---|---|---|
| Decide to use a swarm | A dialog with Simple and Advanced modes. Advanced has 13 inputs, a second goal field and a different primary verb. | Advanced is a separate mode, not a drill-down. Max workers is redundant with the shard count. The USD field moves between sections. |
| See whether it works | Overview and Workers sit on different tabs. Health is shown as 3 signal boxes inside each attempt card. | There is no single answer to "is it OK?" A stuck worker never surfaces to the header or the drawer. |
| Act on the result | `run.summary` is never rendered. Worker outputs live 4 levels deep. | No result view, and no next step. |
| Find it again | Only the Idea drawer lists runs. "Use swarm" always creates a new run. | Runs are lost, and duplicate runs get started. |
| Read it | 8 run, 7 worker, 9 attempt and 31 event statuses. The same word has different colours at different levels. Infrastructure jargon (ack, heartbeat, unreported turns, credential isolation). Three token figures that disagree. | Noise everywhere. |

## 2. Principles (patterns shared across W1–W3)

1. **The result comes first.** A finished run opens on its output, not on telemetry.
2. **One health answer.** Every level (drawer row, header, worker row) shows a single state. That state says what the user should do next.
3. **At most two disclosure levels.** Level 1 is the summary and the worker list. Level 2 is behind "Details" or "Activity". Raw logs and transcripts are never shown by default.
4. **A worker is a normal session with a parent link.** Do not embed transcripts; link to the Agent Session modal.
5. **One container, master-detail.** Use the same layout as the Agent Session modal: a list on the left and the selected item on the right. On mobile, the list drills down into the item.
6. **Calm defaults.** Four colours (grey for queued, blue for running, green for done, red for failed) plus amber, used only when the user needs to act. Show relative times; put absolute times in a tooltip.

## 3. Health state (derived on the client from existing DTOs; no server change)

`deriveSwarmHealth(run)` returns exactly one of the following.

| Health | Condition | Colour | Next step shown |
|---|---|---|---|
| `waiting_agent` | status `requested` | grey | "Waiting for {agent} to plan". Shows the time until it expires. |
| `needs_confirmation` | `pending_confirmation` | amber | Primary button: **Review plan** |
| `running` | `running`, no worker needs attention | blue | "3 of 4 done" |
| `attention` | `running`, and some worker is stalled, offline, waiting for a daemon, or retrying | amber | Callout giving the reason and a link to the worker |
| `finishing` | `aggregating` | blue | "{agent} is reviewing the results". Shows the time until auto-finalize. |
| `done` | `completed` | green | Result |
| `done_with_failures` | `partially_failed` | amber | Result, with the failed workers listed |
| `failed` | `failed` | red | Result plus the reasons |
| `cancelled` | `cancelled` | grey | The reason |

Worker states use the same five words: Queued, Running, Needs attention, Done, Failed. Each comes with one short human-readable reason in a tooltip, for example "Retried once: the daemon restarted". Attempt, liveness and enforcement codes appear only in Details.

## 4. Screens

### 4.1 "Use swarm" entry (Task, Idea, Proposal)

- If the target already has a run that is not terminal, the button becomes **Swarm · Running 2/4** (or the matching health label) and opens that run. A "Start another" item sits in the overflow menu.
- **Start dialog** has one step:
  - A Textarea labelled "What should the swarm do?"
  - A segmented budget control: Small $1 · **Medium $5** · Large $20 · Unlimited.
  - One hint line: "{agent} decides how to split the work, how many workers to use (up to 8) and whether they edit code. You can cancel at any time."
  - Primary button **Start swarm**.
  - A notice when only read-only runs are possible.
- Below that is a link, **Plan it yourself**. It expands the plan editor inside the same dialog, keeping the goal and tier. In the plan editor:
  - a mode toggle;
  - a list of workers (goal, expected output, and write scope when the mode is writable);
  - the base SHA, prefilled when available;
  - a collapsed **Limits** section (timeout, attempts, dispatch wait) with defaults filled in;
  - one estimate line: "Up to $X · Y tokens".

  Max workers is removed and derived from the list. The two USD placements are merged into one budget line with an enforced/estimate chip. The primary button stays **Start swarm**.
- A single `PlanSummary` component (goal, mode, workers, budget, limits) is shared by the run view and the pending-actions confirm dialog. The pending confirm therefore shows the full plan, not only the goal.

### 4.2 Idea drawer: "Swarms" card

- Shows at most 3 recent runs, plus **Show all**.
- Each run is one compact row: health pill · goal (one line) · segmented progress bar of worker states · "3/4 · 12m · $0.80". Cost is the budget-counted figure.
- Clicking a row opens the run view. A cancel action is in the row's overflow menu.

### 4.3 Run view (the modal, master-detail)

**Header:**
- Target title, linked.
- Health pill.
- "3 of 4 done · 12m · 41% of budget".
- A primary action that depends on the state: Review plan, Cancel, or Open {agent}'s session.

**Callout:** shown only for `attention`, `needs_confirmation` or `done_with_failures`. It gives one sentence and one action.

**Left list:**
- First item: **Result** for a finished run, or **Progress** while the run is going.
- Then one row per worker. The worker's goal (truncated) is the name; "Worker N" becomes secondary text. Each row shows one pill and the duration.

**Right pane, Result:**
- The `run.summary` items. Each item links to the worker it cites.
- For writable runs: the merged commits, any conflicts, and the worktrees that were kept.
- Actions: Copy summary · Open {agent}'s session.

**Right pane, Progress:**
- Each worker's latest progress line.
- The plan, rendered with `PlanSummary` and collapsed.

**Right pane, selected worker:**
- Goal and expected output.
- **Output**: the accepted delivery's summary, rendered as markdown, or the failure reason.
- **Open session**: opens the Agent Session modal at that worker's attempt session.
- **Details** (collapsed). Contains:
  - the attempt history, with the current attempt expanded;
  - the three signals: connection, liveness, delivery;
  - timestamps;
  - enforcement levels;
  - the token breakdown;
  - branch, SHA and worktree.

**Activity:**
- A footer toggle that opens an inline panel of notable events in plain language ("Worker 2 retried: daemon restarted").
- A **Show all events** switch reveals the raw event log, which replaces the Message board tab.

**Live updates:** keep the existing SSE replay by `afterSeq`. Do not change server contracts.

### 4.4 Notifications and pending actions

- `swarm_run_completed` and `swarm_run_auto_finalized` notifications, and the pending item, deep-link through `openSwarmRun(runUuid, { workerUuid? })`.
- Agent Session child sessions labelled "Worker N · attempt k" get a "Part of swarm: {goal}" link back to the run.

## 5. Vocabulary and formatting

- User terms: Swarm, Worker, Output, Result, Activity, Needs attention.
- Removed from default views: attempt, ack, heartbeat, unreported turns, dispatch wait, credential isolation, shard.
- Retries appear as a "Retried 1×" chip.
- One token number: `budgetCountedTokens`, shown as budget %. The full breakdown, including cache, is under Details.
- Dates are formatted with the app locale through next-intl, not the browser locale. Every string goes through i18n in en, zh, ja and ko. The pending Confirm button and the warning banners use semantic tokens with `dark:` variants.

## 6. Scope

- **Frontend only:** `src/components/swarm/*`, the pending dialog, the notification deep links and the daemon-chat back-link.
- **No server or DTO change.** All the data already exists (W4's DTO inventory). One possible exception is a client helper that maps targetTitle into the run view, if it is not already present.
- **Removed:** the three-tab layout, the per-attempt embedded transcripts, the duplicate goal field and the Max workers input.

## 7. Out of scope / follow-ups

- Re-running only the failed workers needs a server action.
- Plan-and-confirm from the simple form (show the agent's split before fan-out) changes the authorisation model, so it needs Felix to decide.
- **Read-only research workers cannot use WebSearch or WebFetch** (`--restricted` plus `dontAsk`). That is why W1–W3 had no web access. Allowing these read-only network tools for read-only workers is a separate daemon decision.
