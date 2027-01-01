## ADDED Requirements

### Requirement: Read-only execution capability is stated honestly

For a read-only run, the plan card SHALL state that running code or tests is not guaranteed, and SHALL suggest a separate verification step when test evidence is needed.

The run modal's attempt details SHALL show each attempt's reported execution capability:
- `none`: cannot run code;
- `restricted`: limited, read-only sandbox;
- `unrestricted`: not restricted;
- missing: unconfirmed.

No surface SHALL present a worker's test claims as verified. The run modal SHALL show a fixed note next to each delivery, chosen by the attempt's reported capability:
- `none`: the worker could not run code, so test results in its report were not executed by it;
- `restricted`: the worker ran in a read-only sandbox with limited capability, and test results in its report were not independently verified by Chorus (this note SHALL NOT claim the tests were not run);
- missing: the capability is unconfirmed, and test results were not independently verified. No surface SHALL derive a passed status from a delivery's text. All strings SHALL be localised in en and zh, and SHALL be legible in light and dark themes.

#### Scenario: Confirming a read-only review plan
- **WHEN** a human opens the confirmation card of a read-only plan
- **THEN** the card states that running code or tests is not guaranteed

#### Scenario: Delivery from a worker that cannot run code
- **WHEN** a delivery's report says "all tests passed" and its attempt reported `executionCapability: none`
- **THEN** the run modal shows the delivery with the note that its test results were not executed by that worker, and no passed badge

#### Scenario: Restricted worker's test claims are not verified
- **WHEN** a delivery's report says "all tests passed" and its attempt reported `executionCapability: restricted`
- **THEN** the run modal shows the note that the worker ran in a read-only sandbox and its test results were not independently verified by Chorus, does not say the tests were not run, and shows no passed badge

#### Scenario: Older daemon reports no capability
- **WHEN** an attempt was acknowledged by a daemon that does not report execution capability
- **THEN** the attempt details show the capability as unconfirmed, and its delivery note uses the unconfirmed wording
