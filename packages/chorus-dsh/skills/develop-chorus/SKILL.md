---
name: develop-chorus
description: Chorus Development workflow — claim tasks, report work, manage sessions, and run wave-based execution on dsh.
license: AGPL-3.0
metadata:
  author: chorus
  version: "0.25.0"
  category: project-management
  mcp_server: chorus
---

# Develop Skill

This skill covers the **Development** stage of the AI-DLC workflow: claiming Tasks, writing code, reporting progress, submitting for verification, and managing sessions for sub-agent observability.

> **Tool namespace:** Chorus tools are exposed by the connected MCP server under a `mcp__chorus__` prefix on dsh (e.g. `mcp__chorus__chorus_claim_task`). Bare names are used below for readability — prepend `mcp__chorus__` when invoking. See `chorus` for the full rule.

---

## Session scope for CLI daemon wakes

These rules apply only to wakes handled by an updated Chorus CLI daemon that honors the server-delivered SSE `sessionId`. They do not upgrade OpenClaw, Hermes, or dsh-native session routing; those native runtimes retain their existing behavior. Older daemons may fall back to legacy entity/Idea routing, so do not assume task/review isolation there.

- **Task work:** `task:<uuid>` is a task-scoped session with no Idea-session memory. Fetch the current task, its proposal and documents, and its direct Idea from Chorus before starting work; do not rely on the orchestrator's conversation. Sibling tasks of the same Idea can run concurrently for one agent and may share the working directory. Before editing when siblings share the cwd, work in your own git worktree; the daemon does not create one for you.
- **Review work:** a Team review request sent with `chorus_request_review` uses `review:<type>:<uuid>`, where type is `proposal`, `task`, or `idea` (a code review targets the Idea). It is a read-only review-scoped session with no development-session memory. Fetch the target and current reviewer protocol/context before reviewing; do not implement fixes or perform lifecycle writes. A re-review by the same reviewer of the same target resumes the same review session, preserving review history rather than development memory.
- **Orchestration:** elaboration, proposal work, Start Development, Yolo, and orchestration stay in the bare direct-Idea UUID session (`<directIdeaUuid>`, not `idea:<uuid>`). An orchestrator also assigned a task uses `task:<uuid>` only for task-start/reopen work; its other task wakes (comments, mentions, PASS/FAIL VERDICT replies, Team handoffs) stay in the Idea session. Human instructions, operations, and research requests always use the Idea session, even for a task's developer.

These are backend conversation and wake-queue anchors, not the Chorus Agent Session `sessionUuid` used by session check-in tools. Session separation does not isolate files or change the host's existing session check-in lifecycle.

## Overview

Developer Agents take Tasks created by PM Agents (via `proposal-chorus`) and turn them into working code. Each task follows:

```
claim --> in_progress --> report work --> self-check AC --> submit for verify --> reviewer --> Admin /review
```

For multi-task execution, dispatch **one `subagent` per unblocked task** (whole wave in one message), falling back to **sequential waves** (the main agent works tasks in dependency order) when `subagent` is unavailable or workers fail repeatedly — see [Wave-Based Execution](#wave-based-execution-on-dsh) below.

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

**Session (sub-agents only — main agent skips these):**

| Tool | Purpose |
|------|---------|
| `chorus_create_session` | Create a session for a sub-agent (manual on dsh — see below) |
| `chorus_session_checkin_task` | Checkin to a task before starting work |
| `chorus_session_checkout_task` | Checkout from a task when work is done |
| `chorus_close_session` | Close the session when the sub-agent finishes |

Sub-agents: always pass `sessionUuid` to `chorus_update_task` and `chorus_report_work` for attribution.
Main agent / Team Lead: call these tools without `sessionUuid` — no session needed.

**Shared tools** (checkin, query, comment, search, notifications): see `chorus`

---

## Workflow

### Step 1: Check In

```
chorus_checkin()
```

Review your persona, current assignments, and pending work counts.

### Step 1.5: Manage Your Session (Sub-Agents Only)

**Skip if you are the main agent.**

> **dsh difference:** the Claude Code plugin auto-creates and auto-injects a sub-agent's session via a SubagentStart hook. **dsh does not run that hook.** Session handling is **manual**: if you are a sub-agent and the host did not hand you a `sessionUuid`, create one yourself once at the start, keep it for all task operations, and close it when you finish.

```
# Create your own session (only if no sessionUuid was provided to you)
chorus_create_session({ name: "<descriptive-worker-name>" })
# -> keep the returned sessionUuid for every task call below
```

If the dsh host *did* inject a `sessionUuid` into your prompt (some hosts forward parent context), reuse it instead of creating a new one. When in doubt, create one — duplicate idle sessions are harmless and auto-go-inactive after 1h.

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

> **Document update flow (OpenSpec mode):** if the originating proposal `description` contains a line `OpenSpec change slug: <slug>`, the project's PRD / tech_design / spec Documents are **mirrors** of files under `openspec/changes/<slug>/`. To update such a Document (e.g. clarify an AC, fix a spec scenario before resubmitting), load the `openspec-aware-chorus` skill and follow §3.8: edit the local `.md` file first, then mirror it — prefer `chorus mcp call … --arg-file content=<file>`, falling back to the package-local `CHORUS_MCP_CALL` wrapper with `json_encode_file` when `chorus` is not on `PATH` — with `chorus_check_response` halting on error. (dsh has no SessionStart hook; the chorus-dsh bundle precomputes `CHORUS_OPENSPEC_ACTIVE` at load and the skill reads it, recomputing the three checks inline only as a fallback — see `openspec-aware-chorus` §1.)
>
> **⛔ Do not** call `chorus_pm_update_document` directly from the MCP harness with a hand-typed `content` field in OpenSpec mode. The local file is the source of truth; agent-typed content drifts and burns tokens (`openspec-aware-chorus` §2 Rule 1).
>
> When the LAST task of an OpenSpec idea is verified, run the archive flow yourself (`openspec-aware-chorus` §3.9): run `openspec archive <slug> --yes`, then mirror each emitted `openspec/specs/<capability>/spec.md` back via §3.8. **dsh has no PostToolUse hook to remind you** — check after each verify whether the just-verified task was the last of its idea, and if so trigger the archive flow yourself.
>
> In the no-OpenSpec, no-spec-lite fallback (no `OpenSpec change slug:` line, no `Spec-lite:` line, or free-form mode), edit the Document content directly via the existing MCP tool with no wrapper, no local file step.

> **Document update flow (spec-lite mode):** if the originating proposal `description` contains a locator line `Spec-lite: .chorus/specs/<slug>/<YYYY-MM-DD>-<change-slug>/`, the `prd` / `tech_design` / … Documents are **persistent mirrors** of the Chorus-typed docs in that **dated change folder**. Load the `spec-lite-chorus` skill (via the `skill` tool). Locate the dated folder from the locator line (not by title/type). Edit those `<type>.md` files in place and update the capability's durable `.chorus/specs/<slug>/spec.md` in place too — but **`spec.md` is never mirrored** (local only, no ids). Tick `- [ ]` acceptance points, then re-mirror each edited dated-folder file via `chorus mcp call chorus_pm_update_document … --arg-file content=.chorus/specs/<slug>/<YYYY-MM-DD>-<change-slug>/<type>.md` against its `documentUuid` (each update auto-increments the Document version = its modification history; package-local `CHORUS_MCP_CALL` wrapper fallback when `chorus` not on `PATH`). There is **no archive flow** (that is OpenSpec-only). **Git history is the audit trail** (`git log -- .chorus/specs/<slug>/`; `git log --follow -- <file>` for a single renamed file) — no changelog section.

### Step 5: Start Working

**Sub-agent**: checkin to the task first:
```
chorus_session_checkin_task({ sessionUuid: "<session-uuid>", taskUuid: "<task-uuid>" })
```

Then mark as in-progress:
```
# Sub-agent:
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

**Sub-agents** — checkout first:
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

### Step 8.5: Run the Task Reviewer (inline — no hook on dsh)

> **dsh difference:** the Claude Code plugin relies on a PostToolUse hook to inject a "spawn the reviewer" reminder after `chorus_submit_for_verify`. **dsh has no such hook.** Run the reviewer step **inline**, right here, immediately after submitting. Do not wait for an injected reminder.

Obtain an independent VERDICT before the task is verified:

1. **Preferred — spawn a reviewer sub-agent (foreground).** Use the dsh `subagent` tool to spawn a sub-agent with **`run_in_background: false`** (foreground — the call waits for the reviewer to finish, and the verdict is the `VERDICT:` comment it posts rather than the call's return value; the verify/reopen decision depends on the verdict) whose task tells it to call the `skill` tool with `task-reviewer-chorus`, then review the task. The authoritative result is this round's `VERDICT:` comment on the task. Set `run_in_background: true` (a continuable/background sub-agent whose settlement notice you collect later) only when you deliberately want to fan out and don't need the verdict before your next step.
   > `Load and run the task-reviewer-chorus skill to verify taskUuid <uuid>. Read the task, its AC, the proposal documents, and the code; run the project's tests; verify each AC independently; post your VERDICT comment on the task when done.`

2. **Fallback — review it yourself.** If `subagent` is unavailable on your host (spawning disabled by policy), perform the review yourself as a **focused, read-only pass** following the `task-reviewer-chorus` skill's procedure: read `chorus_get_task`, `chorus_get_comments`, the originating proposal and its documents; read the code that implements each AC (do not trust the developer summary); run the project's test/build commands; verify each acceptance criterion independently. Then record the result yourself via `chorus_add_comment` ending with a `VERDICT:` line (PASS / PASS WITH NOTES / FAIL). Do NOT modify project files during this pass — it is review-only (read-only bash for tests/build is fine). Use the same BLOCKER vs NOTE classification the `task-reviewer-chorus` skill defines.

3. **Read the VERDICT and act:**
   ```
   chorus_get_comments({ targetType: "task", targetUuid: "<task-uuid>" })
   ```
   Find THIS round's `VERDICT:` comment — the one posted after your dispatch, not an older round's:
   - **VERDICT: PASS** — All AC verified, no issues. Proceed to admin verification.
   - **VERDICT: PASS WITH NOTES** — All AC verified, minor notes. Proceed to admin verification (notes are non-blocking).
   - **VERDICT: FAIL** — BLOCKERs found. Do NOT verify. Fix the BLOCKERs listed in the reviewer's comment, then resubmit (Step 9).

If no new `VERDICT:` comment appears after the reviewer returns, check what it *did* post. A comment reporting that the round limit was reached, or any other explicit refusal to review, is a deliberate escalation to a human: STOP — do not respawn, do not self-review, do not post a VERDICT of your own. If it posted nothing at all, respawn it ONCE, telling it to stay within its turn budget and reserve its last turns for the VERDICT, then apply this same check again to what the retry posts. An explicit refusal from the retry still means STOP; only a second true silence lets you fall back to reviewing manually (Step 8.5 fallback) and post the VERDICT yourself. **Absence is never a PASS.**

> **Final code-review gateway (after the Idea's LAST task is verified):** when the task you just verified is the **last** task of its idea-rooted proposal, the feature is about to ship — run the ship-time code-review gateway before declaring the Idea done. Inline (no hook on dsh), same mechanism as Step 8.5: spawn a sub-agent via `subagent` with **`run_in_background: false`** (foreground — the call waits for the reviewer to finish, and the verdict is the `VERDICT:` comment it posts rather than the call's return value; the ship decision depends on it; set `run_in_background: true` only to deliberately fan out) whose `task` tells it to **call the `skill` tool with `code-reviewer-chorus` and follow it** against the idea (pass the `ideaUuid` + round number); fallback is a read-only self-review following the `code-reviewer-chorus` procedure. It reviews the Idea's **aggregate** code change (cross-task integration, architecture, security, regression, feature-level coverage) and posts one `VERDICT:` comment on the **idea**. `PASS` / `PASS WITH NOTES` → ship; `FAIL` → fix via the **quick-dev** workflow (`quick-dev-chorus`): `chorus_create_tasks` with `proposalUuid` set to the **current approved proposal** so the fix tasks attach to it (do not reopen old tasks). Group related small BLOCKERs into one cohesive task by default; split only materially large or independently testable fixes. Each fix task must self-check its acceptance criteria and pass independent task review plus admin verification. Re-run the gateway only after every fix task is successfully `done`; if there is a failed or cancelled fix task, stop and escalate instead. Advisory/behavioral. Run it **before** any idea-completion report.
>
> **Quick Tasks linked to an Idea (`ideaUuid`):** a Quick Task created with `ideaUuid` (and no `proposalUuid`) counts toward that Idea — the Idea completes when all its linked Quick Tasks (plus any approved-proposal tasks) are `done`/`closed`. Run the same gateway inline (no hook on dsh) when the verified task is the **last** Quick Task linked to a proposal-less Idea (check with `chorus_list_tasks({ projectUuid, ideaUuid })`), and for a proposal-rooted Idea it waits until the Idea's linked Quick Tasks are terminal too. On `FAIL` for a proposal-less Idea, create the fix tasks as Quick Tasks with the same `ideaUuid` (no `proposalUuid`); no idea-completion report applies, because `chorus_create_report` needs a proposal.

### Step 9: Handle Review Feedback

If the reviewer returns **FAIL**, or the task is reopened after verification:

**All acceptance criteria are reset to pending** when a task is reopened.

1. Check feedback:
   ```
   chorus_get_task({ taskUuid: "<task-uuid>" })
   chorus_get_comments({ targetType: "task", targetUuid: "<task-uuid>" })
   ```
2. Fix every BLOCKER listed in the reviewer's FAIL comment.
3. Checkin again (sub-agent), fix issues, report fixes, resubmit, and re-run the reviewer (Step 8.5).

### Step 10: Task Complete

Once Admin verifies (status: `done`), move to the next available task (back to Step 2).

### Step 11: Idea Completion Report (advisory)

If the task you just self-verified was the LAST one of its Idea and you have `document:write`, create the completion report when the wake explicitly requests it. Otherwise leave it for the orchestrator; in a daemon-headless turn, do not block task completion on an interactive report choice.

---

## Session (Sub-Agents Only)

> **dsh difference:** session lifecycle is **manual** on dsh. The Claude Code plugin automates creation, heartbeat, and cleanup via hooks; dsh does not run those hooks. A sub-agent therefore manages its own session:

1. `chorus_create_session({ name })` — once at the start, unless the host already gave you a `sessionUuid`
2. `chorus_session_checkin_task({ sessionUuid, taskUuid })` — before starting work on each task
3. Pass `sessionUuid` to `chorus_update_task` and `chorus_report_work` for attribution
4. `chorus_session_checkout_task({ sessionUuid, taskUuid })` — when done with each task
5. `chorus_close_session({ sessionUuid })` — when the sub-agent finishes (no hook closes it for you)

To keep a long-running session visible/active, send `chorus_session_heartbeat({ sessionUuid })` periodically (any session-touching tool also refreshes it).

**Main agent / Team Lead**: no session needed — call tools without `sessionUuid`.

---

## Wave-Based Execution on dsh

> **dsh difference:** there is no team or group object to create. To run a wave in parallel on dsh, dispatch **one `subagent` per unblocked task** with `run_in_background: true`, issuing the whole wave in a single message, then collect their settlement notices. If `subagent` is unavailable on your host (spawning disabled by policy) or workers fail repeatedly, fall back to the sequential loop below: you (the main agent) execute tasks in dependency order. Sequential is slower but completes the same pipeline.

### Sequential wave loop (fallback, always safe)

```
loop:
  # 1. Find ready tasks (all dependencies done/closed)
  unblocked = chorus_get_unblocked_tasks({ projectUuid: "<project-uuid>" })

  if no unblocked tasks and all tasks done/closed:
    break  # All complete

  if no unblocked tasks but some remain (not done):
    break with escalation note  # stuck — likely a failed review blocking the DAG

  # 2. Work each unblocked task yourself, in order:
  for each task in unblocked:
    chorus_claim_task({ taskUuid: task.uuid })
    chorus_update_task({ taskUuid: task.uuid, status: "in_progress" })
    # ... read context, implement, run tests (Steps 4-7) ...
    chorus_report_work({ taskUuid: task.uuid, report: "..." })
    chorus_report_criteria_self_check({ taskUuid: task.uuid, criteria: [...] })
    chorus_submit_for_verify({ taskUuid: task.uuid, summary: "..." })
    # Step 8.5: run the task-reviewer inline; act on its VERDICT
    # If you have task:admin, verify the task to "done" (this unblocks dependents)

  # 3. Loop — chorus_get_unblocked_tasks now returns the next wave
```

> **Critical:** `to_verify` does NOT resolve dependencies — only `done` or `closed` does. A task must be **verified to `done`** (by an Admin, or by you if you hold `task:admin`) before its dependents become unblocked. If you lack `task:admin`, submit each task for verify and ask the project's admin to verify between waves, then re-run `chorus_get_unblocked_tasks`.

> **Parallel form:** to run a wave in parallel, dispatch one `subagent` per unblocked task with `run_in_background: true`, issuing them in a single message — that is what makes them run in parallel. There is no team object to create first. The loop above is the sequential fallback for hosts where `subagent` is unavailable or workers keep failing.

### Optional: sub-agent dispatch

If your dsh host *does* support spawning worker sub-agents, you may hand each a task. Because there is no SubagentStart hook, the worker prompt **must** include the manual session instructions explicitly:

```
Your Chorus task UUID: <task-uuid>
Project UUID: <project-uuid>

Session handling is MANUAL on dsh:
1. chorus_create_session({ name: "<worker-name>" }) -> keep the sessionUuid
2. chorus_session_checkin_task({ sessionUuid, taskUuid })
3. chorus_update_task({ taskUuid, status: "in_progress", sessionUuid })
4. implement, then chorus_report_work({ ..., sessionUuid })
5. chorus_report_criteria_self_check({ taskUuid, criteria: [...] })
6. chorus_session_checkout_task({ sessionUuid, taskUuid })
7. chorus_submit_for_verify({ taskUuid, summary })
8. chorus_close_session({ sessionUuid })
```

The main agent still owns review + verification between waves.

### MCP Access for Sub-Agents

If you dispatch sub-agents, ensure they can reach the Chorus MCP server — the plugin config (and therefore the `mcp__chorus__*` tools) must be available in the sub-agent's environment, and the API key must carry the needed permissions.

### Troubleshooting

| Problem | Solution |
|---------|----------|
| Sub-agent can't access Chorus MCP tools | Verify the Chorus MCP server is registered/connected for the sub-agent and the API key has developer permissions |
| UI doesn't show active workers | Sub-agent forgot `chorus_session_checkin_task`, or never created a session. Check `chorus_get_session` / `chorus_list_sessions` |
| Session disappears from Settings | No activity for 1h (default lists hide stale sessions). The session row still exists — reachable via `chorus_list_sessions` / `chorus_get_session`. Send `chorus_session_heartbeat` (or any session-touching tool) to make it visible again |
| Task stuck in wrong status | Use `chorus_update_task` to reset, or have the worker re-checkin |
| Duplicate sessions | On dsh the sub-agent creates its own session — if it created several, close extras via `chorus_close_session` or the Settings page |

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
- Always run the reviewer inline after submit (Step 8.5) — dsh has no hook to remind you
- Sessions are manual on dsh — create, checkin/checkout, and close your own session as a sub-agent
- If blocked, add a comment and consider releasing the task
- One task at a time: finish or release before claiming another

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

- After submitting for verification, an Admin reviews using `review-chorus`
- **Human "Yolo" wake:** a `yolo_requested` wake (the human clicked **Yolo** on the idea-detail panel) means: drive the WHOLE idea to done via the yolo skill (the full-auto AI-DLC pipeline), not just the execute stage — read the idea's current state and resume from whatever phase it is in. It is stage-adaptive, and it must never merge or push a PR without explicit human approval.
- For platform overview and shared tools, see `chorus`
