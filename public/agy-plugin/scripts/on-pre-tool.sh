#!/usr/bin/env bash
# on-pre-tool.sh — agy `PreToolUse` hook (matcher "*").
#
# 1. Permission posture. Default: {"decision":"allow"} (defer to agy's policy).
#    CHORUS_PERMISSION_MODE=chorus (set by the Chorus daemon's restricted
#    posture, design.md T1 P7): auto_approve Chorus MCP calls (call_mcp_tool with
#    ServerName "chorus", eager mcp_chorus_chorus_* — every Chorus tool is named chorus_*), read_file and send_message; deny everything else.
# 2. invoke_subagent (worker spawn): queue the Claude-plugin "Sub-agent Spawn"
#    note (on-pre-spawn-agent.sh parity) for the spawner's next model call —
#    PreToolUse output cannot inject steps. Queued once per conversation.
#
# Fast path: no network. Exit 0 always. Bash 3.2 compatible.

set -u
HOOK_FALLBACK='{"decision":"allow"}'
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=hook-lib.sh
. "${SCRIPT_DIR}/hook-lib.sh"

read_event
NAME=$(tool_name)

if [ "$NAME" = "invoke_subagent" ] && chorus_configured; then
  CONV=$(json_str conversationId)
  TYPE_NAME=$(tool_arg TypeName)
  if [ -n "$CONV" ] && ! sub_skipped_name "$TYPE_NAME"; then
    MARK="$(conv_dir "$CONV")/spawn-note-queued"
    if [ ! -f "$MARK" ]; then
      queue_reminder "$CONV" "[Chorus Plugin — Sub-agent Spawn]
Session auto-managed by plugin. Do NOT call chorus_create_session.
Chorus workflow instructions (including the subagent's own Chorus session UUID) are auto-injected into each worker subagent by its SessionStart hook; just pass the Chorus task UUID(s) in the invoke_subagent Prompt."
      : > "$MARK" 2>/dev/null || true
    fi
  fi
fi

if [ "${CHORUS_PERMISSION_MODE:-}" = "chorus" ]; then
  case "$NAME" in
    read_file)
      emit_json '{"decision":"auto_approve","reason":"chorus posture: read_file is allowed"}'
      exit 0
      ;;
    send_message)
      # Only a subagent reporting back to its own root conversation is allowed
      # (design.md T1 P6); any other recipient falls through to deny.
      if send_message_to_root; then
        emit_json '{"decision":"auto_approve","reason":"chorus posture: subagent reply to its root conversation"}'
        exit 0
      fi
      ;;
    mcp_chorus_chorus_*)
      emit_json '{"decision":"auto_approve","reason":"chorus posture: Chorus MCP tool"}'
      exit 0
      ;;
    call_mcp_tool)
      if tool_server_is_chorus; then
        emit_json '{"decision":"auto_approve","reason":"chorus posture: Chorus MCP tool"}'
        exit 0
      fi
      ;;
  esac
  emit_json "{\"decision\":\"deny\",\"reason\":$(json_string "chorus posture: ${NAME:-this tool} is not permitted (CHORUS_PERMISSION_MODE=chorus allows only Chorus MCP tools, read_file and send_message)")}"
  exit 0
fi

emit_json '{"decision":"allow"}'
exit 0
