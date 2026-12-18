#!/usr/bin/env bash
# on-pre-invocation.sh — agy `PreInvocation` hook (fires before EVERY model call).
#
# Delivers the reminders queued by on-post-tool.sh / on-pre-tool.sh for THIS
# conversation (agy's PreToolUse/PostToolUse outputs cannot inject steps), then
# deletes them — so each reminder is injected exactly once and nothing is
# repeated per turn (agy docs: injected steps accumulate in history).
#
# A subagent whose Chorus session was closed at an idle Stop and that is
# re-awakened by a message gets its session reopened here (same session UUID).
#
# Fast path (nothing queued, nothing to reopen): local file checks only.
# Output: injectSteps JSON or {}; exit 0 always. Bash 3.2 compatible.

set -u
HOOK_FALLBACK='{}'
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=hook-lib.sh
. "${SCRIPT_DIR}/hook-lib.sh"

read_event
CONV=$(json_str conversationId)
[ -n "$CONV" ] || { emit_json '{}'; exit 0; }

# Re-awakened subagent: reopen its closed session.
SDIR=$(sub_dir "$CONV")
if [ -f "$SDIR/status" ] && [ "$(cat "$SDIR/status")" = "closed" ] && [ -f "$SDIR/session" ] && chorus_configured; then
  SID=$(cat "$SDIR/session")
  if "$API" mcp-tool chorus_reopen_session "{\"sessionUuid\":\"${SID}\"}" >/dev/null 2>&1; then
    printf 'active' > "$SDIR/status"
  fi
fi

PENDING="$(conv_dir "$CONV")/pending"
TEXT=""
if [ -d "$PENDING" ]; then
  for f in $(ls "$PENDING" 2>/dev/null | sort); do
    case "$f" in .tmp.*) continue ;; esac
    [ -f "$PENDING/$f" ] || continue
    # Claim atomically so a concurrent PreInvocation cannot inject it twice.
    if mv "$PENDING/$f" "$PENDING/.claimed.$f.$$" 2>/dev/null; then
      PART=$(cat "$PENDING/.claimed.$f.$$")
      rm -f "$PENDING/.claimed.$f.$$"
      [ -n "$PART" ] || continue
      if [ -n "$TEXT" ]; then
        TEXT="${TEXT}

${PART}"
      else
        TEXT="$PART"
      fi
    fi
  done
fi

emit_inject "$TEXT"
exit 0
