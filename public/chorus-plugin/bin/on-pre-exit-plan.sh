#!/usr/bin/env bash
# on-pre-exit-plan.sh — PreToolUse hook for ExitPlanMode
# Reminds to create a Chorus Proposal before moving to implementation.
#
# Output: JSON with additionalContext

set -euo pipefail

# Swarm worker children (CHORUS_SWARM_WORKER=1) carry only a scoped chw_ attempt
# credential and must not run session/plugin automation: no-op.
if [ "${CHORUS_SWARM_WORKER:-}" = "1" ]; then exit 0; fi

[ -z "${CHORUS_URL:-}" ] && exit 0

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
API="${SCRIPT_DIR}/chorus-api.sh"

CONTEXT="[Chorus Pre-Implementation Check]
Before exiting plan mode, ensure:
1. A Chorus Proposal exists with the planned document drafts and task drafts
2. Task dependency DAG is properly set up (dependsOnDraftUuids)
3. The Proposal has been submitted for approval (or you are working on already-approved tasks)
If no Proposal exists yet, create one with chorus_pm_create_proposal before implementing."

"$API" hook-output "" "$CONTEXT" "PreToolUse"
