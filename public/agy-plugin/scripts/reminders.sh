#!/usr/bin/env bash
# reminders.sh — reviewer / gateway reminder texts for the agy PostToolUse hook.
# SOURCED by on-post-tool.sh (needs hook-lib.sh). Each function prints the
# reminder text (or nothing) to stdout.
#
# Text semantics mirror the Claude Code plugin hooks
# (public/chorus-plugin/bin/on-post-submit-proposal.sh, on-post-submit-for-verify.sh,
# on-post-verify-task.sh), adapted to agy's spawn mechanics: reviewers are
# spawned with invoke_subagent (TypeName = reviewer agent name), which returns
# immediately; the reviewer sends a completion message when it is done.
#
# Toggles (Kiro-style names; default enabled): CHORUS_ENABLE_PROPOSAL_REVIEWER,
# CHORUS_ENABLE_TASK_REVIEWER, CHORUS_ENABLE_CODE_REVIEWER, CHORUS_ENABLE_OPENSPEC.
# Rounds: CHORUS_MAX_PROPOSAL_REVIEW_ROUNDS / CHORUS_MAX_TASK_REVIEW_ROUNDS (default 3).
# Bash 3.2 compatible.

# reminder_submit_proposal <proposalUuid> [title]
reminder_submit_proposal() {
  local uuid="$1" title="${2:-}" title_display="" max
  [ "${CHORUS_ENABLE_PROPOSAL_REVIEWER:-true}" = "true" ] || return 0
  [ -n "$uuid" ] || return 0
  [ -n "$title" ] && title_display=" '${title}'"
  max="${CHORUS_MAX_PROPOSAL_REVIEW_ROUNDS:-3}"
  cat <<CTX
[Chorus Plugin — Proposal Submitted for Review]
Proposal${title_display} (UUID: ${uuid}) has been submitted.

Max review rounds: ${max} (0 = unlimited).

ACTION REQUIRED: Spawn the \`chorus-proposal-reviewer\` subagent to perform an independent quality review before admin approval.

Example:
  invoke_subagent({ TypeName: "chorus-proposal-reviewer", Role: "Chorus proposal reviewer", Prompt: "Review proposal ${uuid}. Max review rounds: ${max}. First, read existing comments to count previous VERDICTs and determine your round number. If max > 0 and your round exceeds max, skip the review and post a comment saying the round limit was reached and a human decision is needed, and post no VERDICT (this tells the main agent to stop rather than substitute its own verdict). Otherwise, proceed with review. Post your VERDICT as a comment on the proposal." })

The reviewer is read-only and will post its VERDICT as a comment on the proposal.

Wait for the reviewer to complete (its completion message), then read this round's \`VERDICT:\` comment with chorus_get_comments — on THIS proposal, posted after you dispatched the reviewer. Do not settle for an older VERDICT from a previous round:
- **VERDICT: PASS** — No issues found. Proceed to approve (chorus_admin_approve_proposal).
- **VERDICT: PASS WITH NOTES** — Minor non-blocking notes. Still proceed to approve.
- **VERDICT: FAIL** — BLOCKERs found. Do NOT approve. Reject the proposal (chorus_pm_reject_proposal), fix BLOCKERs, and resubmit.

IMPORTANT: the invoke_subagent result is not the verdict — invoke_subagent always returns immediately while the reviewer runs asynchronously. Do NOT approve or reject before you have read this round's VERDICT comment. If it is missing, check what the reviewer did post: a comment reporting the round limit was reached, or any other explicit refusal to review, is a deliberate escalation — STOP: do not respawn, do not self-review, do not post a VERDICT of your own; leave it pending the human's decision. If it posted nothing at all, respawn once and apply this same check again to what the retry posts — an explicit refusal still means STOP; only a second true silence lets you review the proposal yourself as a read-only pass and post the VERDICT. Absence is never a PASS.
CTX
}

# reminder_submit_for_verify <taskUuid> [title]
reminder_submit_for_verify() {
  local uuid="$1" title="${2:-}" title_display="" max
  [ "${CHORUS_ENABLE_TASK_REVIEWER:-true}" = "true" ] || return 0
  [ -n "$uuid" ] || return 0
  [ -n "$title" ] && title_display=" '${title}'"
  max="${CHORUS_MAX_TASK_REVIEW_ROUNDS:-3}"
  cat <<CTX
[Chorus Plugin — Task Submitted for Verification]
Task${title_display} (UUID: ${uuid}) has been submitted for verification.

Max review rounds: ${max} (0 = unlimited).

ACTION REQUIRED: Spawn the \`chorus-task-reviewer\` subagent to perform an independent review before admin verification.

Example:
  invoke_subagent({ TypeName: "chorus-task-reviewer", Role: "Chorus task reviewer", Prompt: "Review task ${uuid}. Max review rounds: ${max}. First, read existing comments to count previous VERDICTs and determine your round number. If max > 0 and your round exceeds max, skip the review and post a comment saying the round limit was reached and a human decision is needed, and post no VERDICT (this tells the main agent to stop rather than substitute its own verdict). Otherwise, proceed with review. Post your VERDICT as a comment on the task." })

The reviewer is read-only and will post its VERDICT as a comment on the task.

Wait for the reviewer to complete (its completion message), then read this round's \`VERDICT:\` comment with chorus_get_comments — on THIS task, posted after you dispatched the reviewer. Do not settle for an older VERDICT from a previous round:
- **VERDICT: PASS** — All AC verified, no issues. Proceed to mark AC and call chorus_admin_verify_task.
- **VERDICT: PASS WITH NOTES** — All AC verified, minor non-blocking notes. Still proceed to verify.
- **VERDICT: FAIL** — BLOCKERs found. Do NOT verify. Reopen the task (chorus_admin_reopen_task) and fix the BLOCKERs.

IMPORTANT: the invoke_subagent result is not the verdict — invoke_subagent always returns immediately while the reviewer runs asynchronously. Do NOT verify or reopen before you have read this round's VERDICT comment. If it is missing, check what the reviewer did post: a comment reporting the round limit was reached, or any other explicit refusal to review, is a deliberate escalation — STOP: do not respawn, do not self-review, do not post a VERDICT of your own; leave it pending the human's decision. If it posted nothing at all, respawn once and apply this same check again to what the retry posts — an explicit refusal still means STOP; only a second true silence lets you review the task yourself as a read-only pass and post the VERDICT. Absence is never a PASS.
CTX
}

# ---------- chorus_admin_verify_task: archive / code-review / report ----------
# Needs jq + Chorus; silent when either is unavailable (best-effort, like CC).

_tasks_all_terminal() {
  local tj="$1" allow_empty="$2" total returned non_terminal
  [ -n "$tj" ] || return 1
  total=$(printf '%s' "$tj" | jq -r '.total // 0' 2>/dev/null) || return 1
  returned=$(printf '%s' "$tj" | jq -r '(.tasks // []) | length' 2>/dev/null) || return 1
  [ -n "$total" ] && [ -n "$returned" ] || return 1
  [ "$total" -gt "$returned" ] && return 1
  if [ "$returned" -eq 0 ] && [ "$allow_empty" != "yes" ]; then
    return 1
  fi
  non_terminal=$(printf '%s' "$tj" | jq -r '[(.tasks // [])[] | select(.status != "done" and .status != "closed")] | length' 2>/dev/null) || return 1
  [ "$non_terminal" = "0" ]
}

_branch_openspec_archive() {
  local project_root="$1" desc slug_line slug="" tasks_json total returned not_done
  [ -n "$V_PROPOSAL_UUID" ] || return 0
  [ "${CHORUS_ENABLE_OPENSPEC:-true}" = "true" ] || return 0
  [ "${CHORUS_OPENSPEC_MODE:-}" = "off" ] && return 0
  [ -d "${project_root}/openspec" ] || return 0
  command -v openspec >/dev/null 2>&1 || return 0
  openspec --version >/dev/null 2>&1 || return 0
  desc=$(printf '%s' "$V_PROPOSAL_JSON" | jq -r '.description // empty' 2>/dev/null) || desc=""
  slug_line=$(printf '%s\n' "$desc" | grep -E '^OpenSpec change slug: .+' | head -1 || true)
  [ -n "$slug_line" ] && slug=$(printf '%s' "$slug_line" | sed -e 's/^OpenSpec change slug:[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$slug" ] || return 0
  tasks_json=$("$API" mcp-tool chorus_list_tasks "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"proposalUuids\":[\"${V_PROPOSAL_UUID}\"],\"pageSize\":100}" 2>/dev/null) || return 0
  [ -n "$tasks_json" ] || return 0
  total=$(printf '%s' "$tasks_json" | jq -r '.total // 0' 2>/dev/null) || return 0
  returned=$(printf '%s' "$tasks_json" | jq -r '(.tasks // []) | length' 2>/dev/null) || return 0
  [ "$total" -gt "$returned" ] && return 0
  [ "$returned" -eq 0 ] && return 0
  not_done=$(printf '%s' "$tasks_json" | jq -r '[.tasks[] | select(.status != "done")] | length' 2>/dev/null) || return 0
  [ "$not_done" = "0" ] || return 0
  cat <<CTX
[Chorus Plugin — OpenSpec Archive Trigger]
The last task of OpenSpec-mode proposal ${V_PROPOSAL_UUID} (slug \`${slug}\`) has been admin-verified.
ACTION REQUIRED: archive the OpenSpec change locally and mirror updated specs back to the Chorus Documents. Run the steps below in order; HALT immediately on any error (canonical §6 — no silent errors).
1. Run \`openspec archive ${slug}\` in the repo root. This moves \`openspec/changes/${slug}/\` under \`openspec/changes/archive/<date>-${slug}/\` and emits/updates one \`openspec/specs/<capability>/spec.md\` per capability. If the CLI prompts interactively and a \`--yes\`/\`--no-confirm\` flag is available, use it (verify with \`openspec archive --help\`).
2. For EACH newly-emitted \`openspec/specs/<capability>/spec.md\`:
   - List all spec-type Documents in this project: \`chorus_get_documents({projectUuid: "${V_PROJECT_UUID}", type: "spec"})\`. The \`type\` filter is the only server-side filter — do client-side title matching against the documents you get back.
   - Find the Document whose title matches the capability (canonical §3.8 mirror-back contract; typical title shape \`Spec: <capability>\`).
   - Call \`chorus_pm_update_document\` with the new content from the on-disk spec.md.
3. On any error from \`openspec archive\` or \`chorus_pm_update_document\`: print stderr verbatim, post a comment on the proposal recording the failure (\`chorus_add_comment({targetType: "proposal", targetUuid: "${V_PROPOSAL_UUID}", content: "..."})\`), and HALT. No retry, no silent skip.
4. Confirm each updated spec with \`~/.gemini/config/plugins/chorus/scripts/verify-document-roundtrip.sh <local-spec-path> <document-uuid>\`; do not use recursive \`jq\`, \`head\`, command substitution, or newline normalization.
References: canonical openspec-aware §3.8 (mirror-back contract), §3.9 (this archive trigger), §6 (no silent errors).
CTX
}

_branch_idea_report_reminder() {
  local input_type tasks_json docs_json total returned non_terminal existing
  [ -n "$V_PROPOSAL_UUID" ] || return 0
  input_type=$(printf '%s' "$V_PROPOSAL_JSON" | jq -r '.inputType // empty' 2>/dev/null) || return 0
  [ "$input_type" = "idea" ] || return 0
  tasks_json=$("$API" mcp-tool chorus_list_tasks "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"proposalUuids\":[\"${V_PROPOSAL_UUID}\"],\"pageSize\":100}" 2>/dev/null) || return 0
  [ -n "$tasks_json" ] || return 0
  total=$(printf '%s' "$tasks_json" | jq -r '.total // 0' 2>/dev/null) || return 0
  returned=$(printf '%s' "$tasks_json" | jq -r '(.tasks // []) | length' 2>/dev/null) || return 0
  [ "$total" -gt "$returned" ] && return 0
  non_terminal=$(printf '%s' "$tasks_json" | jq -r '[(.tasks // [])[] | select(.status != "done" and .status != "closed")] | length' 2>/dev/null) || return 0
  [ "$non_terminal" = "0" ] || return 0
  docs_json=$("$API" mcp-tool chorus_get_documents "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"type\":\"report\",\"pageSize\":100}" 2>/dev/null) || return 0
  [ -n "$docs_json" ] || return 0
  total=$(printf '%s' "$docs_json" | jq -r '.total // 0' 2>/dev/null) || return 0
  returned=$(printf '%s' "$docs_json" | jq -r '(.documents // []) | length' 2>/dev/null) || return 0
  [ "$total" -gt "$returned" ] && return 0
  existing=$(printf '%s' "$docs_json" | jq -r --arg p "$V_PROPOSAL_UUID" '[(.documents // [])[] | select(.proposalUuid==$p)] | length' 2>/dev/null) || return 0
  [ "$existing" = "0" ] || return 0
  cat <<CTX
[Chorus Plugin — Idea-Completion Report Trigger]
All tasks of proposal ${V_PROPOSAL_UUID} are now done; no completion report yet.
ACTION REQUESTED: create idea-completion report for this Idea. Call \`chorus_create_report\` with proposalUuid="${V_PROPOSAL_UUID}". The \`content\` parameter's description carries the Summary / Decisions / Follow-ups template.
CTX
}

_branch_code_review() {
  local idea_uuid="" input_type idea_json derived="" tasks_json linked_json headline fix_target report_line
  [ "${CHORUS_ENABLE_CODE_REVIEWER:-true}" = "true" ] || return 0
  if [ -n "$V_PROPOSAL_UUID" ]; then
    input_type=$(printf '%s' "$V_PROPOSAL_JSON" | jq -r '.inputType // empty' 2>/dev/null) || input_type=""
    [ "$input_type" = "idea" ] || return 0
    idea_uuid=$(printf '%s' "$V_PROPOSAL_JSON" | jq -r '(.inputUuids // [])[0] // empty' 2>/dev/null) || idea_uuid=""
  else
    idea_uuid="$V_TASK_IDEA_UUID"
  fi
  [ -n "$idea_uuid" ] || return 0
  idea_json=$("$API" mcp-tool chorus_get_idea "{\"ideaUuid\":\"${idea_uuid}\"}" 2>/dev/null) || idea_json=""
  [ -n "$idea_json" ] && derived=$(printf '%s' "$idea_json" | jq -r '.derivedStatus // empty' 2>/dev/null)
  if [ -n "$derived" ]; then
    [ "$derived" = "done" ] || return 0
  elif [ -n "$V_PROPOSAL_UUID" ]; then
    tasks_json=$("$API" mcp-tool chorus_list_tasks "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"proposalUuids\":[\"${V_PROPOSAL_UUID}\"],\"pageSize\":100}" 2>/dev/null) || return 0
    _tasks_all_terminal "$tasks_json" no || return 0
    linked_json=$("$API" mcp-tool chorus_list_tasks "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"ideaUuid\":\"${idea_uuid}\",\"pageSize\":100}" 2>/dev/null) || return 0
    _tasks_all_terminal "$linked_json" yes || return 0
  else
    linked_json=$("$API" mcp-tool chorus_list_tasks "{\"projectUuid\":\"${V_PROJECT_UUID}\",\"ideaUuid\":\"${idea_uuid}\",\"pageSize\":100}" 2>/dev/null) || return 0
    _tasks_all_terminal "$linked_json" no || return 0
  fi
  if [ -n "$V_PROPOSAL_UUID" ]; then
    headline="All tasks of idea-rooted proposal ${V_PROPOSAL_UUID} (and any Quick Tasks linked to the idea) are now done. This is the final ship-time gateway for idea ${idea_uuid}."
    fix_target="create new tasks on the original approved proposal"
    report_line="Run the code-review gateway BEFORE writing any idea-completion report — the report must not be written while a FAIL verdict is outstanding."
  else
    headline="Every task of idea ${idea_uuid} is now done — its linked Quick Tasks and any approved-proposal tasks. This is the final ship-time gateway for idea ${idea_uuid}."
    fix_target="create new Quick Tasks linked to the idea (chorus_create_tasks with ideaUuid=\"${idea_uuid}\")"
    report_line="A linked Quick Task closed this idea, so no completion-report reminder follows here. If the idea has no proposal, no idea-completion report applies and the VERDICT comment on the idea is the ship record; if it also has an approved proposal, write that proposal's idea-completion report only after this gateway passes."
  fi
  cat <<CTX
[Chorus Plugin — Code-Review Gateway Trigger]
${headline}
ACTION REQUESTED: spawn code-reviewer for this idea — an independent, read-only review of the idea's AGGREGATE code change (the whole feature across all its tasks), not a single task. Use invoke_subagent with TypeName "chorus-code-reviewer".
1. Spawn the code-reviewer and wait for its completion message, passing it ideaUuid="${idea_uuid}" and the review round number (read prior code-review verdict comments on the idea to determine it). It reviews cross-task integration, architecture/convention consistency, security, regression/performance, feature-level test coverage, and overall code soundness, then posts ONE VERDICT comment on the idea.
2. Read THIS round's VERDICT on the idea (chorus_get_comments targetType="idea") — the comment posted after your dispatch, not an earlier round's. The invoke_subagent result is not the verdict; do not declare the feature shippable before you have read that comment. If it is missing, check what the reviewer did post: a comment reporting the round limit was reached, or any other explicit refusal to review, is a deliberate escalation — STOP: do not respawn, do not self-review, do not post a VERDICT of your own; leave it pending the human's decision. If it posted nothing at all, respawn once and apply this same check again to what the retry posts — an explicit refusal still means STOP; only a second true silence lets you review the idea's aggregate change yourself as a read-only pass and post the VERDICT. Absence is never a PASS.
3. PASS / PASS WITH NOTES -> the feature may ship.
4. FAIL -> the orchestrator invokes Quick Dev to ${fix_target}; never reopen completed tasks or apply untracked fixes. Group related small BLOCKERs by default and split only materially large or independently testable fixes.
5. Re-run only after every fix task passes AC self-check, independent task review, and admin verification to done. A failed or cancelled fix stops the loop and escalates. Keep maxCodeReviewRounds authoritative.
${report_line}
CTX
}

# reminder_verify_task <taskUuid> <projectRoot>
reminder_verify_task() {
  local task_uuid="$1" project_root="${2:-$PWD}" task_json out="" part
  [ -n "$task_uuid" ] || return 0
  [ "$HAVE_JQ" -eq 1 ] || return 0
  task_json=$("$API" mcp-tool chorus_get_task "{\"taskUuid\":\"${task_uuid}\"}" 2>/dev/null) || return 0
  [ -n "$task_json" ] || return 0
  V_PROPOSAL_UUID=$(printf '%s' "$task_json" | jq -r '.proposalUuid // empty' 2>/dev/null) || V_PROPOSAL_UUID=""
  V_PROJECT_UUID=$(printf '%s' "$task_json" | jq -r '.project.uuid // empty' 2>/dev/null) || V_PROJECT_UUID=""
  V_TASK_IDEA_UUID=$(printf '%s' "$task_json" | jq -r '.ideaUuid // empty' 2>/dev/null) || V_TASK_IDEA_UUID=""
  [ -n "$V_PROJECT_UUID" ] || return 0
  [ -n "$V_PROPOSAL_UUID" ] || [ -n "$V_TASK_IDEA_UUID" ] || return 0
  V_PROPOSAL_JSON=""
  if [ -n "$V_PROPOSAL_UUID" ]; then
    V_PROPOSAL_JSON=$("$API" mcp-tool chorus_get_proposal "{\"proposalUuid\":\"${V_PROPOSAL_UUID}\"}" 2>/dev/null) || return 0
    [ -n "$V_PROPOSAL_JSON" ] || return 0
  fi
  for part in "$(_branch_openspec_archive "$project_root" || true)" "$(_branch_code_review || true)" "$(_branch_idea_report_reminder || true)"; do
    [ -n "$part" ] || continue
    if [ -n "$out" ]; then
      out="${out}
${part}"
    else
      out="$part"
    fi
  done
  [ -n "$out" ] && printf '%s\n' "$out"
  return 0
}
