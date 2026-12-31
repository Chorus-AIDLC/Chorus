# daemon-agy-backend Specification

## Purpose
TBD - created by archiving change add-agy-plugin-daemon-backend. Update Purpose after archive.

## Requirements

### Requirement: Headless agy wake

When the resolved backend is `agy`, the daemon SHALL wake the local Antigravity CLI headlessly with `agy --input-format stream-json --output-format stream-json`, writing the prompt to stdin as one `{"event":"user","message":{"content":<prompt>}}` line and closing stdin.
- The prompt SHALL NOT appear in the process arguments.
- The child environment SHALL carry `CHORUS_DAEMON_HEADLESS=1`, `CHORUS_URL`, `CHORUS_API_KEY` and `CHORUS_AGENT_PROFILE`.
- The executable SHALL be resolved without a shell, honoring a `CHORUS_AGY_PATH` override.
- A missing executable SHALL fail the wake visibly without crashing the daemon.

#### Scenario: New wake spawns headless agy

- **WHEN** the daemon wakes the agy backend for an anchor with no recorded conversation
- **THEN** it spawns `agy` in stream-json input/output mode with the prompt on stdin, and the child env contains `CHORUS_DAEMON_HEADLESS=1`

#### Scenario: Missing agy fails visibly

- **WHEN** no `agy` executable can be resolved and `CHORUS_AGY_PATH` is unset or invalid
- **THEN** the wake resolves without spawning, logs a visible error, and the daemon keeps running

### Requirement: Conversation anchoring and resume

The daemon SHALL capture `conversation_id` from the stream's `init` or `result` event and SHALL persist an anchor→conversation-id map. Later wakes for the same anchor SHALL resume with `--conversation <id>`, and the daemon SHALL never use `-c`/`--continue`. Persistence failures SHALL degrade to a fresh conversation, with a log entry.

#### Scenario: Same idea resumes its conversation

- **WHEN** a second wake fires for an idea whose agy conversation id was recorded
- **THEN** the daemon passes `--conversation <recorded-id>`

### Requirement: Permission mode, transcript, wake errors and session sync

The permission mode SHALL map to agy flags so that a headless turn never blocks on approval: `yolo` maps to `--dangerously-skip-permissions`, and the restricted `chorus` posture runs without that flag and sets `CHORUS_PERMISSION_MODE=chorus`, so the plugin's PreToolUse hook auto-approves only Chorus MCP calls, `read_file` and `send_message` only from a subagent to its own root conversation, and denies everything else. The default SHALL be yolo.
- Transcript and token usage SHALL be derived from `step_update` and `result` events.
- A non-SUCCESS status or an authentication failure SHALL surface as a wake error with source `agy`.
- `chorus agents run agy` sessions SHALL sync to Chorus through a session-sync adapter.
- The server SHALL accept `agy` as a daemon client type and show it in presence and in the install guide, in all locales.

#### Scenario: Failed run surfaces a wake error

- **WHEN** headless agy exits with a `result.status` other than `SUCCESS`
- **THEN** the daemon records a wake error with source `agy` that is visible on the idea

#### Scenario: agy appears as a supported client

- **WHEN** a daemon registers with client type `agy`
- **THEN** the server accepts it, and the presence UI shows the agy label in en/zh/ja/ko
