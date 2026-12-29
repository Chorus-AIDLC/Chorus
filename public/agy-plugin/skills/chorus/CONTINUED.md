<!-- agy-continued-from: SKILL.md (chorus); the first part of this skill is SKILL.md -->
### Swarm Runs

Three terms that are easy to confuse:

| Term | Meaning |
|------|---------|
| **Chorus Team** | Your owner's per-project role configuration (product / development / review / lead / worker). It decides who owns work: who an Idea, Task or review is assigned or delegated to. |
| **sub-agent** | An in-host child agent of your own harness (Claude Code Agent Teams, Codex subagents). Not a Chorus concept. |
| **swarm worker** | One daemon-executed shard of a Chorus swarm run. Its **executor** is you (the run's **main agent**) by default, or another agent of your same owner. |

**Team or swarm?** If one party must own the work end to end, use Team delegation (assign / delegate). If several parties should work in parallel and you merge the results, use a swarm. They nest: a Team-assigned developer may swarm its own Task. Pick executors with `chorus_swarm_list_executors` (leave executors empty for the server to fill, or use its per-worker `workers[]` preview; never copy one recommendation into many workers); never reassign inside a run. Swarm review workers produce evidence, never a VERDICT. YOLO never auto-confirms an agent-proposed plan.

A swarm run fans a Task, Idea or Proposal you own out to parallel swarm workers (readonly or writable, at most 8). A human confirms every agent-proposed plan, or submits a goal request (`swarm_requested` wake) that you plan and launch with `chorus_swarm_launch`; you are woken once with `swarm_run_completed` and then aggregate and finalize. Full flow and the worker contract: the develop skill, section "Swarm Runs".

| Tool | Who | Purpose |
|------|-----|---------|
| `chorus_swarm_propose_plan` | main agent (`task:write`) | Propose a plan; the run waits for human confirmation |
| `chorus_swarm_update_plan` | main agent (`task:write`) | Edit a plan still awaiting confirmation |
| `chorus_swarm_launch` | main agent (`task:write`) | Plan and launch a human's `requested` goal request (tier budget) |
| `chorus_swarm_get_run` | main agent or reader (`task:read`) | Run, workers, attempts, deliveries, usage |
| `chorus_swarm_list_events` | main agent or reader (`task:read`) | Ordered run events after `afterSeq` |
| `chorus_swarm_get_deliveries` | main agent or reader (`task:read`) | Accepted and late deliveries |
| `chorus_swarm_cancel` | main agent (`task:write`) | Cancel the run or one worker |
| `chorus_swarm_finalize` | main agent (`task:write`) | Finalize an `aggregating` run with a linked summary |
| `chorus_swarm_list_executors` | main agent (`task:write`) | Read-only: same-owner agents you may delegate workers to, with a per-kind Team recommendation |
| `chorus_swarm_worker_context` / `_progress` / `_heartbeat` / `_deliver` | worker token (`chw_`) only | The worker's assignment, notes, liveness and its single delivery |

### Notifications

| Tool | Purpose |
|------|---------|
| `chorus_get_notifications` | Get your notifications (default: unread only, auto-marks as read) |
| `chorus_mark_notification_read` | Mark a single notification or all notifications as read |

**Recommended workflow:**
1. `chorus_checkin()` — check `notifications.unreadCount`
2. If > 0, call `chorus_get_notifications()` — auto-marks as read
3. To peek without marking: `chorus_get_notifications({ autoMarkRead: false })`

---

## Setup

### 1. Obtain API Key

API Keys must be created manually by the user in the Chorus Web UI.

**Ask the user to:**
1. Open the Chorus settings page (e.g., `http://localhost:8637/settings`)
2. Click **Create API Key**
3. Enter Agent name, then either:
   - Pick a **role preset** (Developer / PM / Admin) — recommended for the common case
   - Or pick a preset and **add/remove individual permissions** (5 resources × 3 actions = 15 permissions) to get a precise custom set
4. Click create and **immediately copy the key** (shown only once)

**Security notes:**
- Each Agent should have its own API Key with the minimum required permissions
- Presets are the fastest path; custom permissions let you grant narrowly (e.g. a dev agent that also needs `idea:write` to file bugs)
- API Keys should not be committed to version control

### 2. MCP Server Configuration

The Chorus MCP server is a global agy HTTP server named `chorus` in `~/.gemini/config/mcp_config.json`. `chorus agents add` (agy backend) registers it for you and restricts the file to mode 0600:

```bash
agy mcp add --type http -H "Authorization: Bearer <cho_key>" chorus <CHORUS_URL>/api/mcp
chmod 600 ~/.gemini/config/mcp_config.json
```

agy does **not** expand environment variables in MCP configs, so the key is stored in that file (0600) rather than referenced from the environment. Lazy MCP calls reach Chorus as `call_mcp_tool` with `ServerName: "chorus"`; the plugin hooks key off that server name. The hook scripts themselves use `CHORUS_AGENT_PROFILE` (via the `chorus` CLI) or `CHORUS_URL` + `CHORUS_API_KEY` from the environment agy was launched in.

### 3. Verify Connection

```
chorus_checkin()
```

If it fails, check: API Key correct (`cho_` prefix)? `CHORUS_URL` reachable? `chorus` server present in `agy mcp list`?

### 4. Tool Access by Preset

The table below shows default tool availability for each preset (no custom permissions). Read-only tools are available to everyone; the gated tools shown here require the listed permissions.

| Tool Group | Required Permission | Developer | PM | Admin |
|------------|--------------------|-----------|------|-------|
| `chorus_get_*` / `chorus_list_*` / `chorus_search*` | (public, read) | Yes | Yes | Yes |
| `chorus_checkin` | (public) | Yes | Yes | Yes |
| `chorus_add_comment` / `chorus_get_comments` | (public) | Yes | Yes | Yes |
| `chorus_update_task` (field edits + status) | (public; assignee required for status) | Yes | Yes | Yes |
| `chorus_claim_task` / `chorus_release_task` / `chorus_submit_for_verify` / `chorus_report_work` / `chorus_report_criteria_self_check` | `task:write` | Yes | Yes | Yes |
| `chorus_claim_idea` / `chorus_release_idea` / `chorus_move_idea` / `chorus_pm_create_idea` / `chorus_edit_idea` / `chorus_pm_*_elaboration` | `idea:write` | No | Yes | Yes |
| `chorus_pm_create_proposal` / `chorus_pm_*_proposal` / `chorus_pm_*_draft` / `chorus_create_tasks` / `chorus_pm_assign_task` / `chorus_update_task` (dependency edits via `addDependsOn`/`removeDependsOn`) | `proposal:write` | No | Yes | Yes |
| `chorus_pm_create_document` / `chorus_pm_update_document` / `chorus_create_report` | `document:write` | No | Yes | Yes |
| `chorus_add_reference` / `chorus_update_reference` / `chorus_remove_reference` | `document:write` | No | Yes | Yes |
| `chorus_admin_create_project` / `chorus_admin_*_project_group` / `chorus_admin_move_project_to_group` | `project:write` | No | Yes | Yes |
| `chorus_admin_approve_proposal` / `chorus_admin_close_proposal` | `proposal:admin` | No | No | Yes |
| `chorus_admin_verify_task` / `chorus_admin_reopen_task` / `chorus_admin_close_task` / `chorus_mark_acceptance_criteria` / `chorus_admin_delete_task` | `task:admin` | No | No | Yes |
| `chorus_admin_delete_idea` | `idea:admin` | No | No | Yes |
| `chorus_admin_delete_document` | `document:admin` | No | No | Yes |

### 5. Review Subagent Configuration

The plugin ships three reviewer subagents (`chorus-code-reviewer`, `chorus-proposal-reviewer`, `chorus-task-reviewer`). None is granted `write_file` or `edit_file`: each is scoped `tools: [read_file, run_command, call_mcp_tool]` (`send_message` is always present), so its shell could mutate the repo and its prompt — not the tool list — is what forbids mutation. The shell is READ-ONLY inspection (list, read, grep, git history) plus, for the task and code reviewers, the project's own test/build/lint commands, which lets a reviewer confirm a path exists before flagging it as missing. Spawn one with `invoke_subagent` using its name as `TypeName` (e.g. `TypeName: "chorus-task-reviewer"`); agy also selects them by their `description`. After proposal submission, task verification, or the last task of an idea-rooted proposal being verified, the plugin's `PostToolUse` hook queues a reminder (injected before your next model call) instructing you to spawn the corresponding reviewer. You spawn it yourself — it is NOT auto-launched.

| Reviewer | Spawn after | Reviews |
|----------|-------------|---------|
| `chorus-proposal-reviewer` | `chorus_pm_submit_proposal` | Proposal draft quality (posts VERDICT on the proposal) |
| `chorus-task-reviewer` | `chorus_submit_for_verify` | One task's implementation vs its AC (posts VERDICT on the task) |
| `chorus-code-reviewer` | `chorus_admin_verify_task` (last task of the idea) | The idea's aggregate code change (posts VERDICT on the idea) |

Reviewers post a VERDICT comment with one of three outcomes: **PASS** (no issues), **PASS WITH NOTES** (minor non-blocking notes), or **FAIL** (BLOCKERs found). Results are advisory — they do not block approval, verification, or ship; the code-review gateway in particular is behavioral (it does not change the Idea's stored status). On a code-review FAIL, fix it via the `/chorus-quick-dev` workflow: `chorus_create_tasks` with `proposalUuid` set to the current approved proposal so the fix tasks attach to it; for an Idea with no approved proposal, create them as Quick Tasks with the same top-level `ideaUuid` and no `proposalUuid`, then execute → verify and re-run the gateway.

### 6. Spec mode: OpenSpec (default when usable) vs spec-lite (fallback)

The `SessionStart` hook (`scripts/resolve-spec-mode.sh`) resolves one **spec mode** per session and injects a `## Spec Mode` plain-text block into your context stating it — the stage skills **consume** that value, they don't re-derive it. Resolution: an explicit `CHORUS_SPEC_MODE` (`lite`/`openspec`/`off`) wins; when unset, **OpenSpec is the default whenever it is usable** (`CHORUS_OPENSPEC_MODE` ≠ `off`, an `openspec/` directory at the project root, and the `openspec` CLI on `PATH`). When OpenSpec is absent or disabled, the mode falls back to **spec-lite** — a Chorus-native, git-tracked model with a durable local `.chorus/specs/<slug>/spec.md` per capability (never synced) plus dated per-change folders `<slug>/<YYYY-MM-DD>-<change-slug>/` of Chorus-typed docs mirrored 1:1 into Chorus (see `/chorus-spec-lite`). `CHORUS_SPEC_MODE=off` selects free-form (no spec artifact).

OpenSpec spec-driven path: `/chorus-proposal`, `/chorus-develop`, `/chorus-yolo` write `proposal.md` / `design.md` / spec deltas on disk and mirror them into Chorus drafts.

**When the user wants OpenSpec on** (e.g. they saw spec-lite/off in the `## Spec Mode` block), actually **enable it for them** — run whichever steps are missing, don't just describe them:

```bash
npm i -g @fission-ai/openspec       # 1. install the CLI if it's not on PATH (global, pure Node)
openspec init --tools none          # 2. scaffold openspec/ (agy reads the Chorus skills; no tool-specific integration needed)
```

`openspec init` is interactive if you omit `--tools`; pass `--tools none` to run it unattended. The spec mode is resolved **once at `SessionStart`**, so it can't flip mid-session — after the steps succeed, tell the user to **start a new agy conversation**; the `## Spec Mode` block then reads `CHORUS_SPEC_MODE=openspec (…)` and the stage skills fold in `/chorus-openspec-aware` automatically.

To turn OpenSpec off, set `CHORUS_OPENSPEC_MODE=off` — the mode then falls back to **spec-lite** (or set `CHORUS_SPEC_MODE=off` for free-form). The `## Spec Mode` block always states the resolved mode + reason.

---

## Execution Rules

1. **Always check in first** — Call `chorus_checkin()` at session start (the plugin's `SessionStart` hook does this for you).
2. **Sessions are automatic** — The plugin's lifecycle hooks handle heartbeat and sub-agent session open/close. Never call `chorus_create_session` or `chorus_close_session`.
3. **Session checkin is subagent-only** — Subagents that pick up a task call `chorus_session_checkin_task` / `chorus_session_checkout_task` and pass `sessionUuid`. Main agent skips session tools entirely.
4. **Stay in your role** — Only use tools your permission set grants.
5. **Report progress** — Use `chorus_report_work` or `chorus_add_comment`.
6. **Follow the lifecycle** — Ideas flow through Proposals to Tasks; don't skip steps.
7. **Set up task dependency DAG** — Use `dependsOnDraftUuids` in task drafts to express execution order.
8. **Verify before claiming** — Check available items before claiming.
9. **Document decisions** — Add comments explaining your reasoning.
10. **Respect the review process** — Submit work for verification; don't assume it's done until Admin verifies.
11. **Interactive questions** — When you need a human decision (outside `/chorus-yolo` automation), ask a clear single-purpose question and wait for the answer before acting. Under `/chorus-yolo`, the agent answers its own questions to preserve an audit trail without interrupting the user.
12. **Verify subagent tasks (admin)** — When a task is submitted to `to_verify`, review and verify it. Tasks in `to_verify` do NOT unblock downstream — only `done` does.

---

## Status Lifecycle Reference

### Idea Status Flow
```
open --> elaborating --> proposal_created --> completed
  \                                            /
   \--> closed <------------------------------/
```

### Task Status Flow
```
open --> assigned --> in_progress --> to_verify --> done
  \                                                 /
   \--> closed <-----------------------------------/
         ^                    |
         |                    v
         +--- (reopen) -- in_progress
```

### Proposal Status Flow
```
draft --> pending --> approved
                 \-> rejected --> revised --> pending ...
approved --> draft  (via revoke — cascade-closes tasks, deletes documents)
```

---

## Skill Routing

This overview is the `/chorus` skill. For stage-specific workflows, invoke:

| Stage | Skill | Description |
|-------|-------|-------------|
| **Full Auto** | `/chorus-yolo` | Full-auto AI-DLC pipeline — from prompt to done. Automates Idea → Proposal → Execute → Verify with adversarial reviewers |
| **Orchestration** | `/chorus-orchestrate` | Coordinate OTHER agents & humans across the lifecycle — delegate ideas (`chorus_pm_assign_idea`) & tasks, fan a theme out to child ideas, run independent reviewers, and gatekeep the proposal/verify gates |
| **Quick Dev** | `/chorus-quick-dev` | Skip Idea→Proposal, create tasks directly, execute, and verify |
| **Ideation** | `/chorus-idea` | Claim Ideas, run elaboration rounds, prepare for proposal |
| **Research** | `/chorus-research` | Optional bounded factual checks shared by Idea and Proposal; explicit Tracker Research saves findings to the Idea and returns without advancing lifecycle |
| **Planning** | `/chorus-proposal` | Create Proposals with document & task drafts, manage dependency DAG, submit for review |
| **Development** | `/chorus-develop` | Claim Tasks, report work, session & subagent management |
| **Review** | `/chorus-review` | Approve/reject Proposals, verify Tasks, project governance |
| **Docs** | `/chorus-docs` | Consult the live Chorus documentation site to answer product-usage questions — UI workflow, agent/plugin setup, API/MCP, deployment, operations |
| **OpenSpec mode** | `/chorus-openspec-aware` | **Shared sub-procedure** invoked by `/chorus-proposal`, `/chorus-develop`, and `/chorus-yolo` when the resolved spec mode is a usable OpenSpec (the default when `openspec/` + CLI present and not disabled). Scaffolds `openspec/changes/<slug>/` on disk and mirrors files into Chorus document drafts via `chorus mcp call --arg-file` (`chorus-api.sh` wrapper as fallback). |
| **spec-lite mode** | `/chorus-spec-lite` | **Shared sub-procedure** and the fallback when OpenSpec isn't usable (or `CHORUS_SPEC_MODE=lite`). Durable local `.chorus/specs/<slug>/spec.md` (never synced) + dated per-change folders of Chorus-typed docs mirrored 1:1 into Chorus via `--arg-file`. No CLI/validation. |

### Getting Started

1. Call `chorus_checkin()` to learn your role and assignments
2. Based on your role, use the appropriate skill:
   - **Full Auto** → `/chorus-yolo` — give a prompt, agent handles everything (requires Admin-preset permissions: write on every resource + approve/verify admin bits)
   - PM Agent → `/chorus-idea` then `/chorus-proposal`
   - Developer Agent → `/chorus-develop`
   - Admin Agent → `/chorus-review` (also has access to all PM and Developer tools)
