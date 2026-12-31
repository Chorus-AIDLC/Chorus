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
trap 'chmod -R u+w "$T"; rm -rf "$T"' EXIT
touch "$T/blocker"
# Direct chorus-api.sh calls must resolve the same state dir as the hook does.
unset CHORUS_SESSION_ID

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

# Case 4: the state dir already exists but is read-only (e.g. a resumed session).
if [ "$(id -u)" -eq 0 ]; then
  echo "SKIP: case 4 (root ignores directory permissions)"
else
  CHORUS_PLUGIN_STATE_ROOT="$T/ro" bash "$API" state-check
  find "$T/ro" -type d -exec chmod a-w {} +
  OUT4=$(run_hook "$T/ro")
  if printf '%s' "$OUT4" | grep -q "cannot write to state directory" && ! printf '%s' "$OUT4" | grep -q "connection failed"; then
    pass "case 4: read-only existing state dir is named instead of 'connection failed'"
  else
    fail "case 4: expected 'cannot write to state directory': $OUT4"
  fi
fi

# Case 5: CLI profile delegation checks in without touching state, so the hook
# must still exit 0 and inject context when the state root is unwritable.
mkdir "$T/stub"
cat > "$T/stub/chorus" <<'STUB'
#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo "0.25.0"; exit 0; }
echo '{"agent":{"owner":{"uuid":"u1","name":"n","email":"e"},"permissions":{"task":["read"]}}}'
STUB
chmod +x "$T/stub/chorus"
OUT5=$(env -u CHORUS_MCP_NO_CLI PATH="$T/stub:$PATH" CHORUS_AGENT_PROFILE=test \
  CHORUS_URL=http://127.0.0.1:1 CHORUS_API_KEY=cho_test \
  CHORUS_PLUGIN_STATE_ROOT="$T/blocker/root" bash "$HOOK" </dev/null 2>&1) && RC5=0 || RC5=$?
if [ "$RC5" -eq 0 ] && printf '%s' "$OUT5" | grep -q "Chorus connected" && printf '%s' "$OUT5" | grep -q "cannot create state directory"; then
  pass "case 5: successful check-in with unwritable state still injects context and warns"
else
  fail "case 5: rc=$RC5 output=$OUT5"
fi

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
