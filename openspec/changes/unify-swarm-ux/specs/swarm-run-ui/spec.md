## ADDED Requirements

### Requirement: Start-flow guidance and errors

**Disabled entry.** When a swarm entry is disabled, its reason SHALL be reachable without hover: inline on mobile, and by a popover on activation for the standalone button. A `no_agent_owner` reason SHALL offer a link to assign an agent, rendered as a sibling of the reason text and never nested inside a button or menu item.

**Eligibility errors.** The shared swarm action hook SHALL expose a retry for a failed eligibility check. Both the Actions menu item and the standalone entry SHALL offer Retry, reachable by keyboard and by touch. A successful retry SHALL enable the entry in place, and activating it SHALL open the plan dialog with the fresh eligibility. A failed fetch inside the open dialog SHALL also show an inline message with Retry.

**Pool cap.** The 10-second pool fallback SHALL NOT bypass the server's candidate-pool cap; a cap rejection SHALL be shown as a cap error, never as an empty pool.

**Start button.** The reason that blocks the start action SHALL be shown in the dialog footer, including when the goal is empty. Waiting for the agent pool SHALL time out after 10 seconds and fall back to the default pool.

#### Scenario: Eligibility check fails, then recovers
- **WHEN** the entry's first eligibility request errors
- **THEN** the Swarm menu item (or button popover) shows "Couldn't check availability" with Retry
- **WHEN** the user activates Retry by keyboard or touch and the second request succeeds
- **THEN** the entry becomes enabled, and activating it opens the plan dialog

#### Scenario: Eligibility fails inside the dialog
- **WHEN** the plan dialog's own eligibility fetch errors
- **THEN** the dialog shows "Couldn't check availability" with a Retry action

### Requirement: Plan confirmation safeguards

**Cancel plan.** "Cancel plan" SHALL require confirmation in an AlertDialog.

**Load failure.** A failure to load a pending plan SHALL show Retry.

**Plan summary contents.** The shared plan summary SHALL show the candidate pool. It SHALL render, once, the complete ordered executor-change list supplied by the dispatch-resilience change, without computing or truncating it. The USD budget chip SHALL be a neutral labelled badge, not green.

**Execution capability.** The attempt-level execution capability supplied by the revocation/identity change SHALL render as a labelled neutral chip on the attempt, and SHALL NOT be shown as a permanent executor property or as a presence or health tone.

#### Scenario: Two executors swapped
- **WHEN** a pending plan swaps the executors of workers 1 and 2, and is then edited again (goal only)
- **THEN** the plan summary lists both executor changes until the plan is confirmed

#### Scenario: Accidental cancel
- **WHEN** a user clicks Cancel plan on a pending plan
- **THEN** a confirmation dialog appears, and dismissing it leaves the plan pending

### Requirement: Run view guidance

**Load failure.** When the run view fails to load, it SHALL offer Retry and Close.

**Requested run, main agent offline.** For a `requested` run whose main agent is known to be offline, the view SHALL say that planning starts once the main agent's daemon reconnects. When the main agent's status cannot be determined (non-owner viewer, presence loading, or a fetch error), the view SHALL show only the waiting label and SHALL NOT claim it is offline.

**List and detail agree.** For the same run, the drawer runs row, the Actions menu item and the run view header SHALL show the same health state. List surfaces SHALL use the run-list aggregate supplied by the dispatch-resilience change; without it they SHALL fall back to a neutral state rather than attention.

**Attention callout.** The callout SHALL show the first worker needing attention and a count of the others.

**Worker reason.** The selected worker's status reason SHALL be shown inline.

**Daemon wait copy.** Wait copy SHALL name whose daemon is awaited: the main agent's or that of the named executor.

**Revoked-merge confirmation.** A load error SHALL be shown with Retry, distinct from the "only the owner can allow" message.

#### Scenario: Main agent offline while requested
- **WHEN** a user opens a requested run whose main agent has no live daemon
- **THEN** the view shows the offline hint together with the waiting label

#### Scenario: Main agent status unknown
- **WHEN** a non-owner opens a requested run
- **THEN** the view shows the waiting label and no offline hint

#### Scenario: Retrying and queued workers
- **WHEN** a running run's only non-running workers are one `retrying` and one `queued`
- **THEN** the drawer row, the menu item and the run view header show the same health, and the queued worker is not counted as attention

#### Scenario: Several workers need attention
- **WHEN** three workers need attention
- **THEN** the callout names the first one and shows "+2 more"

### Requirement: Result and merge explanation

**Aggregating.** While a run is aggregating, the progress view SHALL show that the main agent is summarising and merging.

**Auto-finalized notice.** A run whose `finalized` event has `payload.auto === true` SHALL show a separate notice in its result, while keeping the existing summary. The notice SHALL state that Chorus finalized it automatically and recorded no merges, and that merging happens on the main agent's machine. It SHALL NOT state that nothing was merged in the repository, and no swarm copy SHALL promise that every verified commit is merged.

**Summary placeholder.** The empty-summary placeholder SHALL be shown only for a terminal run with an empty summary that was not auto-finalized.

**Retained branches.** Each retained branch SHALL name the executor whose machine holds it, and state that it is not deleted automatically.

**Conflicts.** Conflicts SHALL include a next-step line.

**Agent decline.** The stored cancel reason is either the default code or the agent's custom text, never both. A run cancelled with the default `declined_by_agent` code SHALL show a localised decline explanation. A run cancelled with a custom reason SHALL show that text verbatim (escaped).

**Writable mode hint.** The writable mode hint SHALL state that the main agent merges verified commits on its machine before finalizing, and keeps and reports conflicting branches.

**Revoked-executor merge confirmation.** The confirmation SHALL state:
- which executor was revoked;
- that the other workers' branches merge normally;
- that only the verified commit SHA can be merged, and that allowing it cannot be undone;
- what happens to the branch when the user declines.

#### Scenario: Revoked executor branch
- **WHEN** the owner views a retained branch from an executor whose access was revoked
- **THEN** the dialog names that executor, explains that only the verified SHA may be merged, and offers "Don't merge (keep the branch)"

#### Scenario: Auto-finalized run with deliveries
- **WHEN** a run was finalized automatically and has accepted deliveries
- **THEN** its result shows the auto-finalized notice above the delivery summary items, and does not say that nothing was merged

#### Scenario: Auto-finalized run without deliveries
- **WHEN** a run was finalized automatically with no accepted deliveries
- **THEN** its result shows only the auto-finalized notice, and does not show the empty-summary placeholder

#### Scenario: Manual partial failure
- **WHEN** the main agent finalized a run as `partially_failed`
- **THEN** no auto-finalized notice is shown

#### Scenario: Run aggregating
- **WHEN** all workers are terminal and the run is aggregating
- **THEN** the progress view shows the summarising banner and no result pane is shown

#### Scenario: Decline with default code
- **WHEN** a request was declined with no custom reason
- **THEN** the view shows the localised decline explanation

#### Scenario: Decline with custom reason
- **WHEN** a request was declined with the reason "Out of scope for this repo"
- **THEN** the view shows that text verbatim

### Requirement: Drawer runs section load failure

When loading the Idea drawer's runs fails, the section SHALL show an inline error with Retry instead of hiding. With zero runs, the section SHALL remain hidden.

#### Scenario: Runs fetch fails
- **WHEN** the drawer's swarm runs request fails
- **THEN** a compact error row with Retry is shown in place of the section
