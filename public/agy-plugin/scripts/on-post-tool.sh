#!/usr/bin/env bash
# on-post-tool.sh — agy `PostToolUse` hook (matcher "call_mcp_tool|mcp_chorus_chorus_.*|invoke_subagent").
#
# Chorus MCP calls arrive lazily as call_mcp_tool {ServerName:"chorus", ToolName,
# Arguments} or eagerly as mcp_chorus_<toolName> (= mcp_chorus_chorus_*). Arguments may be a JSON object or a
# Python-repr string, so UUIDs are pattern-matched (arg_uuid), never JSON-parsed.
#   chorus_pm_submit_proposal -> proposal-reviewer reminder
#   chorus_submit_for_verify  -> task-reviewer reminder
#   chorus_admin_verify_task  -> OpenSpec-archive / code-review gateway / report reminders
# The reminder is QUEUED for this conversation's next PreInvocation (agy's
# PostToolUse output is `{}` only — it cannot inject steps).
#
# invoke_subagent: the result carries each new subagent's conversationId. Record
# it and open its Chorus session now (on-subagent-start.sh parity). The session is
# closed by the subagent's own Stop with fullyIdle=true — NOT here, because
# invoke_subagent returns immediately while the subagent runs asynchronously.
#
# Output: {} ; exit 0 always. Bash 3.2 compatible.

set -u
HOOK_FALLBACK='{}'
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=hook-lib.sh
. "${SCRIPT_DIR}/hook-lib.sh"
# shellcheck source=reminders.sh
. "${SCRIPT_DIR}/reminders.sh"

read_event
chorus_configured || { emit_json '{}'; exit 0; }
NAME=$(tool_name)
CONV=$(json_str conversationId)
ERR=$(json_str error)

# ----- subagent spawn -----
if [ "$NAME" = "invoke_subagent" ]; then
  ROOT=$(json_str rootConversationId)
  [ -n "$ROOT" ] || ROOT="$CONV"
  IDX=0
  for SUB in $(spawned_sub_ids); do
    TYPE_NAME=""; ROLE=""
    if [ "$HAVE_JQ" -eq 1 ]; then
      TYPE_NAME=$(printf '%s' "$EVENT" | jq -r --argjson i "$IDX" '.toolCall.args | (if (.Subagents | type) == "array" then .Subagents[$i] else . end) | .TypeName // empty' 2>/dev/null) || TYPE_NAME=""
      ROLE=$(printf '%s' "$EVENT" | jq -r --argjson i "$IDX" '.toolCall.args | (if (.Subagents | type) == "array" then .Subagents[$i] else . end) | .Role // empty' 2>/dev/null) || ROLE=""
    else
      TYPE_NAME=$(tool_arg TypeName); ROLE=$(tool_arg Role)
    fi
    SNAME=$(sub_session_name "$TYPE_NAME" "$ROLE" "$SUB")
    open_sub_session "$SUB" "$SNAME" "$CONV" >/dev/null
    IDX=$((IDX + 1))
  done
  emit_json '{}'
  exit 0
fi

# ----- Chorus workflow MCP calls -----
TOOL=""
case "$NAME" in
  call_mcp_tool)
    [ "$(tool_arg ServerName)" = "chorus" ] && TOOL=$(tool_arg ToolName)
    ;;
  mcp_chorus_*)
    TOOL="${NAME#mcp_chorus_}"
    ;;
esac
if [ -z "$TOOL" ] || [ -n "$ERR" ]; then
  emit_json '{}'
  exit 0
fi

result_title() {
  [ "$HAVE_JQ" -eq 1 ] || return 0
  result_text | jq -r '.title // .proposal.title // .task.title // empty' 2>/dev/null || true
}

TEXT=""
case "$TOOL" in
  chorus_pm_submit_proposal)
    TEXT=$(reminder_submit_proposal "$(arg_uuid proposalUuid)" "$(result_title)")
    ;;
  chorus_submit_for_verify)
    TEXT=$(reminder_submit_for_verify "$(arg_uuid taskUuid)" "$(result_title)")
    ;;
  chorus_admin_verify_task)
    PROJECT_ROOT_EV=$(json_str cwd)
    TEXT=$(reminder_verify_task "$(arg_uuid taskUuid)" "${PROJECT_ROOT_EV:-$PWD}")
    ;;
esac

[ -n "$TEXT" ] && queue_reminder "$CONV" "$TEXT"
emit_json '{}'
exit 0
