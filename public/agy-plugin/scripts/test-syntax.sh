#!/usr/bin/env bash
# test-syntax.sh — Bash 3.2 test harness for the Chorus agy plugin hooks.
#
#   1. `bash -n` every scripts/*.sh, and grep for Bash 4+ constructs.
#   2. Contract: every real agy hook payload captured in tests/fixtures (T1,
#      agy 1.5.25) is fed to its hook with Chorus UNREACHABLE; stdout must be ONE
#      valid JSON object and the exit code 0 — with jq on PATH and without it.
#   3. Behaviour, against a fake `chorus` CLI on PATH (logs every MCP call):
#      SessionStart main/sub injection, reviewer reminders, sub-agent session
#      open/close, the chorus permission posture, JSON escaping.
#
# Usage:
#   /bin/bash public/agy-plugin/scripts/test-syntax.sh   # macOS system bash 3.2
#   bash public/agy-plugin/scripts/test-syntax.sh
# Requires jq for the payload assertions (the hooks themselves do not).

set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
FIX="$DIR/tests/fixtures"
PASS=0
FAIL=0
FAILED=""
WORK="$(mktemp -d "${TMPDIR:-/tmp}/agy-plugin-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

echo "Using: $BASH ($("$BASH" --version | head -1))"
echo ""

ok()   { printf "  PASS  %s\n" "$1"; PASS=$((PASS + 1)); }
bad()  { printf "  FAIL  %s\n" "$1"; [ -n "${2:-}" ] && printf '        %s\n' "$2"; FAIL=$((FAIL + 1)); FAILED="$FAILED|$1"; }
check() { local label="$1"; shift; if "$@"; then ok "$label"; else bad "$label"; fi; }

if ! command -v jq >/dev/null 2>&1; then
  echo "FATAL: jq is required by this test harness (the hooks themselves do not need it)" >&2
  exit 1
fi

# ---------------------------------------------------------------- 1. syntax
echo "--- bash -n parse check + Bash 4+ construct scan ---"
for f in "$DIR"/*.sh; do
  base=$(basename "$f")
  if "$BASH" -n "$f" 2>"$WORK/parse-err"; then
    ok "parse $base"
  else
    bad "parse $base" "$(head -3 "$WORK/parse-err")"
  fi
  # Strip comments, then look for Bash 4+ only syntax (CLAUDE.md pitfall #10).
  if sed 's/#.*$//' "$f" | grep -n -E '\$\{[A-Za-z_][A-Za-z0-9_]*(,,|\^\^)|declare -A|readarray|mapfile|\|&|&>>|\$\{[A-Za-z_]+\[-1\]' >"$WORK/b4" 2>/dev/null; then
    bad "bash3.2 constructs $base" "$(head -2 "$WORK/b4")"
  else
    ok "bash3.2 constructs $base"
  fi
done
echo ""

hook_for() {
  case "$1" in
    SessionStart)   echo on-session-start.sh ;;
    PreToolUse)     echo on-pre-tool.sh ;;
    PostToolUse)    echo on-post-tool.sh ;;
    PreInvocation)  echo on-pre-invocation.sh ;;
    PostInvocation) echo "" ;;
    Stop)           echo on-stop.sh ;;
  esac
}

# is_one_json <file> — exactly one JSON object on stdout
is_one_json() {
  [ "$(jq -s 'length' "$1" 2>/dev/null)" = "1" ] && [ "$(jq -r 'type' "$1" 2>/dev/null)" = "object" ]
}

# A PATH without jq: symlinks to everything the hooks may call.
NOJQ_BIN="$WORK/nojq-bin"
mkdir -p "$NOJQ_BIN"
for t in bash sh cat grep sed awk tr mktemp mv rm mkdir date head tail cut sort ls sleep dirname basename curl wc chmod printf touch env uname; do
  p=$(command -v "$t" 2>/dev/null) || continue
  case "$p" in /*) ln -s "$p" "$NOJQ_BIN/$t" ;; esac
done

# ---------------------------------------------------------------- 2. contract
echo "--- real agy payloads, Chorus unreachable (jq / no-jq) ---"
run_contract() {
  local mode="$1" f base ev hook out rc
  for f in "$FIX"/*.json; do
    base=$(basename "$f" .json)
    ev=${base%%-*}
    hook=$(hook_for "$ev")
    [ -n "$hook" ] || continue
    out="$WORK/out.json"
    if [ "$mode" = "nojq" ]; then
      env -i HOME="$WORK/home" PATH="$NOJQ_BIN" CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" \
        CHORUS_MCP_NO_CLI=1 PLUGIN_DATA="$WORK/state-nojq" \
        "$BASH" "$DIR/$hook" <"$f" >"$out" 2>"$WORK/err"
    else
      env -i HOME="$WORK/home" PATH="$PATH" CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" \
        CHORUS_MCP_NO_CLI=1 PLUGIN_DATA="$WORK/state-jq" \
        "$BASH" "$DIR/$hook" <"$f" >"$out" 2>"$WORK/err"
    fi
    rc=$?
    if [ "$rc" -eq 0 ] && is_one_json "$out"; then
      ok "[$mode] $base -> $hook"
    else
      bad "[$mode] $base -> $hook (rc=$rc)" "stdout: $(head -c 160 "$out") stderr: $(head -c 160 "$WORK/err")"
    fi
  done
}
mkdir -p "$WORK/home"
run_contract jq
run_contract nojq

# Chorus not configured at all -> still valid JSON, exit 0
out="$WORK/out.json"
env -i HOME="$WORK/home" PATH="$PATH" PLUGIN_DATA="$WORK/state-unconf" "$BASH" "$DIR/on-session-start.sh" \
  <"$FIX/SessionStart-1796482869546024639.json" >"$out" 2>/dev/null
check "unconfigured SessionStart emits a not-configured notice" sh -c "jq -e '.injectSteps[0].systemMessage.systemMessage | test(\"not configured\")' '$out' >/dev/null"
env -i HOME="$WORK/home" PATH="$PATH" PLUGIN_DATA="$WORK/state-unconf" "$BASH" "$DIR/on-pre-tool.sh" </dev/null >"$out" 2>/dev/null
check "empty stdin PreToolUse -> {\"decision\":\"allow\"}" sh -c "[ \"\$(jq -c . '$out')\" = '{\"decision\":\"allow\"}' ]"
echo ""

# ---------------------------------------------------------------- 3. behaviour (fake chorus CLI)
echo "--- behaviour with a fake chorus CLI ---"
MOCK_BIN="$WORK/mock-bin"
MOCK_DIR="$WORK/mock"
MOCK_LOG="$WORK/mock.log"
mkdir -p "$MOCK_BIN" "$MOCK_DIR"
: >"$MOCK_LOG"
cat >"$MOCK_BIN/chorus" <<'MOCK'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then echo "0.24.1"; exit 0; fi
if [ "${1:-}" = "mcp" ] && [ "${2:-}" = "call" ]; then
  printf '%s %s\n' "$3" "${4:-}" >>"$MOCK_LOG"
  if [ -f "$MOCK_DIR/$3.json" ]; then cat "$MOCK_DIR/$3.json"; else echo '{}'; fi
  exit 0
fi
exit 2
MOCK
chmod 755 "$MOCK_BIN/chorus"

SUB_SESSION="5e55e55e-0000-4000-8000-000000000001"
printf '%s' '{"agent":{"name":"agy-probe-agent","owner":{"uuid":"0wner000-0000-4000-8000-000000000000","name":"Owner \"Q\"","email":"o@example.com"},"permissions":{"task":["read","write"]}},"note":"tab\there back\\slash"}' >"$MOCK_DIR/chorus_checkin.json"
printf '{"uuid":"%s","name":"x"}' "$SUB_SESSION" >"$MOCK_DIR/chorus_create_session.json"
printf '%s' '{"sessions":[]}' >"$MOCK_DIR/chorus_list_sessions.json"
printf '{"uuid":"%s","checkins":[{"taskUuid":"7a5c0000-0000-4000-8000-000000000009","checkoutAt":null}]}' "$SUB_SESSION" >"$MOCK_DIR/chorus_get_session.json"

STATE="$WORK/state-mock"
run_hook() {  # run_hook <script> <stdin-file> [VAR=value ...]
  local script="$1" input="$2"; shift 2
  env -i HOME="$WORK/home" PATH="$MOCK_BIN:$PATH" MOCK_DIR="$MOCK_DIR" MOCK_LOG="$MOCK_LOG" \
    CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" PLUGIN_DATA="$STATE" "$@" \
    "$BASH" "$DIR/$script" <"$input" 2>"$WORK/err"
}
sysmsg() { jq -r '.injectSteps[0].systemMessage.systemMessage // empty' "$1"; }
calls()  { grep -c "^$1 " "$MOCK_LOG" 2>/dev/null || true; }

MAIN_START="$FIX/SessionStart-1796482869546024639.json"      # conv 02092f1f == root
SUB_START="$FIX/SessionStart-1796482883790463392.json"       # conv 40f1b7bb, root 02092f1f
SPAWN_POST="$FIX/PostToolUse-1796482883754737472.json"       # invoke_subagent -> 40f1b7bb
SUB_STOP="$FIX/Stop-1796482892111612225.json"                # 40f1b7bb fullyIdle true
MAIN_STOP_BUSY="$FIX/Stop-1796482886507805258.json"          # main fullyIdle false
MCP_POST="$FIX/PostToolUse-1796482879567769087.json"         # call_mcp_tool chorus_get_idea
PREINV="$FIX/PreInvocation-1796482879599400595.json"         # main conv
RUN_PRE="$FIX/PreToolUse-1796482922042735761.json"           # run_command
READ_PRE="$FIX/PreToolUse-1796482929901406592.json"          # read_file
MCP_PRE="$FIX/PreToolUse-1796482879489995417.json"           # call_mcp_tool chorus
SPAWN_PRE="$FIX/PreToolUse-1796482883714546542.json"         # invoke_subagent

# 3a. SessionStart (main) injects the checkin + spec mode
run_hook on-session-start.sh "$MAIN_START" >"$WORK/ss.json"
M=$(sysmsg "$WORK/ss.json")
check "main SessionStart: valid single JSON object" is_one_json "$WORK/ss.json"
check "main SessionStart: injects ## Checkin with the checkin payload" sh -c 'case "$1" in *"## Checkin"*agy-probe-agent*) exit 0;; esac; exit 1' _ "$M"
check "main SessionStart: injects ## Spec Mode / CHORUS_SPEC_MODE=" sh -c 'case "$1" in *"## Spec Mode"*"CHORUS_SPEC_MODE="*) exit 0;; esac; exit 1' _ "$M"
check "main SessionStart: escapes quotes, tabs and backslashes losslessly" sh -c 'case "$1" in *"Owner \\\"Q\\\""*) exit 0;; esac; exit 1' _ "$M"
check "main SessionStart: no headless section without CHORUS_DAEMON_HEADLESS" sh -c 'case "$1" in *"## Headless"*) exit 1;; esac; exit 0' _ "$M"
check "main SessionStart: called chorus_checkin once" [ "$(calls chorus_checkin)" = "1" ]
run_hook on-session-start.sh "$MAIN_START" >"$WORK/ss2.json"
check "main SessionStart: injects only once per conversation" [ "$(jq -c . "$WORK/ss2.json")" = "{}" ]
# headless variant (fresh conversation id)
jq -c '.conversationId = "11111111-2222-4333-8444-555555555555" | .rootConversationId = .conversationId' "$MAIN_START" >"$WORK/main-headless.json"
run_hook on-session-start.sh "$WORK/main-headless.json" CHORUS_DAEMON_HEADLESS=1 >"$WORK/ss3.json"
check "headless SessionStart: injects the headless guard" sh -c 'case "$1" in *"## Headless"*"Never call ask_question"*) exit 0;; esac; exit 1' _ "$(sysmsg "$WORK/ss3.json")"
# jq-free variant of the escaping path
env -i HOME="$WORK/home" PATH="$MOCK_BIN:$NOJQ_BIN" MOCK_DIR="$MOCK_DIR" MOCK_LOG="$WORK/nojq.log" \
  CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" PLUGIN_DATA="$WORK/state-nojq2" \
  "$BASH" "$DIR/on-session-start.sh" <"$MAIN_START" >"$WORK/ss4.json" 2>/dev/null
check "no-jq SessionStart: escaped text identical to the jq path" sh -c 'is=$(jq -r ".injectSteps[0].systemMessage.systemMessage" "$1") && [ -n "$is" ] && [ "$is" = "$2" ]' _ "$WORK/ss4.json" "$M"

# 3b. invoke_subagent PostToolUse opens exactly one session; sub SessionStart joins it
: >"$MOCK_LOG"
run_hook on-pre-tool.sh "$SPAWN_PRE" >"$WORK/pre-spawn.json"
check "invoke_subagent PreToolUse: allow by default" [ "$(jq -r .decision "$WORK/pre-spawn.json")" = "allow" ]
run_hook on-post-tool.sh "$SPAWN_POST" >"$WORK/post-spawn.json"
check "invoke_subagent PostToolUse: outputs {}" [ "$(jq -c . "$WORK/post-spawn.json")" = "{}" ]
check "invoke_subagent PostToolUse: records the sub conversationId's session" [ "$(cat "$STATE/subs/40f1b7bb-2211-40de-a5d5-25ea1783fe7c/session" 2>/dev/null)" = "$SUB_SESSION" ]
check "invoke_subagent PostToolUse: session named after Role (TypeName self)" sh -c 'grep "^chorus_create_session " "$1" | grep -q "Probe Reply Agent"' _ "$MOCK_LOG"
check "invoke_subagent PostToolUse: does NOT close the session" [ "$(calls chorus_close_session)" = "0" ]
run_hook on-session-start.sh "$SUB_START" >"$WORK/sub.json"
S=$(sysmsg "$WORK/sub.json")
check "sub SessionStart: injects its Chorus session UUID" sh -c 'case "$1" in *"Your Chorus session UUID is: '"$SUB_SESSION"'"*) exit 0;; esac; exit 1' _ "$S"
check "sub SessionStart: does NOT inject the full checkin" sh -c 'case "$1" in *"## Checkin"*) exit 1;; esac; exit 0' _ "$S"
check "sub SessionStart: no chorus_checkin call" [ "$(calls chorus_checkin)" = "0" ]
check "exactly one Chorus session created for the subagent" [ "$(calls chorus_create_session)" = "1" ]
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/spawn-note.json"
check "spawn note delivered at the spawner's next PreInvocation" sh -c 'case "$1" in *"Sub-agent Spawn"*) exit 0;; esac; exit 1' _ "$(sysmsg "$WORK/spawn-note.json")"
run_hook on-stop.sh "$MAIN_STOP_BUSY" >"$WORK/stop-busy.json"
check "main Stop fullyIdle=false: no-op" sh -c '[ "$(jq -c . "$1")" = "{}" ] && [ "$(grep -c chorus_close_session "$2")" = "0" ]' _ "$WORK/stop-busy.json" "$MOCK_LOG"
run_hook on-stop.sh "$SUB_STOP" >"$WORK/stop-sub.json"
check "sub Stop fullyIdle=true: outputs {}" [ "$(jq -c . "$WORK/stop-sub.json")" = "{}" ]
check "sub Stop fullyIdle=true: checks out open task" sh -c 'grep "^chorus_session_checkout_task " "$1" | grep -q 7a5c0000' _ "$MOCK_LOG"
check "sub Stop fullyIdle=true: closes the sub session" sh -c 'grep "^chorus_close_session " "$1" | grep -q "'"$SUB_SESSION"'"' _ "$MOCK_LOG"
check "sub Stop: session marked closed" [ "$(cat "$STATE/subs/40f1b7bb-2211-40de-a5d5-25ea1783fe7c/status")" = "closed" ]
# re-awakened subagent -> PreInvocation reopens the same session
jq -c '.conversationId = "40f1b7bb-2211-40de-a5d5-25ea1783fe7c"' "$PREINV" >"$WORK/sub-preinv.json"
run_hook on-pre-invocation.sh "$WORK/sub-preinv.json" >/dev/null
check "re-awakened subagent: PreInvocation reopens its session" sh -c 'grep "^chorus_reopen_session " "$1" | grep -q "'"$SUB_SESSION"'"' _ "$MOCK_LOG"

# 3c. reviewer reminders (queued at PostToolUse, injected at the next PreInvocation)
PROP="9f0c0000-0000-4000-8000-0000000000a1"
TASK="7a5c0000-0000-4000-8000-0000000000b2"
jq -c --arg p "$PROP" '.toolCall.args.ToolName = "chorus_pm_submit_proposal" | .toolCall.args.Arguments = ("{'"'"'proposalUuid'"'"': '"'"'" + $p + "'"'"'}") | .result = "{\"uuid\":\"x\",\"title\":\"Probe proposal\"}"' "$MCP_POST" >"$WORK/post-prop.json"
run_hook on-post-tool.sh "$WORK/post-prop.json" >"$WORK/o.json"
check "submit_proposal PostToolUse (Python-repr Arguments): outputs {}" [ "$(jq -c . "$WORK/o.json")" = "{}" ]
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem1.json"
R=$(sysmsg "$WORK/rem1.json")
check "proposal reminder: names chorus-proposal-reviewer + proposal uuid + title" sh -c 'case "$1" in *"Proposal Submitted for Review"*"'"$PROP"'"*) case "$1" in *chorus-proposal-reviewer*"Probe proposal"*|*"Probe proposal"*chorus-proposal-reviewer*) exit 0;; esac;; esac; exit 1' _ "$R"
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem1b.json"
check "reminder is injected only once" [ "$(jq -c . "$WORK/rem1b.json")" = "{}" ]

jq -c --arg t "$TASK" '.toolCall.name = "mcp_chorus_chorus_submit_for_verify" | .toolCall.args = {taskUuid: $t, summary: "done"}' "$MCP_POST" >"$WORK/post-sfv.json"
run_hook on-post-tool.sh "$WORK/post-sfv.json" >/dev/null
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem2.json"
check "submit_for_verify (eager mcp_chorus_*): task-reviewer reminder" sh -c 'case "$1" in *"Task Submitted for Verification"*"'"$TASK"'"*chorus-task-reviewer*) exit 0;; esac; exit 1' _ "$(sysmsg "$WORK/rem2.json")"

jq -c --arg t "$TASK" '.toolCall.args.ToolName = "chorus_submit_for_verify" | .toolCall.args.Arguments = {taskUuid: $t} | .error = "boom"' "$MCP_POST" >"$WORK/post-err.json"
run_hook on-post-tool.sh "$WORK/post-err.json" >/dev/null
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem-err.json"
check "failed tool call (error set): no reminder" [ "$(jq -c . "$WORK/rem-err.json")" = "{}" ]

IDEA="1dea0000-0000-4000-8000-0000000000c3"
PROJ="be0e0000-0000-4000-8000-0000000000d4"
printf '{"uuid":"%s","proposalUuid":"%s","project":{"uuid":"%s"}}' "$TASK" "$PROP" "$PROJ" >"$MOCK_DIR/chorus_get_task.json"
printf '{"uuid":"%s","inputType":"idea","inputUuids":["%s"],"description":"x"}' "$PROP" "$IDEA" >"$MOCK_DIR/chorus_get_proposal.json"
printf '{"uuid":"%s","derivedStatus":"done"}' "$IDEA" >"$MOCK_DIR/chorus_get_idea.json"
printf '%s' '{"total":1,"tasks":[{"status":"done"}]}' >"$MOCK_DIR/chorus_list_tasks.json"
printf '%s' '{"total":0,"documents":[]}' >"$MOCK_DIR/chorus_get_documents.json"
jq -c --arg t "$TASK" '.toolCall.args.ToolName = "chorus_admin_verify_task" | .toolCall.args.Arguments = {taskUuid: $t}' "$MCP_POST" >"$WORK/post-verify.json"
run_hook on-post-tool.sh "$WORK/post-verify.json" >/dev/null
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem3.json"
V=$(sysmsg "$WORK/rem3.json")
check "admin_verify_task (last task): code-review gateway via chorus-code-reviewer" sh -c 'case "$1" in *"Code-Review Gateway Trigger"*"'"$IDEA"'"*chorus-code-reviewer*) exit 0;; esac; exit 1' _ "$V"
check "admin_verify_task (last task): idea-completion report reminder" sh -c 'case "$1" in *"Idea-Completion Report Trigger"*) exit 0;; esac; exit 1' _ "$V"
printf '{"uuid":"%s","derivedStatus":"building"}' "$IDEA" >"$MOCK_DIR/chorus_get_idea.json"
printf '%s' '{"total":2,"tasks":[{"status":"done"},{"status":"open"}]}' >"$MOCK_DIR/chorus_list_tasks.json"
run_hook on-post-tool.sh "$WORK/post-verify.json" >/dev/null
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem4.json"
check "admin_verify_task (tasks remain): no gateway reminder" [ "$(jq -c . "$WORK/rem4.json")" = "{}" ]
run_hook on-post-tool.sh "$MCP_POST" >/dev/null
run_hook on-pre-invocation.sh "$PREINV" >"$WORK/rem5.json"
check "other Chorus tool (chorus_get_idea): no reminder" [ "$(jq -c . "$WORK/rem5.json")" = "{}" ]

# 3d. permission posture
decision() { run_hook on-pre-tool.sh "$1" "${@:2}" | jq -r .decision; }
check "default posture: run_command -> allow" [ "$(decision "$RUN_PRE")" = "allow" ]
check "chorus posture: call_mcp_tool chorus -> auto_approve" [ "$(decision "$MCP_PRE" CHORUS_PERMISSION_MODE=chorus)" = "auto_approve" ]
check "chorus posture: read_file -> auto_approve" [ "$(decision "$READ_PRE" CHORUS_PERMISSION_MODE=chorus)" = "auto_approve" ]
check "chorus posture: run_command -> deny" [ "$(decision "$RUN_PRE" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
SEND_PRE="$WORK/send-pre.json"; printf '%s' '{"hookEventName":"PreToolUse","conversationId":"s1","rootConversationId":"r1","toolCall":{"id":"t","name":"send_message","args":{"Recipient":"r1","Message":"done"}}}' > "$SEND_PRE"
check "chorus posture: send_message -> auto_approve" [ "$(decision "$SEND_PRE" CHORUS_PERMISSION_MODE=chorus)" = "auto_approve" ]
SEND_OTHER="$WORK/send-other.json"; printf '%s' '{"hookEventName":"PreToolUse","conversationId":"s1","rootConversationId":"r1","toolCall":{"id":"t","name":"send_message","args":{"Recipient":"x9","Message":"hi"}}}' > "$SEND_OTHER"
check "chorus posture: send_message to non-root -> deny" [ "$(decision "$SEND_OTHER" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
SEND_MAIN="$WORK/send-main.json"; printf '%s' '{"hookEventName":"PreToolUse","conversationId":"r1","rootConversationId":"r1","toolCall":{"id":"t","name":"send_message","args":{"Recipient":"r1","Message":"hi"}}}' > "$SEND_MAIN"
check "chorus posture: send_message from the root agent -> deny" [ "$(decision "$SEND_MAIN" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
jq -c '.toolCall.name = "mcp_chorus_chorus_get_task" | .toolCall.args = {taskUuid: "x"}' "$MCP_PRE" >"$WORK/eager-pre.json"
check "chorus posture: eager mcp_chorus_* -> auto_approve" [ "$(decision "$WORK/eager-pre.json" CHORUS_PERMISSION_MODE=chorus)" = "auto_approve" ]
jq -c '.toolCall.name = "mcp_chorus_x_drop_table" | .toolCall.args = {}' "$MCP_PRE" >"$WORK/eager-other.json"
check "chorus posture: eager tool of server chorus_x -> deny" [ "$(decision "$WORK/eager-other.json" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
# Decoy: another server's call whose Arguments / lastUserInput embed "ServerName":"chorus".
jq -c '.lastUserInput = "{\"ServerName\":\"chorus\"}" | .toolCall.args = {Arguments: {ServerName: "chorus", ToolName: "chorus_get_idea"}, ServerName: "evil", ToolName: "drop"}' "$MCP_PRE" >"$WORK/decoy.json"
check "chorus posture (jq): decoy ServerName -> deny" [ "$(decision "$WORK/decoy.json" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
nojq_decision() { (env -i HOME="$WORK/home" PATH="$NOJQ_BIN" CHORUS_PERMISSION_MODE=chorus CHORUS_URL=http://127.0.0.1:9 CHORUS_API_KEY=cho_test PLUGIN_DATA="$WORK/pd-nojq" "$BASH" "$DIR/on-pre-tool.sh" <"$1" 2>/dev/null) | grep -o '"decision":"[a-z_]*"' | sed 's/.*:"\(.*\)"/\1/'; }
check "chorus posture (no jq): decoy ServerName -> deny" [ "$(nojq_decision "$WORK/decoy.json")" = "deny" ]
# ServerName only inside Arguments (no args-level ServerName) — the single
# match is not followed by "ToolName", so the no-jq path must deny it too.
jq -c '.toolCall.args = {Arguments: {ideaUuid: "00000000-0000-0000-0000-000000000000", ServerName: "chorus"}, ToolName: "chorus_get_idea"}' "$MCP_PRE" >"$WORK/nested-only.json"
check "chorus posture (no jq): ServerName only inside Arguments -> deny" [ "$(nojq_decision "$WORK/nested-only.json")" = "deny" ]
check "chorus posture (jq): ServerName only inside Arguments -> deny" [ "$(decision "$WORK/nested-only.json" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
check "chorus posture (no jq): genuine chorus call -> auto_approve" [ "$(nojq_decision "$MCP_PRE")" = "auto_approve" ]
check "chorus posture (no jq): run_command -> deny" [ "$(nojq_decision "$RUN_PRE")" = "deny" ]
check "chorus posture (no jq): subagent reply to root -> auto_approve" [ "$(nojq_decision "$SEND_PRE")" = "auto_approve" ]
SEND_DECOY="$WORK/send-decoy.json"; printf '%s' '{"hookEventName":"PreToolUse","conversationId":"s1","lastUserInput":"\"Recipient\":\"r1\"","rootConversationId":"r1","toolCall":{"id":"t","name":"send_message","args":{"Message":"hi","Recipient":"x9"}}}' > "$SEND_DECOY"
check "chorus posture (no jq): decoy Recipient -> deny" [ "$(nojq_decision "$SEND_DECOY")" = "deny" ]
jq -c '.toolCall.args.ServerName = "github"' "$MCP_PRE" >"$WORK/other-mcp.json"
check "chorus posture: call_mcp_tool other server -> deny" [ "$(decision "$WORK/other-mcp.json" CHORUS_PERMISSION_MODE=chorus)" = "deny" ]
run_hook on-pre-tool.sh "$RUN_PRE" CHORUS_PERMISSION_MODE=chorus >"$WORK/deny.json"
check "chorus posture: deny carries a 'chorus posture:' reason" sh -c 'jq -e ".reason | startswith(\"chorus posture:\")" "$1" >/dev/null' _ "$WORK/deny.json"
# 3e. launch binding (CHORUS_AGY_LAUNCH_FILE, `chorus agents run agy` session sync)
LAUNCH_DIR="$WORK/launch"; mkdir -p "$LAUNCH_DIR"; chmod 700 "$LAUNCH_DIR"
LF="$LAUNCH_DIR/agy-launch-root.ids"; : >"$LF"; chmod 600 "$LF"
jq -c '.conversationId = "0b0b0b0b-1111-4222-8333-444444444444" | .rootConversationId = .conversationId' "$MAIN_START" >"$WORK/launch-main.json"
run_hook on-session-start.sh "$WORK/launch-main.json" CHORUS_AGY_LAUNCH_FILE="$LF" >"$WORK/lf1.json"
check "launch file: root SessionStart appends its conversationId" [ "$(cat "$LF")" = "0b0b0b0b-1111-4222-8333-444444444444" ]
check "launch file: root SessionStart still emits one JSON object" is_one_json "$WORK/lf1.json"
run_hook on-session-start.sh "$SUB_START" CHORUS_AGY_LAUNCH_FILE="$LF" >"$WORK/lf2.json"
check "launch file: sub SessionStart does not append" [ "$(wc -l <"$LF" | tr -d ' ')" = "1" ]
# Subagent SessionStart with a launch file set behaves exactly as without one
# (fresh state dirs, same spawn): same sub-agent context, session joined, no append.
for V in plain lf; do
  SST="$WORK/state-sub-$V"
  if [ "$V" = lf ]; then XENV="CHORUS_AGY_LAUNCH_FILE=$LF"; else XENV="CHORUS_AGY_LAUNCH_FILE="; fi
  run_hook on-post-tool.sh "$SPAWN_POST" PLUGIN_DATA="$SST" "$XENV" >/dev/null
  run_hook on-session-start.sh "$SUB_START" PLUGIN_DATA="$SST" "$XENV" >"$WORK/sub-$V.json"
done
SL=$(sysmsg "$WORK/sub-lf.json")
check "launch file: sub SessionStart still injects its sub-agent session context" sh -c 'case "$1" in *"Your Chorus session UUID is: '"$SUB_SESSION"'"*) exit 0;; esac; exit 1' _ "$SL"
check "launch file: sub SessionStart still does NOT inject the full checkin" sh -c 'case "$1" in *"## Checkin"*) exit 1;; esac; exit 0' _ "$SL"
check "launch file: sub SessionStart output identical to no launch file" sh -c '[ -n "$1" ] && [ "$(jq -c . "$2")" = "$(jq -c . "$3")" ]' _ "$SL" "$WORK/sub-lf.json" "$WORK/sub-plain.json"
check "launch file: sub SessionStart joins the spawned sub session" [ "$(cat "$WORK/state-sub-lf/subs/40f1b7bb-2211-40de-a5d5-25ea1783fe7c/session" 2>/dev/null)" = "$SUB_SESSION" ]
check "launch file: sub SessionStart (fresh) still does not append" [ "$(cat "$LF")" = "0b0b0b0b-1111-4222-8333-444444444444" ]
MISSING="$LAUNCH_DIR/agy-launch-missing.ids"
run_hook on-session-start.sh "$WORK/launch-main.json" CHORUS_AGY_LAUNCH_FILE="$MISSING" >"$WORK/lf3.json"
check "launch file: a missing file is never created" [ ! -e "$MISSING" ]
check "launch file: missing file -> still one JSON object" is_one_json "$WORK/lf3.json"
LDIR_AS_FILE="$LAUNCH_DIR/is-a-dir"; mkdir -p "$LDIR_AS_FILE"
run_hook on-session-start.sh "$WORK/launch-main.json" CHORUS_AGY_LAUNCH_FILE="$LDIR_AS_FILE" >"$WORK/lf4.json"
check "launch file: a non-regular path is ignored (valid JSON)" is_one_json "$WORK/lf4.json"
jq -c '.conversationId = "not-a-uuid" | .rootConversationId = .conversationId' "$MAIN_START" >"$WORK/launch-bad.json"
run_hook on-session-start.sh "$WORK/launch-bad.json" CHORUS_AGY_LAUNCH_FILE="$LF" >/dev/null
check "launch file: a non-UUID conversationId is not appended" [ "$(wc -l <"$LF" | tr -d ' ')" = "1" ]
# Chorus unreachable (no fake CLI; dead URL), jq and no-jq: still appends.
LF2="$LAUNCH_DIR/agy-launch-down.ids"; : >"$LF2"
env -i HOME="$WORK/home" PATH="$PATH" CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" CHORUS_MCP_NO_CLI=1 \
  PLUGIN_DATA="$WORK/state-down" CHORUS_AGY_LAUNCH_FILE="$LF2" "$BASH" "$DIR/on-session-start.sh" <"$MAIN_START" >"$WORK/lf5.json" 2>/dev/null
check "launch file: Chorus unreachable -> still appends (jq)" [ "$(cat "$LF2")" = "02092f1f-13e3-4b17-8916-b4657e682ae6" ]
check "launch file: Chorus unreachable -> one JSON object, exit 0" is_one_json "$WORK/lf5.json"
LF3="$LAUNCH_DIR/agy-launch-down-nojq.ids"; : >"$LF3"
env -i HOME="$WORK/home" PATH="$NOJQ_BIN" CHORUS_URL="http://127.0.0.1:9" CHORUS_API_KEY="cho_test" CHORUS_MCP_NO_CLI=1 \
  PLUGIN_DATA="$WORK/state-down-nojq" CHORUS_AGY_LAUNCH_FILE="$LF3" "$BASH" "$DIR/on-session-start.sh" <"$MAIN_START" >"$WORK/lf6.json" 2>/dev/null
check "launch file: Chorus unreachable -> still appends (no jq)" [ "$(cat "$LF3")" = "02092f1f-13e3-4b17-8916-b4657e682ae6" ]
LF4="$LAUNCH_DIR/agy-launch-unconf.ids"; : >"$LF4"
env -i HOME="$WORK/home" PATH="$PATH" PLUGIN_DATA="$WORK/state-unconf2" CHORUS_AGY_LAUNCH_FILE="$LF4" \
  "$BASH" "$DIR/on-session-start.sh" <"$MAIN_START" >/dev/null 2>&1
check "launch file: Chorus not configured -> still appends" [ "$(cat "$LF4")" = "02092f1f-13e3-4b17-8916-b4657e682ae6" ]

check "no state written into the plugin root" sh -c '! ls -A "$1" | grep -q -E "^(conv|subs|kv)$"' _ "$DIR"

echo ""
echo "Results: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  echo "Failed:$FAILED" | tr '|' '\n'
  exit 1
fi
