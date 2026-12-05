#!/usr/bin/env bash
# chorus-api.sh — Lightweight REST/MCP wrapper for the Chorus Antigravity CLI
# (agy) plugin. Used by the hook scripts (and, as a fallback transport, by the
# skills) to talk to the Chorus backend. Ported from the Kiro plugin's copy.
#
# Environment variables:
#   CHORUS_AGENT_PROFILE — preferred: agent name/UUID; `chorus mcp call --agent`
#                          resolves its key from ~/.chorus/daemon.json
#   CHORUS_URL           — Chorus base URL (e.g., http://localhost:8637)
#   CHORUS_API_KEY       — Agent API key (cho_xxx)
#   CHORUS_STATE_DIR     — optional override for the hook state directory
#   PLUGIN_DATA          — set by agy: the plugin's writable data dir
#
# State lives under STATE_DIR — never in the (read-only) plugin root. agy sets
# PLUGIN_DATA=~/.gemini/antigravity-cli/plugin_data/chorus for every hook.
# State is one file per key (atomic tmp+mv), so no flock is needed (flock is
# not available on stock macOS).
#
# Bash 3.2 compatible (CLAUDE.md pitfall #10).

set -euo pipefail

# ===== Configuration =====

CHORUS_URL="${CHORUS_URL:-}"
CHORUS_API_KEY="${CHORUS_API_KEY:-}"
STATE_DIR="${CHORUS_STATE_DIR:-${PLUGIN_DATA:-$HOME/.gemini/antigravity-cli/plugin_data/chorus}}"
KV_DIR="${STATE_DIR}/kv"

# ===== Helpers =====

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_env() {
  [ -n "$CHORUS_URL" ]    || die "CHORUS_URL is not set"
  [ -n "$CHORUS_API_KEY" ] || die "CHORUS_API_KEY is not set"
}

ensure_state() {
  mkdir -p "$STATE_DIR" "$KV_DIR"
}

# Keys become file names: keep [A-Za-z0-9._-] only.
kv_path() {
  local key
  key=$(printf '%s' "$1" | tr -c '[:alnum:]._-' '_')
  printf '%s/%s' "$KV_DIR" "$key"
}

# ===== State Management =====

state_get() {
  local f
  [ -n "${1:-}" ] || return 0
  f=$(kv_path "$1")
  if [ -f "$f" ]; then
    cat "$f"
  fi
}

state_set() {
  local f tmp
  [ -n "${1:-}" ] || return 0
  ensure_state
  f=$(kv_path "$1")
  tmp=$(mktemp "${KV_DIR}/.tmp.XXXXXX")
  printf '%s' "${2:-}" > "$tmp"
  mv "$tmp" "$f"
}

state_delete() {
  [ -n "${1:-}" ] || return 0
  rm -f "$(kv_path "$1")"
}

# ===== Subcommands =====

cmd_checkin() {
  require_env
  curl -s -S -X GET -H "Authorization: Bearer ${CHORUS_API_KEY}" "${CHORUS_URL}/api/health"
}

# Call an MCP tool via JSON-RPC over HTTP Streamable Transport
# Usage: cmd_mcp_tool <tool_name> [arguments_json]
# Returns the text content from the tool result
cmd_mcp_tool() {
  local tool_name="${1:-}"
  local arguments="${2:-{\}}"
  [ -n "$tool_name" ] || die "Usage: chorus-api.sh mcp-tool <tool_name> [arguments_json]"

  # Decide ONCE whether we can delegate to the native `chorus` CLI. `chorus mcp`
  # (and profile-by-name/uuid selection) only exists in chorus >= 0.17.0, so
  # version-gate: `chorus --version` prints a bare X.Y.Z; parse the first
  # MAJOR.MINOR and accept major>0 OR (major==0 && minor>=17). Bash 3.2-safe.
  # CHORUS_MCP_NO_CLI forces the curl path.
  local _cli_usable=0 _cli_ver="" _cli_major _cli_minor
  if [ -z "${CHORUS_MCP_NO_CLI:-}" ] && command -v chorus >/dev/null 2>&1; then
    _cli_ver=$(chorus --version 2>/dev/null | head -1 | tr -d '\r' || true)
    _cli_major=$(printf '%s' "$_cli_ver" | sed -n 's/^[^0-9]*\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1/p')
    _cli_minor=$(printf '%s' "$_cli_ver" | sed -n 's/^[^0-9]*\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\2/p')
    if [ -n "$_cli_major" ] && [ -n "$_cli_minor" ] && { [ "$_cli_major" -gt 0 ] || [ "$_cli_minor" -ge 17 ]; }; then
      _cli_usable=1
    fi
  fi

  # Profile path (PREFERRED): CHORUS_AGENT_PROFILE + a usable CLI -> delegate by
  # profile. The CLI reads this agent's key from ~/.chorus/daemon.json, so
  # CHORUS_URL/CHORUS_API_KEY need NOT be set. When the CLI is absent/old we fall
  # through to the url+key path (the documented fallback).
  if [ -n "${CHORUS_AGENT_PROFILE:-}" ] && [ "$_cli_usable" -eq 1 ]; then
    local cli_status=0
    chorus mcp call "$tool_name" "$arguments" --agent "$CHORUS_AGENT_PROFILE" || cli_status=$?
    return "$cli_status"
  fi

  # url+key path. This wrapper stays the single credential resolver, so pass
  # CHORUS_URL/CHORUS_API_KEY explicitly. Prefer the CLI when usable (a byte-exact
  # drop-in for this curl path, #505); the fallback never triggers on a call
  # *failure* — a present-but-erroring `chorus mcp call` propagates its stdout,
  # stderr, and exit code verbatim (no curl retry, no double request).
  require_env
  ensure_state
  if [ "$_cli_usable" -eq 1 ]; then
    local cli_status=0
    chorus mcp call "$tool_name" "$arguments" \
      --url "$CHORUS_URL" --api-key "$CHORUS_API_KEY" || cli_status=$?
    return "$cli_status"
  fi
  if [ -z "${CHORUS_MCP_NO_CLI:-}" ] && command -v chorus >/dev/null 2>&1; then
    # `chorus` is present but too old for `chorus mcp` -> actionable upgrade error
    # (no silent curl fallback).
    echo "ERROR: chorus CLI version '${_cli_ver:-unknown}' is too old; 'chorus mcp' requires chorus >= 0.17.0. Upgrade with: npm install -g @chorus-aidlc/chorus" >&2
    return 1
  fi

  local mcp_url="${CHORUS_URL}/api/mcp"
  local auth_header="Authorization: Bearer ${CHORUS_API_KEY}"
  local max_retries=3
  local retry_count=0
  local session_id=""
  local tool_response=""

  # Retry loop for auto-reconnection on 404 (session expired)
  while [ $retry_count -le $max_retries ]; do
    # Step 1: Initialize MCP session
    local init_payload
    init_payload=$(cat <<JSONEOF
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"chorus-hook","version":"0.24.1"}}}
JSONEOF
)

    # Use a unique temp file for headers to avoid concurrent hooks overwriting each other
    local headers_file
    headers_file=$(mktemp "${STATE_DIR}/.mcp_headers.XXXXXX")

    local init_response
    init_response=$(curl -s -S -X POST \
      -H "$auth_header" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json, text/event-stream" \
      -D "$headers_file" \
      -d "$init_payload" \
      "$mcp_url" 2>/dev/null) || { rm -f "$headers_file"; die "MCP initialize failed"; }

    # Extract session ID from response headers (optional — stateless servers don't return one)
    session_id=$(grep -i "^mcp-session-id:" "$headers_file" 2>/dev/null | tr -d '\r' | awk '{print $2}') || true
    rm -f "$headers_file"

    # Build session header (empty string if stateless server returned no session ID)
    local session_header=""
    if [ -n "$session_id" ]; then
      session_header="mcp-session-id: $session_id"
    fi

    # Step 2: Send initialized notification
    local notif_payload='{"jsonrpc":"2.0","method":"notifications/initialized"}'
    if [ -n "$session_header" ]; then
      curl -s -S -X POST \
        -H "$auth_header" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -H "$session_header" \
        -d "$notif_payload" \
        "$mcp_url" >/dev/null 2>&1 || true
    else
      curl -s -S -X POST \
        -H "$auth_header" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -d "$notif_payload" \
        "$mcp_url" >/dev/null 2>&1 || true
    fi

    # Step 3: Call the tool
    local call_payload
    call_payload=$(printf '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$tool_name" "$arguments")

    # Capture HTTP status code and response separately
    local http_code
    local response_file
    response_file=$(mktemp "${STATE_DIR}/.mcp_response.XXXXXX")

    if [ -n "$session_header" ]; then
      http_code=$(curl -s -S -X POST \
        -H "$auth_header" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -H "$session_header" \
        -d "$call_payload" \
        -w "%{http_code}" \
        -o "$response_file" \
        "$mcp_url" 2>/dev/null) || http_code="000"
    else
      http_code=$(curl -s -S -X POST \
        -H "$auth_header" \
        -H "Content-Type: application/json" \
        -H "Accept: application/json, text/event-stream" \
        -d "$call_payload" \
        -w "%{http_code}" \
        -o "$response_file" \
        "$mcp_url" 2>/dev/null) || http_code="000"
    fi

    # Check if session expired (404)
    if [ "$http_code" = "404" ]; then
      retry_count=$((retry_count + 1))
      rm -f "$response_file"

      if [ $retry_count -le $max_retries ]; then
        # Session expired - retry with new session
        continue
      else
        die "MCP session expired after retry. Please reinitialize."
      fi
    fi

    # Read the response
    tool_response=$(cat "$response_file")
    rm -f "$response_file"

    # Break the retry loop - request succeeded
    break
  done

  # Step 4: Close session (best effort, only for stateful servers)
  if [ -n "$session_id" ]; then
    curl -s -S -X DELETE \
      -H "$auth_header" \
      -H "mcp-session-id: $session_id" \
      "$mcp_url" >/dev/null 2>&1 || true
  fi

  # Response may be SSE format (event: message\ndata: {...}) or plain JSON
  # Strip SSE framing to get the JSON payload
  local json_response
  if echo "$tool_response" | grep -q "^data: "; then
    json_response=$(echo "$tool_response" | grep "^data: " | head -1 | sed 's/^data: //')
  else
    json_response="$tool_response"
  fi

  # Extract text content from result
  if command -v jq &>/dev/null; then
    echo "$json_response" | jq -r '.result.content[]? | select(.type=="text") | .text // empty' 2>/dev/null || echo "$json_response"
  else
    echo "$json_response"
  fi
}

# ===== Main Dispatch =====

cmd="${1:-}"
shift || true

case "$cmd" in
  checkin)          cmd_checkin "$@" ;;
  mcp-tool)         cmd_mcp_tool "$@" ;;
  state-get)        state_get "${1:-}" ;;
  state-set)        state_set "${1:-}" "${2:-}" ;;
  state-delete)     state_delete "${1:-}" ;;
  *)
    echo "Usage: chorus-api.sh <command> [args...]"
    echo ""
    echo "Commands:"
    echo "  checkin                                Check connectivity with Chorus"
    echo "  mcp-tool <name> [args_json]            Call an MCP tool via JSON-RPC"
    echo "  state-get <key>                        Read a hook state value"
    echo "  state-set <key> <value>                Write a hook state value"
    echo "  state-delete <key>                     Delete a hook state value"
    exit 1
    ;;
esac
