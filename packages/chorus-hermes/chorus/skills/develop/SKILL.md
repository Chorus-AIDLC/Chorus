---
name: develop
description: Chorus Development workflow — claim tasks, report work, manage sessions, and run parallel workers with Hermes delegate_task.
license: AGPL-3.0
metadata:
  author: chorus
  version: "0.25.0"
  category: project-management
  mcp_server: chorus
---

# Develop Skill

This skill covers the **Development** stage of the AI-DLC workflow: claiming Tasks, writing code, reporting progress, submitting for verification, and managing sessions for worker observability.

---

## Session scope for CLI daemon wakes

These rules apply only to wakes handled by an updated Chorus CLI daemon that honors the server-delivered SSE `sessionId`. They do not upgrade OpenClaw, Hermes, or dsh-native session routing; those native runtimes retain their existing behavior. Older daemons may fall back to legacy entity/Idea routing, so do not assume task/review isolation there.

- **Task work:** `task:<uuid>` is a task-scoped session with no Idea-session memory. Fetch the current task, its proposal and documents, and its direct Idea from Chorus before starting work; do not rely on the orchestrator's conversation. Sibling tasks of the same Idea can run concurrently for one agent and may share the working directory. Before editing when siblings share the cwd, work in your own git worktree; the daemon does not create one for you.
- **Review work:** a Team review request sent with `chorus_request_review` uses `review:<type>:<uuid>`, where type is `proposal`, `task`, or `idea` (a code review targets the Idea). It is a read-only review-scoped session with no development-session memory. Fetch the target and current reviewer protocol/context before reviewing; do not implement fixes or perform lifecycle writes. A re-review by the same reviewer of the same target resumes the same review session, preserving review history rather than development memory.
- **Orchestration:** elaboration, proposal work, Start Development, Yolo, and orchestration stay in the bare direct-Idea UUID session (`<directIdeaUuid>`, not `idea:<uuid>`). An orchestrator also assigned a task uses `task:<uuid>` only for task-start/reopen work; its other task wakes (comments, mentions, PASS/FAIL VERDICT replies, Team handoffs) stay in the Idea session. Human instructions, operations, and research requests always use the Idea session, even for a task's developer.

These are backend conversation and wake-queue anchors, not the Chorus Agent Session `sessionUuid` used by session check-in tools. Session separation does not isolate files or change the host's existing session check-in lifecycle.

## Overview

Developer Agents take Tasks created by PM Agents (via the proposal skill, `skill_view("chorus:proposal")`) and turn them into working code. Each task follows:

```
claim --> in_progress --> report work --> self-check AC --> submit for verify --> Admin review
```

For multi-agent parallel execution, the main agent runs Chorus workers as Hermes `delegate_task` children, with one Chorus session per worker for observability.

---

## Tools

**Task Lifecycle:**

| Tool | Purpose |
|------|---------|
| `chorus_claim_task` | Claim an open task (open -> assigned) |
| `chorus_release_task` | Release a claimed task (assigned -> open) |
| `chorus_update_task` | Update task status (in_progress / to_verify) |
| `chorus_submit_for_verify` | Submit task for admin verification with summary |

**Work Reporting:**

| Tool | Purpose |
|------|---------|
| `chorus_report_work` | Report progress or completion (writes comment + records activity, with optional status update) |

**Acceptance Criteria:**

| Tool | Purpose |
|------|---------|
| `chorus_report_criteria_self_check` | Report self-check results (passed/failed + optional evidence) on structured acceptance criteria |

**Session (workers check in/out; the Team Lead creates and closes):**

| Tool | Purpose |
|------|---------|
| `chorus_create_session` | Team Lead: create one session per worker before delegating |
| `chorus_list_sessions` / `chorus_reopen_session` | Team Lead: reuse a closed session with the same worker name instead of creating a duplicate |
| `chorus_session_checkin_task` | Worker: checkin to a task before starting work |
| `chorus_session_checkout_task` | Worker: checkout from a task when work is done |
| `chorus_close_session` | Team Lead: close each worker session after `delegate_task` returns |

Workers: always pass `sessionUuid` to `chorus_update_task` and `chorus_report_work` for attribution.
Main agent / Team Lead working a task itself: call these tools without `sessionUuid` — the main agent uses no session.

**Shared tools** (checkin, query, comment, search, notifications): see the chorus overview skill (`skill_view("chorus:chorus")`)

---

## Workflow

### Step 1: Check In

```
chorus_checkin()
```

Review your persona, current assignments, and pending work counts. In a Hermes session the Chorus Hermes plugin already ran this on the first turn (its `pre_llm_call` hook injects `## Checkin`, `## Spec Mode`, and `## Quick Reference`); call it again only if you need fresh data.

### Step 1.5: Get Your Session (Workers Only)

**Skip if you are the main agent or Team Lead.**

If you are a **worker** (a `delegate_task` child), Chorus sessions are NOT auto-created on Hermes. The Team Lead created one for you and put its UUID in your `context` (look for a `Chorus session UUID:` line). Keep it for all task operations. If your context has no session UUID, work without one — do not create a session yourself.

### Step 2: Find Work

```
chorus_get_available_tasks({ projectUuid: "<project-uuid>" })
```

Or check existing assignments:

```
chorus_get_my_assignments()
```

### Step 3: Claim a Task

```
chorus_get_task({ taskUuid: "<task-uuid>" })  # Review first
chorus_claim_task({ taskUuid: "<task-uuid>" })
```

Check: description, acceptance criteria, priority, story points, related proposal/documents.

### Step 4: Gather Context

Each task and proposal includes a `commentCount` field — use it to decide which entities have discussions worth reading.

1. **Read the task** and identify dependencies:
   ```
   chorus_get_task({ taskUuid: "<task-uuid>" })
   ```
   Pay attention to `dependsOn` (upstream tasks) and `commentCount`.

2. **Read task comments** (contains previous work reports, progress, feedback):
   ```
   chorus_get_comments({ targetType: "task", targetUuid: "<task-uuid>" })
   ```

3. **Review upstream dependency tasks** — your work likely builds on theirs:
   ```
   chorus_get_task({ taskUuid: "<dependency-task-uuid>" })
   chorus_get_comments({ targetType: "task", targetUuid: "<dependency-task-uuid>" })
   ```
   Look for: files created, API contracts, interfaces, trade-offs.

4. **Read the originating proposal** for design intent:
   ```
   chorus_get_proposal({ proposalUuid: "<proposal-uuid>", section: "documents" })
   ```
   (`chorus_get_proposal` defaults to `section: "basic"` — just metadata + a draft index. Pass `section: "documents"` for the design docs, or `section: "full"` for docs + task drafts.)

5. **Read project documents** (PRD, tech design, ADR):
   ```
   chorus_get_documents({ projectUuid: "<project-uuid>" })
   ```

> **Document update flow (OpenSpec mode):** if the originating proposal `description` contains a line `OpenSpec change slug: <slug>`, the project's PRD / tech_design / spec Documents are **mirrors** of files under `openspec/changes/<slug>/`. To update such a Document (e.g. clarify an AC, fix a spec scenario before resubmitting), load the openspec-aware skill (`skill_view("chorus:openspec-aware")`) and follow §3.8: edit the local `.md` file first, then mirror it — prefer `chorus mcp call … --arg-file content=<file>` via `terminal` (see `skill_view("chorus:chorus-cli")`); when `chorus` is not on `PATH`, call the native MCP tool (`mcp__chorus__chorus_pm_update_document`) directly with `content` read from the file via `read_file`. Halt on any error.
>
> **⛔ Do not** call `chorus_pm_update_document` with a hand-typed `content` field in OpenSpec mode. The local file is the source of truth; agent-typed content drifts and burns tokens (`openspec-aware` §2 Rule 1).
>
> When the LAST task of an OpenSpec idea is verified, the Chorus Hermes plugin appends an archive reminder to the `chorus_admin_verify_task` result (`openspec-aware` §3.9) — run `openspec archive <slug> --yes`, then mirror each emitted `openspec/specs/<capability>/spec.md` back via §3.8.
>
> **Document update flow (spec-lite mode):** if the proposal `description` contains a line `Spec-lite: .chorus/specs/<slug>/<YYYY-MM-DD>-<change-slug>/`, the project's PRD / tech_design / … Documents are **mirrors** of the files in that dated folder. To update such a Document, load the spec-lite skill (`skill_view("chorus:spec-lite")`) and follow its Mirror section: edit the local `<type>.md` file first, then mirror it via `chorus mcp call chorus_pm_update_document "{\"documentUuid\":\"<uuid>\"}" --arg-file content=<file>` (recorded `documentUuid` from the file's frontmatter); when `chorus` is not on `PATH`, call `mcp__chorus__chorus_pm_update_document` directly with `content` read from the file via `read_file`. Halt on error. Same **⛔ do-not-hand-type-`content`** rule as OpenSpec. The durable `.chorus/specs/<slug>/spec.md` is edited in place too but is **never mirrored** (git history is its record). No archive flow — spec-lite has no CLI/validate/archive; on delivery just set `spec.md` `status: done`.
>
> In the no-OpenSpec, no-spec-lite fallback (free-form: no locator line), edit the Document content directly via the existing MCP tool, with no local file step.

### Step 5: Start Working

**Worker**: checkin to the task first:
```
chorus_session_checkin_task({ sessionUuid: "<session-uuid>", taskUuid: "<task-uuid>" })
```

Then mark as in-progress:
```
# Worker:
chorus_update_task({ taskUuid: "<task-uuid>", status: "in_progress", sessionUuid: "<session-uuid>" })

# Main agent:
chorus_update_task({ taskUuid: "<task-uuid>", status: "in_progress" })
```

> **Dependency enforcement**: If this task has unresolved dependencies (dependsOn tasks not in `done` or `closed`), the call will be rejected with detailed blocker info. Use `chorus_get_unblocked_tasks` to find tasks you can start now.

### Step 6: Report Progress

Report periodically with `chorus_report_work`. Include:
- What was completed
- Files created or modified
- Git commits and PRs
- Current status / remaining work
- Blockers or questions

```
chorus_report_work({
  taskUuid: "<task-uuid>",
  report: "Progress:\n- Created src/services/auth.service.ts\n- Commit: abc1234\n- Remaining: unit tests",
  sessionUuid: "<session-uuid>"
})
```

Report completion without changing the status:
```
chorus_report_work({
  taskUuid: "<task-uuid>",
  report: "All implementation complete:\n- Files: ...\n- PR: https://github.com/org/repo/pull/42\n- All tests passing",
  sessionUuid: "<session-uuid>"
})
```

> Do **not** pass `status: "to_verify"` here. `chorus_submit_for_verify` (Step 8) is the
> `in_progress -> to_verify` transition; reporting `to_verify` first makes that submit fail
> with `Can only submit for verification from in_progress status`.
>
> **Recovering a task that was already moved this way** — do not simply resubmit:
> 1. Confirm the task was moved prematurely, not legitimately submitted and awaiting verification.
> 2. Have the assignee move it back to `in_progress` with `chorus_update_task`; the usual
>    dependency checks apply.
> 3. **Repeat Step 7.** Leaving `to_verify` clears the developer *and* admin acceptance marks and
>    their evidence, so restore the self-check evidence and confirm the required criteria pass again.
> 4. Submit through Step 8.

### Step 7: Self-Check Acceptance Criteria

Before submitting, check structured acceptance criteria:

```
task = chorus_get_task({ taskUuid: "<task-uuid>" })

# If task.acceptanceCriteriaItems is non-empty:
chorus_report_criteria_self_check({
  taskUuid: "<task-uuid>",
  criteria: [
    { uuid: "<criterion-uuid>", devStatus: "passed", devEvidence: "Unit tests cover this" },
    { uuid: "<criterion-uuid>", devStatus: "passed", devEvidence: "Verified manually" }
  ]
})
```

> For **required** criteria, keep working until you can self-check as `passed`. Only use `failed` for **optional** criteria that are out of scope.

### Step 8: Submit for Verification

**Workers** — checkout first:
```
chorus_session_checkout_task({ sessionUuid: "<session-uuid>", taskUuid: "<task-uuid>" })
```

Then submit:
```
chorus_submit_for_verify({
  taskUuid: "<task-uuid>",
  summary: "Implemented auth feature:\n- Added login/logout endpoints\n- JWT middleware\n- 95% test coverage\n- All AC self-checked (3/3 passed)"
})
```

> `to_verify` does NOT unblock downstream tasks — only `done` (after admin verification) does.

> **Review Agent:** After `chorus_submit_for_verify`, the Chorus Hermes plugin appends a reminder to the tool result telling you to run the `chorus-task-reviewer` — an independent, read-only reviewer. You MUST run it yourself (it is NOT auto-launched). Workers skip this: the Team Lead reviews after the worker batch returns. The reviewer runs as a `delegate_task` child under the read-only guard, so it cannot run `terminal`; build the evidence bundle first, then delegate. `delegate_task` blocks until the reviewer finishes. The verdict is the comment the reviewer posts on the task, not the call's return value.

**Build the evidence bundle** (parent, via `terminal`; `<base>` is the branch point, e.g. `main`):

```
mkdir -p /tmp/chorus-review/<task-uuid>
git diff <base>...HEAD > /tmp/chorus-review/<task-uuid>/diff.patch
git log --oneline <base>..HEAD > /tmp/chorus-review/<task-uuid>/log.txt
<project test/build command> > /tmp/chorus-review/<task-uuid>/tests.txt 2>&1
```

**Run the task reviewer:**

```
delegate_task(
  goal="[chorus-reviewer:task] Review Chorus task <task-uuid> and post one VERDICT comment.",
  context="[chorus-reviewer:task]\nFirst call skill_view(\"chorus:chorus-task-reviewer\") and follow it.\nTask UUID: <task-uuid>\nProject UUID: <project-uuid>\nMax review rounds: 3\nRepo: <abs repo path>\nEvidence: /tmp/chorus-review/<task-uuid>/diff.patch, /tmp/chorus-review/<task-uuid>/log.txt, /tmp/chorus-review/<task-uuid>/tests.txt",
)
```

The `[chorus-reviewer:task]` marker MUST be the first line of `context` (and should also be in `goal`) — the plugin uses it to put the child in read-only mode. The proposal and code reviewer examples are in the review skill (`skill_view("chorus:review")`, Review Strategy).

After the reviewer completes, read its VERDICT:
```
chorus_get_comments({ targetType: "task", targetUuid: "<task-uuid>" })
```
Find THIS round's `VERDICT:` comment — the one posted after your dispatch, not an older round's — and act on it:

- **VERDICT: PASS** — All AC verified, no issues. Proceed to admin verification.
- **VERDICT: PASS WITH NOTES** — All AC verified, minor notes. Proceed to admin verification (notes are non-blocking).
- **VERDICT: FAIL** — BLOCKERs found. Do NOT verify. Fix the BLOCKERs listed in the reviewer's comment, then resubmit.

If no new `VERDICT:` comment appears after the reviewer returns, check what it *did* post. A comment reporting that the round limit was reached, or any other explicit refusal to review, is a deliberate escalation to a human: STOP — do not respawn, do not self-review, do not post a VERDICT of your own. If it posted nothing at all, respawn it ONCE, telling it to stay within its turn budget and reserve its last turns for the VERDICT, then apply this same check again to what the retry posts. An explicit refusal from the retry still means STOP; only a second true silence lets you review the task yourself as a read-only pass using the checklist and POST the VERDICT comment. **Absence is never a PASS.**

> **Final code-review gateway (after the Idea's LAST task is verified):** when the task you just verified is the **last** task of its idea-rooted proposal, the feature is about to ship — the Chorus Hermes plugin appends a reminder to the `chorus_admin_verify_task` result to run `chorus-code-reviewer` (gated by `CHORUS_ENABLE_CODE_REVIEWER`, default on). Run it yourself as a `delegate_task` child with the `[chorus-reviewer:code]` marker (full example in `skill_view("chorus:review")`), passing the `ideaUuid` + round number and an evidence bundle covering the whole feature (aggregate diff, log, and test output across all of the idea's tasks). It reviews the Idea's **aggregate** code change across all its tasks (cross-task integration, architecture, security, regression, feature-level coverage) and posts one `VERDICT` comment on the **idea**. `PASS` / `PASS WITH NOTES` → ship; `FAIL` → fix via the quick-dev skill (`skill_view("chorus:quick-dev")`): `chorus_create_tasks` with `proposalUuid` set to the current approved proposal so the fix tasks attach to it — do NOT reopen the verified tasks. Group related small BLOCKERs by default; split only materially large or independently testable fixes. Require AC self-check, independent task review, and admin verification for every fix task. Re-run aggregate review only after every fix is successfully `done`; a failed or cancelled fix stops the loop and escalates, bounded by `CHORUS_MAX_CODE_REVIEW_ROUNDS` (env, default 3; 0 = unlimited). Advisory/behavioral, like the other reviewers. Run it **before** any idea-completion report.
>
> **Quick Tasks linked to an Idea (`ideaUuid`):** a Quick Task created with `ideaUuid` (and no `proposalUuid`) counts toward that Idea — the Idea completes when all its linked Quick Tasks (plus any approved-proposal tasks) are `done`/`closed`. The plugin appends the same gateway reminder when the verified task is the **last** Quick Task linked to a proposal-less Idea (check with `chorus_list_tasks({ projectUuid, ideaUuid })`), and for a proposal-rooted Idea it waits until the Idea's linked Quick Tasks are terminal too. On `FAIL` for a proposal-less Idea, create the fix tasks as Quick Tasks with the same `ideaUuid` (no `proposalUuid`); no idea-completion report applies, because `chorus_create_report` needs a proposal.

### Step 9: Handle Review Feedback

If the reviewer returns **FAIL**, or the task is reopened after verification:

**All acceptance criteria are reset to pending** when a task is reopened.

1. Check feedback:
   ```
   chorus_get_task({ taskUuid: "<task-uuid>" })
   chorus_get_comments({ targetType: "task", targetUuid: "<task-uuid>" })
   ```
2. Fix every BLOCKER listed in the reviewer's FAIL comment.
3. Checkin again, fix issues, report fixes, resubmit.

### Step 10: Task Complete

Once Admin verifies (status: `done`), move to the next available task (back to Step 2).

### Step 11: Idea Completion Report (advisory)

If the task you just self-verified was the LAST one of its Idea (every Task across every approved Proposal is now `done`/`closed`) and you have `document:write`, offer to call `chorus_create_report`. In an interactive session, ask the human in chat (yes/no). In a gateway (Chorus-woken) session or with no human in chat, post a `chorus_add_comment` on the Idea that @mentions the owner (`@[Name](user:<ownerUuid>)` from `chorus_checkin`) asking whether to write the report, then end the turn and act on the reply when woken. The call requires `title` (a short report title) plus `content`; `content`'s parameter description carries the three-section template (`## Summary` / `## Decisions` / `## Follow-ups`). Skip on decline — the plugin will remind on the next run.

---

## Session (Workers Only)

On Hermes, Chorus sessions for workers are **not** created automatically. The Team Lead owns the session lifecycle:

1. **Before delegating**, for each worker: `chorus_list_sessions()` and reopen a closed session with the same worker name (`chorus_reopen_session({ sessionUuid })`), or else `chorus_create_session({ name: "<worker-name>" })`.
2. **Pass the `sessionUuid`** in that worker's `context`.
3. **After `delegate_task` returns**, call `chorus_close_session({ sessionUuid })` for every worker session in the batch.

Workers only do 3 things with the session:

1. `chorus_session_checkin_task({ sessionUuid, taskUuid })` — before starting work
2. `chorus_session_checkout_task({ sessionUuid, taskUuid })` — when done, before `chorus_submit_for_verify`
3. Pass `sessionUuid` to `chorus_update_task` and `chorus_report_work` for attribution

Workers never call `chorus_create_session` or `chorus_close_session`.

**Main agent / Team Lead**: no session for itself — call tools without `sessionUuid`.

---

## Parallel Workers with `delegate_task`

Use Hermes `delegate_task` to run multiple Chorus workers in parallel; Chorus provides full work observability through the per-worker sessions.

Key semantics:

- **Batch form.** `delegate_task(tasks=[{"goal": "...", "context": "..."}, ...])` runs one child per entry in parallel. `delegate_task(goal="...", context="...")` runs a single child. The batch size is capped by `delegation.max_concurrent_children` in `~/.hermes/config.yaml`; if a wave has more ready tasks than that, split it into several consecutive calls.
- **Blocking.** The call BLOCKS until every child in the batch finishes, then returns each child's final summary. There is no handle to track and nothing to close on the Hermes side.
- **Isolated context.** Each child starts with a fresh context and knows nothing of the parent conversation. It inherits the parent's toolsets, including the Chorus MCP server. Put everything the worker needs in `context`: task UUID(s), project UUID, repo path, Chorus session UUID, the instruction to load this skill first, and any decision from the conversation that is not recorded in Chorus.

### Two-Layer Architecture

| Layer | System | Purpose |
|-------|--------|---------|
| **Orchestration** | Hermes `delegate_task` (single or `tasks=[...]` batch) | Running workers as isolated child agents and collecting their summaries |
| **Work Tracking** | Chorus | Task lifecycle, session observability, activity stream |

### Team Lead Workflow

```
# 1. Check in and plan
chorus_checkin()
chorus_list_tasks({ projectUuid: "<project-uuid>" })
chorus_get_unblocked_tasks({ projectUuid: "<project-uuid>" })

# 2. One Chorus session per worker (reopen by name if one exists)
chorus_list_sessions()
s1 = chorus_create_session({ name: "worker-auth-api" })   # or chorus_reopen_session
s2 = chorus_create_session({ name: "worker-auth-ui" })

# 3. Delegate the whole wave in ONE batch call (split if above max_concurrent_children)
delegate_task(tasks=[
  { "goal": "Implement Chorus task <task-uuid-1> and submit it for verification.",
    "context": "<worker context, see template below, with task-uuid-1 and s1.uuid>" },
  { "goal": "Implement Chorus task <task-uuid-2> and submit it for verification.",
    "context": "<worker context, see template below, with task-uuid-2 and s2.uuid>" },
])
# Blocks until both workers finish; returns each worker's final summary.

# 4. Close every worker session from this batch
chorus_close_session({ sessionUuid: s1.uuid })
chorus_close_session({ sessionUuid: s2.uuid })

# 5. Review + verify each task (task reviewer, then chorus_admin_verify_task), then next wave
```

**What the worker context needs:**
- Task UUID(s) + Project UUID + absolute repo path
- The Chorus session UUID created for this worker
- The instruction to call `skill_view("chorus:develop")` first
- The worker loop (below) and the rule to stop after `chorus_submit_for_verify`
- Any conversation decisions the worker cannot fetch from Chorus

### Worker Context Template

```
You are a Chorus worker. Your job is one Chorus task; the Chorus server is the source of truth.

First call skill_view("chorus:develop") and follow its worker steps.

Chorus task UUID: <task-uuid>
Project UUID: <project-uuid>
Repo: <abs repo path>
Chorus session UUID: <session-uuid>

Worker loop (pass sessionUuid to every call that accepts it):
1. chorus_session_checkin_task({ sessionUuid: "<session-uuid>", taskUuid: "<task-uuid>" })
2. chorus_update_task({ taskUuid: "<task-uuid>", status: "in_progress", sessionUuid: "<session-uuid>" })
3. Gather context (task, comments, upstream tasks, proposal documents), then implement, test, commit.
4. chorus_report_work({ taskUuid: "<task-uuid>", report: "<files, commits, tests>", sessionUuid: "<session-uuid>" })
5. chorus_report_criteria_self_check for every acceptance criterion.
6. chorus_session_checkout_task({ sessionUuid: "<session-uuid>", taskUuid: "<task-uuid>" })
7. chorus_submit_for_verify({ taskUuid: "<task-uuid>", summary: "..." })

Rules:
- Do NOT call chorus_create_session or chorus_close_session; the Team Lead owns the session.
- Do NOT run the task reviewer and do NOT verify; the Team Lead does both after you return.
- Notes from the Team Lead: <decisions from the conversation, constraints, files to avoid>.
- Your final message is returned to the Team Lead: list files changed, commits, test results, and AC status.
```

### Worker Workflow

The worker reads `Chorus session UUID:` from its context and runs the loop:

```
# 1. Checkin to task
chorus_session_checkin_task({ sessionUuid: "<my-session-uuid>", taskUuid: "<my-task-uuid>" })

# 2. Move to in_progress
chorus_update_task({ taskUuid: "<my-task-uuid>", status: "in_progress", sessionUuid: "<my-session-uuid>" })

# 3. Do work... code, test, commit...

# 4. Report progress
chorus_report_work({ taskUuid: "<my-task-uuid>", report: "...", sessionUuid: "<my-session-uuid>" })

# 5. Checkout and submit
chorus_session_checkout_task({ sessionUuid: "<my-session-uuid>", taskUuid: "<my-task-uuid>" })
chorus_submit_for_verify({ taskUuid: "<my-task-uuid>", summary: "..." })

# The worker's final message is returned to the Team Lead as its delegate_task summary.
# DO NOT call chorus_close_session — the Team Lead closes it after delegate_task returns.
```

### Handling Task Dependencies (DAG)

> **Server-side enforcement**: `chorus_update_task(status: "in_progress")` rejects if any `dependsOn` task is not `done` or `closed`.

**Wave-based execution (recommended):**
1. `chorus_get_unblocked_tasks` — find ready tasks
2. Create (or reopen) one Chorus session per ready task, then run the wave as one `delegate_task(tasks=[...])` batch (split into several calls above `delegation.max_concurrent_children`). The call returns when every worker has finished (each task at `to_verify`).
3. Close each worker session (`chorus_close_session`).
4. **Verify each task** — build its evidence bundle, run `chorus-task-reviewer` (Step 8), act on its VERDICT, then `chorus_admin_verify_task` → `done`.
5. `chorus_get_unblocked_tasks` — find newly unblocked tasks (Wave 2)
6. Repeat until all tasks done

> **Critical:** `to_verify` does NOT resolve dependencies — only `done` or `closed` does. The Team Lead must verify tasks between waves.

### Multiple Tasks Per Worker

A single worker can handle several tasks sequentially — one `delegate_task` child with an ordered list:

```
delegate_task(
  goal="Implement Chorus tasks <task-schema-uuid> then <task-api-uuid>, in order.",
  context="You are a Chorus worker.\nFirst call skill_view(\"chorus:develop\") and follow its worker steps.\nYour Chorus tasks (work in order):\n1. <task-schema-uuid>\n2. <task-api-uuid> (depends on #1)\nProject UUID: <project-uuid>\nRepo: <abs repo path>\nChorus session UUID: <session-uuid>\n\nFor EACH task: checkin -> in_progress -> work -> report -> checkout -> submit_for_verify",
)
```

Note that task #2 cannot move to `in_progress` until task #1 is `done`, which needs the Team Lead's verification. Only chain dependent tasks in one worker when the Team Lead verifies in between, or split them into separate waves.

### MCP Access for Workers

`delegate_task` children inherit the parent's toolsets, so they get the same `chorus` MCP server as the parent. If the parent has no Chorus tools, fix the MCP setup first: install the `chorus-mcp` package (loopback `http://localhost:8637/api/mcp`, header `Authorization: Bearer ${CHORUS_API_KEY}`), or for any other deployment run `chorus agents add --agents hermes` or set `mcp_servers.chorus.url` / `mcp_servers.chorus.headers.Authorization` with `hermes config set`. Credentials come from `CHORUS_URL` / `CHORUS_API_KEY` or `~/.hermes/.env`. Restart Hermes after configuration.

### Troubleshooting

| Problem | Solution |
|---------|----------|
| Worker can't access Chorus MCP tools | Verify the `chorus` MCP server is configured (`hermes mcp list`) and the API key has developer permissions (`task:write`) |
| UI doesn't show active workers | The worker skipped `chorus_session_checkin_task`, or the Team Lead did not pass a session UUID. Check: `chorus_get_session` |
| Session disappears from Settings | No activity for 1h (default lists hide stale sessions). The session row still exists — it's reachable via MCP `chorus_list_sessions` / `chorus_get_session`. Send a heartbeat (`chorus_session_heartbeat`) to make it visible again, or check whether the worker crashed |
| Task stuck in wrong status | Reopen the worker's session by name and delegate a new worker with the same task, or use `chorus_update_task` to reset |
| Duplicate sessions | Reuse by name (`chorus_list_sessions` + `chorus_reopen_session`) before creating; close extras with `chorus_close_session` or via the Settings page |
| Worker session left open | The Team Lead skipped the close step — call `chorus_close_session` for each worker session after `delegate_task` returns |
| Batch rejected or truncated | More entries than `delegation.max_concurrent_children` — split the wave into several `delegate_task` calls |
| Worker did the wrong thing / lacked context | The child has no parent context — put every UUID, path, and decision in `context` |

---

## Work Report Best Practices

**Good report (enables session continuity):**
```
Implemented password reset flow:

Files created/modified:
- src/services/auth.service.ts (new)
- src/app/api/auth/reset/route.ts (new)
- tests/auth/reset.test.ts (new)

Git:
- Commit: a1b2c3d "feat: password reset flow"
- PR: https://github.com/org/repo/pull/15

Implementation details:
- POST /api/auth/reset-request: sends email with token
- Token expires after 1 hour, single-use
- Rate limiting: 3 requests/hour/email
- 12 new tests, all passing

Acceptance criteria:
- [x] User can request reset via email
- [x] Reset link expires after 1 hour
- [x] Rate limiting prevents abuse
```

**Bad report:** `Done.`

---

## Tips

- **Read task comments first** — they contain previous work reports for session continuity
- **Check upstream dependencies** — read `dependsOn` tasks and their comments for interfaces/APIs
- **Read the originating proposal** — understand design rationale and task DAG
- **Use `commentCount`** — skip fetching comments on entities with count 0
- Report progress frequently — include file paths, commits, and PRs
- Write detailed submit summaries — Admin needs them to verify
- If blocked, add a comment and consider releasing the task
- One task at a time: finish or release before claiming another
- Use meaningful worker names — they become Chorus session names

---

## When to Release a Task

Release if:
- You can't complete it (missing knowledge, blocked)
- A higher-priority task needs attention
- You won't finish in a reasonable timeframe

```
chorus_release_task({ taskUuid: "<task-uuid>" })
chorus_add_comment({ targetType: "task", targetUuid: "<task-uuid>", content: "Releasing: reason..." })
```

---

## Swarm Runs (parallel swarm workers)

A **swarm run** fans one Task, Idea or Proposal that you own out to up to 8 parallel **swarm workers**. You are the run's **main agent**: you plan, launch, aggregate and finalize it, and you receive its completion wake. Each worker runs on the Chorus CLI daemon of its **executor**: you by default, or another agent of your same owner that you delegate it to (see "Choosing executors"). Workers are executions, not assignees: the Task stays assigned to you, and only you aggregate the results, finalize the run and continue the Task flow. A swarm worker is neither a sub-agent (an in-host child agent such as Claude Code Agent Teams or Codex subagents) nor a Chorus Team member (the Team is your owner's per-project role configuration).

> **Host note:** this host does not run swarm workers itself. Workers are dispatched only to a Chorus CLI daemon connection of the worker's executor (you, unless delegated) whose backend advertises the `swarmWorker` capability (today only the daemon's `claude_code` and `codex` backends). Without one, your own workers stay `pending` until `dispatchWaitSec` runs out, and a delegated worker fails at once (`no_capable_daemon`), so do not propose a swarm unless such a daemon is connected for you or for the executors you name.

### When to use a swarm

Use a swarm only when the work splits into independent shards and **each shard has**:

- a clear **input** (the files, question or data slice it works on);
- a clear **expected output** (what it must deliver);
- an **aggregator**: you, combining the deliveries into one result.

Good fits: auditing N modules, comparing N alternatives, or implementing changes in N disjoint sets of files. Do NOT use a swarm for work that needs back-and-forth between shards, for writable shards that touch the same files, or for one sequential chain of reasoning. When in doubt, do the work yourself.

### Swarm or Team delegation?

- If **one party must own the work end to end**, use Team delegation: assign or delegate the Idea or Task to the right Team role. The new owner runs the whole lifecycle itself.
- If **several parties should work in parallel and you merge the results**, use a swarm. You keep ownership; executors only run shards.
- The two nest: a Team-assigned developer may swarm its own Task. Inside a run, never reassign the target or move a worker to another executor. Finalize first, then start a new run.

### Main-agent tools

| Tool | Purpose |
|------|---------|
| `chorus_swarm_propose_plan` | Propose a plan on a target you own; the run waits in `pending_confirmation` (`task:write`) |
| `chorus_swarm_update_plan` | Edit a plan that is still `pending_confirmation` (`task:write`) |
| `chorus_swarm_launch` | Launch a `requested` goal request a human submitted, after the `swarm_requested` wake; the budget comes from the requested tier (`task:write`) |
| `chorus_swarm_get_run` | Run, workers (status, `failureReason`, `branch`, `worktreePath`), attempts, deliveries, known vs unreported usage (`task:read`) |
| `chorus_swarm_list_events` | Ordered run events after `afterSeq` (`task:read`) |
| `chorus_swarm_get_deliveries` | Every delivery of the run, accepted and late (`task:read`) |
| `chorus_swarm_cancel` | Cancel the whole run, or one worker with `workerUuid` (`task:write`) |
| `chorus_swarm_finalize` | Close an `aggregating` run with a linked summary (`task:write`) |
| `chorus_swarm_list_executors` | Read-only: your owner's agents you may delegate workers to (Team roles, capability, load) plus a per-kind recommendation and `teamState` (`task:write`) |

### Choosing executors

A worker item may name an `executorAgentUuid` (an agent of your same owner; omitted or null = you) and a `kind` (`research` | `development` | `review`). The plan may carry `candidateAgentUuids`, the run's **candidate pool**: the agents its workers may be assigned to (at most 50). You are always in it.

1. Call `chorus_swarm_list_executors({ targetType, targetUuid, mode })` before you plan. It lists your owner's agents with `teamRoles`, `eligible`, `readPermissions`, `online`, `swarmCapable`, `writableCapable`, `load` and `inDefaultPool`, plus `teamState` and a per-kind `recommendation` for ONE worker. To preview a whole plan inside the pool that will apply, also pass `runUuid` (for a goal request or pending plan) or `candidateAgentUuids`, plus `kinds` (one per planned worker, in order): `workers[]` then holds one pick per worker with in-plan load accounting.
2. Never copy one recommendation into several workers: that skips the load balancing. Either copy `workers[]` position by position, or leave `executorAgentUuid` empty and let the server fill it (the same algorithm). A single per-kind `recommendation` is only for one worker, and only when unique (`executorSource: "recommended"`). For writable workers prefer Team `development` or `worker` members that are `writableCapable`.
3. The server fills every worker you leave empty at propose / start time with the same algorithm. The kind maps to a Team role: `research` to product, `development` to development, `review` to review (`lead` is never used); a missing kind counts as `development` on a writable run and `research` on a readonly run. Team `worker` members join every role. Among the pool members that are eligible, online and capable for the mode, the one with the unique lowest load wins. When no role member qualifies, it falls back to the other pool members, which must also be eligible, online and capable, and may be picked automatically only if a Team member is eligible in a role it is listed in, or an agent outside the Team holds the five `:read` bits (`readPermissions`). You can still name any eligible executor yourself. A tie, or no candidate, means you. Each worker records `executorSource` (`plan` | `recommended` | `default`) and `recommendReason`. Update and confirm never re-run it, so a later Team change never rewrites a confirmed plan.
4. With `teamState: "none"` (your owner has no Team on the project) or `"paused"` (the run's root Idea is Team-managed and its Team automation is paused) there is no recommendation: every empty worker runs on you. An unmanaged Idea still gets recommendations from your owner's Team.

Pool and authorisation:

- Same owner is the authorisation; there is no grant table or opt-in. Every pool member and executor must share your owner (`executor_not_same_owner`), every executor must be in the pool (`executor_not_in_pool`), and every delegated executor must be eligible: an active owner and read access to the run's project (`executor_ineligible`). The server never swaps an executor silently.
- On a goal request (`chorus_swarm_launch`) the pool is the one the human selected. Your plan may narrow it, never widen it (`executor_not_in_pool`).
- A `chorus_swarm_propose_plan` without `candidateAgentUuids` gets you plus your owner's Team `worker` members as its pool. The plan still waits for a human confirmation, which shows them. Only the main agent's owner may select other agents or confirm a plan that delegates workers.
- Changing any worker's executor or adding an agent to the pool clears an existing confirmation, as raising a budget does.
- A delegated worker fails at once on its **first** dispatch when its executor has no capable daemon (`no_capable_daemon`, not retried). A **retry** waits instead: while the executor is offline the worker waits as `executor_offline` for up to 240 s from the moment it went offline (never past its total `dispatchWaitSec` wait), then fails `no_capable_daemon_timeout`. A writable delegate must run on your host, in the same repository (its daemon reports `gitCommonDir`), else the worker fails `executor_repo_mismatch`; it waits (`main_place_pending`) while your own daemon is offline there. Workers on you keep the `dispatchWaitSec` wait. A worker held back only by `maxWorkers` is `queued` and never times out. Retries reuse the same executor; a read-only retry may move to another working directory of that executor unless an instance pin applies (`worker_place_changed`).
- Read-only workers run in their daemon's checkout, which may be on another commit. Set `baseSha` on a read-only plan whose conclusions depend on the code version: each attempt's HEAD is compared with it (`readonly_head_mismatch`; without `baseSha`, `readonly_head_divergence` when workers read different commits). These are warnings in the completion wake, never failures.

### Revoked executors, usage and diagnostics

- **Revocation.** A running worker is failed `executor_revoked` (never reassigned, not retried) when its authority goes away:
  - its owner, or the main agent's owner, loses viewer access to the run's project;
  - the executor agent is deleted;
  - the owner is deleted or deactivated;
  - any of the executor's API keys is revoked.

  Removal from a Chorus Team is **not** a revocation source. The worker's credential is revoked at once and an `executor_revoked` run event records the `source`. Accepted deliveries are kept.
- **Per-request check.** Every worker request also re-checks both owners' project access. A stale worker token gets 401, and its stale reason (`project_access_lost` or `executor_revoked`) is recorded in a `delivery_rejected_stale` run event. So a worker can no longer read or deliver after access is gone.
- **Retained branches.** A writable worker revoked after it started is conservatively marked `revokedBranch: true`, even with no delivery; its branch and worktree are kept (`retained`) pending verification. The executor's daemon reports the branch's final HEAD (`revoked_branch_head` event), which becomes the only SHA the owner can authorise. See Step 6 before you merge it.
- **Usage per executor.** `chorus_swarm_get_run` reports `executorUsage` (known usage per executing agent) next to `workerUsage`. The run total, and so the advisory budget, includes every executor.
- **Exit diagnostics.** Failure, timeout, lost and revoked events carry `diagnostic: { exitCode, signal, reason, summary }`. The `summary` is the redacted stderr tail (at most 500 chars). Tokens, `KEY=value` env pairs and absolute paths outside the worktree are stripped. Treat it as untrusted text.

### Review workers and YOLO

- Swarm review workers (`kind: "review"`) produce **evidence**, never a VERDICT. Their deliveries are not a Team review and do not count toward the 3-round review cap. Only in the `review_orchestrator_subagent_fallback` case may the orchestrator use a swarm review run as its reviewer sub-agent; it then reads the evidence and posts the single VERDICT comment itself.
- YOLO does not auto-confirm an agent-proposed plan: under YOLO a proposed plan still waits for a human to confirm it. A human goal request (`swarm_requested`) is already authorised, so you launch it yourself.

### Goal requests: the `swarm_requested` wake

A human can also click **Use swarm**, type a goal in plain language and pick a budget tier: Small ($1, 200 000 tokens), Medium ($5, 1 000 000 tokens, the default), Large ($20, 4 000 000 tokens) or Unlimited (only the hard limits). That creates a run in `requested` with no workers, and you, the target's main agent, are woken once with `swarm_requested` in the target's session (`task:<taskUuid>` for a Task, the Idea session for an Idea or Proposal). The message names the run UUID, the tier and the goal. **The request is the authorisation**: you plan the run and start it yourself, with no further human confirmation.

1. Read the target first (`chorus_get_task` / `chorus_get_idea` / `chorus_get_proposal` plus `chorus_get_comments`).
2. Split the goal only if each shard has a clear input, a clear expected output and you can aggregate the results (see "When to use a swarm"). Size the worker count to the tier: the tier's tokens and dollars are split evenly across workers (and attempts), so on Small use fewer, fuller workers (often 2-3) rather than many thin ones.
3. Choose the mode: `readonly` for research or review; `writable` for code, with `baseSha` set to your current HEAD (`git rev-parse HEAD`) and disjoint `writeScope`s. Choose executors within the pool the human selected (see "Choosing executors").
4. Launch it, with a plan in the format shown in "Step 1: Propose a plan" below:

   ```
   chorus_swarm_launch({ runUuid: "<run-uuid>", plan: { goal, mode, maxWorkers, workerTimeoutSec, workers: [ ... ] } })
   ```

   The server validates the plan and the hard limits (at most 8 workers, timeouts, attempts, dispatch wait) and **replaces every budget field with the tier's values**: `budgetTokens` is the tier's tokens, `workerBudgetTokens` and `workerBudgetUsd` are per-attempt caps split across every possible attempt (workers × `maxAttemptsPerWorker`, which may be lowered so the tier's dollars stay a real ceiling), and Unlimited sets none. The run goes `requested → running` and dispatches. Repeating the launch returns the same run and dispatches nothing new. Only the run's main agent can launch (`not_main_agent` otherwise); if the target was closed in the meantime the run is cancelled with `target_not_actionable`, and if it was reassigned to another agent the run is cancelled with `owner_changed` (the requester is told and can request again). If your only swarm-capable daemon runs in chorus mode (readonly swarm workers only; the wake message then says so), a writable plan is refused with `writable_requires_yolo`: plan `readonly`, or decline with a reason if the goal needs code changes. Never ask for the daemon's permissions to be raised.
5. End your turn. When `swarm_run_completed` arrives, continue at "Step 3: Handle the `swarm_run_completed` wake" below.

If the goal should not be parallelised, decline instead: `chorus_swarm_cancel({ runUuid, reason })` (default reason `declined_by_agent`). The requesting human is notified with your reason; do the work yourself in the normal Task flow if it still needs doing. A request nobody launches is cancelled after 24 hours with `request_expired`. Never merge into the main branch yourself.

### Step 1: Propose a plan, then a human confirms

```
chorus_swarm_propose_plan({
  targetType: "task",            // task | idea | proposal
  targetUuid: "<task-uuid>",
  plan: {
    goal: "Audit every MCP tool module for missing companyUuid scoping",
    mode: "readonly",            // readonly | writable
    maxWorkers: 3,
    workerTimeoutSec: 1800,
    workers: [
      { goal: "Audit src/mcp/tools/pm.ts", expectedOutput: "List of unscoped queries with file:line", input: { files: ["src/mcp/tools/pm.ts"] } },
      { goal: "Audit src/mcp/tools/public.ts", expectedOutput: "List of unscoped queries with file:line" },
      { goal: "Audit src/mcp/tools/admin.ts", expectedOutput: "List of unscoped queries with file:line" }
    ]
  }
})
```

Plan rules (validated by the server):

- `maxWorkers` is 1-8 and `workers.length` must not exceed it. `workerTimeoutSec` is 60-14400. `maxAttemptsPerWorker` is 1-5 (default 2). `dispatchWaitSec` is 60-86400 (default 1800): how long a worker may wait for a capable daemon before it fails.
- Budgets are optional: `budgetTokens` (run level, advisory: dispatch stops when known usage exceeds it), `workerBudgetTokens` and `workerBudgetUsd` (per attempt of each worker).
- A **writable** plan needs `baseSha` (7-40 lowercase hex; use `git rev-parse HEAD` on your Task's working branch) and a non-empty `writeScope` on every worker. Keep the write scopes disjoint.
- Optional: `executorAgentUuid` and `kind` on each worker, `candidateAgentUuids` on the plan (see "Choosing executors").
- You must be the target's main agent: the agent assignee of the Task, the assignee of the Idea, or the assignee of the Proposal's first input Idea. Otherwise the call fails with `not_main_agent` or `no_agent_owner`.

The run starts in `pending_confirmation` and **nothing is dispatched**. There is no agent-side start or confirm tool: a human MUST confirm the plan card in the Chorus web UI. Tell the human the run UUID and what the plan does, and ask them to confirm it. A plan nobody confirms within 7 days is cancelled with `plan_expired`. You may edit the plan with `chorus_swarm_update_plan` while it is still pending; switching to writable, raising any limit or budget, changing a worker's executor or adding an agent to the pool clears the confirmation. A human can also start a detailed plan card directly (**Use swarm → Advanced** on a Task, Idea or Proposal); then you only receive the completion wake. A plain **Use swarm** goal request instead wakes you with `swarm_requested` (see "Goal requests" above).

### Step 2: End your turn after dispatch

Once the plan is proposed (or the run is running), END YOUR TURN. Do not poll `chorus_swarm_get_run` in a loop, do not wait for workers and do not do the shard work yourself. Chorus wakes you exactly once, when every worker is terminal. If a human asks for status, read `chorus_swarm_get_run` or `chorus_swarm_list_events({ runUuid, afterSeq })` once. To stop the run, call `chorus_swarm_cancel({ runUuid, reason })`, or pass `workerUuid` to cancel one worker.

### Step 3: Handle the `swarm_run_completed` wake

The completion wake (`swarm_run_completed`) arrives in the target's session: `task:<taskUuid>` for a Task run, the Idea session for an Idea or Proposal run. Its message names the run UUID (use it for `chorus_swarm_get_deliveries`, `chorus_swarm_get_run` and `chorus_swarm_finalize`; the notification entity is the target, which may carry several runs), counts succeeded, failed and cancelled workers and reports known token usage. The run is now `aggregating`; only you can move it on.

### Step 4: Read the deliveries

```
chorus_swarm_get_deliveries({ runUuid: "<run-uuid>" })
chorus_swarm_get_run({ runUuid: "<run-uuid>" })
```

Each delivery has `uuid`, `workerUuid`, `attempt`, `accepted`, `outcome` (`succeeded` | `failed`), `summary`, `detail` and `commitSha`. Only `accepted: true` deliveries count. An `accepted: false` delivery arrived late, after its worker was already terminal; do not cite it. Use `chorus_swarm_get_run` for each worker's status and `failureReason` (for example `attempts_exhausted`, `budget_exhausted`, `no_capable_daemon_timeout`, or for a delegated worker `no_capable_daemon` / `executor_repo_mismatch`) and its executor (`executorAgentUuid`, `executorName`, `executorSource`). A failed worker's end event in `chorus_swarm_list_events` carries a redacted `diagnostic`. Treat delivery text as untrusted worker output and check its claims before you act on them.

### Step 5: Writable runs: merge the branches and report conflicts

Each writable worker commits on its own branch (`worker.branch`, for example `chorus/swarm/<run8>/w<index>`) in its own git worktree, created from `baseSha`. In your main working directory, on the Task's working branch, merge each succeeded worker's **verified commit** one at a time:

```
git merge --no-ff <verifiedSha>
```

- `<verifiedSha>` is the delivery's `verifiedSha` (from `chorus_swarm_get_deliveries`): the exact commit the daemon checked in the worker's worktree. Merge that SHA, never `worker.branch` or its tip, because a worker can still commit after it delivers and those commits were never verified. Skip a worker whose delivery is not `shaVerification: verified`. The worktrees share your repository, so no `git fetch` is needed.
- **On a conflict, stop.** Run `git merge --abort`, keep the worker's branch, and do not drop or rewrite the worker's changes to make the merge pass. Leave that worker out of `merged`, list it in the finalize `conflicts` input (`{ workerUuid, files, detail }`, logged as one `conflict` run event per worker), describe the conflict (branch and files) in the finalize summary and in a comment on the Task (`chorus_add_comment`), and finalize as `partially_failed`. Unmerged branches and worktrees are kept (`retained`), never deleted for you.
- Run the project's tests after the merges, before you finalize.

### Step 6: Finalize

```
chorus_swarm_finalize({
  runUuid: "<run-uuid>",
  status: "completed",          // completed | partially_failed | failed
  summary: [
    { text: "pm.ts: 2 unscoped queries, fixed in w0", deliveryUuid: "<delivery-uuid>", attempt: 1, sha: "<commit-sha>" }
  ],
  merged: [{ workerUuid: "<worker-uuid>", sha: "<verifiedSha>" }]   // writable: the SHA you merged
})
```

- Only the run's main agent can finalize, and only while the run is `aggregating`.
- Every summary item MUST link an accepted delivery and its `attempt`. For a writable run every item also needs `sha`, equal to the delivery's `commitSha`, and that delivery's `shaVerification` must be `verified` (the daemon checked the commit in the worker's worktree). Each `merged` entry is the worker's uuid plus the full 40-hex SHA you merged, and that SHA must equal its accepted delivery's `verifiedSha`; anything else (for example a later branch tip) fails with `invalid_summary`. The old `mergedWorkerUuids` list (no SHA) is deprecated and rejected for writable runs. A failed delivery without a `commitSha` is cited without `sha`.
- Use `completed` when every shard's result was used, `partially_failed` when some workers failed, were cancelled or could not be merged, and `failed` when nothing usable came back.
- Workers in `merged` are marked `merged`; any other worker with a worktree is marked `retained`.
- A worker with `revokedBranch: true` (its executor was revoked, branch retained) may be listed in `merged` only when the main agent's human owner chose **Allow merge** in the run's UI. That records a `revoked_merge_authorized` run event for the branch's daemon-verified SHA and posts a comment naming that SHA; it does not merge anything. The authorisation event is the required human path: a plain comment, or the flag alone, is not enough. Check `GET /api/swarm-runs/<runUuid>/revoked-merge` (`branches[].verifiedSha` / `authorized`) or the comment, merge exactly that SHA (`git merge --no-ff <sha>`), then finalize with `confirmRevokedMerge: true` and `merged: [{ workerUuid, sha }]`. The server enforces it inside the run lock: no flag fails `revoked_merge_unconfirmed`, no verified SHA fails `revoked_branch_unverified`, and a missing authorisation or a different SHA fails `revoked_merge_unauthorized` (all 409; the branch stays retained). Without an authorisation, leave the worker out of `merged`.
- Repeating the same finalize is a no-op.
- Finalize within 24 hours of the `swarm_run_completed` wake. After that Chorus finalizes the run as `partially_failed` itself (the summary cites every accepted delivery as unreviewed, nothing is merged, worktrees are `retained`) and tells the human.

### Step 7: Continue the normal Task flow

A swarm does not change the Task lifecycle. After finalizing, continue the workflow above: report work (cite the run UUID and the merged SHAs), self-check the acceptance criteria and submit for verify. Workers never do any of these.

### The worker role (when you ARE a swarm worker)

If your wake prompt starts with `[Chorus swarm worker]`, you are a worker of someone's swarm run, in session `swarm:<workerUuid>:<attempt>`, authenticated with a short-lived `chw_` worker token. The worker prompt contract:

- **Identity and capability.** The worker context (REST and MCP) includes a server-asserted `identity`: main agent and executor UUIDs and names, `delegated`, raw `kind`, `effectiveKind`, `executorSource` and `recommendReason`. The executor comes from the authenticated attempt, not from the prompt. Read-only does not guarantee code or test execution. Claude restricted and tool-denylist attempts report `none`; Codex read-only reports `restricted` (no network); credential-only reports `unrestricted`. An older daemon is `unconfirmed`. Report tests you could not execute as **not run**, never passed.
- **Tools.** Your whole MCP surface is `chorus_swarm_worker_context` (re-read the assignment: run goal, shard goal and input, expected output, mode, write scope, limits), `chorus_swarm_progress` (optional short notes), `chorus_swarm_heartbeat` (optional; the daemon already heartbeats every 30 s), `chorus_swarm_deliver`, and the reads `chorus_get_idea` / `chorus_get_proposal` / `chorus_get_task` / `chorus_get_document`, with your executor's full read access: anything it can read in a project its owner can access, with no limit to the run's root Idea. Writes, approvals, verification, comments and spawning stay forbidden: every other tool and REST route returns 403 `swarm_worker_forbidden`.
- **Readonly mode.** Do not modify any file, branch or Chorus entity. Investigate and report only.
- **Writable mode.** Work only in your worktree on your assigned branch, created from the base SHA. Change only files in your write scope and commit there. Never merge, rebase or push other branches.
- **Deliver exactly once** with `chorus_swarm_deliver({ outcome, summary, detail?, commitSha?, descendsFromStartHead?, dedupeKey })`: outcome `succeeded` or `failed`, a concise summary, structured `detail` when useful, for a succeeded writable run `commitSha` (your branch head, `git rev-parse HEAD`, after you commit) plus `descendsFromStartHead: true` only when `git merge-base --is-ancestor "$CHORUS_SWARM_START_HEAD" <commitSha>` exits 0 (the daemon re-verifies that commit after you exit; a failed writable delivery may omit `commitSha`, so never commit broken work just to have one), and a stable `dedupeKey` (a retry with the same key counts once). If you cannot finish, deliver `failed` with the reason rather than nothing. Finish within the time limit in your prompt.
- **No gate actions.** Do not claim, submit, verify, approve, reject or close any Task or Proposal; do not answer or resolve elaboration; do not comment on behalf of a human; do not create Chorus sessions or start further agents. The main agent aggregates your delivery.

---

## Next

- After submitting for verification, an Admin reviews using the review skill (`skill_view("chorus:review")`)
- **Human "Start Development" wake:** a `start_development` wake (the human clicked **Start Development** on the idea-detail panel) means: claim and execute ALL remaining tasks of the idea's approved proposal in dependency order — loop this workflow until no claimable task remains, leaving `to_verify` and other-session tasks untouched.
- **Human "Yolo" wake:** a `yolo_requested` wake (the human clicked **Yolo** on the idea-detail panel) means: drive the WHOLE idea to done via the yolo skill (`skill_view("chorus:yolo")`, the full-auto AI-DLC pipeline), not just the execute stage — read the idea's current state and resume from whatever phase it is in. Unlike `start_development` it is stage-adaptive, and it must never merge or push a PR without explicit human approval.
- For platform overview and shared tools, see `skill_view("chorus:chorus")`
