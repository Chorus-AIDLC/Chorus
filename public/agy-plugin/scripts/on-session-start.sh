#!/usr/bin/env bash
# on-session-start.sh — agy `SessionStart` hook.
#
# Main agent (conversationId == rootConversationId): run chorus_checkin and
# inject the checkin + resolved `## Spec Mode` + quick reference (+ the headless
# guard when CHORUS_DAEMON_HEADLESS=1) as ONE system message. Injected once per
# conversation (a resumed --conversation does not re-inject: injected steps stay
# in history).
# Launch binding: a root SessionStart appends its conversationId to
# $CHORUS_AGY_LAUNCH_FILE (see record_launch_conversation in hook-lib.sh).
# Subagent (conversationId != rootConversationId): open (or join) the subagent's
# Chorus session and inject only the sub-agent workflow — never the full checkin.
#
# Parity: public/chorus-plugin/bin/on-session-start.sh + on-subagent-start.sh.
# Output: injectSteps JSON or {}; exit 0 always. Bash 3.2 compatible.

set -u
HOOK_FALLBACK='{}'
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=hook-lib.sh
. "${SCRIPT_DIR}/hook-lib.sh"

read_event
CONV=$(json_str conversationId)
ROOT=$(json_str rootConversationId)
[ -n "$ROOT" ] || ROOT="$CONV"
CWD_FROM_EVENT=$(json_str cwd)

# Bind this root conversation to the `chorus agents run agy` launch that started
# it (no-op unless CHORUS_AGY_LAUNCH_FILE names an existing file). Runs BEFORE
# any Chorus reachability check so session sync works even when Chorus is down.
record_launch_conversation "$CONV" "$(json_str rootConversationId)" || true

# ===================== Subagent SessionStart =====================
if [ -n "$CONV" ] && [ "$CONV" != "$ROOT" ]; then
  chorus_configured || { emit_json '{}'; exit 0; }
  DIR=$(sub_dir "$CONV")
  # PostToolUse(invoke_subagent) normally runs first and records the name; give
  # it a moment so the session is named after the spawn's TypeName/Role.
  i=0
  while [ ! -d "$DIR" ] && [ "$i" -lt 6 ]; do
    sleep 0.5 2>/dev/null || sleep 1
    i=$((i + 1))
  done
  NAME="agy-subagent-$(printf '%s' "$CONV" | cut -c1-8)"
  [ -f "$DIR/name" ] && NAME=$(cat "$DIR/name")
  SESSION_UUID=$(open_sub_session "$CONV" "$NAME" "$ROOT")
  [ -f "$DIR/name" ] && NAME=$(cat "$DIR/name")
  STATUS=""
  [ -f "$DIR/status" ] && STATUS=$(cat "$DIR/status")
  if [ "$STATUS" = "skipped" ]; then
    emit_json '{}'
    exit 0
  fi
  if [ -z "$SESSION_UUID" ]; then
    emit_inject "WARNING: The Chorus plugin could not create a Chorus session for this subagent ('${NAME}'). Session lifecycle will not be tracked; call Chorus task tools without sessionUuid."
    exit 0
  fi

  OWNER_SECTION=""
  OWNER_UUID=$("$API" state-get owner_uuid 2>/dev/null) || OWNER_UUID=""
  if [ -n "$OWNER_UUID" ]; then
    OWNER_NAME=$("$API" state-get owner_name 2>/dev/null) || OWNER_NAME=""
    OWNER_EMAIL=$("$API" state-get owner_email 2>/dev/null) || OWNER_EMAIL=""
    OWNER_SECTION="
## Owner Info

Your owner (the human who created your API key): ${OWNER_NAME} (${OWNER_EMAIL}), UUID: ${OWNER_UUID}
Use this info when you need to @mention your owner in comments."
  fi

  WORKFLOW="## Chorus Session (Auto-injected by plugin)

Your Chorus session UUID is: ${SESSION_UUID}
Your session name is: ${NAME}
The plugin manages session lifecycle (heartbeat, close). Do NOT call chorus_create_session or chorus_close_session.
Chorus tools are on the MCP server \`chorus\`: call them with call_mcp_tool (ServerName \"chorus\").

### Workflow — follow these steps for each task:

**Before starting:**
1. Check in: chorus_session_checkin_task({ sessionUuid: \"${SESSION_UUID}\", taskUuid: \"<TASK_UUID>\" })
2. Start work: chorus_update_task({ taskUuid: \"<TASK_UUID>\", status: \"in_progress\", sessionUuid: \"${SESSION_UUID}\" })

**While working:**
3. Report progress: chorus_report_work({ taskUuid: \"<TASK_UUID>\", report: \"...\", sessionUuid: \"${SESSION_UUID}\" })

**After completing:**
4. Self-check acceptance criteria (if the task has structured criteria):
   Call chorus_get_task to see acceptanceCriteriaItems, then self-check each criterion as passed.
   For required criteria, keep working until all pass. Only mark optional criteria as failed if out of scope.
   chorus_report_criteria_self_check({ taskUuid: \"<TASK_UUID>\", criteria: [{ uuid: \"<CRITERION_UUID>\", devStatus: \"passed\", devEvidence: \"...\" }] })
5. Check out: chorus_session_checkout_task({ sessionUuid: \"${SESSION_UUID}\", taskUuid: \"<TASK_UUID>\" })
6. Submit: chorus_submit_for_verify({ taskUuid: \"<TASK_UUID>\", summary: \"...\" })

**IMPORTANT — include this in your completion message to the main agent (send_message to ${ROOT}):**
When you finish and send your summary, you MUST end it with:
\`\`\`
[Chorus post-completion] Task '<TASK_TITLE>' (<TASK_UUID>) submitted for verify.
Next steps for main agent:
1. REVIEW — spawn the chorus-task-reviewer subagent (invoke_subagent TypeName \"chorus-task-reviewer\"), then read its VERDICT comment
2. ACT ON VERDICT: PASS/PASS WITH NOTES → mark AC passed + verify task. FAIL → reopen task and fix BLOCKERs.
3. If you do not have the task:admin permission, stop and ask the user to review and verify this task
\`\`\`
This ensures the main agent knows to run review and verification.

Replace <TASK_UUID> with the actual Chorus task UUID from your prompt.${OWNER_SECTION}"
  emit_inject "$WORKFLOW"
  exit 0
fi

# ===================== Main-agent SessionStart =====================
MARK_DIR=$(conv_dir "$CONV")
if [ -n "$CONV" ] && [ -f "$MARK_DIR/session-start-injected" ]; then
  emit_json '{}'
  exit 0
fi

if ! chorus_configured; then
  emit_inject "Chorus plugin: not configured. Set CHORUS_AGENT_PROFILE (or CHORUS_URL and CHORUS_API_KEY) in the environment agy runs in to enable Chorus session automation (checkin, reviewer reminders, sub-agent sessions)."
  exit 0
fi

CHECKIN_RESULT=$("$API" mcp-tool chorus_checkin '{}' 2>/dev/null) || CHECKIN_RESULT=""
if [ -z "$CHECKIN_RESULT" ]; then
  emit_inject "WARNING: Chorus plugin: unable to reach Chorus${CHORUS_URL:+ at ${CHORUS_URL}}. Session lifecycle hooks are inactive for this session; Chorus MCP tools may still work through the \`chorus\` server."
  exit 0
fi

# Cache owner + permissions for the subagent / stop hooks.
if [ "$HAVE_JQ" -eq 1 ]; then
  _OWNER_UUID=$(printf '%s' "$CHECKIN_RESULT" | jq -r '.agent.owner.uuid // empty' 2>/dev/null) || _OWNER_UUID=""
  if [ -n "$_OWNER_UUID" ]; then
    "$API" state-set owner_uuid "$_OWNER_UUID" 2>/dev/null || true
    "$API" state-set owner_name "$(printf '%s' "$CHECKIN_RESULT" | jq -r '.agent.owner.name // empty' 2>/dev/null)" 2>/dev/null || true
    "$API" state-set owner_email "$(printf '%s' "$CHECKIN_RESULT" | jq -r '.agent.owner.email // empty' 2>/dev/null)" 2>/dev/null || true
  fi
  _PERMS=$(printf '%s' "$CHECKIN_RESULT" | jq -r '.agent.permissions // {} | to_entries | map(.key as $r | .value[] | "\($r):\(.)") | join(",")' 2>/dev/null) || _PERMS=""
  [ -n "$_PERMS" ] && { "$API" state-set agent_permissions "$_PERMS" 2>/dev/null || true; }
fi

# Resolve the spec mode with the shared resolver (byte-identical across ports;
# enforced by public/chorus-plugin/bin/tests/test-resolver-drift.sh).
if [ -z "$CWD_FROM_EVENT" ] && [ "$HAVE_JQ" -eq 1 ]; then
  CWD_FROM_EVENT=$(printf '%s' "$EVENT" | jq -r '(.workspacePaths // [])[0] // empty' 2>/dev/null) || CWD_FROM_EVENT=""
fi
PROJECT_ROOT="${CWD_FROM_EVENT:-$PWD}"
SPEC_MODE="lite"; SPEC_REASON="resolver unavailable"; SPEC_FAIL=""; OPENSPEC_USABLE_REASON=""; OPENSPEC_HINT=""
# shellcheck source=./resolve-spec-mode.sh
. "${SCRIPT_DIR}/resolve-spec-mode.sh" || true

CONTEXT="# Chorus Plugin — Active

Chorus is connected${CHORUS_URL:+ at ${CHORUS_URL}}. Session lifecycle hooks are enabled (checkin at SessionStart, reviewer reminders after workflow MCP calls, one Chorus session per worker subagent, heartbeat at Stop). Chorus tools are on the MCP server \`chorus\` — call them with call_mcp_tool (ServerName \"chorus\").

## Checkin

${CHECKIN_RESULT}

## Spec Mode

CHORUS_SPEC_MODE=${SPEC_MODE} (${SPEC_REASON})"

if [ "$SPEC_MODE" = "lite" ]; then
  CONTEXT="${CONTEXT}

Routing: lite → follow the spec-lite skill (/chorus-spec-lite). A capability's durable spec is \`.chorus/specs/<slug>/spec.md\` (edited in place, **never synced**, git history is its record); each change is a dated folder \`.chorus/specs/<slug>/<YYYY-MM-DD>-<change-slug>/\` of Chorus-typed docs (\`prd.md\` required; \`tech_design.md\`/\`adr.md\`/\`guide.md\`/\`spec.md\` optional) that **are** mirrored 1:1 into persistent Chorus Documents via \`chorus mcp call … --arg-file content=<file>\` (fallback \`chorus-api.sh mcp-tool\`). Put a \`Spec-lite: .chorus/specs/<slug>/<YYYY-MM-DD>-<change-slug>/\` locator line in the proposal description. Do NOT scaffold \`openspec/changes/\` or add an \`OpenSpec change slug:\` line."
elif [ "$SPEC_MODE" = "off" ]; then
  CONTEXT="${CONTEXT}

Routing: off → free-form, no spec artifact. Do NOT create \`.chorus/specs/\` or \`openspec/changes/\` files; author document drafts inline via direct MCP."
elif [ -n "$SPEC_FAIL" ]; then
  CONTEXT="${CONTEXT}

Routing: openspec → **cannot be honored** — ${SPEC_FAIL}. The proposal / yolo skill MUST halt after resolving the mode; do NOT silently fall back. Surface this to the user."
  if [ -n "$OPENSPEC_HINT" ]; then
    CONTEXT="${CONTEXT} Install hint: ${OPENSPEC_HINT}."
  fi
else
  CONTEXT="${CONTEXT}

CHORUS_OPENSPEC_ACTIVE=1 (${OPENSPEC_USABLE_REASON})

Routing: openspec → load the openspec-aware skill (/chorus-openspec-aware) and follow §3 (OpenSpec authoring) — do NOT re-run the §1 detection block, the answer is already known.

Critical rule (openspec-aware §2 Rule 1): document mirror calls (\`chorus_pm_add_document_draft\` / \`chorus_pm_update_document_draft\` / \`chorus_pm_update_document\`) MUST fill \`content\` from the local file — prefer \`chorus mcp call <tool> '<json>' --arg-file content=<file>\`, falling back to \`chorus-api.sh mcp-tool\` with \`json_encode_file\` when \`chorus\` is not on PATH. Do NOT invoke these MCP tools directly with hand-typed \`content\` in OpenSpec mode."
fi

CONTEXT="${CONTEXT}

## Quick Reference

- **Long-horizon work**: follow AI-DLC via the Chorus skills (/chorus, then idea → proposal → task → verify) rather than coding ad hoc, and use chorus_search to locate the specific work the user refers to across ideas/proposals/tasks/docs.
- **Active Projects**: the checkin above shows activeProjects — which projects you're advancing ideas in, with an active-idea count per project (a location map, not a per-idea to-do list). Use chorus_search to find the specific work the user refers to, and chorus_get_my_assignments for the full per-idea list.
- **Sessions**: auto-managed by the plugin. Do NOT call chorus_create_session/chorus_close_session for subagents; a worker spawned with invoke_subagent gets its own Chorus session injected at its SessionStart. See /chorus-develop.
- **Reviewers**: after chorus_pm_submit_proposal / chorus_submit_for_verify / chorus_admin_verify_task, a reminder arrives before your next model call telling you to spawn the matching read-only reviewer subagent (invoke_subagent TypeName chorus-proposal-reviewer / chorus-task-reviewer / chorus-code-reviewer). See /chorus-review.
- **Notifications**: chorus_get_notifications() fetches and auto-marks read. See /chorus-develop.
- **Project Groups**: chorus_get_project_groups() before creating projects."

if [ "${CHORUS_DAEMON_HEADLESS:-}" = "1" ]; then
  CONTEXT="${CONTEXT}

## Headless (Chorus daemon wake)

CHORUS_DAEMON_HEADLESS=1 — no human is at this terminal. Never call ask_question or wait for terminal input. Persist every question or decision for a human through Chorus instead (an elaboration round and/or a chorus_add_comment that @mentions the responsible human), then end the turn without polling."
fi

MAIN_SESSION=$("$API" state-get main_session_uuid 2>/dev/null) || MAIN_SESSION=""
if [ -n "$MAIN_SESSION" ]; then
  CONTEXT="${CONTEXT}

Resuming with existing Chorus session: ${MAIN_SESSION}"
  "$API" mcp-tool chorus_session_heartbeat "{\"sessionUuid\":\"${MAIN_SESSION}\"}" >/dev/null 2>&1 || true
fi

if [ -n "$CONV" ]; then
  mkdir -p "$MARK_DIR" 2>/dev/null && : > "$MARK_DIR/session-start-injected" 2>/dev/null
fi
emit_inject "$CONTEXT"
exit 0
