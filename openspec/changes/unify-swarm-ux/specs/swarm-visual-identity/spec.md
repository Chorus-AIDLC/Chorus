## ADDED Requirements

### Requirement: Swarm brand mark and tokens

The application SHALL define one Swarm brand mark, `SwarmMark`: three cells sharing edges, drawn with `currentColor`, usable at 16, 20 and 24px.

It SHALL also define brand tokens `--swarm-fg`, `--swarm-surface`, `--swarm-border`, `--swarm-hover` and `--swarm-ring`:
- for the light theme in `:root`, with foreground `#0E6466` and surface `#E4F5F3`;
- for the dark theme in `.dark`, with foreground `#83DED6` and surface `#143537`.

Wherever an icon identifies Swarm, it SHALL be the mark, in these places:
- the Idea Tracker Actions menu items (Swarm, Start another);
- the standalone swarm button (idle and active);
- the Proposal swarm menu entries;
- the Idea drawer runs header;
- the swarm session link;
- the pending list's swarm section header and its confirm-plan action;
- the daemon chat `swarm_worker` turn trigger.

The project Graph and the Team section SHALL keep their own icons. The mark SHALL always be accompanied by a text label and SHALL be hidden from assistive technology.

#### Scenario: Mark replaces the generic network icon
- **WHEN** a user opens the Idea Tracker Actions menu on an Idea that can start a swarm
- **THEN** the Swarm item shows the SwarmMark in the swarm foreground colour next to its label, and none of the places listed in this requirement uses the `Network` icon

#### Scenario: Both themes are readable
- **WHEN** the mark and the brand surface are rendered with the `.dark` class active, and again without it
- **THEN** the foreground-on-surface contrast is at least 4.5:1 in each theme

### Requirement: Brand is separate from health

The brand colour SHALL NOT be used to express a run or worker health state. Every swarm surface SHALL take its health tone and icon from one shared status map keyed by derived health:
- the Actions menu item;
- the standalone button;
- the drawer runs section;
- the run modal header, worker rows and callouts;
- the plan dialog;
- the pending list.

The map is:

| Derived health state | Meaning | Tone | Icon |
|---|---|---|---|
| `waiting_agent` | requested | grey | Clock |
| `needs_confirmation` | pending confirmation | amber | ClipboardCheck |
| `running` | running | blue | Activity |
| `attention` | needs attention | amber | TriangleAlert |
| `finishing` | aggregating | blue | Layers |
| `done` | completed | green | CircleCheck |
| `done_with_failures` | partially failed | amber | TriangleAlert |
| `failed` | failed | red | CircleX |
| `cancelled` | cancelled | grey | Ban |
| worker `queued` | queued | grey | Clock |
| worker `attention` with reason `retrying` | retrying | amber | RotateCw |

The states are the ones `deriveSwarmHealth` and `deriveWorkerState` produce. The map SHALL NOT branch on a worker's `waitReason`. The dispatch-resilience change owns how `waitReason` becomes a worker state, and `queued` becomes the `queued` worker state. A health or reason value the map does not know SHALL render with the neutral grey tone, never the amber attention tone.

Each icon SHALL be paired with translated text. The light amber foreground SHALL meet 4.5:1 on its pill background. Confirm and Start actions SHALL NOT use the green "completed" tone.

#### Scenario: Same run, same health everywhere
- **WHEN** one run is running with one worker needing attention
- **THEN** the Actions menu item, the drawer row and the run modal header all show the amber "Needs attention" tone and icon

#### Scenario: Confirm is not painted as completed
- **WHEN** a pending plan is shown with its Confirm action
- **THEN** the Confirm button uses the brand or primary styling, and green appears only on completed or online labels

### Requirement: Running indicator motion

The first time a browser tab renders a health dot for a given run whose health is plain `running`, the dot SHALL play a breathing animation exactly twice and then remain static. The tab SHALL record that run as played, keyed by run UUID, when the animation starts. The record SHALL live outside the rendering component (module state mirrored to `sessionStorage`), so it survives the component unmounting.

Any later render of the same run in that tab SHALL be static. This includes:
- data refreshes and heartbeats;
- reopening the Actions menu;
- remounting the drawer or the modal;
- returning to `running` from `attention`. Attention, retrying, aggregating and terminal states SHALL NOT animate. At most one animated dot SHALL exist per surface. Under `prefers-reduced-motion: reduce` there SHALL be no animation, and the first frame SHALL be the static end state.

#### Scenario: Breathes twice then stops
- **WHEN** a user opens the Actions menu for the first time after the Idea's run entered running
- **THEN** the Swarm menu item's dot breathes twice and then stays still, and a subsequent heartbeat refresh does not restart it

#### Scenario: Reopening the menu does not replay
- **WHEN** the user closes the Actions menu and reopens it while the same run is still running
- **THEN** the dot is static from the first frame

#### Scenario: Another run plays independently
- **WHEN** a different run on another Idea is first shown running in the same tab
- **THEN** its dot breathes twice once

#### Scenario: Reduced motion
- **WHEN** the operating system requests reduced motion and a run is running
- **THEN** the dot is static from the first frame
