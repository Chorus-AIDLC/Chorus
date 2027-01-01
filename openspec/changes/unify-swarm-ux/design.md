# Design: Swarm visual identity, terminology and flow UX

Code baseline: `08e7c824`. In this document, `S/` means `src/components/swarm/` and `P/` means `src/app/(dashboard)/projects/[uuid]/`.

## 1. Brand vs health — two separate channels

- **Brand** answers "this is Swarm". It is static and appears only in identity positions: the menu item icon, the button icon, and the section and modal header mark.
- **Health** answers "what state is it in, and do I need to act". It always pairs an icon with text. It uses the existing calm palette: grey, blue, green and red, plus amber for attention.
- Brand colour is never used as a health tone.
- Green means only "completed" or "online", and always comes with a label. The Confirm and Start CTAs use the brand surface, not green. The current `SWARM_CONFIRM_BUTTON` has white text on `#5A9E6F`, which is 3.20:1 and fails contrast.

### Tokens (`src/app/globals.css`)

| Token | Light | Dark |
|---|---|---|
| `--swarm-fg` | `#0E6466` | `#83DED6` |
| `--swarm-surface` | `#E4F5F3` | `#143537` |
| `--swarm-border` | `#A9DCD6` | `#2A5A5C` |
| `--swarm-hover` | `#D2EEEA` | `#1B4446` |
| `--swarm-ring` | `#0E6466` | `#83DED6` |

- Light tokens go in `:root` and dark tokens in `.dark`.
- They are mapped through `@theme` to `text-swarm`, `bg-swarm-surface` and so on.
- The colours are static, so no JavaScript theme read is needed.
- Measured contrast for foreground on surface: light 6.15:1, dark 8.40:1.

### SwarmMark

- An inline SVG of three cells that share edges and are slightly offset. It is drawn with `currentColor` and has a simplified outline at 16px.
- Sizes: 16, 20 and 24px.
- It is `aria-hidden`, because the label always sits next to it.
- It replaces `Network` wherever the icon identifies Swarm. This is the complete list at `08e7c824`, from `grep -n Network`:
  - `idea-actions-menu.tsx:193,200`;
  - `use-swarm-button.tsx:215,235`;
  - `proposal-actions.tsx:181,190,209`;
  - `swarm-runs-section.tsx:146`;
  - `swarm-session-link.tsx:71`;
  - `pending-list.tsx:369` (section header) and `:396` (the `confirm_swarm_plan` action icon);
  - `agent-presence/chat/turn-band.tsx:83` (the `swarm_worker` trigger).
- The project Graph (`layout.tsx:300`) keeps `Network`. The visual-identity spec scopes "no Network" to exactly this list.

## 2. Shared components (`S/`)

- **`swarm-mark.tsx`**: `SwarmMark`.
- **`swarm-status-badge.tsx`**: `SwarmStatusBadge({ health, label, size })`, which renders an icon and label pill from `SWARM_TONE[health]`. It also exports `SwarmHealthDot`, which renders the static dot or the two-breath dot.
- **`swarm-entry-content.tsx`**: `SwarmEntryContent({ activeRun, label })`. It renders the mark and the label. When there is an active run, it adds a health dot and the progress text "Running 2/4". The Actions menu item and `UseSwarmButton` share it.
- **`swarm-health.ts`** stays the single source of derived health: `deriveSwarmHealth`, `deriveWorkerState` and the `SWARM_HEALTH_STATES` / `WORKER_STATES` enums. The presentation tables `HEALTH_PILL`, `WORKER_PILL` and `HEALTH_DOT` already exist there. This change **moves** them into `swarm-status.ts` as `SWARM_TONE` (pill, dot, segment and icon per state). It does not invent a second state model.
- The entry already shows "Swarm · Running 2/4" and a static health dot (`useSwarmAction` / `UseSwarmButton`, `use-swarm-button.tsx:9,148,199`). `SwarmEntryContent` is a **refactor** of that markup into one shared component: it adds the mark and the breathing dot, and changes no data flow.
- The unused raw `RUN` and `WORKER` class maps in `swarm-status.ts` are deleted once a grep confirms they have no callers. The current RUN map marks `requested` amber and `aggregating` purple, which contradicts the health layer.

### Status map (`SWARM_TONE`, keyed by the real health states)

| Run health (`SwarmHealthState`) | Meaning | Tone | Icon |
|---|---|---|---|
| `waiting_agent` | requested; waiting for the agent to plan | grey | `Clock` |
| `needs_confirmation` | plan waiting for confirmation | amber | `ClipboardCheck` |
| `running` | running normally | blue | `Activity` (the dot may breathe, see §3) |
| `attention` | running with a worker needing attention | amber | `TriangleAlert` |
| `finishing` | aggregating | blue | `Layers` |
| `done` | completed | green | `CircleCheck` |
| `done_with_failures` | partially failed | amber | `TriangleAlert` (+ failed count) |
| `failed` | failed | red | `CircleX` |
| `cancelled` | cancelled | grey | `Ban` |

| Worker state (`WorkerState`) | Tone | Icon |
|---|---|---|
| `queued` | grey | `Clock` |
| `running` | blue | `Activity` |
| `attention` (`retrying` / `stalled` / `offline` / `waiting_daemon`) | amber | `RotateCw` for `retrying`, otherwise `TriangleAlert` |
| `done` / `failed` / `cancelled` | green / red / grey | `CircleCheck` / `CircleX` / `Ban` |

- **Amber light foreground** changes from `#B26A00` to `#8A5300` (5.77:1 on `#FFF3E0`). The other pairs stay as they are in `swarm-status.ts`.
- **`waitReason` ownership.** The sibling `harden-swarm-dispatch-resilience` (design D1) owns the `SwarmWorker.waitReason` field, its values, the health derivation in `deriveWorkerState`, and the semantic label keys. Its values are `queued`, `executor_offline`, `main_place_pending` and `exit_confirm`. The sibling decides which `WorkerState` and `AttentionReason` each value maps to; `queued` maps to `WorkerState = "queued"`, never to attention.
- **This change only restyles.** It renders whatever `WorkerState` the sibling derives through `SWARM_TONE`, and does not branch on `waitReason` itself. The sibling's label keys say whose daemon is meant for `executor_offline`; `exit_confirm` ("waiting for the previous attempt to exit") is never rendered as offline. Any state the derivation cannot classify renders neutral grey, never amber attention. Until the field exists, the current derivation applies unchanged.
- **List-level state comes from the sibling's run-list aggregate.** The drawer runs section and the Actions menu item only have list rows (`workerCounts`), and today any `retrying` count derives `attention` (`swarm-health.ts:158`, used by `swarm-runs-section.tsx:153` and `use-swarm-button.tsx:142`). `harden-swarm-dispatch-resilience` adds a per-run aggregate to the list DTO (waiting counts by reason, and an attention count that excludes `queued`). This change consumes that aggregate in `swarm-runs-section.tsx` and `SwarmEntryContent`. When the aggregate is absent (older server), the list shows the neutral `running` tone rather than guessing attention. Acceptance: for the same run, the list row, the menu item and the run modal header show the same health state, including a run whose only non-running workers are `retrying` + `queued`.

## 3. Motion

- **Animation:** a CSS keyframe `swarm-breathe`, which scales the ring from 1 to 1.8 and fades its opacity from 0.6 to 0. Its `animation-iteration-count` is 2.
- **When it plays (one rule, matching q9 "breathe twice on entering running, then stay still"):** a dot for run R plays the animation the first time it renders R with health `running`, and only if R has not already played in this browser tab. After playing, R is recorded as played and every later render of R is static. This covers SSE refreshes, heartbeats, re-renders, reopening the Actions menu, and remounting the drawer or modal.
- **Where "played" lives:** a module-level `Set<string>` in `swarm-status-badge.tsx` keyed by `runUuid`, mirrored to `sessionStorage` (`chorus-swarm-breathed`, a JSON array capped at 200 entries). It outlives the Radix `DropdownMenuContent` / `SheetContent` unmount (`idea-actions-menu.tsx:220-226`). A full page reload in the same tab does not replay either. A new tab may play once, which is acceptable.
- **The marker is set when the animation starts**, not when it ends, so closing the menu mid-animation never causes a replay.
- **Leaving and re-entering running:** if R leaves `running` (e.g. to `attention`) and later returns to `running`, it does **not** replay. q9 asks for one breath on entering running, and attention→running is a recovery, not a new start.
- **Tests:**
  - first render of a running run plays;
  - unmount and remount (menu reopen) of the same run is static;
  - a different run plays independently;
  - attention, terminal and reduced-motion states never play.
- **When it never plays:**
  - `@media (prefers-reduced-motion: reduce)`, which forces `animation: none`, so the first frame is already the static end state;
  - attention, retrying and terminal states;
  - more than one dot per surface; worker list rows stay static.

## 4. Terminology

The canonical glossary is the spec `swarm-terminology`. The skill docs already use main agent, swarm worker and executor, and they stay the source for the en terms.

| Concept | en | zh |
|---|---|---|
| Idea/Task assignee | Assignee | 负责人 |
| Team lead role | Lead | 牵头人 |
| Swarm main agent | Main agent | 主 Agent |
| Swarm shard | Worker | 工作者 |
| Agent running a worker | Executor | 执行 Agent |
| Team `worker` role | Swarm executor | Swarm 执行 |
| Daemon | daemon | 守护进程 |
| Swarm | Swarm | Swarm |
| Executor source | Set in plan / Recommended / Default | 计划指定 / 推荐 / 默认 |
| Worker kind label | Kind | 工作类型 |

### Key changes

- **zh lead role:**
  - `projectTeam.warning*`, `chooseLead`, `noLead` and `handoffDescription`;
  - `settings.teams.emptyDescription`, `roles.product.description` and `roles.lead.name`.
- **Swarm main agent** (en "Assignee" becomes "Main agent"):
  - `swarm.agents.hint`, `agents.teamPaused`, `agents.group.assignee`;
  - `serverError.no_agent_owner`, `cancel.requestDescription`, `theAgent` and `theAgentSubject`.
  - In code, the `POOL_GROUPS` key `assignee` becomes `main` (`agent-pool-select.tsx:32,55`), and its test id changes with it.
- **Team worker role:** `settings.teams.roles.worker.*` and `swarm.agents.group.worker`.
- **Wording inside zh `swarm.*` and the swarm notifications:**
  - raw "worker" becomes 工作者;
  - 集群 becomes Swarm;
  - 智能体电脑 and Agent 电脑 become 守护进程;
  - 智能体 becomes Agent.
- **en "Tries" vs "attempt":** use "attempt" throughout.

### Guard

A new test `src/i18n/__tests__/swarm-terminology.test.ts` walks every leaf string under these exact key prefixes in both locales:

- `swarm.*`
- `notifications.types.swarm_*`
- `pending.*` keys whose name contains `Swarm` or `swarm`
- `daemonChat.triggerSwarm*`
- `settings.teams.roles.worker.*`

Before matching, it parses each string as ICU (via `@formatjs/icu-messageformat-parser`, already a transitive dependency of next-intl; verify before relying on it, otherwise a small recursive brace scanner). It **drops argument identifiers and selector keywords** (`{worker}`, `count`, `plural`, `=0`, `other`) but **recursively keeps the literal text of every plural/select branch**, because those branches are shown to users (e.g. `messages/zh.json:3165`). A variable named `worker` therefore never trips the rule, while a banned word inside a branch does. It fails in these cases:

- **zh:** the text contains `负责人`, `集群`, `智能体` or `Agent 电脑`, or `worker` as a bare Latin word;
- **en:** the text contains `Assignee` or `agent computer` (case-insensitive);
- **either locale:** the lead-role key text differs from 牵头人 / Lead.

The test also has fixture cases independent of the locale files: a positive case (a banned word inside a plural branch fails) and a negative case (`{worker}` as an argument passes).

## 5. Flow fixes (by step)

1. **Start the request**
   - **Eligibility retry lives in the shared hook.** Today a failed first fetch (`use-swarm-button.tsx:94`) sets `disabledReason = eligibility.unavailable` (`:131`), `openCreate` returns early (`:135`), and the dialog never re-fetches because it was handed `eligibility` (`swarm-plan-dialog.tsx:182`). So a dialog-level Retry is unreachable. `useSwarmAction` therefore returns `{ …, eligibilityFailed, retryEligibility }`. `retryEligibility` bumps an internal key that re-runs the eligibility effect. Both entry surfaces render it:
     - **Actions menu item:** when `eligibilityFailed`, the Swarm item stays focusable and shows "Couldn't check availability" with a sibling `DropdownMenuItem` "Retry" (mobile sheet: a sibling `Button variant="ghost"`). Retry is a separate item, never nested inside the disabled item.
     - **Standalone `UseSwarmButton`:** a `Popover` attached to the button shows the reason and a `Button` "Retry"; the popover opens on click/tap and Enter/Space, so touch and keyboard users reach it without hover.
     - After a successful retry the entry becomes enabled in place and activating it opens the plan dialog with the fresh eligibility.
     - Test: first eligibility request fails → Retry via keyboard (and via pointer) → second request succeeds → the plan dialog opens. Not merely "the dialog renders with empty eligibility".
   - Other disabled reasons (not a fetch failure): on touch, activating the item shows the reason inline; the button uses the same `Popover`. A `no_agent_owner` reason shows a link to the assign flow as a sibling element of the reason text, never inside a `Button` or `DropdownMenuItem`.
   - `swarm-plan-dialog.tsx:184-186`: if the dialog's own fetch (own-plan or a stale handed-in value) fails, it shows the same inline message with a `Button` Retry.
   - `agent-pool-select.tsx:100-103`: hide the picker only on `forbidden` or `not_main_agent`. On other errors, show an inline error with Retry; the default pool still applies.
   - **Empty pool:** when the main agent is the only candidate, show "No other agents available — every worker runs on the main agent", with links to Settings → Agents and Team.
   - **Hint text:** explain the default selection (Team Swarm executors are preselected, recommended agents are only highlighted). When this is a goal request, also explain that if the agent picks writable, only agents that can write to this repository are used.
   - **Unavailable reasons** (offline, not capable) are shown as a short inline label, not only in a tooltip.
   - **Footer:** the Start button's blocking reason moves into the footer and is always visible, including when the goal is empty. Loading the pool times out after 10 seconds, after which the default pool is allowed. The fallback never bypasses the server's candidate-pool cap (owned by `harden-swarm-dispatch-resilience`, which also changes `agent-pool-select.tsx` for the cap): the server still validates the pool, and a cap rejection is shown as a cap error ("Too many agents selected — the limit is {max}"), never as an empty pool.
2. **Confirm the plan**
   - "Cancel plan" (`swarm-plan-dialog.tsx:573`) opens an `AlertDialog`.
   - A load failure shows Retry.
   - `PlanSummary` gains a candidate-pool row and shows "Main agent" when a worker has no explicit executor.
   - **Re-confirm changes:** `harden-swarm-dispatch-resilience` owns detection and outputs the complete ordered executor-change list plus semantic keys (`executorChanges[]`, `poolAdded[]`, and `escalationKeys` drawn from `executor_changed | delegate_added | pool_added | mode | limits | budget`, per that change's interface I-4; it lands first and this change rebases onto it). This change renders that list once, in `plan-summary.tsx`, e.g. "Worker 2: Clay → Leo". It does not compute or truncate the list. Combined acceptance (owned by this change's E2E task): swapping the executors of two workers shows both changes, and a further goal-only edit keeps them visible until confirmed.
   - **Execution capability (from `harden-swarm-revocation-identity`):** that proposal supplies the attempt-level `executionCapability` values (`none` / `restricted` / `unrestricted` / missing → "unconfirmed") and their copy keys under `swarm.*`, using this glossary. This change owns where and how they render: a labelled neutral secondary chip on the attempt row in the run modal and the plan-level hint row in `PlanSummary`. Capability is an attempt attribute: it is never shown as a permanent property of the executor, nor as a presence or health tone.
   - **Budget chip:** the `enforced` / `estimate` USD chip (`plan-summary.tsx:57`) currently uses green for `enforced`, which violates "green means only completed or online". It becomes a neutral labelled secondary `Badge` ("Enforced" / "Estimate") with the existing hint text.
3. **Watch the run**
   - Run-modal load error: Retry and Close.
   - `requested` state: when the main agent is **known** offline (see §6), show "Main agent is offline — it will plan once its daemon reconnects", plus a session link. When its status cannot be seen (a non-owner viewer, presence still loading, or a fetch error), show "Waiting for the main agent to plan" without any offline claim.
   - The attention callout shows a count, e.g. "+2 more".
   - The worker status reason is shown inline under the pill on the selected worker.
   - Daemon wait copy names whose daemon it is: the main agent's or executor {name}'s.
   - **Revoked-merge:** a fetch error shows the error with Retry, and is not confused with "only the owner can allow".
4. **Summarise / finish**
   - **Aggregating** is not terminal, so `ResultPane` (`swarm-run-modal.tsx:536`) is not shown. The Progress pane shows a `finishing` banner: "All workers are done. The main agent is summarising and merging."
   - **Auto-finalized** runs are identified by the `finalized` event with `payload.auto === true` (`swarm-run.service.ts:2524`), not by an empty summary: auto-finalize writes a summary item for every accepted delivery (`:2502`). `ResultPane` shows a separate notice above the existing summary, which is kept as is: "Finalized automatically by Chorus after the main agent did not finalize within 24 hours. Chorus recorded no merges for this run." It adds: "Merging happens on the main agent's machine; if it merged work before going offline, check the repository." The copy never says "nothing was merged" and never promises that every verified commit is merged.
   - The existing `noSummary` placeholder remains only for a terminal run with an empty summary that is not auto-finalized.
   - Tests: auto-finalized with deliveries (summary items + notice), auto-finalized without deliveries (notice only, no `noSummary` placeholder), manual `partially_failed` (no notice), and aggregating (Progress banner, no Result pane).
   - Retained branches state which executor's machine they are on, and that they are not deleted automatically.
   - Conflicts get a next-step line.
   - **Decline reason (no schema change):** `cancelRun` stores one value: the agent's custom text **or** the default code (`swarm-run.service.ts:1763-1779`). So the UI shows either, never both: `cancelReason === "declined_by_agent"` (the default code) renders the localised explanation "The agent declined this request"; any other non-code value renders "The agent declined: {reason}" with the raw text, escaped. Known codes keep going through `codeLabel`. Tests: default-code decline and custom-text decline.
   - **Drawer:** a failed runs load shows an inline error with Retry instead of silently hiding. With zero runs the section stays hidden, because the entry point lives in Actions (q7).

### Merge authorisation copy (en; zh in the locale file)

- **title:** "Your call: merge work from {executor}, whose access was revoked?"
- **description:** "{worker} was done by {executor} on {branch}, and that agent's access was revoked afterwards. Other workers' branches are merged by the main agent as usual when it finalizes. This branch is only kept, never merged, unless you (the main agent's owner) allow it."
- **confirmDescription:** "If you allow it, the main agent may merge only the verified commit {sha} when it finalizes. Later commits on the branch are not merged. This cannot be undone, so review the commit's changes first."
  - "Cannot be undone" matches the current API, which has no revoke endpoint. Elaboration q5 kept owner authorisation for the exact SHA.
- **keep:** "Don't merge (keep the branch)", followed by: "If you don't merge, the branch and worktree stay on the executor's machine after finalize, and you can review them yourself."
- **`plan.modeHint.writable`** gains: "…the main agent merges verified commits on its machine before it finalizes; on a conflict it keeps the branch and reports it." (No copy promises that every verified commit is merged.)

## 6. Executor presence dot (G3)

- **Server:** `toWorkerDTO` adds `executorOnline: boolean | null`, computed in `getRunDetail` with `isEffectivelyOnline` over the executor's swarm-capable connections. Its value is `null` when unknown.
- **Client:** `ExecutorCell` accepts `online: boolean | null` and renders a small dot with a label: green "Online", grey "Offline", nothing when `null`.
- **One meaning on both sides: "has an effectively online, swarm-capable connection".** The client presence DTO (`agent-presence/types.ts:7`) has `effectiveStatus` but no capabilities, `/api/agent-connections` (`route.ts:26`) lists only the caller's own agents' connections, and a failed poll keeps stale values (`agent-presence-context.tsx:445`). A raw presence override would turn the server's Offline into Online when only a non-swarm daemon is up. So:
  - The connections DTO gains `swarmCapable: boolean` (from the connection's declared capabilities; additive field).
  - The run modal computes a live value only when presence is **loaded, its last poll succeeded, and the executor belongs to the viewer's own agents**. The live value is `true` if any of that agent's connections is effectively online **and** swarm-capable, else `false`.
  - Otherwise (non-owner viewer, presence loading, poll error, executor not in the list) the snapshot `executorOnline` is kept; if that is also `null`, nothing is shown.
  - The same rule feeds the `requested`-state main-agent hint (§5.3).
- **Rules:**
  - Missing or undeterminable data never renders as offline.
  - Terminal workers do not show the dot, so a finished worker is never painted as failed because its executor is offline now.
  - Presence is a secondary labelled attribute and is never a health tone.

## 7. Theme and verification

- Every new class uses either the `--swarm-*` tokens or the explicit light/`dark:` pairs.
- No inline-style colours, so the theme-unreachable cases do not arise.
- **Manual acceptance**, in light and dark and with reduced motion:
  - the 16px mark on a dark chip;
  - the Actions menu open with no run, with a running run, and with attention;
  - keyboard focus and hover;
  - a narrow viewport with long zh and en names;
  - a terminal state, which must be static.
- **Contrast targets:** text and badges at 4.5:1 or more; non-text marks and focus rings at 3:1 or more against neighbours.
- **shadcn components used** (all existing under `src/components/ui/`): `Button`, `Badge`, `Popover`, `AlertDialog`, `DropdownMenu`/`DropdownMenuItem`, `Sheet`, `Tooltip`. No raw `<button>`. Repair links (assign, settings, retry) are sibling elements of the reason text and never nested inside a `Button` or `DropdownMenuItem`.

### Final cross-proposal acceptance

This change's E2E task is the **final acceptance owner** for the three swarm proposals' shared surfaces. It runs only after `harden-swarm-dispatch-resilience` and `harden-swarm-revocation-identity` have both merged, and it:
- runs the terminology guard over all `swarm.*` keys, including the keys added by the two siblings;
- asserts, on the same screen, that list/menu/modal health agree; that the wait-reason labels, the re-confirm change list and the capability chip render with this change's styling; and that no Swarm surface uses `Network`;
- seeds the runs it needs: running, attention, `retrying`+`queued`, aggregating, auto-finalized with and without deliveries, failed, manual `partially_failed`, cancelled with default `declined_by_agent`, and cancelled with a custom reason.
"Rebase onto whichever lands first" still applies to code; this task is the single place where the combined result is verified.

## 8. design.pen

Use the Pencil MCP only. Pair light and dark artboards for these screens:

- **Component page:** mark sizes; entry states (idle, hover, focus, disabled, active); badge, dot and bar; role, source and presence chips; reduced-motion end state.
- **Tracker Actions:** the desktop dropdown and the mobile sheet, each with no run, running, attention, start-another and disabled-with-reason.
- **Idea drawer:** the Team section plus the runs section (none, several, success, partial failure, cancelled).
- **Plan dialog:** goal, tier, pool (recommended, online, offline, unavailable, empty); the own-plan editor; the confirm view with re-confirm; the pending card.
- **Run modal:** running, attention, requested-offline, aggregating, result variants and revoked-merge.

## 9. Risks

- **Collisions with sibling proposals** in `plan-summary.tsx`, `executor-chip.tsx`, `agent-pool-select.tsx`, `swarm-health.ts` and the locale files. Mitigation: ownership is fixed above (siblings own semantics, data and keys; this change owns layout, colour and presence); tasks rebase onto whichever sibling merges first; the glossary task lands early so sibling strings use the new terms; and the E2E task verifies the combined result after all three merge.
- **Renaming zh 负责人 for lead touches Team settings** outside swarm. Mitigation: only the lead-role keys change; assignee keys are untouched, and the guard test enforces that.
- **The motion could become noisy.** Mitigation: it plays twice, at most once per transition, is skipped entirely under reduced motion, and never runs in lists.
