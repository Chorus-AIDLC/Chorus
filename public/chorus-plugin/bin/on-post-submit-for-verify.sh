#!/usr/bin/env bash
# on-post-submit-for-verify.sh — PostToolUse hook for chorus_submit_for_verify
# Triggered after a task is submitted for verification.
# Returns additionalContext instructing the main agent to spawn chorus:task-reviewer.

set -euo pipefail

# Swarm worker children (CHORUS_SWARM_WORKER=1) carry only a scoped chw_ attempt
# credential and must not run session/plugin automation: no-op.
if [ "${CHORUS_SWARM_WORKER:-}" = "1" ]; then exit 0; fi

# Check userConfig toggle — default enabled
if [ "${CLAUDE_PLUGIN_OPTION_ENABLETASKREVIEWER:-true}" != "true" ]; then
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
API="${SCRIPT_DIR}/chorus-api.sh"

# Read event JSON from stdin (PostToolUse hook input)
EVENT=""
if [ ! -t 0 ]; then
  EVENT=$(cat)
fi

if [ -z "$EVENT" ]; then
  exit 0
fi

# Extract taskUuid from tool_input
TASK_UUID=$(echo "$EVENT" | jq -r '.tool_input.taskUuid // empty' 2>/dev/null) || true

if [ -z "$TASK_UUID" ]; then
  exit 0
fi

# Extract task title from tool_response if available
TASK_TITLE=$(echo "$EVENT" | jq -r '.tool_response.title // empty' 2>/dev/null) || true
TITLE_DISPLAY=""
if [ -n "$TASK_TITLE" ]; then
  TITLE_DISPLAY=" '${TASK_TITLE}'"
fi

# Max rounds config (0 = unlimited)
MAX_ROUNDS="${CLAUDE_PLUGIN_OPTION_MAXTASKREVIEWROUNDS:-3}"

CONTEXT="[Chorus Plugin — Task Submitted for Verification]
Task${TITLE_DISPLAY} (UUID: ${TASK_UUID}) has been submitted for verification.

Max review rounds: ${MAX_ROUNDS} (0 = unlimited).

ACTION REQUIRED: Spawn the \`chorus:task-reviewer\` agent to perform an independent review before admin verification.

Example:
  Agent({ subagent_type: \"chorus:task-reviewer\", prompt: \"Review task ${TASK_UUID}. Max review rounds: ${MAX_ROUNDS}. First, read existing comments to count previous VERDICTs and determine your round number. If max > 0 and your round exceeds max, skip the review and post a comment saying the round limit was reached and a human decision is needed, and post no VERDICT (this tells the main agent to stop rather than substitute its own verdict). Otherwise, proceed with review. Post your VERDICT as a comment on the task.\" })

The reviewer is read-only and will post its VERDICT as a comment on the task.

Wait for the reviewer to complete (its completion notification), then read this round's \`VERDICT:\` comment with chorus_get_comments — on THIS task, posted after you dispatched the reviewer. Do not settle for an older VERDICT from a previous round:
- **VERDICT: PASS** — All AC verified, no issues. Proceed to mark AC and call chorus_admin_verify_task.
- **VERDICT: PASS WITH NOTES** — All AC verified, minor non-blocking notes. Still proceed to verify.
- **VERDICT: FAIL** — BLOCKERs found. Do NOT verify. Reopen the task (chorus_admin_reopen_task) and fix the BLOCKERs.

IMPORTANT: the launch result is not the verdict — these reviewer subagent types report an async launch regardless of the flag you pass. Do NOT verify or reopen before you have read this round's VERDICT comment. If it is missing, check what the reviewer did post: a comment reporting the round limit was reached, or any other explicit refusal to review, is a deliberate escalation — STOP: do not respawn, do not self-review, do not post a VERDICT of your own; leave it pending the human's decision. If it posted nothing at all, respawn once and apply this same check again to what the retry posts — an explicit refusal still means STOP; only a second true silence lets you review the task yourself as a read-only pass and post the VERDICT. Absence is never a PASS."

"$API" hook-output "" "$CONTEXT" "PostToolUse"
