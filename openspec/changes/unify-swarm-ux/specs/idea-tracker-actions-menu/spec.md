## ADDED Requirements

### Requirement: Swarm item identity in the Actions menu

The Swarm entry SHALL remain inside the Tracker Actions menu, and the Actions trigger SHALL NOT be recoloured for Swarm.

The Swarm item SHALL use the shared Swarm entry content:
- the SwarmMark;
- the label;
- when a non-terminal run exists, a health dot and short progress text, for example "Running 2/4", taken from the shared status map.

The "Start another" item SHALL use the same mark. With the menu open, the Swarm item SHALL be recognisable at a glance in both themes, on the desktop dropdown and on the mobile sheet. The existing availability, busy and disabled-reason behaviour SHALL be preserved.

#### Scenario: Active run in the menu
- **WHEN** a user opens Actions on an Idea with a running swarm at 2 of 4 workers done
- **THEN** the Swarm item shows the mark, a blue running dot and "Running 2/4", and selecting it opens that run

#### Scenario: Menu closed
- **WHEN** the Actions menu is closed
- **THEN** the Actions trigger looks as it does for any other Idea, with no swarm colouring
