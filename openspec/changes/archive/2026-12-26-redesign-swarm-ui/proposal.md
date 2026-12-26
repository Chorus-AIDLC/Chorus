## Why

Felix found the swarm UI "complex and hard to use" and asked for a redesign that is simple by default but still lets him expand run details when needed (swarm request 97dc2a13). The swarm research run 97dc2a13 audited the current UI and surveyed comparable products:
- the result is never shown;
- the run's health is spread across three signal boxes;
- runs are hard to find again;
- the plan dialog's Advanced mode is a second form rather than a detail view;
- default views are full of infrastructure jargon and too many statuses.

## What Changes

- **Health state.** One derived health state is shown everywhere (drawer row, header, worker row). Each state names the next step, and only four calm colours are used, plus amber when the user must act.
- **Start dialog.** A single dialog with the goal and budget tier. "Plan it yourself" expands inside the same dialog and no longer replaces the simple form. Max workers is removed, and there is one budget/estimate line.
- **Existing runs.** "Use swarm" opens the target's active run instead of always starting a new one.
- **Run view.** It becomes master-detail, like the Agent Session modal:
  - a Result (or Progress) item followed by the worker list on the left;
  - the selected item on the right, showing output first;
  - attempts, signals, timestamps, enforcement and tokens under Details;
  - a link to the worker's session instead of an embedded transcript;
  - an Activity panel, with "show all events", instead of the Message board tab.
- **Shared PlanSummary.** One component used by the run view and the pending-confirm dialog.
- **Deep links.** Notifications and pending items open the run. Worker sessions link back to their swarm.
- **Formatting.** Dates use the app locale. All strings are i18n'd in 4 locales. Light and dark themes are both supported.

## Capabilities

### Modified Capabilities

- `swarm-run-ui`: the drawer summary, run modal, plan card and pending items are redesigned; the redaction boundary and localisation are kept.

## Impact

- **Frontend:** `src/components/swarm/*`, pending-list swarm dialog, notification-popup deep links, daemon-chat swarm back-link, and `messages/*.json`.
- **Server and daemon:** no change.
- **Tests:** the swarm UI tests are rewritten around the health derivation and the new layout.
