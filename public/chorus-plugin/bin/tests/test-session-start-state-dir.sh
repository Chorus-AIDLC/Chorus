#!/usr/bin/env bash
# Regression test: when the plugin cannot create its local state directory, the
# SessionStart hook must name the local cause instead of "connection failed".
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
HOOK="${DIR}/on-session-start.sh"
API="${DIR}/chorus-api.sh"
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL: $1"; }

T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
touch "$T/blocker"

run_hook() {
  env -u CHORUS_AGENT_PROFILE CHORUS_URL=http://127.0.0.1:1 CHORUS_API_KEY=cho_test \
    CHORUS_MCP_NO_CLI=1 CHORUS_PLUGIN_STATE_ROOT="$1" bash "$HOOK" </dev/null 2>&1 || true
}

# Case 1 (the bug): the state root sits under a regular file, so mkdir fails for any user.
OUT1=$(run_hook "$T/blocker/root")
if printf '%s' "$OUT1" | grep -q "state directory" && printf '%s' "$OUT1" | grep -qF "$T/blocker"; then
  pass "case 1: hook names the state directory failure and its path"
else
  fail "case 1: expected 'state directory' and $T/blocker in output: $OUT1"
fi
if printf '%s' "$OUT1" | grep -q "connection failed"; then
  fail "case 1: output still says 'connection failed'"
else
  pass "case 1: output does not say 'connection failed'"
fi

# Case 2 (no regression): writable state root with an unreachable server still reports the network failure.
OUT2=$(run_hook "$T/ok")
if printf '%s' "$OUT2" | grep -q "connection failed" && ! printf '%s' "$OUT2" | grep -q "state directory"; then
  pass "case 2: unreachable server still reports 'connection failed'"
else
  fail "case 2: expected 'connection failed' only: $OUT2"
fi

# Case 3: state-check exits 0 on a writable root and 1 with a clear stderr line on the blocked root.
if CHORUS_PLUGIN_STATE_ROOT="$T/ok" bash "$API" state-check >/dev/null 2>&1; then
  pass "case 3a: state-check passes on a writable root"
else
  fail "case 3a: state-check failed on a writable root"
fi
ERR3=$(CHORUS_PLUGIN_STATE_ROOT="$T/blocker/root" bash "$API" state-check 2>&1 >/dev/null) && RC3=0 || RC3=$?
if [ "$RC3" -eq 1 ] && printf '%s' "$ERR3" | grep -q "cannot create state directory"; then
  pass "case 3b: state-check exits 1 with 'cannot create state directory' on a blocked root"
else
  fail "case 3b: rc=$RC3 stderr=$ERR3"
fi

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
