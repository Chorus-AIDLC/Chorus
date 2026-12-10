# agy-plugin-templates Specification

## Purpose
TBD - created by archiving change add-agy-plugin-daemon-backend. Update Purpose after archive.

## Requirements

### Requirement: agy-native Chorus plugin asset set

Chorus SHALL ship an Antigravity CLI plugin. Its source location SHALL be the one recorded by the packaging decision in design.md (default `public/agy-plugin/`). The plugin SHALL use agy's documented plugin layout: a `plugin.json` manifest named `chorus`, plus `hooks.json`, `skills/`, `agents/`, `rules/` and `scripts/`. The plugin SHALL NOT ship `mcp_config.json`, because agy does not expand environment variables in MCP configs; the Chorus MCP server is registered globally by the installer. A `manifest.txt` SHALL list every asset the installer fetches. The plugin SHALL pass `agy plugin validate --strict`. Its AI-DLC skills SHALL be kept at parity with the shared skill docs through the existing host-skill parity tests.

#### Scenario: Plugin validates strictly

- **WHEN** `agy plugin validate --strict` runs against the assembled plugin directory
- **THEN** it reports no errors or warnings

#### Scenario: Skills stay at parity

- **WHEN** a shared AI-DLC skill doc changes and the agy copy is not updated
- **THEN** the host-skill workflow parity test fails and names the agy surface

### Requirement: Lifecycle hooks follow agy's JSON hook contract

Every hook script SHALL read agy's JSON payload from stdin, using `conversationId` as the session key and `rootConversationId` to tell the main agent from subagents. It SHALL write a valid JSON object to stdout and exit 0 even when Chorus is unreachable. Context SHALL be emitted as `injectSteps[].systemMessage`. PreToolUse handlers SHALL return `{"decision":"allow"}`, except under `CHORUS_PERMISSION_MODE=chorus`, where they SHALL return `{"decision":"auto_approve"}` for Chorus MCP calls, `read_file` and `send_message` only from a subagent to its own root conversation and `{"decision":"deny"}` for every other tool. Without jq, the posture SHALL fail closed: a `call_mcp_tool` call is auto-approved only when the payload carries exactly one `ServerName` key, whose value is `chorus`. The scripts SHALL be Bash 3.2 compatible, SHALL keep state under `$PLUGIN_DATA` (or `CHORUS_STATE_DIR`), and SHALL NOT write into the read-only plugin root.

#### Scenario: SessionStart injects checkin context

- **WHEN** an agy conversation starts with the plugin enabled and Chorus reachable
- **THEN** the SessionStart hook outputs an `injectSteps` system message containing the Chorus checkin and the resolved spec mode

#### Scenario: Subagent SessionStart does not repeat the main checkin

- **WHEN** SessionStart fires with `conversationId` different from `rootConversationId`
- **THEN** the hook injects only sub-agent context (its Chorus session), not the full checkin

#### Scenario: Chorus unreachable degrades silently

- **WHEN** any hook runs and the Chorus API call fails
- **THEN** the hook still prints valid JSON (`{}` or `{"decision":"allow"}`) and exits 0, and the agy turn continues

### Requirement: Chorus tool reminders and sub-agent session tracking

PostToolUse hooks matching Chorus MCP calls SHALL emit the same submit-proposal, submit-for-verify and verify-task follow-up reminders as the Claude Code plugin. Lazy calls arrive as `call_mcp_tool` with `ServerName` `chorus`, and eager calls as `mcp_chorus_chorus_<rest>` (the server name followed by the `chorus_*` tool name). The `Arguments` value MAY arrive as an object or a string, so tool UUIDs SHALL be extracted by pattern matching. agy PostToolUse output cannot inject context, so reminders SHALL be queued per conversation and injected by the next `PreInvocation` hook exactly once. A Chorus sub-agent session SHALL be opened for each spawned subagent. It opens when the `invoke_subagent` PostToolUse result reports the subagent `conversationId`, or at the subagent's own SessionStart. It SHALL be closed by that subagent's `Stop` hook when `fullyIdle` is true, because `invoke_subagent` returns immediately while the subagent runs asynchronously. The `Stop` hook SHALL heartbeat or check out the session when `fullyIdle` is true.

#### Scenario: Submit-for-verify reminder fires

- **WHEN** the agent calls the Chorus `chorus_submit_for_verify` tool through agy
- **THEN** the PostToolUse hook injects the reviewer follow-up reminder

#### Scenario: Subagent spawn is tracked

- **WHEN** the agent spawns a subagent via `invoke_subagent` and that subagent later stops with `fullyIdle` true
- **THEN** exactly one Chorus session is opened for the subagent conversation and it is closed at the subagent's Stop, not at the PostToolUse of the spawn
