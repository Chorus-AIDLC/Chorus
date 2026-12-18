#!/usr/bin/env bash
# on-stop.sh — agy `Stop` hook.
#
# Acts only when fullyIdle is true (the agent and its async work are finished):
#   - subagent (conversationId != rootConversationId): check its Chorus session
#     out of any still-open task and close it (on-subagent-stop.sh parity). This
#     is where sub-agent sessions close — invoke_subagent's PostToolUse fires
#     while the subagent is still running.
#   - main agent: best-effort heartbeat of a cached main session (Kiro on-stop.sh
#     parity). agy has no SessionEnd; idle sessions age out via the server's 1h rule.
#
# Never blocks the stop: prints {} (no "continue" decision) and exits 0 always.
# Bash 3.2 compatible.

set -u
HOOK_FALLBACK='{}'
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=hook-lib.sh
. "${SCRIPT_DIR}/hook-lib.sh"

read_event
if [ "$(json_bool fullyIdle)" != "true" ] || ! chorus_configured; then
  emit_json '{}'
  exit 0
fi
CONV=$(json_str conversationId)
ROOT=$(json_str rootConversationId)
[ -n "$ROOT" ] || ROOT="$CONV"

if [ -n "$CONV" ] && [ "$CONV" != "$ROOT" ]; then
  SDIR=$(sub_dir "$CONV")
  if [ -f "$SDIR/session" ] && [ "$(cat "$SDIR/status" 2>/dev/null)" = "active" ]; then
    SID=$(cat "$SDIR/session")
    if [ "$HAVE_JQ" -eq 1 ]; then
      DETAIL=$("$API" mcp-tool chorus_get_session "{\"sessionUuid\":\"${SID}\"}" 2>/dev/null) || DETAIL=""
      if [ -n "$DETAIL" ]; then
        OPEN_TASKS=$(printf '%s' "$DETAIL" | jq -r '(.checkins // .sessionTaskCheckins // [])[] | select(.checkoutAt == null) | .taskUuid // empty' 2>/dev/null) || OPEN_TASKS=""
        for T in $OPEN_TASKS; do
          "$API" mcp-tool chorus_session_checkout_task "{\"sessionUuid\":\"${SID}\",\"taskUuid\":\"${T}\"}" >/dev/null 2>&1 || true
        done
      fi
    fi
    if "$API" mcp-tool chorus_close_session "{\"sessionUuid\":\"${SID}\"}" >/dev/null 2>&1; then
      printf 'closed' > "$SDIR/status"
    fi
  fi
  emit_json '{}'
  exit 0
fi

MAIN_SESSION=$("$API" state-get main_session_uuid 2>/dev/null) || MAIN_SESSION=""
if [ -n "$MAIN_SESSION" ]; then
  "$API" mcp-tool chorus_session_heartbeat "{\"sessionUuid\":\"${MAIN_SESSION}\"}" >/dev/null 2>&1 || true
fi
emit_json '{}'
exit 0
