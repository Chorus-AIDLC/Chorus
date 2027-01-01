# Swarm hardening + UX: live E2E evidence

This folder holds the evidence for idea `e8398f41` (PR #673), covering tasks `7373dbc5` (browser E2E) and `adad3c0a` (dispatch-resilience integration checkpoint).

## Environment

- **Server:** an isolated checkout server, `scripts/dev-local.sh` with PGlite on `http://localhost:8637`. It ran branch `feat/swarm-hardening-ux` at `e68a1350`, with all three proposals merged. The installed `:18637` runtime was not used.
- **Daemons:** two real `chorus daemon` processes (agents LiveA and LiveB).
  - Each ran with its own `HOME` and with `CHORUS_CLAUDE_PATH` set to [`rig/claude-stub.cjs`](rig/claude-stub.cjs).
  - The stub speaks Claude Code's stream-json, sleeps for the time given in the shard goal, then delivers through the real worker REST API with its `chw_` token.
  - In writable runs it also commits in its worktree.
  - It never calls a model.
  - Launch script: [`rig/daemon.sh`](rig/daemon.sh). LiveB serves a linked worktree of LiveA's repository, so writable delegation is allowed.
- **Browser:** Chromium (Playwright). Scripts and fixture seeders are in [`rig/`](rig/). Per-check results are in [`results.json`](results.json).

## Live daemon runs (task adad3c0a, AC1)

| Scenario | What happened |
|---|---|
| Delegated retry after the executor disconnects, within the grace period | A read-only run had one worker delegated to LiveB. At 08:50:49 LiveB's daemon and its worker were killed with SIGKILL. At 08:52:11 the heartbeat stalled; the attempt ended `timed_out` / `heartbeat_stalled` and the worker became `retrying`, `waitReason=executor_offline`, with `offlineSince` set. The daemon restarted at 08:52:40, 29 s into the 240 s grace. At 08:52:57 attempt 2 was dispatched to the same executor; it delivered at 08:53:00 and the run went to `aggregating`. |
| Queued worker past `dispatchWaitSec` | `dispatchWaitSec` was 60. The concurrency cap was lowered to 1 in the database, because plan validation only allows as many workers as `maxWorkers`. Two minutes after confirmation, worker 2 was still `pending` with `waitReason=queued` and was not failed. The list showed `attentionCount=0`. The drawer row, Actions-menu dot and run-modal header all showed `running`, in light and dark, with no callout, and the modal labelled the worker Queued. |
| `swarm_cleanup` after finalize | A writable worker on LiveB committed `1df4187` in `repo-b/.chorus/swarm-worktrees/…`; the delivery was `verified`. Main agent LiveA merged that SHA and called `chorus_swarm_finalize` with `merged`. LiveB's daemon logged `control: swarm_cleanup for run 2ffae95a…` and then `swarm worktrees: 1 removed, 0 retained`, with no restart. The server's `worktreeState` became `removed`. A separate read-only attempt running on LiveB at the same time was still `running` afterwards, and no interrupt appeared in its log. |
| Retrying + queued (live) | A run with two workers, the concurrency cap lowered to 1. Worker 2 ran on LiveB and only its stub process was killed (`kill -9`), so LiveB's daemon stayed online. The attempt failed `crashed`, and the retry waited as `retrying`, `waitReason=queued`, behind worker 1. In light and dark, the drawer row, Actions-menu dot and modal header all showed `running`, with no callout (`e2e-final.mjs`; screenshots `final-*-retrying-queued-*`). |
| Read-only HEAD drift | Two runs were started with LiveA's checkout one merge ahead of LiveB's. The run with `baseSha` pinned to LiveB's commit got `headMismatch` (expected `c46ab1d`, actual `fb0b76b`). The run without `baseSha` got a `headDivergence` with two groups. Both hints render in light and dark, with text contrast of at least 4.5:1. |

## Browser checks (task 7373dbc5, and AC3 of adad3c0a)

- **Themes and locales:** light and dark, en and zh.
  - **Actions trigger:** neutral, not swarm-coloured.
  - **Swarm menu item:** with no run, mark only; while running, mark, health dot and progress; with attention, same; with only a completed run, mark only.
  - **Mark contrast:** 6.92:1 in light and 9.59:1 in dark on the menu surface.
  - **Hover:** shows a background change.
- **Agreement across surfaces:**
  - Drawer row and modal header agree for running, attention, completed, finishing, failed, done-with-failures, cancelled and needs-confirmation.
  - The menu dot was read and matches for running, attention, needs-confirmation and finishing; with only a completed run there is no dot.
  - This includes the live retrying + queued run.
- **Requested runs:**
  - The owner sees the main-agent-offline hint.
  - A non-owner sees only the waiting label, never "offline".
- **Re-confirm dialog:**
  - It lists both swapped workers after a later edit that did not escalate.
  - A concurrent edit by the agent over MCP while the dialog is open updates the list without reopening.
  - Tested in light and dark, each on its own run with a unique goal. The script reads the topmost dialog and checks that it shows that goal. It sees exactly one change before the edit and both after (screenshots `final-*-reconfirm-before|after`).
  - The run modal's own plan card behaves the same: "Plan v2" lists one change, and after a concurrent edit it shows "Plan v3" with both changes, without reopening.
- **Presence and capability:**
  - The presence dot shows the live swarm daemon as online; a non-swarm daemon and an agent with no daemon show offline.
  - The attempt capability chip "Code execution: Cannot run code" is neutral secondary styling.
  - The wait-reason callout names the executor's daemon, with contrast of at least 4.5:1 in both themes.
- **Finish states:**
  - Auto-finalized runs show the notice, both with and without deliveries; with zero deliveries there is no `noSummary`.
  - A manual partially-failed run shows no notice.
  - Aggregating shows the banner.
  - The default decline is localised; a custom decline reason is shown verbatim and escaped.
- **Motion:**
  - Under reduced motion it is always static.
  - Otherwise the dot breathes twice (`animation-iteration-count: 2`) on first sight.
  - It does not replay when the menu reopens or the page refreshes.
- **Input and layout:**
  - Keyboard focus reaches the Swarm item, and its focused background differs from the menu surface: light `rgb(244,243,240)` on white, dark `rgb(63,58,55)` on `rgb(41,38,35)` (screenshots `final-*-keyboard-focus`).
  - Eligibility Retry works by keyboard and by touch (Pixel 7 emulation).
  - On iPhone 13, in en and zh with long agent names, the Actions sheet entry and the run sheet stay within the viewport, with no console errors.

## Full-review fixes (fe51d7d7 and later)

- Keyboard focus ring, read from computed styles in the browser: a 2px inset ring. Light `rgb(107,107,107)`: 5.33:1 against the menu and 4.80:1 against the focused item. Dark `rgb(177,168,160)`: 6.43:1 and 4.80:1. Screenshots: `screenshots/focus-ring-*`. Script: `rig/e2e-focus.mjs`.

- After Leo's external-review fixes (task ef58721f), re-checked in the browser on an isolated :8637 server built from the merged branch. In each theme, a fresh run was seeded and the Swarm item in the Actions menu was keyboard-focused:
  - the focus ring shows: light `rgb(107,107,107)`, 5.33:1 against the menu and 4.80:1 against the item; dark `rgb(177,168,160)`, 6.43:1 and 4.80:1;
  - while the menu was open and focused, every live worker was cancelled through the API; the item's text changed from "Needs attention 0/3" to "Finishing 0/3", and focus stayed on the same highlighted item.

  Screenshots: `screenshots/focus2-*-before|after`. Script: `rig/e2e-focus2.mjs`.

## Known gaps

- **Two stale failures in `results.json`:** two checks from the first scripted pass (`e2e-results.json`) are recorded as failures. The isolated server's sweeper had moved those heartbeat-less seeded runs on before the check. The same states were re-checked live and passed (see the queued and attention rows above).
- **Pre-existing, unchanged by this PR:** in dark mode the Actions dropdown shows faint drawer text behind it. `bg-popover` and the `--popover` tokens are unchanged from base.
