#!/usr/bin/env bash
# hook-lib.sh — shared helpers for the Chorus agy plugin hooks. SOURCED, never run.
#
# agy hook contract (verified on agy 1.5.25, see
# openspec/changes/add-agy-plugin-daemon-backend/design.md "T1 findings"):
#   - stdin : one JSON object, camelCase (conversationId, rootConversationId,
#             cwd, workspacePaths, hookEventName, toolCall{id,name,args},
#             result, error, fullyIdle, invocationNum, ...)
#   - stdout: ONE JSON object. Context goes out as
#             {"injectSteps":[{"systemMessage":{"systemMessage":"<text>"}}]};
#             a no-op is {}. PreToolUse returns {"decision":...}.
#   - exit 0 ALWAYS, even when Chorus is down or jq is missing. Diagnostics go
#     to stderr only.
#   - cwd = plugin root (read-only); state goes under $PLUGIN_DATA.
#
# jq is optional: every field the hooks need has a grep/sed fallback for agy's
# compact payloads. Bash 3.2 compatible (no ${x,,}, declare -A, mapfile, |&, &>>).

HOOK_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API="${HOOK_LIB_DIR}/chorus-api.sh"
STATE_DIR="${CHORUS_STATE_DIR:-${PLUGIN_DATA:-$HOME/.gemini/antigravity-cli/plugin_data/chorus}}"
export CHORUS_STATE_DIR="$STATE_DIR"

EVENT=""
HAVE_JQ=0
if command -v jq >/dev/null 2>&1; then HAVE_JQ=1; fi

# Print the fallback JSON and exit 0 if anything below trips `set -e` or a
# signal. Each hook sets HOOK_FALLBACK before sourcing ({} or {"decision":"allow"}).
HOOK_EMITTED=0
hook_exit_guard() {
  if [ "$HOOK_EMITTED" -eq 0 ]; then
    printf '%s\n' "${HOOK_FALLBACK:-{\}}"
  fi
  exit 0
}
trap hook_exit_guard EXIT

read_event() {
  if [ ! -t 0 ]; then
    EVENT=$(cat 2>/dev/null || true)
  fi
}

# json_str <top-level-key> — a top-level string field of the event.
json_str() {
  local key="$1" v=""
  [ -n "$EVENT" ] || return 0
  if [ "$HAVE_JQ" -eq 1 ]; then
    v=$(printf '%s' "$EVENT" | jq -r --arg k "$key" '.[$k] // empty | if type == "string" then . else tostring end' 2>/dev/null) || v=""
  else
    v=$(printf '%s' "$EVENT" | grep -o "\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" 2>/dev/null | head -1 | sed 's/.*:[[:space:]]*"\([^"]*\)"$/\1/') || v=""
  fi
  printf '%s' "$v"
}

# json_bool <top-level-key> — prints true/false/"" for a top-level boolean.
json_bool() {
  local key="$1"
  [ -n "$EVENT" ] || return 0
  if printf '%s' "$EVENT" | grep -q "\"${key}\"[[:space:]]*:[[:space:]]*true" 2>/dev/null; then
    printf 'true'
  elif printf '%s' "$EVENT" | grep -q "\"${key}\"[[:space:]]*:[[:space:]]*false" 2>/dev/null; then
    printf 'false'
  fi
}

# tool_name — toolCall.name ("call_mcp_tool", "invoke_subagent", "mcp_chorus_chorus_<rest>", ...)
tool_name() {
  local v=""
  [ -n "$EVENT" ] || return 0
  if [ "$HAVE_JQ" -eq 1 ]; then
    v=$(printf '%s' "$EVENT" | jq -r '.toolCall.name // empty' 2>/dev/null) || v=""
  else
    # agy serialises toolCall keys alphabetically: ..."id":"…","name":"…"}
    v=$(printf '%s' "$EVENT" | grep -o '"toolCall"[[:space:]]*:.*' | grep -o '"id"[[:space:]]*:[[:space:]]*"[^"]*"[[:space:]]*,[[:space:]]*"name"[[:space:]]*:[[:space:]]*"[^"]*"' | tail -1 | sed 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)"$/\1/') || v=""
  fi
  printf '%s' "$v"
}

# tool_arg <Key> — a string field of toolCall.args (ServerName, ToolName, Role, ...)
tool_arg() {
  local key="$1" v=""
  [ -n "$EVENT" ] || return 0
  if [ "$HAVE_JQ" -eq 1 ]; then
    v=$(printf '%s' "$EVENT" | jq -r --arg k "$key" '.toolCall.args[$k] // empty | if type == "string" then . else tostring end' 2>/dev/null) || v=""
  else
    v=$(printf '%s' "$EVENT" | grep -o "\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" 2>/dev/null | head -1 | sed 's/.*:[[:space:]]*"\([^"]*\)"$/\1/') || v=""
  fi
  printf '%s' "$v"
}

# tool_args_text — toolCall.args.Arguments as text. agy may deliver it as a JSON
# object (observed in the T1 fixtures) or as a Python-repr string such as
# "{'taskUuid': 'abc'}" (design.md P5); never parse it as JSON — use arg_uuid.
# tool_server_is_chorus — exit 0 only when toolCall.args.ServerName is
# unambiguously "chorus". Used by the restricted permission posture, so it must
# fail CLOSED: with jq it reads the exact args field; without jq it requires
# that the payload contains exactly one "ServerName" key in total (user text,
# Arguments or results could otherwise smuggle a decoy "ServerName":"chorus"),
# AND that it sits at the toolCall.args level: agy serialises args keys
# alphabetically (Arguments, ServerName, ToolName), so the genuine one is
# directly followed by the "ToolName" key. A lone "ServerName":"chorus" nested
# inside Arguments (followed by "}" instead) is therefore denied too.
tool_server_is_chorus() {
  local n v
  [ -n "$EVENT" ] || return 1
  if [ "$HAVE_JQ" -eq 1 ]; then
    v=$(printf '%s' "$EVENT" | jq -r '.toolCall.args.ServerName // empty' 2>/dev/null) || return 1
    [ "$v" = "chorus" ]
    return
  fi
  n=$(printf '%s' "$EVENT" | grep -o '"ServerName"' 2>/dev/null | wc -l | tr -d ' ')
  [ "$n" = "1" ] || return 1
  printf '%s' "$EVENT" | grep -q '"ServerName"[[:space:]]*:[[:space:]]*"chorus"[[:space:]]*,[[:space:]]*"ToolName"[[:space:]]*:'
}

# send_message_to_root — exit 0 only for a subagent (conversationId !=
# rootConversationId) whose send_message Recipient is exactly its root. Fails
# closed without jq: each of the three keys must occur exactly once.
send_message_to_root() {
  local conv root rcpt k
  [ -n "$EVENT" ] || return 1
  if [ "$HAVE_JQ" -ne 1 ]; then
    for k in conversationId rootConversationId Recipient; do
      [ "$(printf '%s' "$EVENT" | grep -o "\"$k\"" 2>/dev/null | wc -l | tr -d ' ')" = "1" ] || return 1
    done
  fi
  conv=$(json_str conversationId)
  root=$(json_str rootConversationId)
  rcpt=$(tool_arg Recipient)
  [ -n "$root" ] && [ -n "$conv" ] && [ "$conv" != "$root" ] && [ "$rcpt" = "$root" ]
}

tool_args_text() {
  if [ "$HAVE_JQ" -eq 1 ] && [ -n "$EVENT" ]; then
    printf '%s' "$EVENT" | jq -r '.toolCall.args.Arguments // .toolCall.args // empty | if type == "string" then . else tojson end' 2>/dev/null || true
  else
    # Without jq: the args object precedes "id" inside toolCall.
    printf '%s' "$EVENT" | sed -n 's/.*"toolCall"[[:space:]]*:[[:space:]]*{\(.*\)"id"[[:space:]]*:.*/\1/p' 2>/dev/null || true
  fi
}

# arg_uuid <key> — first 36-char UUID bound to <key> in the tool arguments, for
# JSON ("key":"v"), Python-repr ('key': 'v') or bare (key=v) spellings.
arg_uuid() {
  local key="$1"
  tool_args_text | grep -o "${key}['\"]\{0,1\}[[:space:]]*[:=][[:space:]]*['\"]\{0,1\}[0-9a-fA-F-]\{36\}" 2>/dev/null \
    | head -1 | grep -o '[0-9a-fA-F-]\{36\}$' || true
}

# result_text — PostToolUse `result` (the tool's text output), unescaped.
result_text() {
  [ -n "$EVENT" ] || return 0
  if [ "$HAVE_JQ" -eq 1 ]; then
    printf '%s' "$EVENT" | jq -r '.result // empty | if type == "string" then . else tojson end' 2>/dev/null || true
  else
    printf '%s' "$EVENT" | sed -n 's/.*"result"[[:space:]]*:[[:space:]]*"\(.*\)"[[:space:]]*,[[:space:]]*"rootConversationId".*/\1/p' | sed 's/\\n/ /g; s/\\"/"/g' || true
  fi
}

# spawned_sub_ids — subagent conversationIds from an invoke_subagent result
# ("Created the following subagent:\n{\n  \"conversationId\":  \"<id>\", ...").
spawned_sub_ids() {
  [ -n "$EVENT" ] || return 0
  if [ "$HAVE_JQ" -eq 1 ]; then
    result_text | grep -o '"conversationId"[[:space:]]*:[[:space:]]*"[0-9a-fA-F-]\{36\}"' | grep -o '[0-9a-fA-F-]\{36\}' || true
  else
    printf '%s' "$EVENT" | grep -o '\\"conversationId\\"[[:space:]]*:[[:space:]]*\\"[0-9a-fA-F-]\{36\}' | grep -o '[0-9a-fA-F-]\{36\}$' || true
  fi
}

# chorus_configured — the hooks can reach Chorus (profile via the CLI, or url+key).
chorus_configured() {
  [ -n "${CHORUS_AGENT_PROFILE:-}" ] && return 0
  [ -n "${CHORUS_URL:-}" ] && [ -n "${CHORUS_API_KEY:-}" ] && return 0
  return 1
}

# record_launch_conversation <conversationId> <rootConversationId>
# `chorus agents run agy` binds its Chorus session to THIS launch's conversation
# through a per-launch file it creates (0600, empty) and names in
# CHORUS_AGY_LAUNCH_FILE. Append the ROOT conversation id (never a subagent's) so
# the CLI never has to guess from the brain dir (a concurrent agy in another
# terminal would otherwise look the same). Only appends to an EXISTING regular
# file — never creates one (no writes to arbitrary paths). Never fails the hook.
record_launch_conversation() {
  local conv="$1" root="$2" file="${CHORUS_AGY_LAUNCH_FILE:-}"
  [ -n "$file" ] || return 0
  [ -n "$conv" ] && [ "$conv" = "$root" ] || return 0
  printf '%s' "$conv" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' 2>/dev/null || return 0
  [ -f "$file" ] && [ ! -L "$file" ] || return 0
  printf '%s\n' "$conv" >>"$file" 2>/dev/null || true
  return 0
}

# json_escape <text> — JSON string body (no surrounding quotes), jq-free.
json_escape() {
  printf '%s' "$1" \
    | tr -d '\000-\010\013\014\016-\037' \
    | tr '\015' ' ' \
    | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$(printf '\t')/\\\\t/g" \
    | awk 'BEGIN { ORS = "" } NR > 1 { print "\\n" } { print }'
}

# json_string <text> — a quoted JSON string (jq when present).
json_string() {
  if [ "$HAVE_JQ" -eq 1 ]; then
    printf '%s' "$1" | jq -Rs '.' 2>/dev/null && return 0
  fi
  printf '"%s"' "$(json_escape "$1")"
}

# emit_json <raw-json> — print the hook's single stdout object (once).
emit_json() {
  HOOK_EMITTED=1
  printf '%s\n' "$1"
}

# emit_inject <text> — inject <text> as a system message; {} when empty.
emit_inject() {
  if [ -z "$1" ]; then
    emit_json '{}'
    return 0
  fi
  emit_json "{\"injectSteps\":[{\"systemMessage\":{\"systemMessage\":$(json_string "$1")}}]}"
}

# ----- per-conversation state (keyed by conversationId) -----

conv_dir() {
  local id
  id=$(printf '%s' "${1:-none}" | tr -c '[:alnum:]._-' '_')
  printf '%s/conv/%s' "$STATE_DIR" "$id"
}

# queue_reminder <conversationId> <text> — delivered by the next PreInvocation
# of that conversation (agy's PostToolUse/PreToolUse outputs cannot inject).
queue_reminder() {
  local dir tmp
  [ -n "$1" ] && [ -n "$2" ] || return 0
  dir="$(conv_dir "$1")/pending"
  mkdir -p "$dir" 2>/dev/null || return 0
  tmp=$(mktemp "${dir}/.tmp.XXXXXX" 2>/dev/null) || return 0
  printf '%s' "$2" > "$tmp"
  mv "$tmp" "${dir}/$(date +%s)-$$-${RANDOM}.txt" 2>/dev/null || rm -f "$tmp"
}

# ----- sub-agent sessions -----
# One Chorus session per spawned worker subagent, keyed by the subagent's
# conversationId under $STATE_DIR/subs/<subId>/. `mkdir` is the atomic claim, so
# whichever of PostToolUse(invoke_subagent) / the subagent's SessionStart runs
# first opens the session and the other waits for it: exactly one per subagent.

sub_dir() {
  printf '%s/subs/%s' "$STATE_DIR" "$(printf '%s' "$1" | tr -c '[:alnum:]._-' '_')"
}

# Reviewer subagents are read-only and need no session — same skip list as the
# Claude Code plugin's on-subagent-start.sh (task + proposal reviewer).
sub_skipped_name() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    chorus-proposal-reviewer|chorus-task-reviewer|chorus:proposal-reviewer|chorus:task-reviewer|research|browser) return 0 ;;
  esac
  return 1
}

# extract_uuid <json-text> — the response's own .uuid
extract_uuid() {
  local v=""
  if [ "$HAVE_JQ" -eq 1 ]; then
    v=$(printf '%s' "$1" | jq -r '.uuid // .session.uuid // empty' 2>/dev/null) || v=""
  fi
  if [ -z "$v" ]; then
    v=$(printf '%s' "$1" | grep -o '"uuid"[[:space:]]*:[[:space:]]*"[0-9a-fA-F-]\{36\}"' | head -1 | grep -o '[0-9a-fA-F-]\{36\}') || v=""
  fi
  printf '%s' "$v"
}

# open_sub_session <subId> <name> <rootId> — prints the session UUID (or nothing).
open_sub_session() {
  local id="$1" name="$2" root="$3" dir i uuid="" list match_uuid="" match_status="" resp payload
  dir=$(sub_dir "$id")
  mkdir -p "$STATE_DIR/subs" 2>/dev/null || return 0
  if mkdir "$dir" 2>/dev/null; then
    printf '%s' "$name" > "$dir/name"
    printf '%s' "$root" > "$dir/root"
    if sub_skipped_name "$name"; then
      printf 'skipped' > "$dir/status"
      return 0
    fi
    # Reuse a closed/inactive session of the same name (keeps history tidy);
    # an ACTIVE same-name session may belong to a running sibling, so never share it.
    if [ "$HAVE_JQ" -eq 1 ]; then
      list=$("$API" mcp-tool chorus_list_sessions '{}' 2>/dev/null) || list=""
      if [ -n "$list" ]; then
        match_uuid=$(printf '%s' "$list" | jq -r --arg n "$name" '(if type == "array" then . else (.sessions // []) end) | map(select(.name == $n and (.status == "closed" or .status == "inactive"))) | sort_by(.updatedAt // .createdAt) | last | .uuid // empty' 2>/dev/null) || match_uuid=""
      fi
      if [ -n "$match_uuid" ]; then
        resp=$("$API" mcp-tool chorus_reopen_session "{\"sessionUuid\":\"${match_uuid}\"}" 2>/dev/null) || resp=""
        uuid=$(extract_uuid "$resp")
      fi
    fi
    if [ -z "$uuid" ]; then
      payload="{\"name\":$(json_string "$name"),\"description\":$(json_string "Auto-created by the Chorus agy plugin for subagent conversation ${id}")}"
      resp=$("$API" mcp-tool chorus_create_session "$payload" 2>/dev/null) || resp=""
      uuid=$(extract_uuid "$resp")
    fi
    if [ -n "$uuid" ]; then
      printf '%s' "$uuid" > "$dir/session"
      printf 'active' > "$dir/status"
      printf '%s' "$uuid"
    else
      printf 'failed' > "$dir/status"
    fi
    return 0
  fi
  # Someone else claimed it: wait (bounded) for its result.
  i=0
  while [ "$i" -lt 20 ]; do
    if [ -f "$dir/status" ]; then
      [ -f "$dir/session" ] && cat "$dir/session"
      return 0
    fi
    sleep 0.5 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  return 0
}

# sub_session_name <TypeName> <Role> <subId>
sub_session_name() {
  local type="$1" role="$2" id="$3"
  if [ -n "$type" ] && [ "$type" != "self" ]; then
    printf '%s' "$type"
  elif [ -n "$role" ]; then
    printf '%s' "$role"
  else
    printf 'agy-subagent-%s' "$(printf '%s' "$id" | cut -c1-8)"
  fi
}
