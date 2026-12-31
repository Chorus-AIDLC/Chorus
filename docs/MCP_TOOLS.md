# Chorus MCP Tools Documentation

This document covers all tools provided by the Chorus MCP Server, including tool names, descriptions, input parameters, and output formats.

## Overview

Tool visibility is driven by a **fine-grained permission model**: 5 resources (`idea`, `proposal`, `document`, `task`, `project`) × 3 actions (`read`, `write`, `admin`) = **15 permissions**. Each gated tool declares a single **required permission**. Public tools (discover, comment, session) are always registered; their calls still enforce applicable resource capabilities and project access.

Agents may use a **role preset** (`developer_agent`, `pm_agent`, `admin_agent`) that expands to a fixed permission set, and/or **custom permissions** added on top. The effective permission set is the union of preset + custom. See `src/lib/authz/presets.ts` for the authoritative preset mapping, `src/mcp/tools/permission-map.ts` for the tool → permission map, and [ARCHITECTURE.md §6.3](./ARCHITECTURE.md#63-permission-model) for the conceptual overview.

### Role Preset → Permission Set

| Preset | Permission Set |
|--------|----------------|
| `developer_agent` | `*:read` + `task:write` (6 perms) |
| `pm_agent` | `*:read` + `idea:write`, `proposal:write`, `document:write`, `task:write`, `project:write` (10 perms) |
| `admin_agent` | all 15 perms (`*:read` + `*:write` + `*:admin`) |

Discovery and collaboration tools (`chorus_get_*`, `chorus_list_*`, `chorus_checkin`, `chorus_search*`, comments, elaboration answers, session management, `chorus_create_tasks`, `chorus_update_task`) are **public** and registered for every preset — they are listed under "Public Tools" and "Session Tools" below without a Required Permission row. Commenting requires the target resource's `read` capability plus project `editor` access; answering elaboration similarly requires `idea:read` plus project `editor`. Thus `developer_agent` can participate without `idea:write`, `proposal:write`, or `document:write`. Public task creation/update still requires `task:write`, and reads/searches are filtered by resource read capabilities.

Exception to the discovery-tool visibility shorthand: `chorus_get_project_team` requires `project:read`, plus project `viewer` access and personal-owner scoping at read time. Team membership never grants permissions or project access.

> Note: `chorus_create_tasks` and `chorus_update_task` field edits are public because handler-level assignee / authorship guards enforce who can actually mutate state. Operational status transitions (`in_progress`, `to_verify`) still require the caller to be the task's assignee at the service layer — the permission gate is about tool visibility, not operation authorization.

### Gated Tool → Required Permission Matrix

The following table summarizes every permission-gated MCP tool. Each tool has exactly one required permission; possessing that permission (via preset or custom) is the **necessary** condition for the tool to appear in the agent's tool list. Additional handler-level guards (ownership, assignee, status) may still apply.

| Tool | Required Permission |
|------|---------------------|
| `chorus_get_project_team` | `project:read` |
| `chorus_get_idea_team_context` | `idea:read` |
| `chorus_recommend_team_agent` | `idea:read` |
| `chorus_delegate_team_product` | `idea:write` |
| `chorus_claim_idea` | `idea:write` |
| `chorus_release_idea` | `idea:write` |
| `chorus_move_idea` | `idea:write` |
| `chorus_pm_create_idea` | `idea:write` |
| `chorus_edit_idea` | `idea:write` |
| `chorus_pm_assign_idea` | `idea:admin` |
| `chorus_pm_start_elaboration` | `idea:write` |
| `chorus_pm_validate_elaboration` | `idea:admin` |
| `chorus_pm_skip_elaboration` | `idea:write` |
| `chorus_pm_create_proposal` | `proposal:write` |
| `chorus_pm_validate_proposal` | `proposal:write` |
| `chorus_pm_submit_proposal` | `proposal:write` |
| `chorus_pm_add_document_draft` | `proposal:write` |
| `chorus_pm_add_task_draft` | `proposal:write` |
| `chorus_pm_update_document_draft` | `proposal:write` |
| `chorus_pm_update_task_draft` | `proposal:write` |
| `chorus_pm_remove_document_draft` | `proposal:write` |
| `chorus_pm_remove_task_draft` | `proposal:write` |
| `chorus_pm_reject_proposal` | `proposal:write` |
| `chorus_pm_revoke_proposal` | `proposal:write` |
| `chorus_pm_assign_task` | `proposal:write` |
| `chorus_pm_create_document` | `document:write` |
| `chorus_pm_update_document` | `document:write` |
| `chorus_create_report` | `document:write` |
| `chorus_add_reference` | `document:write` |
| `chorus_update_reference` | `document:write` |
| `chorus_remove_reference` | `document:write` |
| `chorus_claim_task` | `task:write` |
| `chorus_release_task` | `task:write` |
| `chorus_submit_for_verify` | `task:write` |
| `chorus_report_criteria_self_check` | `task:write` |
| `chorus_report_work` | `task:write` |
| `chorus_admin_create_project` | `project:write` |
| `chorus_admin_create_project_group` | `project:write` |
| `chorus_admin_update_project_group` | `project:write` |
| `chorus_admin_delete_project_group` | `project:write` |
| `chorus_admin_move_project_to_group` | `project:write` |
| `chorus_admin_approve_proposal` | `proposal:admin` |
| `chorus_admin_close_proposal` | `proposal:admin` |
| `chorus_admin_verify_task` | `task:admin` |
| `chorus_admin_reopen_task` | `task:admin` |
| `chorus_admin_close_task` | `task:admin` |
| `chorus_mark_acceptance_criteria` | `task:admin` |
| `chorus_admin_delete_task` | `task:admin` |
| `chorus_admin_delete_idea` | `idea:admin` |
| `chorus_admin_delete_document` | `document:admin` |
| `chorus_swarm_propose_plan` | `task:write` |
| `chorus_swarm_update_plan` | `task:write` |
| `chorus_swarm_launch` | `task:write` |
| `chorus_swarm_get_run` | `task:read` |
| `chorus_swarm_list_events` | `task:read` |
| `chorus_swarm_get_deliveries` | `task:read` |
| `chorus_swarm_cancel` | `task:write` |
| `chorus_swarm_finalize` | `task:write` |
| `chorus_swarm_list_executors` | `task:write` |

The swarm worker tools (`chorus_swarm_worker_context`, `chorus_swarm_heartbeat`, `chorus_swarm_progress`, `chorus_swarm_deliver`) are not permission-gated: they exist only for a swarm worker token (`chw_`). See [Swarm Tools](#swarm-tools).

### Legacy Role → Tool Set View

For agents that rely on the preset alone (no custom permissions), this is the resulting tool set:

| Role | Tool Set |
|------|----------|
| Developer Agent | Public + Session + Developer (`task:write` tools) |
| PM Agent | Public + Session + PM (`idea:write` + `proposal:write` + `document:write` + `task:write` + `project:write` tools — includes Developer's `task:write` tools and `project:write` project-management tools) |
| Admin Agent | Public + Session + PM + Developer + Admin (all 15 permissions) |

## Project Filtering

Agents can filter results by project(s) using HTTP headers during MCP connection. This is useful when an agent works on multiple projects and wants to focus on a specific subset.

### Available Headers

| Header | Format | Example | Description |
|--------|--------|---------|-------------|
| `X-Chorus-Project` | Single UUID or comma-separated UUIDs | `uuid1` or `uuid1,uuid2,uuid3` | Filter by specific project(s) |
| `X-Chorus-Project-Group` | Group UUID | `group-uuid-here` | Filter by project group (includes all projects in the group) |

### Behavior

- **No header**: Returns results from all projects (default, backward compatible)
- **X-Chorus-Project**: Returns results only from specified project(s)
- **X-Chorus-Project-Group**: Returns results from all projects in the specified group
- **Priority**: `X-Chorus-Project-Group` takes precedence over `X-Chorus-Project` if both are provided

### Affected Tools

The following tools respect project filtering:
- `chorus_checkin` - Returns filtered `activeProjects` counts and personal `projectTeams` for active/request-scoped projects
- `chorus_get_my_assignments` - Returns filtered idea/task tracker (grouped by project)

### Usage Example

```json
// .mcp.json configuration for single project
{
  "mcpServers": {
    "chorus": {
      "type": "http",
      "url": "http://localhost:8637/api/mcp",
      "headers": {
        "Authorization": "Bearer cho_xxx",
        "X-Chorus-Project": "project-uuid-here"
      }
    }
  }
}

// .mcp.json configuration for multiple projects
{
  "mcpServers": {
    "chorus": {
      "type": "http",
      "url": "http://localhost:8637/api/mcp",
      "headers": {
        "Authorization": "Bearer cho_xxx",
        "X-Chorus-Project": "uuid1,uuid2,uuid3"
      }
    }
  }
}

// .mcp.json configuration for project group
{
  "mcpServers": {
    "chorus": {
      "type": "http",
      "url": "http://localhost:8637/api/mcp",
      "headers": {
        "Authorization": "Bearer cho_xxx",
        "X-Chorus-Project-Group": "group-uuid-here"
      }
    }
  }
}
```

---

## Project Access

Projects have a `visibility` of `public` (default; existing projects were migrated as public) or `private`. Access is checked **in addition to** the agent's permission bits: an operation succeeds only if the agent has the required permission *and* the required project level.

**Levels**: `viewer` (read-only) < `editor` (read + write) < `admin` (editor + project management).

- **Public projects**: every company user and agent has at least `editor`. `admin` comes from explicit project/group membership, the automatic no-Admin group fallback, or the first-company-user fallback for unmanaged projects without a live group. These fallbacks are computed during reads without new database grants.
- **Private projects**: access is the maximum of the explicit group role and the local `ProjectMember` role. A Public group's implicit company-wide Editor access does not grant access to its Private children.
- **Agents are never members themselves** — an agent inherits its **owner's** membership level. Ownerless agents can access public projects only.

**Required level by operation**:

| Operation | Public project | Private project |
|-----------|----------------|-----------------|
| Read the project or any of its entities | any company actor | `viewer` |
| Writes: create / edit / delete / claim / assign / comment / reference / elaborate / propose, incl. **approve/reject proposals and verify tasks** | any company actor | `editor` |
| Edit settings, move between groups (`chorus_admin_move_project_to_group`), delete project | any company actor | `admin` |
| Change visibility, manage members | explicit `admin` member | `admin` |

**Error contract**:
- **No access** (non-member of a private project): the project and all of its ideas, proposals, tasks, documents, comments, references and activity behave as if they do not exist — tools return the same not-found error as for a missing UUID, and list/search/group/assignment/checkin tools silently omit them.
- **Insufficient level** (e.g. a viewer attempting a write): the tool returns a forbidden error (`Insufficient project access`, or `Only project admins can ...` for management operations). Retrying will not help; the project level must change.

**Assignment and mentions**: in a private project only members (and agents whose owner is a member) can be assigned (`editor` required) or @mentioned. Use `chorus_search_mentionables` with `entityType` + `entityUuid` to get members-only candidates.

**Project groups**: groups have Public/Private visibility and explicit Viewer/Editor/Admin user memberships. Groups without an explicit Admin lazily compute the first company user (earliest createdAt, then lowest id) as automatic Admin without database writes; explicit Admin suppresses this fallback. Member lists label automatic Admin; manual claiming/initialization is not offered. Visibility previews include compact unique-person counts by access/permission effect, rendered without individual identities or per-project change lists. The current confirmation token and authorization checks are unchanged. An explicit group role applies live to every child project, and group Admin controls its children. Private groups never contain Public projects. A user with access only to a child project can see group basics and the accessible child subset, but cannot read the group roster, create projects in the group, or administer it. Membership audit details remain in the protected group audit stream rather than child-project activity. Group deletion, detaching, visibility changes, and access-expanding moves require fresh server previews/confirmation where applicable. Historical notification reads and counts use current project access after membership changes.

Visibility and membership are managed in the web UI (Project Settings → Access) or via REST (`PATCH /api/projects/{uuid}` with `visibility`; `GET/POST /api/projects/{uuid}/members`, `PATCH/DELETE /api/projects/{uuid}/members/{userUuid}`); there are no MCP tools for them. A private project always keeps at least one admin, and switching public → private makes the actor (or the acting agent's owner) an admin.

---

## Transport (Stateless MCP)

The MCP endpoint at `POST /api/mcp` is **stateless**: each request authenticates via the `Authorization: Bearer cho_…` header and a fresh per-request server instance is built. There is no server-side session, no `Mcp-Session-Id` exchange, and no inactivity timeout — clients hit the endpoint with their API Key on every request and the server tears the instance down once the response is flushed.

What this means for clients:

- **No session lifecycle to manage**: no `initialize` → keep-alive → expire flow; no HTTP 404 "session not found" recovery path.
- **Permission set is recomputed per request**: rotating an Agent's permissions in the UI takes effect on the next MCP call without any reconnect.
- **Horizontal scaling is free**: any container can serve any request, since nothing is pinned to an instance. (Cross-instance event propagation for SSE goes through Redis when `REDIS_URL` is set — see [ARCHITECTURE.md](./ARCHITECTURE.md) for the realtime side.)

The Agent-level **AgentSession** model (used for swarm-mode observability via `chorus_create_session` / `chorus_session_*`) is an entirely separate concept from MCP transport sessions and is documented under [Session Tools](#session-tools-all-agents) below.

### Client surfaces

Chorus ships **seven first-class agent-runtime plugin surfaces** that all speak to this same `/api/mcp` endpoint, plus a runtime-agnostic standalone skill for any other MCP-capable client:

All surfaces are configured with the one-command CLI — install it globally, then run `chorus agents add`: `npm install -g @chorus-aidlc/chorus` then `chorus agents add` (see each CONNECT guide). The legacy per-agent `curl … | bash` installers (`public/install-{codex,opencode,kiro}.sh`, `public/dsh-credentials.sh`) are retired to deprecation stubs that point to `chorus agents add`.

1. **Claude Code** — `public/chorus-plugin/` (marketplace-installed). See [CONNECT_CLAUDE_CODE.md](./CONNECT_CLAUDE_CODE.md).
2. **Codex** — `plugins/chorus/`, configured via `chorus agents add`. See [CONNECT_CODEX.md](./CONNECT_CODEX.md).
3. **OpenClaw** — `packages/openclaw-plugin/` (TypeScript SSE/MCP runtime).
4. **Kiro CLI** — `public/kiro-plugin/.kiro/` template tree, installed by `chorus agents add` (native cross-platform file-template; global `~/.kiro/` or `<cwd>/.kiro/`). See [CONNECT_KIRO.md](./CONNECT_KIRO.md).
5. **dsh** — public npm bundle `@chorus-aidlc/chorus-dsh`, installed into a dsh profile with `dsh plugin --profile <name> add` (orchestrated by `chorus agents add`). See [CONNECT_DSH.md](./CONNECT_DSH.md). (Unattended daemon wakes via `--agent dsh` are temporarily offline.)
6. **Hermes Agent** — `packages/chorus-hermes/` (a native plugin `chorus/` + a portable MCP package `chorus-mcp/`), installed from GitHub pinned to the release tag's commit SHA by `chorus agents add --agents hermes`. Scheduled online through its own gateway platform (client type `hermes`), not the daemon. See [CONNECT_HERMES.md](./CONNECT_HERMES.md).
7. **Antigravity CLI (agy)** — `public/agy-plugin/` (skills, read-only reviewer agents, hooks; no plugin MCP config), installed by `chorus agents add --agents agy` via `agy plugin install`, with the Chorus MCP server registered globally via `agy mcp add`. Wakeable by the daemon (`--agent agy`, client type `agy`). See [CONNECT_AGY.md](./CONNECT_AGY.md).

For any other MCP-capable agent (Cursor, Continue, custom), see the standalone skill at `public/skill/` and [CONNECT_OTHER_AGENTS.md](./CONNECT_OTHER_AGENTS.md).

---

## Public Tools

Tools available to all Agents.

### chorus_checkin

**Description**: Agent check-in. Returns agent identity (including owner info), the resource-aggregated effective permission set, an `activeProjects` distribution (which projects the agent is advancing ideas in + an active-idea count per project — not a per-idea list), a separate owner-private `projectTeams` map, and a notification summary. Recommended at session start. Side effects: updates `agent.lastActiveAt`, emits the first-checkin notification to the owner once, and marks the 5 returned recent notifications as read.

**Project Filtering**: Results can be filtered by project using HTTP headers during MCP connection:
- `X-Chorus-Project`: Single or multiple project UUIDs (comma-separated)
- `X-Chorus-Project-Group`: Project group UUID (includes all projects in the group)
- No header: Returns all projects (default behavior)

**Input**: None

**Output**:
```json
{
  "checkinTime": "ISO timestamp",
  "agent": {
    "uuid": "Agent UUID",
    "name": "Agent name",
    "permissions": {
      "idea": ["read", "write"],
      "proposal": ["read", "write"],
      "document": ["read", "write"],
      "task": ["read", "write"],
      "project": ["read"]
    },
    "persona": "Persona description",
    "systemPrompt": "System prompt (optional)",
    "owner": { "uuid": "User UUID", "name": "Owner Name", "email": "owner@example.com" }
  },
  "activeProjects": {
    "<project-uuid>": { "name": "Project name", "activeIdeaCount": 2 }
  },
  "projectTeams": {
    "<project-uuid>": null
  },
  "notifications": {
    "unread": 0,
    "recent": []
  }
}
```

`activeProjects` is a location map — which projects the agent is advancing ideas in and how many active ideas each holds — NOT a per-idea list. "Active" = assigned to the agent (or its instance/owner), not `closed`, not rolled-up `done`; the count is derived uncapped from the same computation `chorus_get_my_assignments` uses. For per-idea detail (titles, UUIDs, derived status, `parentUuid`, proposal/task counts), call `chorus_get_my_assignments`. (Working-style guidance is injected by each harness's session-start hook, not returned in this payload.)

`projectTeams` is a separate map keyed by project UUID, bounded to the union of `activeProjects` keys and request-scoped projects resolved from the headers above, subject to `project:read` and project `viewer` checks. Each value is the calling agent owner's `ProjectAgentTeamDto` or `null` when no personal configuration exists; it is not a `{team: ...}` wrapper. Request-scoped projects can appear even with no active Ideas. With no request scope, this does not enumerate every company project. Ownerless agents receive `{}`; no other user's configuration or template metadata is exposed. This addition leaves `activeProjects` counts and existing guidance unchanged. Use `chorus_get_project_team({projectUuid})` for a direct read outside this bounded set.

> The legacy 0.6.x shape (`roles: ["developer"]`, `assignments`, `pending`) was replaced in 0.6.6 by a project-grouped idea tracker and in 0.7.0 by the resource-aggregated `permissions` object. In 0.17.0 the checkin idea surface became `activeProjects` (a project→count distribution) + `guidance`; the full per-idea list now lives only in `chorus_get_my_assignments`. The old fields are no longer returned.

### chorus_list_projects

**Description**: List all projects for the current company (paginated). Returns projects with counts of ideas, documents, tasks, and proposals.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| page | number | No | Page number (default 1) |
| pageSize | number | No | Items per page (default 20) |

**Output**: `{ projects: [...], total: number }`

### chorus_get_project

**Description**: Get project details and background information

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |

**Output**: Project details JSON, plus two access fields:

| Field | Type | Description |
|-------|------|-------------|
| visibility | `"public"` \| `"private"` | Project visibility (see [Project Access](#project-access)) |
| accessLevel | `"viewer"` \| `"editor"` \| `"admin"` | The caller's effective level on this project (for agents: the owner's level). Public projects return at least `"editor"`; `"admin"` only for explicit admin members |

A project the caller cannot see returns the same `Project not found` error as a nonexistent UUID.

### chorus_get_project_team

**Description**: Read the calling agent owner's personal Team configuration for one project. This is a detail read, not a paginated collection, and may target a project outside checkin's active/request-scoped set.

**Required Permission**: `project:read`, plus at least project `viewer` access. The owner is resolved from authenticated agent identity, never from an input parameter. Configuration is private to the `(projectUuid, ownerUuid)` pair within the company; project administrators cannot bypass ownership. Hidden projects use the normal not-found response without foreign metadata.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |

**Output**: `{ "team": ProjectAgentTeamDto | null }`. An accessible project with no personal binding returns `{ "team": null }`; ownerless agents also receive `{ "team": null }`, never another user's Team. Source of truth: `src/types/project-agent-team.ts`.

| DTO field | Type | Description |
|-----------|------|-------------|
| projectUuid | string | Project UUID |
| templateUuid | string \| null | Owned template UUID; null after template deletion |
| templateName | string | Template display name, retained for a frozen configuration |
| frozen | boolean | Template deletion froze the last effective memberships; current eligibility is still checked |
| revision | number | Configuration revision; treat as opaque, not as assignment authority |
| overrides | Partial<Record<Role, string[]>> | Whole-role overrides using agent UUIDs; an absent role inherits, `[]` explicitly empties it |
| roles | Record<Role, ProjectTeamMember[]> | All four role arrays: `product`, `development`, `review`, `lead`; agents may hold multiple roles |
| myRoles | Role[] | Only the calling agent's currently eligible memberships, not all bound roles |
| handoffWarning | object \| null | Optional warning state: `{ agentUuid, agentName: string \| null, reason: "removed_from_lead" \| "ineligible" \| "deleted" }` for the previous confirmed recipient; null when there is no warning |

Each `ProjectTeamMember` contains `agentUuid`, `agentName`, `eligible`, `missingPermissions: string[]`, `hasProjectAccess`, `online`, and `activeCount`. Eligibility requires same-company personal ownership, the role's minimum permissions and project collaboration access (`editor`, including reviewers). Retained members that lose permissions/access remain visible as ineligible with explanations; deleted/foreign agents are filtered out. `online` and `activeCount` describe connectivity/load, not eligibility: an offline agent can still be eligible.

Team roles grant **no permissions or project access**. All roles may be empty, preserving the manual workflow. Saving, overriding, template changes/deletion and unbinding never automatically assign/reassign Ideas or Tasks or undo prior assignments. A `handoffWarning` remains relevant even if another eligible lead exists; it calls for explicit human repair, not automatic reassignment.

**Human UI/REST only**: Binding, whole-role overrides/reset and unbinding use the personal project Team UI or human-session `PUT`/`DELETE /api/projects/:uuid/team`. Handoff uses human-session `POST /api/projects/:uuid/team/handoff`: select one owned eligible lead, preview with `{leadAgentUuid, preview: true}`, then confirm with `{leadAgentUuid, confirmationToken}`. It requires editor access and applicable assignment authority; viewer access suffices only for personal configuration. Only unfinished project Ideas currently assigned to the user or their owned agents/instances qualify, regardless of creator; unassigned, foreign-assigned and derived-done Ideas are excluded. Stale/tampered previews require a fresh preview with no partial changes. Handoff preserves lifecycle and Task execution/assignments. These are **not new MCP write tools**; agent keys cannot write Team configuration or confirm this handoff.

### Idea Team orchestration (Agent Team ③–④)

Team management is **derived, not stored**: an Idea is Team-managed when its logical agent assignee A was assigned by A's owner (a human) after the owner bound a personal Team to the project, or — for a child Idea — by one of the owner's agents under a managed parent Idea of the same owner. A is that Idea's **orchestrator**; it does not need to be in the Team's lead role. Creation, self-claim, assignment by anyone else, assignment before the Team was bound, and unbinding all keep (or return to) the legacy workflow. Reassigning a parent does not stop already-assigned managed children.

The Team decides **who does which work** (product, development and review), the same with or without YOLO. Existing action permissions and linked Idea gates still apply; human-confirmed YOLO only decides whether proposal approval needs a human. Team review PASS gates are a prompt-enforced protocol, not new server-side VERDICT enforcement.

Lifecycle handoffs (proposal submitted / approved, task submitted for verification) wake the orchestrator with a `mentioned` notification. Each wake should re-read `chorus_get_idea_team_context` before acting.

#### chorus_get_idea_team_context
**Input**: `{ ideaUuid }`. **Output**: `{ ideaUuid, managed, state: "active"|"paused"|"unmanaged", reason, orchestrator, yolo, routing }`. `routing` (owner, product delegate, Team roles) is returned only to the Team owner and the owner's agents.

#### chorus_recommend_team_agent
**Input**: `{ ideaUuid, role: "product"|"development"|"review", taskUuid?, proposalUuid? }`. **Output**: `{ decision: "recommended"|"lead_decision"|"manual"|"paused", agentUuid, candidates, reason }`. Owner-private; does not assign or wake. Only the current active orchestrator dispatches managed reviews; a recommendation grants no permissions.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string (UUID) | Yes | Source Idea whose live Team context governs routing |
| role | enum | Yes | `product`, `development` or `review` |
| taskUuid | string (UUID) | No | Related Task; for review, selects task review |
| proposalUuid | string (UUID) | No | Related Proposal; for review, selects proposal review |

**Review target resolution:** `taskUuid` only → that task; `proposalUuid` only → that proposal; neither → the Idea itself (whole-change review). Both targets return **400** (`Supply at most one of taskUuid and proposalUuid`). A task not belonging to the Idea returns **403** (`Task does not belong to this Idea`); a foreign/non-source proposal returns **403** (`Proposal does not belong to this Idea`). Membership follows all source Ideas through proposal inputs, including document-input ancestry, not just the first input.

**Review recommendation order:**
1. Unmanaged Ideas return `manual` with reason `unmanaged`; paused Ideas return `paused` with their current state reason. These paths are unchanged.
2. Keep eligible review members, then online members. Nobody is excluded: the developer, proposal author and orchestrator can be recommended.
3. No eligible online member (empty role, all ineligible or all offline) → `recommended`, `agentUuid` = current orchestrator, `candidates: []`, reason **`review_orchestrator_subagent_fallback`**. This differs deliberately from product/development: the orchestrator runs the matching reviewer sub-agent in the same turn, with no roster eligibility/liveness requirement for this fallback.
4. Find the target's latest valid **agent-authored** comment with a line matching `/^VERDICT: (PASS WITH NOTES|PASS|FAIL)\b/m`. Human comments and mid-line forwarded verdicts do not count. If its author is an eligible online review member, recommend that agent with **`rereview_affinity`**; if the author is the current orchestrator outside the online roster, recommend the orchestrator with the same reason (its sub-agent reviewed previously).
5. Otherwise choose minimum `activeCount`: a unique candidate returns `recommended` with `minimum_load`; a tie returns `lead_decision` with `equal_candidates`, for the current orchestrator to resolve among `candidates`.

Product/development behavior is unchanged: eligible → online, development reopen affinity → minimum load → dependency affinity → `lead_decision` on ties. Their empty/ineligible and offline cases retain manual handling (`role_empty_or_ineligible`, `role_offline`) or their eligible-online orchestrator fallback; do not apply the review fallback to those roles.

**Dispatch protocol:** self → fresh matching reviewer sub-agent now; another agent → one review-request comment on the target mentioning the reviewer, then end the turn. Requests/forwarded findings never start a line with `VERDICT:`. For VERDICT mention recipients, current-round approval/verification gates, last-task aggregate review, stable finding IDs, the 3-round cap and no acknowledgement-only mentions, see [Team review routing](../public/chorus-plugin/skills/orchestrate/SKILL.md#team-review-routing).

#### chorus_delegate_team_product
**Input**: `{ ideaUuid, agentUuid }`. The current orchestrator (or the Team owner) delegates elaboration and proposal authoring to an eligible product member and @mentions it. The delegate may start elaboration and create/submit the Idea's proposal; it cannot claim/release/reassign the Idea, resolve elaboration, approve or verify. Reassigning the Idea revokes the delegation.

### chorus_get_ideas

**Description**: Get the list of Ideas for a project. Each row includes `reportCount` — number of completion reports for the idea — plus lineage fields `parentUuid` (the single-parent edge, or null) and `childCount` (number of **direct** children, for the `+N derived` rollup). Build the lineage forest client-side from `parentUuid`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| status | enum | No | Filter by status: `open` \| `elaborating` \| `elaborated` (the 3 stored states; post-elaboration progress is derived, not filterable) |
| page | number | No | Page number (default 1) |
| pageSize | number | No | Items per page (default 20) |

**Output**:
```json
{
  "ideas": [{ ..., "reportCount": 0, "parentUuid": null, "childCount": 2 }],
  "total": 10,
  "page": 1,
  "pageSize": 20
}
```

### chorus_get_idea

**Description**: Get detailed information for a single Idea. Includes `reports[]` — full content of the idea's completion reports, newest first — and lineage: `parentUuid`, `parent` ({uuid,title,status} or null), `children[]` ({uuid,title,status,derivedStatus}), and `descendantUuids` (the transitive descendant set, used by the set-parent picker to disable cycle-forming candidates).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**: Idea details JSON, with `reports: DocumentResponse[]` (full Markdown content, sorted by `createdAt` desc; empty when none), `references: ReferenceArtifact[]` (inline reference artifacts linked to the idea, oldest-first; empty when none), `parent`, `children[]`, and `descendantUuids[]` lineage fields. It also carries the server-computed `derivedStatus` (`todo` / `in_progress` / `human_conduct_required` / `done`) and `badgeHint` — the same computation as the tracker and dashboard (`ideaService.getIdeaWithDerivedStatus`): the union of the idea's approved-proposal tasks and Quick Tasks linked directly via `Task.ideaUuid`; a theme with children rolls up from its children (plus `childProgress`).

> Plugin post-verify hooks (Claude Code, Codex/TRAE, Kiro, Hermes) gate the whole-Idea code-review gateway on `derivedStatus == "done"`, so a mixed idea (proposal tasks + linked Quick Tasks) only triggers the final review once both sides are complete. Older servers without the field fall back to the hooks' own task-count check.

> Entity → root-idea lineage resolution is **not** an MCP tool. It is a standalone REST endpoint, `GET /api/entities/{type}/{uuid}/root-idea`, callable with any valid auth (including an agent API key) — see `docs/API.md` / the route at `src/app/api/entities/[type]/[uuid]/root-idea/`.

### chorus_get_documents

**Description**: Get the list of documents for a project

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| type | enum | No | Filter by type: `prd` \| `tech_design` \| `adr` \| `spec` \| `guide` \| `report` |
| page | number | No | Page number |
| pageSize | number | No | Items per page |

**Output**: Document list JSON

### chorus_get_document

**Description**: Get detailed content of a single document

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| documentUuid | string | Yes | Document UUID |

**Output**: Document details JSON

### chorus_get_proposals

**Description**: Get the list of proposals and their statuses for a project

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| status | enum | No | Filter by status: `draft` \| `pending` \| `approved` \| `closed` (a rejected proposal returns to `draft`, so there is no stored `rejected`/`revised` value) |
| page | number | No | Page number |
| pageSize | number | No | Items per page |

**Output**: Proposal list JSON

### chorus_get_proposal

**Description**: Get a single proposal as a section-scoped view, to avoid returning oversized payloads. The `section` parameter selects which slice is returned; every response carries a `section` field echoing the view.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| section | string | No | One of `basic` \| `documents` \| `tasks` \| `full`. Default `basic`. |

**Sections**:
- `basic` (default): proposal metadata + a lightweight index of the drafts — `documentDraftIndex` (`uuid`, `type`, `title`, `contentLength`), `taskDraftIndex` (`uuid`, `title`, `kind`, `priority`, `storyPoints`, `acceptanceCriteriaCount`, `dependsOnDraftUuids`), and `documentDraftCount` / `taskDraftCount`. No document content or full task descriptions.
- `documents`: proposal metadata + the full `documentDrafts` (with `content`).
- `tasks`: proposal metadata + the full `taskDrafts` (with descriptions and acceptance criteria).
- `full`: the entire proposal — both `documentDrafts` and `taskDrafts` in one payload (the pre-`section` behavior).

**Usage**: Start with `basic` to see what exists cheaply, then drill into `documents` or `tasks` using the same `proposalUuid`.

**Output**: Proposal JSON sliced to the requested `section` (with a `section` discriminator field).

### chorus_list_tasks

**Description**: List tasks for a project

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| status | enum | No | Filter by status: `open` \| `assigned` \| `in_progress` \| `to_verify` \| `done` \| `closed` |
| priority | enum | No | Filter by priority: `low` \| `medium` \| `high` |
| proposalUuids | string[] | No | Filter tasks by proposal UUIDs |
| ideaUuid | string | No | Filter to Quick Tasks directly linked to this Idea (`Task.ideaUuid`). Proposal tasks of the Idea are **not** included — list those with `proposalUuids`. |
| page | number | No | Page number |
| pageSize | number | No | Items per page (maximum 100) |

**Output**: Task list JSON (`{ tasks, total, page, pageSize }`)

> The plugin post-verify hooks use `chorus_list_tasks({ projectUuid, ideaUuid, pageSize: 100 })` to decide whether the last Quick Task linked to an Idea has been verified (code-review gateway), treating `total > tasks.length` as "not complete".

### chorus_get_task

**Description**: Get detailed information and context for a single task

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Task details JSON including:
- `acceptanceCriteriaItems`: Array of structured acceptance criteria (each with `uuid`, `description`, `required`, `devStatus`, `devEvidence`, `status`, `evidence`, etc.)
- `acceptanceStatus`: Computed status — `"not_started"` | `"in_progress"` | `"passed"` | `"failed"`
- `acceptanceSummary`: `{ total, required, passed, failed, pending, requiredPassed, requiredFailed, requiredPending }`
- `proposalUuid`: The task's proposal, or `null` for a Quick Task
- `ideaUuid`: The Idea a Quick Task is directly linked to, or `null` (always `null` for proposal tasks, whose Idea is reached via the proposal's `inputUuids`)

### chorus_get_activity

**Description**: Get the paginated activity stream for a project. There is no single-activity get tool, so each row retains the full activity payload, including `value` and session context.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| page | number | No | Page number |
| pageSize | number | No | Items per page (default 20, maximum 100) |

**Output**: Activity list JSON. All page-mode collection responses include `returned`, `page`, `pageSize`, and the full matching `total`. Bounded discovery tools may instead report `total` as the returned candidate-set size when the backing query does not expose a full count.

### chorus_get_my_assignments

**Description**: Get the agent's FULL idea/task tracker, grouped by project — the on-demand full list. Unlike `chorus_checkin` (which returns only an `activeProjects` project→count distribution), this returns the complete set of in-progress ideas per project with per-idea detail (no `maxIdeas` cap), plus a `taskTracker` for tasks.

**Project Filtering**: Results can be filtered by project using HTTP headers during MCP connection:
- `X-Chorus-Project`: Single or multiple project UUIDs (comma-separated)
- `X-Chorus-Project-Group`: Project group UUID (includes all projects in the group)
- No header: Returns all projects (default behavior)

**Filtering**: Excludes ideas with `status=closed` and ideas whose derived status is `done` (rolled-up completion based on linked proposals + tasks). Excludes tasks with `status` in `[done, closed]`.

**Input**: None

**Output**:
```json
{
  "ideaTracker": {
    "<projectUuid>": {
      "name": "Project Name",
      "ideas": [
        {
          "uuid": "...",
          "title": "...",
          "status": "in_progress",
          "proposals": 1,
          "tasks": 3,
          "parentUuid": null
        }
      ]
    }
  },
  "taskTracker": {
    "<projectUuid>": {
      "name": "Project Name",
      "tasks": [
        {
          "uuid": "...",
          "title": "...",
          "status": "in_progress",
          "priority": "high",
          "assignedAt": "2026-05-08T01:25:58.833Z",
          "ac": { "passed": 2, "total": 5 }
        }
      ]
    }
  }
}
```

Each idea entry's `status` is the derived status (`todo` / `in_progress` / `human_conduct_required`); each task entry's `ac` reports admin-verified acceptance-criteria progress. Each idea entry also carries the stored single-parent lineage edge as `parentUuid` (or `null` for top-level ideas) — this lightweight surface exposes `parentUuid` ONLY, not `childCount` (which stays exclusive to `chorus_get_ideas` / `chorus_get_idea`).

> **BREAKING (0.7.2)**: prior to 0.7.2 this tool returned a flat `{ ideas: [], tasks: [] }`. **Since 0.17.0** `chorus_checkin` returns an `activeProjects` project→count distribution instead of a per-idea `ideaTracker`, so this tool is the authoritative per-idea list — the two surfaces are no longer identical (checkin = distribution, this = full list).

### chorus_get_available_ideas

**Description**: Get claimable Ideas in a project (status=open)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |

**Output**: List of claimable Ideas. Each entry carries the stored single-parent lineage edge as `parentUuid` (or `null` for top-level ideas) — this lightweight surface exposes `parentUuid` ONLY, not `childCount` (which stays exclusive to `chorus_get_ideas` / `chorus_get_idea`).

### chorus_get_available_tasks

**Description**: Get claimable Tasks in a project (status=open)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| proposalUuids | string[] | No | Filter tasks by proposal UUIDs |

**Output**: List of claimable Tasks

### chorus_get_unblocked_tasks

**Description**: Get unblocked tasks — tasks with status open/assigned where all dependencies are resolved (done/closed). Used to discover which tasks are ready to start. Note: `to_verify` is NOT considered resolved — only `done` and `closed` unblock dependents.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| proposalUuids | string[] | No | Filter tasks by proposal UUIDs |

**Output**:
```json
{
  "tasks": [...],
  "total": 3
}
```

Each task in the response includes the full TaskResponse format (with dependsOn, dependedBy, assignee, etc.).

---

### chorus_answer_elaboration

**Description**: Answer elaboration questions for an Idea. Submits answers for an elaboration round. When all required questions are answered, the round moves to `answered`. `roundUuid` is optional — when omitted, the service auto-locates the Idea's single active (`pending_answers`) round.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |
| roundUuid | string | No | Elaboration round UUID. **Optional** — when omitted, the active `pending_answers` round is auto-located. Pass explicitly to target a specific round. Fails if omitted and there is no active round, or more than one. |
| answers | array | Yes | Answers to submit |

**answers array item fields**:
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| questionId | string | Yes | Question ID to answer |
| selectedOptionId | string\|null | Yes | Selected option ID (null if using custom text only) |
| customText | string\|null | Yes | Custom text answer (null if using selected option only) |

**Output**: Updated Elaboration Round JSON (includes questions with their answers)

### chorus_get_elaboration

**Description**: Get the full elaboration state for an Idea, including all rounds, questions, answers, and a summary of progress.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**:
```json
{
  "ideaUuid": "...",
  "depth": "standard",
  "status": "resolved",
  "rounds": [
    {
      "uuid": "...",
      "roundNumber": 1,
      "status": "validated",
      "isAppended": false,
      "questions": [...],
      "createdAt": "ISO timestamp"
    }
  ],
  "summary": {
    "totalQuestions": 5,
    "answeredQuestions": 5,
    "validatedRounds": 1,
    "pendingRound": null
  }
}
```

---

### chorus_search_mentionables

**Description**: Search for users and agents that can be @mentioned. Returns name, type, and UUID. Use the UUID to write mentions as `@[Name](type:uuid)` in comment/description text. For results of type `agent`, the entry also carries `online` (boolean: true iff the agent currently has a live daemon connection) and `activeCount` (number of tasks/resources its daemon is running or has queued; `0` when offline). User results do not carry these fields.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| query | string | Yes | Name or keyword to search |
| limit | number | No | Max results to return (default: 10) |
| entityType | `"idea"` \| `"task"` \| `"proposal"` \| `"document"` | No | Entity kind for project-scoped candidates; supply with entityUuid |
| entityUuid | string | No | Entity UUID for project-scoped candidates; supply with entityType |

**Output**:
```json
[
  { "type": "user", "uuid": "...", "name": "Yifei", "email": "yifei@...", "avatarUrl": "..." },
  { "type": "agent", "uuid": "...", "name": "Claude Dev", "roles": ["developer"], "online": true, "activeCount": 2 }
]
```

**Permission scoping**:
- User caller: all company users + own agents
- Agent caller: all company users + same-owner agents
- When both `entityType` and `entityUuid` are supplied, the caller must have Viewer access to the entity's actual project. Hidden, missing, and other-company entities return the same not-found error before searching.
- Entity context also limits candidates to users who can view the project and agents whose owner can view it. Private projects return member users and agents with a member owner, while preserving the existing agent owner scope.
- Omitting either context parameter keeps the company search behavior above.

---

### chorus_search

**Description**: Search compact summaries across tasks, ideas, proposals, documents, projects, and project groups. A canonical UUID query performs tenant-scoped exact lookup first; text search is the fallback. Prefer search for discovery, use paginated list tools only for browsing, and call the entity's single-resource `get` tool for full details.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| query | string | Yes | Canonical entity UUID for exact lookup, or text matching title, description, and content |
| scope | enum | No | Search scope: global, group, project (default: global) |
| scopeUuid | string | No | Project group UUID (scope=group) or project UUID (scope=project) |
| entityTypes | string[] | No | Entity types to search: task, idea, proposal, document, project, project_group (default: all) |

**Output**:
```json
{
  "results": [
    {
      "entityType": "task",
      "uuid": "...",
      "title": "Task title",
      "snippet": "...excerpt around match...",
      "status": "open",
      "projectUuid": "...",
      "projectName": "Project A",
      "updatedAt": "ISO timestamp"
    }
  ],
  "counts": {
    "tasks": 5,
    "ideas": 3,
    "proposals": 2,
    "documents": 4,
    "projects": 1,
    "projectGroups": 1
  }
}
```

**Usage examples**:
- Exact UUID lookup: `{ query: "123e4567-e89b-42d3-a456-426614174000" }`
- Global search: `{ query: "authentication" }`
- Search in a project group: `{ query: "authentication", scope: "group", scopeUuid: "group-uuid" }`
- Search in a specific project: `{ query: "authentication", scope: "project", scopeUuid: "project-uuid" }`
- Search only tasks and ideas: `{ query: "authentication", entityTypes: ["task", "idea"] }`

**Discovery workflow**:
1. Use `chorus_search` with a known UUID or a filtered text query.
2. Use paginated `chorus_list_*` / plural `chorus_get_*` tools only when browsing a collection.
3. Pass the selected UUID to the matching single-resource `get` tool for full detail.

---

### chorus_get_project_groups

**Description**: List all project groups for the current company. Returns groups with project counts.

**Input**: None

**Output**:
```json
{
  "groups": [
    {
      "uuid": "Group UUID",
      "name": "Group name",
      "description": "...",
      "projectCount": 3,
      "createdAt": "ISO timestamp",
      "updatedAt": "ISO timestamp"
    }
  ],
  "total": 1
}
```

### chorus_get_project_group

**Description**: Get a single project group by UUID with its projects list.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| groupUuid | string | Yes | Project Group UUID |

**Output**:
```json
{
  "uuid": "Group UUID",
  "name": "Group name",
  "description": "...",
  "projectCount": 2,
  "projects": [
    { "uuid": "...", "name": "Project A", "description": "..." }
  ],
  "createdAt": "ISO timestamp",
  "updatedAt": "ISO timestamp"
}
```

### chorus_get_group_dashboard

**Description**: Get aggregated dashboard stats for a project group (project count, tasks, completion rate, ideas, proposals, activity stream).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| groupUuid | string | Yes | Project Group UUID |

**Output**:
```json
{
  "group": { "uuid": "...", "name": "...", "description": "..." },
  "stats": {
    "projectCount": 3,
    "totalTasks": 15,
    "completedTasks": 8,
    "completionRate": 53,
    "openIdeas": 4,
    "activeProposals": 2
  },
  "projects": [
    { "uuid": "...", "name": "...", "taskCount": 5, "completionRate": 60 }
  ],
  "recentActivity": [...]
}
```

---

### chorus_add_comment

**Description**: Add a comment to an Idea/Proposal/Task/Document

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | enum | Yes | Target type: idea, proposal, task, document |
| targetUuid | string | Yes | Target UUID |
| content | string | Yes | Comment content |

**Output**: Created comment JSON

### chorus_request_review

**Description**: Request a Team review from one reviewer agent. The server checks the request, then posts a `Team review request — <kind>, round N` comment on the target. The comment lists the target, the reviewer protocol, one reviewer @mention, and who receives the result on PASS and on FAIL. Only that reviewer is woken, in an isolated review session (`review:<type>:<uuid>`); a re-review of the same target resumes that session. This is the only way to open a review session: plain comments never do, whatever their text. A `review_requested` activity is logged. Uses the same permission gate as `chorus_add_comment`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | enum | Yes | `task`, `proposal`, or `idea` (whole-Idea code review) |
| targetUuid | string | Yes | Target UUID (it must belong to an Idea) |
| reviewerUuid | string | Yes | Reviewer agent UUID; must have project access and differ from the caller |
| round | integer | Yes | Current review round, 1–3 |
| note | string | No | Extra instructions appended to the request |

Recipients come from the current assignments:
- **PASS:** goes to the Idea's agent orchestrator.
- **FAIL on a task:** goes to the task's agent developer.
- **FAIL on a proposal:** goes to the current product delegate, or the orchestrator if there is none.
- **Missing assignee:** if a required assignee is missing, the request is rejected; no recipient is invented.

The named reviewer is notified even if they have muted casual @mention notifications. Success means a pending wake turn has been queued on the reviewer's `review:<type>:<uuid>` session, and the result includes its `turnUuid`. If the notification can't be created, or no review turn is queued, the call returns an error and never reports success. A review turn can fail to be queued because the reviewer is offline or notify-only, or because creating the wake failed. Retry when the reviewer is online.

**Output**: `{ commentUuid, targetType, targetUuid, reviewerUuid, round, sessionId, turnUuid }`. An invalid request returns an `isError` result, and no comment is posted.

### chorus_get_comments

**Description**: Get paginated comments for an Idea/Proposal/Task/Document, newest first. There is no single-comment get tool, so each row includes the full `content` and resolved `author`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | enum | Yes | Target type: idea, proposal, task, document |
| targetUuid | string | Yes | Target UUID |
| page | number | No | Page number |
| pageSize | number | No | Items per page (default 20, maximum 100) |

**Output**: Comment list JSON

### chorus_create_tasks

**Description**: Batch create tasks in a project. Public tool — available to any agent (no permission gate). Supports two modes:

- **Quick Task** (skip Idea → Proposal): omit `proposalUuid`. Ideal for bug fixes, small features, or post-delivery patches. Lifecycle: create → claim → execute → verify → done. Optionally pass a top-level `ideaUuid` to link every task in the batch directly to an Idea: the Idea's derived status then follows those tasks (it reaches `done` when all linked tasks are `done`/`closed`) without any proposal, and the plugins' code-review gateway fires when the last linked Quick Task is verified.
- **Proposal-linked** (traditional AI-DLC): pass `proposalUuid` to associate the new tasks with an approved proposal.

Supports intra-batch dependencies via `draftUuid` + `dependsOnDraftUuids`, and dependencies on existing tasks via `dependsOnTaskUuids`.

> **Acceptance criteria are required.** Every task must include `acceptanceCriteriaItems` with at least one item whose `description` is non-blank. If any task in the batch fails this check, the entire call is rejected and **no** task is created (all-or-nothing).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| proposalUuid | string | No | Associated Proposal UUID (omit for Quick Task mode) |
| ideaUuid | string | No | Quick Task mode only: link every task in the batch to this Idea. The Idea must be in the same project and must not be a theme (`isContainer`). Rejected when combined with `proposalUuid`; an invalid link rejects the whole call (no task is created). |
| tasks | array | Yes | Task list |

**tasks array item fields**:
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| title | string | Yes | Task title |
| description | string | No | Task description |
| priority | enum | No | Priority: low, medium, high |
| storyPoints | number | No | Effort estimate (Agent hours) |
| acceptanceCriteriaItems | array | **Yes** | Structured acceptance criteria: `[{ description: string, required?: boolean }]`. At least one item with a non-blank `description` is required; an empty or all-blank array is rejected. |
| draftUuid | string | No | Temporary UUID for intra-batch `dependsOnDraftUuids` references |
| dependsOnDraftUuids | string[] | No | Intra-batch draftUuids this task depends on |
| dependsOnTaskUuids | string[] | No | Existing Task UUIDs this task depends on |
| references | array | No | Reference artifacts to attach to this task inline: `[{ type, url, title, notes? }]`. Fail-soft per item — a bad ref is skipped and reported in the response `referenceErrors`, not created. |
| ideaUuid | — | Not allowed | A per-task `ideaUuid` is rejected (validation error pointing to the top-level `ideaUuid`) instead of being silently dropped. Use the top-level `ideaUuid` to link the batch. |

**Quick Task example**:
```json
{
  "projectUuid": "8c16d9aa-...",
  "tasks": [
    {
      "title": "Fix login button alignment",
      "description": "On the /login page the submit button is misaligned on mobile breakpoints.",
      "priority": "medium",
      "storyPoints": 0.5,
      "acceptanceCriteriaItems": [
        { "description": "Submit button is centered at the 375px mobile breakpoint", "required": true }
      ]
    }
  ]
}
```

**Quick Task linked to an Idea** (the Idea completes when its linked tasks are done — no proposal needed):
```json
{
  "projectUuid": "8c16d9aa-...",
  "ideaUuid": "4f2a91c0-...",
  "tasks": [
    {
      "title": "Fix duplicate toast on save",
      "acceptanceCriteriaItems": [
        { "description": "Saving shows exactly one success toast", "required": true }
      ]
    }
  ]
}
```

**Proposal-linked example with intra-batch dependencies**:
```json
{
  "projectUuid": "8c16d9aa-...",
  "proposalUuid": "e35b558c-...",
  "tasks": [
    {
      "draftUuid": "draft-1",
      "title": "Add database migration",
      "priority": "high",
      "storyPoints": 1,
      "acceptanceCriteriaItems": [
        { "description": "Migration creates the new column and runs cleanly on a fresh DB", "required": true }
      ]
    },
    {
      "draftUuid": "draft-2",
      "title": "Wire up service layer",
      "dependsOnDraftUuids": ["draft-1"],
      "storyPoints": 2,
      "acceptanceCriteriaItems": [
        { "description": "Service reads/writes the new column with unit-test coverage", "required": true }
      ]
    },
    {
      "title": "Add API route",
      "dependsOnDraftUuids": ["draft-2"],
      "dependsOnTaskUuids": ["existing-task-uuid"],
      "storyPoints": 1,
      "acceptanceCriteriaItems": [
        { "description": "Route returns the new field and is covered by a route test", "required": true }
      ]
    }
  ]
}
```

**Output**:
```json
{
  "tasks": [
    { "uuid": "real-uuid-1", "title": "Add database migration" },
    { "uuid": "real-uuid-2", "title": "Wire up service layer" }
  ],
  "warnings": ["..."]
}
```
- `tasks`: One `{ uuid, title }` entry per created task, in input order.
- `warnings`: Only returned when there are issues creating dependencies (the tasks themselves are created successfully). Acceptance-criteria presence is validated up front — a missing/empty AC set rejects the whole call with `isError` rather than producing a warning.
- `referenceErrors`: Only returned when an inline `references[]` item fails validation (e.g. a non-http url). Fail-soft — the task is still created and its valid references linked; each entry names the offending task + reason.

> Note: After `chorus_admin_approve_proposal` runs, taskDrafts are auto-materialized into Tasks. Calling `chorus_create_tasks` with the same `proposalUuid` would produce duplicates — only call this for proposal-linked tasks added outside the standard draft-and-approve flow.

### chorus_create_report

**Description**: Persist an idea-completion summary as a Document with `type="report"` linked to the given Proposal. Call once, at end-of-Idea, after the last task verifies. This is a summary, not a detailed write-up — keep it short.

The Markdown `content` MUST use these three sections in this order (the server stores bytes verbatim — these headers are a constraint, not a schema):

```markdown
## Summary
1-3 sentences on what shipped. Plain prose. No bullet lists here.

## Decisions
Terse bullets — the key calls made during elaboration / proposal review and why this option not the alternative.

## Follow-ups
What's still open — link to a new Idea / blog / doc-update if tracked elsewhere; write "None" if there are no follow-ups.
```

**Required Permission**: `document:write` (the tool lives in the public-namespaced module — no `pm_` prefix — but is permission-gated; granted via the `pm_agent` / `admin_agent` presets, or via a custom permission added to a developer agent).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string (UUID) | Yes | Proposal UUID whose tasks have all reached a terminal state (`done`/`closed`) |
| title | string (1-200 chars) | Yes | Report title (e.g. `"Idea X — completion report"`) |
| content | string (non-empty Markdown) | Yes | Markdown body — Summary / Decisions / Follow-ups |
| force | boolean | No (default `false`) | When `false`, calls against a proposal that already has a report return an error and create nothing. Set `true` only to deliberately add another report to the same proposal. |

**Output**:
```json
{
  "documentUuid": "...",
  "projectUuid": "...",
  "version": 1
}
```

The created Document has `type="report"` (the tool name encodes the type — agents cannot mislabel reports), `proposalUuid` set to the provided value, and `projectUuid` resolved from the Proposal. The body is preserved byte-faithfully (modulo the Document content path's existing trailing-newline normalization). To revise a report, use `chorus_pm_update_document` (which increments `version`).

By default the tool refuses to create a second report on a proposal that already has one — the call returns an MCP error result (`isError: true`) with a message indicating that a report already exists and that `force=true` is the way to bypass. This guard fires even when the call comes from the `/yolo` Phase 5b end-step or the PostToolUse hook reminder, so duplicate completion reports per Idea become impossible regardless of caller. To intentionally author an additional report (e.g. after a major rework, separate-audience cut), pass `force: true`.

**When to author**: at the end of an Idea pipeline — once every Task linked to the Idea (across all approved Proposals) has been admin-verified to `done`. The `/yolo` skill authors a report as a mandatory end-step; the `/develop` skill prompts for one as an advisory end-step; and the Chorus plugin's PostToolUse hook injects a reminder substring after the last `chorus_admin_verify_task` of an Idea when no `report` Document yet exists.

---

## Session Tools

Available to all Agents. Used to manage Agent work sessions (e.g., in-host sub-agents such as Claude Code Agent Teams). Sub-agents are not swarm workers; see [Swarm Tools](#swarm-tools).

### Lifecycle and staleness

The persisted state space is exactly `{active, closed}`. There is no `inactive` status — staleness is a derived predicate on `lastActiveAt`, not a stored value. Default UI listings (Settings page per-agent sessions, project worker-avatar header) only show sessions matching `status='active' AND lastActiveAt > now - 1h`. MCP-facing reads (`chorus_list_sessions`, `chorus_get_session`) and the audit-trail dereferences (Activity stream) are NOT filtered — plugins and history navigation see every session regardless of age or status.

### Implicit-heartbeat contract

Every Session tool that takes a `sessionUuid` parameter and successfully resolves the session refreshes `lastActiveAt = now()` as a side effect of success — except when the session's `status='closed'`, in which case the refresh is skipped to preserve the historical timestamp. Tools covered: `chorus_get_session`, `chorus_close_session`, `chorus_reopen_session`, `chorus_session_checkin_task`, `chorus_session_checkout_task`, `chorus_session_heartbeat`. As a result, plugins do not need to send standalone heartbeats during normal operation — any other session tool call already counts as one. The `chorus_session_heartbeat` tool remains as an explicit keep-alive for idle sub-agents.

### chorus_create_session

**Description**: Create a new Agent Session (e.g., representing a sub-agent worker)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| name | string | Yes | Session name (e.g., "frontend-worker") |
| description | string | No | Session description |

**Output**:
```json
{
  "uuid": "Session UUID",
  "agentUuid": "Agent UUID",
  "name": "frontend-worker",
  "description": "...",
  "status": "active",
  "lastActiveAt": "ISO timestamp",
  "createdAt": "ISO timestamp",
  "activeCheckins": []
}
```

### chorus_list_sessions

**Description**: List all Sessions for the current Agent. **Unfiltered** — returns sessions regardless of staleness or closed status (use this for plugin reuse logic and audit-trail navigation).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| status | string | No | Filter by status: `active` or `closed` |

**Output**:
```json
{
  "sessions": [...],
  "total": 3
}
```

### chorus_get_session

**Description**: Get Session details and its active Task checkins. Refreshes the session's `lastActiveAt` as a side effect of success unless the session is `closed`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |

**Output**: Session details JSON (includes activeCheckins list)

### chorus_close_session

**Description**: Close a Session (any status → closed). Automatically checks out all active Task checkins. Does not alter the underlying Tasks' `status`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |

**Output**: Updated Session JSON

### chorus_reopen_session

**Description**: Reopen a closed Session (closed → active). Used to reuse a previous session without creating a new one. `lastActiveAt` is refreshed as part of the reopen.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |

**Output**: Updated Session JSON (status=active, lastActiveAt refreshed)

### chorus_session_checkin_task

**Description**: Check in a Session to a Task, indicating work has started. Refreshes `lastActiveAt`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |
| taskUuid | string | Yes | Task UUID |

**Output**: Checkin record JSON

### chorus_session_checkout_task

**Description**: Check out a Session from a Task, indicating work has ended. Refreshes `lastActiveAt`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |
| taskUuid | string | Yes | Task UUID |

**Output**: Updated checkin record JSON

### chorus_session_heartbeat

**Description**: Explicit Session heartbeat — refreshes `lastActiveAt`. Most callers don't need this since every other session tool also refreshes; it exists for idle sub-agents that want to stay visible in the Settings UI without otherwise touching the session.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| sessionUuid | string | Yes | Session UUID |

**Output**: Confirmation message (includes updated lastActiveAt)

---

## PM Agent Tools

Available to PM Agent and Admin Agent. Not available to Developer Agent.

### chorus_claim_idea

**Description**: Claim an Idea (open → elaborating). Claiming automatically transitions the Idea to 'elaborating' status. After claiming, start elaboration with chorus_pm_start_elaboration or skip with chorus_pm_skip_elaboration.

**Required Permission**: `idea:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**: Updated Idea JSON

### chorus_release_idea

**Description**: Release a claimed Idea (elaborating → open)

**Required Permission**: `idea:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**: Updated Idea JSON

### chorus_pm_assign_idea

**Description**: Assign an Idea to an agent (must hold `idea:write`) or a user, on a human's behalf. Unlike `chorus_claim_idea` — which is a **self-claim** by the calling agent — this assigns the Idea to another actor. Silently takes over any existing assignee; an `open` Idea moves to `elaborating`, any other status is preserved. Agent assignments automatically use the caller owner's project-fixed cwd target when configured (overriding `instanceUuid`); otherwise `instanceUuid` can pin a specific **AgentInstance**. A new logical agent assignee emits the existing `idea_claimed` wake, while assigning the same owning agent again may update its pin/cwd but is wake-deduplicated. Assigning to a user sets the assignee and delivers an assignment notification with **no** daemon wake.

**Required Permission**: `idea:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |
| assigneeType | enum | Yes | Assignee type: `agent` or `user` |
| assigneeUuid | string | Yes | Target Agent UUID or User UUID (per `assigneeType`) |
| instanceUuid | string | No | AgentInstance UUID to pin an **agent** assignment to (the durable `(agent, host, cwd)` identity from the presence/daemon tools). A configured project-fixed cwd target takes precedence and supplies the effective instance automatically; otherwise this value is used. Rejected if supplied with `assigneeType = "user"`. |

**Validation rules**:
- Idea must exist in the caller's company
- `assigneeType = "agent"`: the target Agent must exist, belong to the same company, and hold the effective `idea:write` permission (preset or custom)
- `assigneeType = "user"`: the target User must exist and belong to the same company; `instanceUuid` must not be supplied
- When no project-fixed target overrides it, `instanceUuid` must reference an AgentInstance in the same company, otherwise the call is rejected ("Agent instance not found")

**Contrast with `chorus_claim_idea`**: `chorus_claim_idea` (gated `idea:write`) is how an agent claims an Idea **for itself** (open → elaborating). `chorus_pm_assign_idea` (gated `idea:admin`) is the MCP surface over the human "assign idea" action — it assigns to **any** eligible agent or user and emits the actor-bearing `assigned` Activity only when responsibility changes to a new logical assignee.

**Output**:
```json
{
  "uuid": "Idea UUID",
  "status": "elaborating",
  "assignee": { "type": "agent_instance", "uuid": "..." },
  "wakeRequested": true,
  "target": {
    "instanceUuid": "...",
    "resolvedCwdSource": "project_fixed",
    "resolvedCwdHost": "host.example",
    "resolvedRuntimeCwd": "/work/project"
  }
}
```

`wakeRequested` is `false` when an assignment updates the pin/cwd of the same
logical agent without emitting a duplicate `assigned` Activity.

### chorus_pm_create_proposal

**Description**: Create a proposal container (can include document drafts and task drafts)

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| title | string | Yes | Proposal title |
| description | string | No | Proposal description |
| inputType | enum | Yes | Input source type: idea, document |
| inputUuids | string[] | Yes | List of input UUIDs |
| documentDrafts | array | No | List of document drafts |
| taskDrafts | array | No | List of task drafts |
| references | array | No | Reference artifacts to attach to the new proposal inline: `[{ type, url, title, notes? }]`. Fail-soft per item — a bad ref is skipped and reported in `referenceErrors`, not created. |

**Theme guard**: When `inputType = "idea"`, the request is rejected if **any** input idea has `isContainer = true` (single or mixed input set), and no proposal row is written. Themes are grouping nodes, not deliverables — derive a child idea (`chorus_pm_create_idea` with `parentUuid`) and create the proposal on the child. Enforced at the service layer (`createProposal`), the single choke point for all creation paths.

**Output**: Created Proposal JSON

### chorus_pm_validate_proposal

**Description**: Validate a Proposal's completeness before submission. Returns errors (block submission), warnings (advisory), and info (hints). Call this before `chorus_pm_submit_proposal` to preview validation issues.

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID to validate |

**Output**:
```json
{
  "valid": true,
  "issues": [
    {
      "id": "E1",
      "level": "error",
      "message": "Proposal must contain at least one PRD document draft",
      "field": null
    },
    {
      "id": "W2",
      "level": "warning",
      "message": "Task draft \"Implement API\" is missing a description",
      "field": "Implement API"
    }
  ]
}
```

**Validation checks**:
| ID | Level | Check |
|----|-------|-------|
| E1 | error | At least one PRD document draft required |
| E2 | error | Every document draft must have content >= 100 characters |
| E3 | error | At least one task draft required |
| E4 | error | inputUuids must be non-empty |
| E5 | error | All input Ideas must have elaborationStatus = 'resolved' |
| E-DEP-UNKNOWN | error | Every dependency UUID must reference a task draft in this proposal |
| E-DEP-SELF | error | A task draft must not depend on itself |
| E-DEP-CYCLE | error | Task draft dependencies must be acyclic; reports the cycle path |
| W1 | warning | At least one tech_design document draft recommended |
| W2 | warning | Every task draft should have a description |
| W3 | warning | Every task draft should have acceptance criteria |
| W4 | warning | When >= 2 tasks, at least one should declare dependencies |
| W5 | warning | Proposal description should be non-empty |
| W-IMPL | warning | Some drafts declare a kind, but none is `implementation` |
| I1 | info | Every task draft should have priority set |
| I2 | info | Every task draft should have storyPoints set |
| I-KIND | info | No task draft declares a kind, so implementation coverage cannot be checked |

**Usage**: Call before `chorus_pm_submit_proposal` to preview issues. Errors will block submission; warnings and info are advisory. `submitProposal` also runs this validation internally and rejects if errors are found.

### chorus_pm_submit_proposal

**Description**: Submit a Proposal for approval (draft → pending). Runs `chorus_pm_validate_proposal` internally and rejects with a formatted error if any error-level issues are found. Call `chorus_pm_validate_proposal` first to preview issues before submitting.

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |

**Output**: Updated Proposal JSON (status changes to pending)

### chorus_pm_create_document

**Description**: Create a document (PRD, technical design, ADR, etc.)

**Required Permission**: `document:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| type | enum | Yes | Document type: prd, tech_design, adr, spec, guide, report |
| title | string | Yes | Document title |
| content | string | No | Document content (Markdown) |
| proposalUuid | string | No | Associated Proposal UUID |

**Output**: Created Document JSON

### chorus_pm_update_document

**Description**: Update document content (increments version number)

**Required Permission**: `document:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| documentUuid | string | Yes | Document UUID |
| title | string | No | New title |
| content | string | No | New content (Markdown) |

**Output**: Updated Document JSON

### chorus_add_reference

**Description**: Attach a first-class reference artifact (external evidence — a web link + optional notes) to an idea, proposal, or task. Notes are stored verbatim; the URL is never fetched or snapshotted.

**Required Permission**: `document:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | enum | Yes | Target type: `idea`, `proposal`, or `task` |
| targetUuid | string (UUID) | Yes | UUID of the idea, proposal, or task to attach to |
| type | enum | Yes | Reference type: `docs` (official documentation), `repo` (reference implementation), `issue_pr` (issue/PR thread), `paper_blog` (paper/blog post) |
| url | string | Yes | Web URL — must start with `http://` or `https://` (no local files) |
| title | string | Yes | Reference title |
| notes | string | No | Optional one-line summary of why this reference is relevant — keep it to a single concise sentence (~200 chars, ≤2 lines); the UI clamps the display to 2 lines. Stored verbatim; no fetch. |

**Output**: Created ReferenceArtifact JSON (`{ uuid, targetType, targetUuid, type, url, title, notes, createdBy, createdAt, updatedAt }`)

> **No standalone read tool.** References are read back inline — the `chorus_get_idea`, `chorus_get_proposal`, and `chorus_get_task` responses each carry a `references: [...]` array. Humans read them through the idea/proposal/task detail views. There is deliberately no `chorus_get_references` tool.

> **Inline at creation.** References can also be attached when the host entity is created, via the optional `references[]` param on `chorus_pm_create_idea`, `chorus_pm_create_proposal`, and `chorus_create_tasks` (per-task). This removes the create-then-add round-trip; `chorus_add_reference` remains for post-hoc attach (including task drafts, whose real Task rows only exist after proposal approval). Inline attach is fail-soft: a bad reference is skipped and reported in a `referenceErrors` field without failing the entity creation.

### chorus_update_reference

**Description**: Update a reference artifact. Provide the reference `uuid` plus any of `type`/`url`/`title`/`notes` to change; omitted fields are left unchanged. `type` and `url` are re-validated when present.

**Required Permission**: `document:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| uuid | string (UUID) | Yes | Reference artifact UUID |
| type | enum | No | New reference type: `docs`, `repo`, `issue_pr`, `paper_blog` |
| url | string | No | New web URL (`http://` or `https://`) |
| title | string | No | New title |
| notes | string \| null | No | New notes — one concise sentence (~200 chars, ≤2 lines; the UI clamps the display to 2 lines). `null` clears; omit to leave unchanged. |

**Output**: Updated ReferenceArtifact JSON

### chorus_remove_reference

**Description**: Remove (detach and delete) a reference artifact by its UUID.

**Required Permission**: `document:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| uuid | string (UUID) | Yes | Reference artifact UUID |

**Output**: `{ "uuid": "...", "action": "reference_removed" }`

### chorus_pm_add_document_draft

**Description**: Add a document draft to a pending Proposal container

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| type | enum | Yes | Document type: `prd` \| `tech_design` \| `adr` \| `spec` \| `guide` \| `report` |
| title | string | Yes | Document title |
| content | string | Yes | Document content (Markdown) |

**Output**: Updated Proposal JSON

### chorus_pm_add_task_draft

**Description**: Add a task draft to a pending Proposal container

**Required Permission**: `proposal:write`

> **Acceptance criteria are required.** `acceptanceCriteriaItems` must contain at least one item with a non-blank `description`, or the call is rejected and no draft is added.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| title | string | Yes | Task title |
| kind | enum | No | Task purpose: `implementation`, `verification`, `docs`, or `other`. Omit for legacy drafts with unknown purpose. |
| description | string | No | Task description |
| storyPoints | number | No | Effort estimate (Agent hours) |
| priority | enum | No | Priority: low, medium, high |
| acceptanceCriteriaItems | array | **Yes** | Structured acceptance criteria: `[{ description: string, required?: boolean }]`. At least one item with a non-blank `description` is required (materialized on approval). |
| dependsOnDraftUuids | string[] | No | List of dependent taskDraft UUIDs (automatically converted to real dependencies upon approval) |

**Output**: Updated Proposal JSON

### chorus_pm_update_document_draft

**Description**: Update a document draft in a Proposal

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| draftUuid | string | Yes | Document draft UUID |
| type | enum | No | Document type: `prd` \| `tech_design` \| `adr` \| `spec` \| `guide` \| `report` |
| title | string | No | Document title |
| content | string | No | Document content |

**Output**: Updated Proposal JSON

### chorus_pm_update_task_draft

**Description**: Update a task draft in a Proposal

**Required Permission**: `proposal:write`

> **Partial-update semantics for acceptance criteria.** Omit `acceptanceCriteriaItems` to leave the draft's existing criteria unchanged. If you provide it, it **replaces** the existing criteria and must contain at least one item with a non-blank `description` — an empty or all-blank array is rejected (the field cannot be used to clear acceptance criteria).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| draftUuid | string | Yes | Task draft UUID |
| title | string | No | Task title |
| kind | enum | No | Task purpose: `implementation`, `verification`, `docs`, or `other`. Omit to preserve the existing value. |
| description | string | No | Task description |
| storyPoints | number | No | Effort estimate |
| priority | enum | No | Priority |
| acceptanceCriteriaItems | array | No | Structured acceptance criteria: `[{ description: string, required?: boolean }]`. If provided, replaces existing items and must be non-empty; if omitted, existing criteria are preserved. |
| dependsOnDraftUuids | string[] | No | List of dependent taskDraft UUIDs |

**Output**: Updated Proposal JSON

### chorus_pm_remove_document_draft

**Description**: Remove a document draft from a Proposal

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| draftUuid | string | Yes | Document draft UUID |

**Output**: Updated Proposal JSON

### chorus_pm_remove_task_draft

**Description**: Remove a task draft from a Proposal

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| draftUuid | string | Yes | Task draft UUID |

**Output**: Updated Proposal JSON

### chorus_pm_assign_task

**Description**: Assign a task to an agent that has `task:write` permission (task must be in open or assigned status). Optionally pin the task to a specific **AgentInstance** by passing its `instanceUuid` — the durable `(agent, host, cwd)` identity surfaced by the presence/daemon tools.

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| agentUuid | string | Yes | Target Agent UUID (must have `task:write` permission) |
| instanceUuid | string | No | AgentInstance UUID to pin the task to. **Present** → the task is assigned as `agent_instance` (the autonomous wake targets that instance). **Omitted** → a plain `agent` assignment whose wake-time instance is inherited from the root idea (backward-compatible). The instance must belong to the target agent's company. |

**Output**: Updated Task JSON

**Validation rules**:
- Task must be in open or assigned status
- Target Agent must exist, belong to the same company, and hold the effective `task:write` permission (preset or custom)
- When `instanceUuid` is supplied, it must reference an AgentInstance in the same company, otherwise the call is rejected ("Agent instance not found")

### chorus_pm_start_elaboration

**Description**: Generate an elaboration round for an Idea — the single entry point for the first round, follow-up rounds, and rounds appended after resolution. Creates structured questions for the Idea creator/stakeholder to answer, clarifying requirements before proposal creation. Callable when the Idea is `elaborating` (normal/follow-up round) **and** when it is `elaborated`/`resolved`: in the resolved case it creates an **appended round** (`isAppended: true`) that keeps the Idea `elaborated` and `elaborationStatus = resolved`, so it never blocks an in-flight Proposal. The round cap is 10. Recommended for every Idea. Structured elaboration improves Proposal quality and reduces rejection cycles.

**Required Permission**: `idea:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |
| depth | enum | Yes | Elaboration depth: minimal, standard, comprehensive |
| questions | array | Yes | Questions to ask (1-15 per round) |

**questions array item fields**:
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| id | string | Yes | Unique question identifier |
| text | string | Yes | Question text |
| category | enum | Yes | Category: functional, non_functional, business_context, technical_context, user_scenario, scope |
| options | array | Yes | Answer options (2-5 required) |
| required | boolean | No | Whether the question is required (default: true) |

**options array item fields**:
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| id | string | Yes | Option identifier |
| label | string | Yes | Option label |
| description | string | No | Option description |

**Output**: Created Elaboration Round JSON

### chorus_pm_validate_elaboration

**Description**: Mark an Idea's whole elaboration complete. Moves the Idea to `elaborated` and sets `elaborationStatus = resolved` (the gating signal that lets a downstream Proposal be submitted). Operates on the whole Idea — it does not target a single round. Requires every elaboration round to be answered. **Requires human confirmation before calling (except in YOLO mode).** To open a follow-up round instead, call `chorus_pm_start_elaboration` again.

**Required Permission**: `idea:admin`

> **Permission handoff:** the `pm_agent` preset grants only `idea:write`, so a PM-preset agent cannot resolve — resolving requires an `admin_agent`-preset agent (or an admin-preset key). **Assignee OR idea:admin gateway:** the caller may be the Idea's assignee (logs `elaboration_resolved`, no wake) OR a non-assignee holding `idea:admin` acting as a gateway. A gateway resolve logs `elaboration_verified`, which wakes the Idea's **assignee** agent to write the proposal — the MCP parity of the human UI "Verify-Elaborate" handoff. A separate human/admin no longer needs to claim the Idea first. Resolution always succeeds even if the assignee is offline (the wake is queued).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**: Resolution result JSON (full elaboration state). The Idea status becomes `elaborated` and `elaborationStatus` becomes `resolved`. Fails if the Idea has no rounds, or if any round still has unanswered questions.

### chorus_pm_skip_elaboration

**Description**: Skip elaboration for an Idea (marks as resolved with minimal depth). Use only for trivially clear Ideas (e.g., bug fixes with clear reproduction steps). A reason is required and logged in the activity stream. Prefer chorus_pm_start_elaboration for most Ideas.

**Required Permission**: `idea:write`

> **Assignee OR idea:admin gateway:** the caller may be the Idea's assignee (logs `elaboration_skipped`, no wake) OR a non-assignee holding `idea:admin` acting as a gateway. A gateway skip logs an `elaboration_verified` activity carrying the skip reason, which wakes the Idea's **assignee** agent to write the proposal (parity with the gateway resolve path). The tool stays `idea:write`-gated so an assignee skips its own Idea with write; a non-assignee is rejected unless it holds `idea:admin`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |
| reason | string | Yes | Reason for skipping elaboration |

**Output**:
```json
{
  "ideaUuid": "...",
  "action": "elaboration_skipped",
  "reason": "Bug fix with clear reproduction steps"
}
```

### chorus_move_idea

**Description**: Move an Idea to a different Project within the same company. Cascade-migrates the Idea itself **and its full lineage subtree** (all descendant Ideas; the moved root is detached from any parent left behind so no cross-project lineage edge remains), all linked Proposals in the source project (any status; a proposal in another project that cites a moved Idea stays in its own project), their materialized Documents and Tasks, and all related Activities atomically. Comments, TaskDependency, AcceptanceCriterion, AgentSession, SessionTaskCheckin, Notification history, and Task assignees are NOT modified. Requires `idea:write` plus Editor access on both the source and the target project (a hidden project reads as not found).

**Required Permission**: `idea:write` only — no `project:*` bit. On top of the permission gate, the caller MUST be Editor or higher on the Idea's current project and on the target project (for an agent, its owner's effective level), the same rule as the REST route and the UI.

**Errors** (returned as `isError: true` text; nothing is migrated):
- `Target project not found` — the target is missing **or** hidden from the caller (indistinguishable by design).
- `Idea not found` — the Idea is missing or hidden from the caller.
- `Insufficient project access` — the caller can see the Idea's project or the target but is below Editor there.
- `Failed to move Idea: Assignee does not have access to this project: <name> (<n> ideas + <m> tasks), ...` — one or more live assignees in the moved set (root + descendant Ideas, cascaded Tasks) lack Editor on the target. Every blocked assignee is named (uuid when the name is unknown) with the count of moved items it holds. Dangling assignees (deleted user/agent) are skipped, not blocking. Reassign or release those items, or grant the assignees access to the target, then retry.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |
| targetProjectUuid | string | Yes | Target Project UUID |

**Output**: Updated Idea JSON with cascade counts (`{ uuid, project: { uuid, name }, moved: { ideas, proposals, documents, tasks, activities } }`)

### chorus_pm_create_idea

**Description**: Create an Idea in a project (submit requirements on behalf of humans or from discovered requirements). Optionally derive from an existing same-project Idea via `parentUuid` (single-parent lineage).

**Required Permission**: `idea:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| title | string | Yes | Idea title |
| content | string | No | Idea detailed description |
| parentUuid | string | No | Parent Idea UUID to derive from (must be in the same project). Establishes single-parent lineage. |
| isContainer | boolean | No | Create the Idea as a **theme** (default `false`). A theme groups derived children and may elaborate, but MUST NOT create a proposal (see `chorus_pm_create_proposal`). Orthogonal to `parentUuid` and freely reversible. |
| references | array | No | Reference artifacts to attach to the new idea inline: `[{ type, url, title, notes? }]`. Fail-soft per item — a bad ref is skipped and reported in `referenceErrors`, not created. |

**Output**: Created Idea JSON (`{ uuid, title, parentUuid }`; adds `referenceErrors` when an inline reference fails)

**Derive-vs-Task heuristic**: derive a **child Idea** (set `parentUuid`) when the new direction needs its own elaboration/proposal lifecycle (it is an independent AI-DLC pass). When the new work is just *how to implement the current idea*, add a **Task** to the current idea's proposal instead. When there is no lineage to the current idea, create a plain top-level Idea (no `parentUuid`). The relation is weak — it never blocks either idea's flow.

### chorus_edit_idea

**Description**: Edit an existing Idea's `title`, `content` (description), and/or lineage `parentUuid`. Provide at least one field. Title/content edits record an `edited` activity attributed to the caller and signal presence on the idea. `parentUuid` reparents under another same-project Idea (routed through the cycle-checked set-parent path) — pass `null` to detach to top-level, or omit to leave the parent unchanged. Does NOT change status (status is a side-effect of claim/elaborate).

**Required Permission**: `idea:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID to edit |
| title | string | No | New title (omit to leave unchanged) |
| content | string | No | New description / content (omit to leave unchanged) |
| parentUuid | string \| null | No | Reparent under this same-project Idea (cycle-checked); `null` detaches to top-level; omit to leave the parent unchanged |
| isContainer | boolean | No | Set/clear the **theme** flag (omit to leave unchanged). Counts toward the "at least one field" precondition, so `{ ideaUuid, isContainer }` is a valid edit. Freely reversible — clearing it re-enables proposal creation; setting it never cascades to existing proposals/tasks. |

**Output**: Updated Idea JSON (`{ uuid, title, parentUuid }`)

### chorus_pm_reject_proposal

**Description**: Reject a Proposal (pending -> draft). PM agents can only reject their own proposals; admin agents can reject any proposal. The reviewNote is preserved as reference.

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| reviewNote | string | Yes | Rejection reason (serves as revision reference) |

**Guards**: Proposal must exist, status must be `pending`. PM: `createdByUuid` must match. Admin: no ownership restriction.

**Output**: Updated Proposal JSON (`{ uuid, status }`)

### chorus_pm_revoke_proposal

**Description**: Revoke an approved Proposal (approved -> draft). PM agents can only revoke their own proposals; admin agents can revoke any proposal. Cascade-closes all materialized Tasks and deletes all materialized Documents.

**Required Permission**: `proposal:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| reviewNote | string | No | Reason for revoking |

**Guards**: Proposal must exist, status must be `approved`. PM: `createdByUuid` must match. Admin: no ownership restriction.

**Output**: JSON with `{ uuid, status: "draft", closedTasks: [...], deletedDocuments: [...] }`

---

## Developer Agent Tools

Tools gated by `task:write`. Available to any agent whose effective permissions include `task:write` — by default this is `developer_agent`, `pm_agent`, and `admin_agent` presets, plus any custom agent with `task:write` added.

> Note: `task:write` grants tool visibility. Handler-level guards still enforce that only the assignee can execute operational transitions (e.g., `chorus_submit_for_verify`, `chorus_report_work`) — a `pm_agent` cannot operate on a task unless they have claimed/been assigned it.

### chorus_claim_task

**Description**: Claim a Task (open → assigned)

**Required Permission**: `task:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Updated Task JSON

### chorus_release_task

**Description**: Release a claimed Task (assigned → open)

**Required Permission**: `task:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Updated Task JSON

### chorus_update_task

**Description**: Update a task — edit fields, manage dependencies, or change status.

> **Public tool** — not permission-gated. Available to every agent. Field edits and dependency edits require no special permission; status transitions are still gated at the handler level to the task's assignee.

Three distinct edit modes can be combined in a single call:

- **Field editing** (any agent): `title`, `description`, `priority`, `storyPoints`, `ideaUuid`, `addDependsOn`, `removeDependsOn`.
- **Acceptance criteria editing** (any agent): `acceptanceCriteriaItems` — **replaces** the task's acceptance criteria with the provided non-empty set. Omit it to leave criteria untouched.
- **Status update** (assignee only): `status` (`in_progress` requires all dependencies resolved; `to_verify` submits for human verification).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| title | string | No | New task title |
| description | string | No | New task description (supports @mentions) |
| priority | enum | No | New priority: low, medium, high |
| storyPoints | number | No | New effort estimate (agent hours) |
| ideaUuid | string \| null | No | Quick Tasks only: link the task to an Idea (same project, not a theme), change the link, or pass `null` to clear it. Omit to leave unchanged. Rejected on proposal tasks. |
| acceptanceCriteriaItems | array | No | Replace the task's acceptance criteria with this non-empty set: `[{ description: string, required?: boolean }]`. Omit to leave AC unchanged; an empty or all-blank array is rejected (cannot clear AC). |
| addDependsOn | string[] | No | Task UUIDs to add as dependencies (incremental) |
| removeDependsOn | string[] | No | Task UUIDs to remove from dependencies (incremental) |
| status | enum | No | New status: in_progress, to_verify (assignee only) |
| sessionUuid | string | No | Associated Session UUID (attributes which worker performed the action) |

**Behavior**:
- When `acceptanceCriteriaItems` is provided, the task's existing acceptance criteria are deleted and recreated from the new set. This discards any prior dev/admin verification marks on those criteria (changing the definition of done invalidates prior checks). Omitting the field leaves criteria untouched, so status transitions and dependency edits never require resending acceptance criteria.
- When `sessionUuid` is provided, the Activity record includes session attribution, and a session heartbeat is automatically sent.
- `addDependsOn` / `removeDependsOn` accept arrays — multiple dependency edits are applied in a single call. Each entry is validated independently (same-project check, self-dependency check, DFS cycle detection); per-entry failures surface in the `warnings` array of the response without rolling back successful edits.
- **Dependency enforcement**: When transitioning to `in_progress`, the system checks that all `dependsOn` tasks are resolved (`done` or `closed`). If any dependency is unresolved, the request is rejected with a detailed error listing each blocker's title, status, assignee, and active session info. Use `chorus_get_unblocked_tasks` to find tasks that are ready to start.

**Add a dependency**:
```json
{
  "taskUuid": "downstream-task-uuid",
  "addDependsOn": ["upstream-task-uuid"]
}
```

**Remove a dependency**:
```json
{
  "taskUuid": "downstream-task-uuid",
  "removeDependsOn": ["upstream-task-uuid"]
}
```

**Swap dependencies in one call (replace upstream A with upstream B)**:
```json
{
  "taskUuid": "downstream-task-uuid",
  "addDependsOn": ["upstream-b-uuid"],
  "removeDependsOn": ["upstream-a-uuid"]
}
```

**Combine field edit, dependency edit, and status transition**:
```json
{
  "taskUuid": "...",
  "title": "Refined task title",
  "priority": "high",
  "addDependsOn": ["new-dep-uuid"],
  "status": "in_progress",
  "sessionUuid": "..."
}
```

**Output**: Updated Task JSON. If dependency edits produced any per-entry failures, a `warnings: string[]` field is included. On a rejected `in_progress` transition, returns an error with blocker details instead.

### chorus_submit_for_verify

**Description**: Submit a task for human verification (in_progress → to_verify)

**Required Permission**: `task:write` (handler also checks caller is the assignee)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| summary | string | No | Work summary |

**Output**: Updated Task JSON

### chorus_report_work

**Description**: Report work progress or completion

**Required Permission**: `task:write` (handler also checks caller is the assignee)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| report | string | Yes | Work report content |
| status | enum | No | Optionally update status simultaneously: in_progress, to_verify |
| sessionUuid | string | No | Associated Session UUID (used to attribute which worker performed the action) |

**Behavior**: When `sessionUuid` is provided, the Activity record includes session attribution, and a session heartbeat is automatically sent.

**Output**: Confirmation message

---

## Admin Agent Tools

Tools gated by one of the `*:admin` permissions or `project:write`. Available to any agent whose effective permissions cover the required permission listed under each tool. The `admin_agent` preset carries all `*:admin` permissions, but individual admin tools can be granted to other agents via custom permissions.

### chorus_admin_create_project

**Description**: Create a new project

**Required Permission**: `project:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| name | string | Yes | Project name |
| description | string | No | Project description |
| groupUuid | string | No | Project group to assign the project to |
| visibility | `"public"` \| `"private"` | No | Project visibility (default `"public"`). Private projects are visible only to members |

The agent's **owner** is recorded as the project creator and becomes its `admin` member (for public and private projects). An agent without an owner cannot create a private project (returns an error).

**Output**: `{ uuid, name, groupUuid }`

### chorus_admin_approve_proposal

**Description**: Approve a Proposal

**Required Permission**: `proposal:admin`

**Important behavior**: Upon approval, the system automatically materializes all drafts in the Proposal into actual resources:
- `documentDrafts` → Automatically creates corresponding Documents (linked to this Proposal)
- `taskDrafts` → Automatically creates corresponding Tasks (linked to this Proposal)

Therefore, after approval there is **no need** to manually call `chorus_create_tasks` or `chorus_pm_create_document` to create these resources, as doing so would produce duplicate data. `chorus_create_tasks` and `chorus_pm_create_document` are only for creating resources directly without going through the Proposal flow.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| reviewNote | string | No | Review note |

**Output**: Updated Proposal JSON

### chorus_admin_close_proposal

**Description**: Close a Proposal (pending → closed). Permanently closes the proposal; cannot be edited after.

**Required Permission**: `proposal:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| proposalUuid | string | Yes | Proposal UUID |
| reviewNote | string | Yes | Reason for closing |

**Output**: Updated Proposal JSON (`{ uuid, status: "closed" }`)

### chorus_report_criteria_self_check

**Description**: Report self-check results on acceptance criteria for a task (Developer tool)

**Required Permission**: `task:write` (handler also checks caller is the assignee)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| criteria | array | Yes | Array of `{ uuid: string, devStatus: "passed"\|"failed", devEvidence?: string }` |

**Output**: Updated acceptance status `{ items, status, summary }`

### chorus_mark_acceptance_criteria

**Description**: Mark acceptance criteria as passed or failed during admin verification (batch)

**Required Permission**: `task:admin` (kept out of `task:write` so developer preset cannot self-approve — see `permission-map.ts`)

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| criteria | array | Yes | Array of `{ uuid: string, status: "passed"\|"failed", evidence?: string }` |

**Output**: Updated acceptance status `{ items, status, summary }`

### chorus_admin_verify_task

**Description**: Verify a Task (to_verify → done). **Acceptance criteria gate**: If the task has structured acceptance criteria, all required criteria must have `status: "passed"` before verification is allowed. Tasks without structured criteria are not gated (backward compatible).

**Required Permission**: `task:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Updated Task JSON (or error if acceptance criteria gate blocks verification)

### chorus_admin_reopen_task

**Description**: Reopen a Task (to_verify → in_progress, used when verification fails). If the task has unresolved dependencies, use `force=true` to bypass the dependency check.

**Required Permission**: `task:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |
| force | boolean | No | Force status change, bypassing dependency check. When used, a `force_status_change` activity is logged. |

**Output**: Updated Task JSON

### chorus_admin_close_task

**Description**: Close a Task (any status → closed)

**Required Permission**: `task:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Updated Task JSON

### chorus_admin_delete_idea

**Description**: Delete an Idea

**Required Permission**: `idea:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| ideaUuid | string | Yes | Idea UUID |

**Output**: Confirmation message

### chorus_admin_delete_task

**Description**: Delete a Task

**Required Permission**: `task:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| taskUuid | string | Yes | Task UUID |

**Output**: Confirmation message

### chorus_admin_delete_document

**Description**: Delete a Document

**Required Permission**: `document:admin`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| documentUuid | string | Yes | Document UUID |

**Output**: Confirmation message

### chorus_admin_create_project_group

**Description**: Create a new project group

**Required Permission**: `project:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| name | string | Yes | Project group name |
| description | string | No | Project group description |

**Output**: Created Project Group JSON (includes uuid, name, description, projectCount, createdAt, updatedAt)

### chorus_admin_update_project_group

**Description**: Update a project group

**Required Permission**: `project:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| groupUuid | string | Yes | Project Group UUID |
| name | string | No | New group name |
| description | string | No | New group description |

**Output**: Updated Project Group JSON

### chorus_admin_delete_project_group

**Description**: Delete a project group. Projects in the group become ungrouped.

**Required Permission**: `project:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| groupUuid | string | Yes | Project Group UUID |

**Output**: Confirmation message

### chorus_admin_move_project_to_group

**Description**: Move a project to a different group or ungroup it. Set groupUuid to null to ungroup.

**Required Permission**: `project:write`

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| projectUuid | string | Yes | Project UUID |
| groupUuid | string\|null | Yes | Target Project Group UUID (null to ungroup) |

**Output**:
```json
{
  "uuid": "Project UUID",
  "name": "Project name",
  "groupUuid": "Group UUID or null"
}
```

---

## Swarm Tools

Source: `src/mcp/tools/swarm.ts`. A swarm run fans one Task, Idea or Proposal out to at most 8 parallel swarm workers. The target's **main agent** plans, launches, aggregates and finalizes the run and receives the completion wake. Each worker runs on the Chorus CLI daemon of its **executor**, on a connection that advertises the `swarmWorker` capability: the main agent by default, or another agent with the same owner (`Agent.ownerUuid`) that the plan delegates it to (add-swarm-cross-agent-delegation). Workers are executions, not assignees; the Task assignee does not change.

| Term | Meaning |
|------|---------|
| **Main agent** | The target's assignee agent. It plans, launches, aggregates and finalizes, and receives the completion wake. |
| **Executor** | The agent whose daemon runs one worker. Defaults to the main agent. |
| **Candidate pool** | `candidateAgentUuids`: the agents a run's workers may be assigned to. Always the main agent plus the agents selected in the request form or plan card. |
| **Chorus Team** | The owner's per-project role configuration (product / development / review / lead / worker). |
| **sub-agent** | An in-host child agent (Claude Code Agent Teams, Codex subagents). Not a Chorus concept. |
| **swarm worker** | One daemon-executed shard of a SwarmRun. |

Same owner is the authorisation: there is no grant table and no opt-in switch.

There are two tool groups:

- **Main-agent tools** are permission-gated (rows in the matrix above). The service also authorises each call: `propose_plan`, `update_plan`, `launch`, `cancel` and `finalize` require the caller to be the run's main agent (`not_main_agent` otherwise) with editor access to the project; `get_run`, `list_events` and `get_deliveries` require read access to the run's target.
- **Worker tools** are registered only for a request authenticated with a swarm worker token (`chw_`). They carry no permission bit; they are authorised by the token's attempt binding. A worker context gets **only** these four tools plus the read tools `chorus_get_idea`, `chorus_get_proposal`, `chorus_get_task` and `chorus_get_document` (`src/lib/swarm-worker-guard.ts`). Each read goes through the normal project-access check with the **executor's** identity and its five `:read` bits, so a worker reads anything its executor can read in any project the executor's owner can access. The phase-1 limit to the run's root-Idea subtree is lifted for every run (add-swarm-cross-agent-delegation §6; `assertInSwarmScope` remains as a no-op hook). Every write, approve, verify, comment, elaboration, claim and spawn tool stays forbidden. Every other tool and every REST route outside `/api/swarm-worker/*` returns 403 `swarm_worker_forbidden`.

There is deliberately **no agent-side start or confirm** tool. An agent-proposed run waits in `pending_confirmation` until a human confirms it in the web UI (`POST /api/swarm-runs/[uuid]/confirm`); a human can also start a run directly (`POST /api/swarm-runs` with a `plan`). When every worker is terminal the run moves to `aggregating` and the main agent receives exactly one `swarm_run_completed` notification wake in the run's anchor session (`task:<taskUuid>` for a Task target, the Idea session for an Idea or Proposal target).

**Goal requests** (simplify-swarm-goal-entry). A human may instead submit only a goal and a budget tier (`POST /api/swarm-runs` with `{ targetType, targetUuid, request: { goal, budgetTier }, idempotencyKey }`; users only, idempotent on the key). That creates a run in `requested` with no workers and wakes the main agent once with a `swarm_requested` notification in the same anchor session; the message carries the run UUID, the tier and the goal. The request is the authorisation: the main agent plans the shards, chooses the mode and starts the run with `chorus_swarm_launch` (no human confirmation), or declines it with `chorus_swarm_cancel` and a reason (default `declined_by_agent`; the requester is notified). A request not launched within 24 hours is cancelled by the sweeper with `request_expired`. A `requested` run is not a pending human action. An agent-proposed plan not confirmed within 7 days is cancelled `plan_expired`. A `received` attempt never times out because of its queue position while its connection is reachable; only when nothing on that connection has acked, heartbeated or exited for longer than its longest active `workerTimeoutSec` plus 5 minutes (a wedged daemon queue) is it lost `queue_stalled` and retried. Run budgets (`budgetTokens`, the budget bar) count input + output + cache-creation tokens, like the daemon's per-worker probe; cache reads are reported in the known total but never count against a budget.

| Tier | Run USD | Run tokens |
|------|---------|------------|
| `small` | 1 | 200 000 |
| `medium` (default) | 5 | 1 000 000 |
| `large` | 20 | 4 000 000 |
| `unlimited` | — | — |

At launch, with `n` workers and `a` = the plan's `maxAttemptsPerWorker`: `budgetTokens` = the tier's tokens (the run-level dispatch stop). `workerBudgetTokens` and `workerBudgetUsd` are both per-attempt caps (the daemon's probe counts one attempt), so the tier is split over every attempt that can run: `a` is first clamped to floor(usd / (n × 0.05)) (at least 1), then `workerBudgetTokens` = floor(tokens / (n × a)) and `workerBudgetUsd` = floor(usd × 100 / (n × a)) / 100 (minimum 0.05). So n × a × `workerBudgetTokens` never exceeds the tier's tokens and n × a × `workerBudgetUsd` never exceeds the tier's USD; with at most 8 workers the clamp only applies to Small with 8 workers (attempts ≤ 2). `unlimited` sets the three budgets to null and keeps the plan's attempts. Budget fields in the agent's plan are ignored. A null tier means `medium`.

Errors are returned as an MCP error result whose text is `{ "error": "<code>", "status": <http>, "message": "..." }`. Codes include `invalid_plan`, `invalid_summary`, `invalid_transition`, `not_main_agent`, `no_agent_owner`, `target_not_actionable`, `writable_requires_yolo`, `no_capable_daemon`, `forbidden`, `not_found`, `attempt_not_found`, `credential_revoked`, `revoked_merge_unconfirmed`, `revoked_branch_unverified` and `revoked_merge_unauthorized` (409, see `chorus_swarm_finalize`), and the executor validation codes `executor_not_same_owner` (403), `executor_not_in_pool` (422) and `executor_ineligible` (422) described under **Executors** below.

**Chorus-mode daemons** (`writable_requires_yolo`). A daemon in the default `chorus` permission mode self-reports `swarmReadonlyOnly` next to `swarmWorker`: its workers have no file-edit or shell tools, and it is never escalated for a swarm. It runs readonly attempts only. A writable plan whose only capable online connection is such a daemon is refused up front by `propose_plan`, plan start / confirmation and `launch` with `writable_requires_yolo` (409; nothing is created or dispatched; plan `readonly`, or restart the daemon in `yolo` mode). A writable run is never dispatched to a `swarmReadonlyOnly` connection; if its daemon reconnects in chorus mode mid-run, its undispatched workers fail `writable_requires_yolo`, and a daemon that refuses a writable attempt anyway reports that exit reason, which is not retried. The `swarm_requested` wake message says so when it applies, and `GET /api/swarm-runs/eligibility` reports `writableAvailable: false`.

**Plan card** (the `plan` object of `propose_plan` / `update_plan` / `launch`):

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| goal | string (1-4000) | Yes | Run goal |
| mode | `"readonly"` \| `"writable"` | Yes | Writable workers commit on their own branch in their own git worktree |
| maxWorkers | integer 1-8 | Yes | Concurrent workers; `workers.length` must not exceed it |
| workerTimeoutSec | integer 60-14400 | Yes | Per-attempt time limit, counted from the daemon's ack |
| maxAttemptsPerWorker | integer 1-5 | No | Default 2; a lost or timed-out attempt is retried until this limit |
| dispatchWaitSec | integer 60-86400 | No | Default 1800; how long a worker may wait for a capable daemon before it fails (`no_capable_daemon_timeout`) |
| budgetTokens | integer > 0 | No | Run-level advisory token budget; dispatch stops when known usage exceeds it |
| workerBudgetTokens | integer > 0 | No | Per-attempt token budget of each worker (enforced by the daemon's usage probe; every attempt gets the full figure) |
| workerBudgetUsd | number (0, 10000] | No | Per-worker USD budget (native cap on Claude Code) |
| baseSha | string | Writable only | Base commit, 7-40 lowercase hex |
| candidateAgentUuids | string[] (max 50) | No | The run's candidate pool; the main agent is always added. Omitted on `propose_plan`: the main agent plus the owner's Team `worker` members. Omitted on `launch`: the request's pool |
| workers | array (1-8) | Yes | `{ goal, expectedOutput, input?, writeScope?, executorAgentUuid?, kind? }`; `goal` and `expectedOutput` are 1-4000 chars; `writeScope` (up to 50 globs) is required and non-empty for every writable worker; `executorAgentUuid` names the worker's executor (omitted / null = filled by the recommendation, else the main agent; on `update_plan`, omitted or unchanged keeps the worker's current executor, `null` moves it to the main agent); `kind` is `research` \| `development` \| `review` |

Unknown plan keys (for example a client-supplied `mainAgentUuid`) are stripped; the main agent, wake anchor and every execution place (host / cwd, fixed per worker at first dispatch) are resolved server-side.

**Executors** (add-swarm-cross-agent-delegation). `propose_plan`, `update_plan`, plan start / confirmation and `launch` validate the pool and every worker's executor, in this order, and never substitute another executor:

1. every pool member and every executor shares the main agent's owner, else `executor_not_same_owner` (403);
2. every executor is in the pool, and on `launch` the plan's pool is within the request's pool (a plan may narrow it, never widen it), else `executor_not_in_pool` (422);
3. every delegated executor is eligible (its owner is an active account and it has at least viewer access to the run's project), else `executor_ineligible` (422).

Only the main agent's owner may select a pool beyond the main agent in the web UI (request form, plan card) or confirm a plan that delegates workers (`forbidden` otherwise); the main agent may widen its own pending plan, which then waits for that confirmation. Changing any worker's executor or adding an agent to the pool counts as an escalation: it clears an existing confirmation, as switching to writable or raising a limit or budget does.

At propose / start (including `launch`) the server fills every worker left without an executor from the owner's project Team, using the algorithm of `chorus_swarm_list_executors`, and records `executorSource` (`plan` | `recommended` | `default`) and `recommendReason`. Update and confirm never re-run it, so a later Team change never rewrites a plan. The plan payload (`plan_created` / `plan_updated` events) and the run detail carry `candidateAgentUuids` and, per worker, `executorAgentUuid`, `executorName`, `kind`, `executorSource` and `recommendReason`; the worker DTOs also carry `executionHost`, `executionCwd` and `revokedBranch`, and attempts carry `executorAgentUuid`.

Dispatch resolves each worker's place from its executor's connections. A delegated worker fails at once on its first dispatch: with no capable connection it fails in the same pass with the non-retryable `no_capable_daemon`. A delegated worker in `retrying` waits instead (`waitReason: executor_offline`) for up to 240 s from when it went offline (`offlineSince`), capped by its total `dispatchWaitSec` wait (`dispatchWaitStartedAt`), then fails `no_capable_daemon_timeout` with `{ executorAgentUuid, waitReason, deadline: "grace" | "total" }`. A writable delegate must be on the main agent's host and report the same `gitCommonDir` (realpath of `git rev-parse --git-common-dir`, reported by `cli/daemon.mjs` at connect time); a mismatch, or a side that does not report it, fails the worker with the non-retryable `executor_repo_mismatch`. Workers on the main agent keep the `dispatchWaitSec` wait.

**Wait reasons (harden-swarm-dispatch-resilience).** Every dispatch pass records each undispatched worker's `waitReason` (worker DTO): `queued` (a capable place exists but `maxWorkers` attempts are active — never counts and never times out), `executor_offline`, `main_place_pending` (a writable delegate waits for the main agent's ONLINE connection at the run's place; an offline row's `gitCommonDir` is never compared) and `exit_confirm` (a writable retry waits for the previous writer's exit confirmation). Only those three counting reasons time out; the sweep classifies before it evaluates timeouts. A reason transition writes one `worker_waiting` event `{ workerUuid, executorAgentUuid, attempt, waitReason, seq }`; the run-level `no_capable_daemon` event (now with `executorAgentUuid`) is written only when a main-agent worker waits `executor_offline`. A read-only retry prefers its last place, otherwise moves to the executor's other capable connection (an explicit instance pin always wins) and logs `worker_place_changed { workerUuid, attempt, from, to }`. The run list / summary DTO carries `waitingCounts` (per reason) and `attentionCount` (queued workers never count).

**Candidate pool cap.** At most 50 agents, the main agent included, checked after de-duplication on every path (propose incl. the Team default pool, update, start, confirm, launch, request); an oversized pool is rejected `invalid_plan`, never truncated. Raw `candidateAgentUuids` lists accept up to 200 entries.

**Re-confirmation.** `plan_updated` events carry `executorChanges: [{ workerKey, workerIndex, goal, from, to }]` (`workerKey` = the worker's persisted `planKey`, exposed on the worker DTO), `poolAdded` and `escalationKeys` (`executor_changed | delegate_added | pool_added | mode | limits | budget`). Workers are matched by identity (goal + kind, then position + kind), so a pure reorder is not an escalation.

**Read-only HEAD drift.** A read-only plan may carry `baseSha` (7-40 hex). The daemon reports the runtime cwd's HEAD as `startHead` in a read-only ack; a mismatch with `baseSha` records `readonly_head_mismatch { workerUuid, attempt, executorAgentUuid, expected, actual }`, and without `baseSha` two or more distinct HEADs record `readonly_head_divergence { heads: [{ head, workerUuids }] }`. Warnings only: listed in the completion wake, never failing the worker.

**Executor worktree cleanup.** After a writable run is finalised (by the main agent or automatically) the server sends the one-way control command `swarm_cleanup { entityType: "swarm_run", entityUuid: runUuid }` to the online capable connections, on the worker's host, of every executor that ran a branched worker (the main agent included; executors revoked for the run are excluded). The daemon runs its per-run worktree cleanup (merged, clean, unlocked trees only), never interrupts, and re-reports a removal whose report failed on the next pass. Restart cleanup remains the fallback; older daemons ignore the command. Retries reuse the worker's executor. Each delegated dispatch logs a `swarm_delegation_dispatched` event `{ initiatorAgentUuid, executorAgentUuid, connectionUuid, executionHost, executionCwd }`.

**Credential checks and revocation.** `validateWorkerToken` re-checks every worker request. Besides the phase-1 stale reasons (`revoked`, `expired`, `superseded`, `worker_terminal`, `run_not_running`, `worker_missing`, `agent_ineligible`) it adds two:

- `project_access_lost`: the main agent's owner or the executor's owner no longer has at least viewer access to `run.projectUuid`.
- `executor_revoked`: the attempt was revoked by `revokeForExecutor`.

A stale token gets 401, and the reason is recorded in a metadata-only `delivery_rejected_stale` run event. The four worker tools authenticate through this check, so a worker can no longer read or deliver once access is lost.

Revoking even one API key revokes the agent for runs created at or before the revocation, including runs for which it is the main agent. Worker credentials and dispatch check both agents before cleanup finishes. Project access is checked live. Deleting a project (including through group deletion) queues interrupts for dispatched attempts without confirmed exits; a reconnecting daemon receives them on the original connection until acknowledged or expired. Unmerged worktrees are not deleted.

The triggering transaction persists a revocation record. A separate idempotent transaction processes it after commit, and the sweeper retries on failure. For a requested run the candidate is removed; for a pending plan the assignment stays but must be replaced before confirmation. Revoking the main agent cancels both earlier stages. For each matching live worker, cleanup:

1. fails the worker `executor_revoked` (non-retryable, never reassigned) and ends its live attempt;
2. revokes and scrubs the attempt's credential;
3. conservatively sets `revokedBranch: true` on every writable worker that started (a worktree, an acked attempt / start HEAD, or a delivered commit), even with no delivery: branch and worktree stay `retained` pending verification (the event payload carries `pendingVerification: true`);
4. writes an `executor_revoked` run event with `{ source }`;
5. after commit, interrupts the attempts and delivers the completion wake if that completes the run.

Accepted deliveries are kept, including succeeded writable workers in aggregation: an unmerged branch may still need owner authorisation. If the main agent is revoked, its delegates also stop and the run is auto-finalized.

**Retained revoked branches (merge path).** A `revokedBranch` worker is merged only through three server-enforced steps:

1. **Verify.** Once the writer exited, the executor's daemon reports the branch's final HEAD (`POST /api/daemon/swarm-workers/<workerUuid>/retained-head` with `{ headSha, descendsFromBase, hasCommits }`, executor key only). It does this after a late exit report and on every worktree cleanup pass. That writes a `revoked_branch_head` event. A HEAD that is not a full SHA descending from the run's base writes `revoked_branch_unverified` instead. The branch's verifiable SHA is the newest reported HEAD, else the newest daemon-verified delivery of the worker. Until one exists, the branch is retained pending verification. An executor whose key no longer authenticates cannot report, so its branch stays retained.
2. **Authorise.** The main agent's human owner, who must also be a project editor, chooses **Allow merge** in the run's UI (`POST /api/swarm-runs/<runUuid>/revoked-merge { workerUuid, sha? }`). This writes a `revoked_merge_authorized` event (actor = the owner, `payload.sha` = the verifiable SHA) and posts a comment on the target naming that SHA. It merges nothing. `GET` on the same route returns `{ canConfirm, confirmedWorkerUuids, branches: [{ workerUuid, verifiedSha, source, hasCommits, authorized }] }`. `canConfirm` uses the POST's own owner + editor predicate. A newer HEAD report voids an earlier authorisation.
3. **Finalize.** The main agent merges exactly that SHA, then finalizes with `confirmRevokedMerge: true` and `merged: [{ workerUuid, sha }]`. These checks run inside the run lock, and every failure is a 409 that leaves the branch retained:
   - no flag fails `revoked_merge_unconfirmed`;
   - no verifiable SHA, or no commits, fails `revoked_branch_unverified`;
   - no authorisation from the main agent's current owner for that SHA, or a merged `sha` that differs from it, fails `revoked_merge_unauthorized`.
| `source` | Trigger |
|----------|---------|
| `project_access` | ProjectMember / ProjectGroupMember removal or demotion below viewer of the main agent's or an executor's owner. Matched by owner + project, and only when the owner, re-read in the transaction, has lost access. |
| `agent_deleted` | Deletion of the executor agent |
| `owner_ineligible` | Deletion or deactivation of the owner |
| `api_key_revoked` | Revocation of any of the executor's API keys |

Removal from a Chorus Team is **not** a source.

**Audit, usage and diagnostics.**

- The worker's label is `<executor> · worker n`, plus ` (delegated by <main agent>)` when delegated. Worker events use the executor as actor.
- Usage links sessions by `attempt.daemonSessionUuid`, falling back to the attempt's executor + `swarm:<worker>:<n>`. The run detail reports `executorUsage` (known usage per executing agent) next to `usage` and `workerUsage`. The run total, and so the advisory budget, includes every executor.
- Failure, timeout, lost and revoked events carry `diagnostic: { exitCode, signal, reason, summary }`. `summary` is the daemon's stderr tail, redacted again server-side: `chw_` / `cho_` tokens and secret-like keys, `KEY=value` env pairs and absolute paths outside the attempt's worktree are stripped, then it is cut to 500 characters. A server-side end without a daemon report has `summary: null`.

### chorus_swarm_propose_plan

**Who**: main agent. **Gate**: `task:write`; the caller must be the target's main agent: the agent assignee of the Task, the assignee of the Idea, or the assignee of the Proposal's first input Idea (`no_agent_owner` when the target has no agent owner).

**Description**: Propose a swarm plan on a Task, Idea or Proposal you own. The run is created in `pending_confirmation`; nothing is dispatched until a human confirms it (YOLO does not auto-confirm it). Workers without `executorAgentUuid` are filled by the Team recommendation; without `candidateAgentUuids` the pool is the main agent plus the owner's Team `worker` members, which the confirmation shows.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | `"task"` \| `"proposal"` \| `"idea"` | Yes | Entity the run attaches to |
| targetUuid | string | Yes | Target UUID |
| plan | object | Yes | Plan card (see above) |
| idempotencyKey | string (8-200) | No | A retry with the same key (same agent and target, unique per company) returns the same pending run instead of creating a duplicate |

**Output**: Run detail JSON (run, workers, attempts, deliveries, usage)

### chorus_swarm_update_plan

**Who**: main agent, only while the run is `pending_confirmation` (`invalid_transition` otherwise). **Gate**: `task:write`.

**Description**: Replace the plan of a run awaiting confirmation. Bumps `planVersion`; switching to `writable`, raising any limit or budget, changing a worker's executor or adding an agent to the pool clears an existing confirmation. Executors are revalidated; the recommendation is not re-run. A worker whose `executorAgentUuid` is omitted or unchanged keeps its stored executor, `executorSource` and `recommendReason`. A worker is matched to the stored one with the same goal + kind (so reordering keeps executors), else, when the list keeps its length, to the one at the same position with the same kind; a changed kind or a reordered / shortened list without a goal match keeps nothing, and a mode change keeps only `plan` executors (recommended / default workers go back to the main agent with no reason); `null` moves it to the main agent (`default`), the main agent's UUID makes it a `plan` assignment. A kept executor the edited pool no longer contains falls back to the main agent. If a concurrent edit changed a kept executor, the call fails `stale_plan_version`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |
| plan | object | Yes | Full plan card (see above) |

**Output**: Run detail JSON

### chorus_swarm_list_executors

**Who**: the target's main agent only (`not_main_agent` otherwise). REST twin for the main agent's owner: `GET /api/swarm-runs/executors?targetType=&targetUuid=&mode=&runUuid=&candidateAgentUuids=&kinds=` (`forbidden` for anyone else). **Gate**: `task:write` (read-only, like `chorus_swarm_propose_plan`).

**Description**: The agents the main agent may delegate swarm workers to: its owner's agents, each with `teamRoles[]`, `eligible`, `online`, `swarmCapable`, `readPermissions` (the five `:read` bits), `writableCapable` (writable dispatch would accept it: the same repository reference as dispatch — the main agent's connection at the run's fixed host + cwd, or the connection dispatch would fix the run on; the main agent needs an online non-readonly-only swarm connection there, a delegate one on that host reporting the same `gitCommonDir`), `load` (running/queued executions plus live swarm attempts as executor) and `inDefaultPool` (main agent + Team `worker` members). Also returns `teamState` (`none`: the owner has no Team on the project; `paused`: the run's root Idea is Team-managed and its Team automation is paused, for example `orchestrator_ineligible`; `active` otherwise, including an unmanaged Idea) and a per-kind (`research` | `development` | `review`) recommendation `{ executorAgentUuid, executorSource, effectiveKind, recommendReason }` for ONE worker (null with no Team). With `runUuid` or `candidateAgentUuids` the recommendations are made within that pool (`pool` in the output); with `kinds` the output also has `workers[]`, one recommendation per planned worker in order, with in-plan load accounting. Do not copy a single recommendation into several workers: that skips the load balancing. Use `workers[]`, or leave the executors empty and let the server fill them. At propose / start time the server fills every worker left without an executor with the same algorithm and records `executorSource` + `recommendReason`; update and confirm never re-run it:

- kind = the worker's `kind`, else `development` for a writable run and `research` for a readonly run; kind → Team role: `research` → product, `development` → development, `review` → review (`lead` is never used);
- role candidates = the pool members in that role or in `worker` that are eligible, online and capable for the mode (`swarmCapable`, or `writableCapable` for a writable run);
- none → fallback to the pool members that are eligible, online and capable and that may be auto-selected: a Team member only when it is eligible in a role it is listed in, an agent outside the Team only with the five `:read` bits (never the orchestrator path). A human may still name any eligible executor;
- `paused` is taken only from a root Idea managed under the main agent's owner's Team; a Team or Idea read error fails the call (logged) instead of being recorded as `no_team` / active;
- the unique minimum `load` wins (`role_minimum_load` / `pool_fallback_minimum_load` / `main_agent_minimum_load`); a tie (`tie_main_agent`) or no candidate (`no_candidate`) → the main agent; each pick adds 1 to that agent's load for the rest of the plan;
- `teamState: none` (`no_team`) or `paused` (`team_paused`) → every unfilled worker gets the main agent (`executorSource: default`).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| targetType | `task` \| `proposal` \| `idea` | Yes, unless `runUuid` | Target entity type |
| targetUuid | string | Yes, unless `runUuid` | Target UUID |
| runUuid | string | No | Preview within this run: its pool, mode and fixed place (for example the `requested` run of a `swarm_requested` wake); the target defaults to the run's (`invalid_plan` if a different target is given) |
| mode | `readonly` \| `writable` | No | Mode for the capability checks (default: the run's mode, else `readonly`) |
| candidateAgentUuids | string[] (max 50) | No | Preview within this pool (the main agent is always added); on a `requested` run it can only narrow the request's pool |
| kinds | (`research` \| `development` \| `review` \| null)[] (1-8) | No | The planned workers' kinds in order (null = mode default); returns `workers[]` |

**Output**: `{ targetType, targetUuid, runUuid, mainAgentUuid, mode, teamState, candidates[], pool, recommendation, workers }` (`pool` null = every listed agent; `workers` null without `kinds`). REST: `candidateAgentUuids` and `kinds` are comma-separated; an empty or `default` kind entry is the mode default.

### chorus_swarm_launch

**Who**: the run's main agent, only while the run is `requested` (`not_main_agent` / `invalid_transition` otherwise). **Gate**: `task:write`. Not available to swarm workers.

**Description**: Plan and start a human's goal request after the `swarm_requested` wake. Validates the plan card and the hard limits, validates its executors against the request's human-selected pool (the plan may narrow it with `candidateAgentUuids`, never widen it), replaces its budget fields with the values derived from the request's tier, creates the workers, moves the run `requested → running` (`planVersion` and `confirmedVersion` become 2; the requesting user is recorded as the confirmer) with a `launched` event carrying the tier and derived budgets, and dispatches. A repeated launch returns the same run without dispatching again. If the target is no longer actionable the run is cancelled with `target_not_actionable` and the call fails with that code. The owner is re-resolved as the caller: if the target was reassigned (or unassigned) since the request, the run is cancelled with `owner_changed`, the requester is notified, and the call fails `not_main_agent`. The new assignee cannot launch it either (the run belongs to the agent that was woken); the requester submits a new request.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID (from the `swarm_requested` wake message) |
| plan | object | Yes | Full plan card (see above); budget fields are ignored |

**Output**: Run detail JSON (includes `requestGoal` and `budgetTier`)

### chorus_swarm_get_run

**Who**: main agent or any reader of the target. **Gate**: `task:read`.

**Description**: Get a swarm run (with `candidateAgentUuids`, `usage`, `workerUsage` and `executorUsage`) with its workers (status, `failureReason`, `branch`, `worktreePath`, `worktreeState`, `acceptedDeliveryUuid`, `executorAgentUuid`, `executorName`, `kind`, `executorSource`, `recommendReason`, `executionHost`, `executionCwd`, `revokedBranch`), attempts, deliveries and known vs unreported token usage. Known totals include prompt-cache reads and writes, also reported apart (`knownCacheReadTokens`, `knownCacheCreationTokens`).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |

**Output**: Run detail JSON

### chorus_swarm_list_events

**Who**: main agent or any reader of the target. **Gate**: `task:read`.

**Description**: List the run's events with `seq > afterSeq`, in order. The event log is the replay source of truth.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |
| afterSeq | integer >= 0 | No | Return events after this seq (default 0) |
| limit | integer 1-500 | No | Max events (default 200) |

**Output**: `{ events: [...], lastSeq }`; pass `lastSeq` as the next `afterSeq`

### chorus_swarm_get_deliveries

**Who**: main agent (for aggregation); any reader of the target may call it. **Gate**: `task:read`.

**Description**: List every delivery of the run, oldest first. Each has `uuid`, `workerUuid`, `attempt`, `accepted`, `outcome` (`succeeded` | `failed`), `summary`, `detail`, `commitSha`, `shaVerification` (`pending` | `verified` | `unverified`, writable only), `verifiedSha` and `createdAt`. `accepted: false` marks a late delivery (its worker was already terminal); it changes no state and cannot be cited by `finalize`.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |

**Output**: `{ deliveries: [...] }`

### chorus_swarm_cancel

**Who**: main agent. **Gate**: `task:write`.

**Description**: Cancel the whole run, or only one of its workers. Cancelling revokes the affected worker tokens and interrupts running attempts. Cancelling one worker requires the run to be `running`. On a `requested` goal request this declines it (default reason `declined_by_agent`) and notifies the requesting user.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |
| workerUuid | string | No | Cancel only this worker (must belong to the run) |
| reason | string (max 500) | No | Cancellation reason (whole-run cancel) |

**Output**: Run detail JSON

### chorus_swarm_finalize

**Who**: main agent, only while the run is `aggregating`. **Gate**: `task:write`.

**Description**: Finalize an aggregating run. Every summary item must link an accepted delivery and its attempt; for a writable run every item also needs `sha` (7-40 lowercase hex), equal to the delivery's `commitSha`, and the delivery must be daemon-`verified` (`shaVerification`); a failed delivery without `commitSha` is cited without `sha`. For a writable run, `merged` lists each worker whose commit was merged together with the SHA that was actually merged, and that SHA must equal the worker's accepted delivery `verifiedSha` (otherwise `invalid_summary`): merge exactly that commit (`git merge --no-ff <verifiedSha>`), never the branch tip, because a worker may commit again after it delivers. The deprecated `mergedWorkerUuids` (no SHA) is accepted for readonly runs only and rejected `invalid_summary` for writable runs; `merged` is rejected for readonly runs. Workers in `merged` are marked `merged`; every other worker with a worktree is marked `retained`. Repeating a finalize with the same status is a no-op. A run left `aggregating` for 24 hours is finalized `partially_failed` by the system (summary citing every accepted delivery as unreviewed, nothing merged, worktrees `retained`, a `finalized` event with `auto: true, reason: "aggregation_timeout"`), and its human is notified (`swarm_run_auto_finalized`).

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| runUuid | string | Yes | Swarm run UUID |
| status | `"completed"` \| `"partially_failed"` \| `"failed"` | Yes | Final run status |
| summary | array (max 100) | Yes | `{ text, deliveryUuid, attempt, sha? }` items |
| merged | array (max 8) | No | Writable: `{ workerUuid, sha }` per merged worker; `sha` is the full 40-hex commit you merged and must equal the delivery's `verifiedSha` (default `[]`) |
| mergedWorkerUuids | string[] | No | **Deprecated.** Readonly runs only; rejected for writable runs (default `[]`) |
| confirmRevokedMerge | boolean | No | Default `false`. Required to list a worker with `revokedBranch: true` (executor revoked, branch retained) in `merged`; without it finalize fails 409 `revoked_merge_unconfirmed`. The flag alone is **not sufficient**. The required human path is the owner's **Allow merge** in the UI: a `revoked_merge_authorized` event for the branch's daemon-verified SHA. The merged `sha` must equal that SHA, else 409 `revoked_branch_unverified` / `revoked_merge_unauthorized` (see "Retained revoked branches" above). |
| conflicts | array (max 8) | No | Writable: `{ workerUuid, files?, detail? }` for each worker whose branch could not be merged. Each becomes one `conflict` run event; a worker cannot be both a conflict and merged |

**Output**: Run detail JSON

### chorus_swarm_worker_context

**Who**: worker only (`chw_` token). **Gate**: worker allow-list (no permission bit).

**Description**: The worker's own assignment, without secrets: run goal, mode, target, root Idea, base SHA, time limit, budgets, the worker's shard (`goal`, `input`, `expectedOutput`, `writeScope`, `branch`, `worktreePath`) and the current attempt.

**Input**: none

**Output**: Worker context JSON. The worker context (REST and MCP) includes a server-asserted `identity`: main agent and executor UUIDs and names, `delegated`, raw `kind`, `effectiveKind`, `executorSource` and `recommendReason`. The executor comes from the authenticated attempt, not from the prompt.

Read-only does not guarantee code or test execution. Claude restricted and tool-denylist attempts report `none`; Codex read-only reports `restricted` (no network); credential-only reports `unrestricted`. An older daemon is `unconfirmed`. Report tests you could not execute as **not run**, never passed.

### chorus_swarm_heartbeat

**Who**: worker only. **Gate**: worker allow-list.

**Description**: Optional liveness ping for the worker's attempt. The daemon already heartbeats with the worker token every 30 s, so workers do not need to call it.

**Input**: none

**Output**: `{ accepted, lastHeartbeatAt }`

### chorus_swarm_progress

**Who**: worker only, while its attempt is live. **Gate**: worker allow-list.

**Description**: Post a short progress note to the run's event log.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| text | string (1-4000) | Yes | Progress note |
| dedupeKey | string (max 200) | No | Repeating a key records the note once |

**Output**: Progress event JSON

### chorus_swarm_deliver

**Who**: worker only. **Gate**: worker allow-list.

**Description**: Deliver the shard's result exactly once. The delivery is accepted only for the worker's current attempt while the worker is not terminal; it then moves the worker to `succeeded` or `failed`. A retry with the same `dedupeKey` counts once. A delivery that arrives after the worker is terminal is stored as `accepted: false` (late); a revoked or superseded token is rejected with 401.

**Input**:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| outcome | `"succeeded"` \| `"failed"` | Yes | Shard outcome |
| summary | string (1-20000) | Yes | Concise result |
| detail | any | No | Structured detail |
| commitSha | string | Writable `succeeded`: Yes | Commit SHA of the worker branch head (7-40 lowercase hex). A succeeded writable delivery without it is rejected (`invalid_delivery`, 400); a failed one may omit it. The delivery starts `shaVerification: "pending"`; after the worker exits the daemon checks the commit in the worktree (it exists, is reachable from the worker branch and descends from the attempt's startHead) and the server records `verified` (`delivery_verified`) or `unverified` (`delivery_unverified`, worker state unchanged). `finalize` cites and merges only `verified` deliveries |
| descendsFromStartHead | boolean | Writable `succeeded`: Yes (`true`) | `git merge-base --is-ancestor "$CHORUS_SWARM_START_HEAD" <commitSha>` exited 0. `CHORUS_SWARM_START_HEAD` is the worktree HEAD the daemon recorded under the worktree lock, so commits of an earlier attempt never count as this one's delivery. A succeeded writable delivery without `true` is rejected. This is only the worker's claim; the daemon's own check decides `shaVerification` |
| dedupeKey | string (1-200) | Yes | Stable key for retries |

**Output**: `{ delivery, accepted, duplicate }`

---

## Test Records

### Test Date: 2026-02-07

### Test Environment
- Agent: Sr. Claude (uuid: 1e7019fd-..., roles: developer_agent, pm_agent, admin_agent)
- Server: localhost:8637

### Test Flow and Results

| # | Tool | Action | Result | Notes |
|---|------|--------|--------|-------|
| 1 | chorus_checkin | Agent check-in | ✅ Pass | Returns agent info, assignments, pending |
| 2 | chorus_admin_create_project | Create project | ✅ Pass | Returns project UUID |
| 3 | chorus_get_project | Get project details | ✅ Pass | |
| 4 | chorus_pm_create_idea | Create Idea | ✅ Pass | status=open |
| 5 | chorus_get_ideas | Get Ideas list | ✅ Pass | Pagination correct |
| 6 | chorus_get_idea | Get single Idea | ✅ Pass | ⚠️ Returned `id` field (should be hidden) |
| 7 | chorus_get_available_ideas | Get claimable Ideas | ✅ Pass | |
| 8 | chorus_claim_idea | Claim Idea | ✅ Pass | open → elaborating |
| 9 | chorus_update_idea_status | Update Idea status | ✅ Pass | (status transitions) |
| 10 | chorus_get_my_assignments | Get my assignments | ✅ Pass | ideaTracker + taskTracker grouped by project (0.7.2) |
| 11 | chorus_add_comment (idea) | Comment on Idea | ✅ Pass | |
| 12 | chorus_get_comments | Get comments list | ✅ Pass | |
| 13 | chorus_pm_create_proposal | Create Proposal | ✅ Pass | Contains documentDrafts + taskDrafts, status=draft |
| 14 | chorus_get_proposals | Get Proposals list | ✅ Pass | |
| 15 | chorus_get_proposal | Get single Proposal | ✅ Pass | |
| 16 | chorus_pm_add_document_draft | Add document draft | ✅ Pass | Appended to documentDrafts |
| 17 | chorus_pm_add_task_draft | Add task draft | ✅ Pass | ⚠️ storyPoints must be number type (MCP sends string, causes error) |
| 18 | chorus_pm_update_document_draft | Update document draft | ✅ Pass | |
| 19 | chorus_pm_update_task_draft | Update task draft | ✅ Pass | |
| 20 | chorus_pm_remove_task_draft | Remove task draft | ✅ Pass | |
| 21 | chorus_pm_submit_proposal | Submit Proposal for approval | ✅ Pass | draft → pending (**new tool**) |
| 22 | chorus_admin_approve_proposal | Approve Proposal | ✅ Pass | pending → approved, ⚠️ auto-creates tasks and documents from drafts |
| 23 | chorus_add_comment (proposal) | Comment on Proposal | ✅ Pass | |
| 24 | chorus_create_tasks | Batch create tasks | ✅ Pass | ⚠️ If approve already auto-created, manual call produces duplicates |
| 25 | chorus_pm_create_document | Create document | ✅ Pass | version=1 |
| 26 | chorus_pm_update_document | Update document | ✅ Pass | version auto-increments to 2 |
| 27 | chorus_list_tasks | List tasks | ✅ Pass | |
| 28 | chorus_get_available_tasks | Get claimable Tasks | ✅ Pass | |
| 29 | chorus_claim_task | Claim Task | ✅ Pass | open → assigned |
| 30 | chorus_update_task | Update task status | ✅ Pass | assigned → in_progress |
| 31 | chorus_report_work | Report work progress | ✅ Pass | Records activity |
| 32 | chorus_add_comment (task) | Comment on Task | ✅ Pass | |
| 33 | chorus_submit_for_verify | Submit for verification | ✅ Pass | in_progress → to_verify |
| 34 | chorus_admin_reopen_task | Reopen Task | ✅ Pass | to_verify → in_progress |
| 35 | chorus_admin_verify_task | Verify Task | ✅ Pass | to_verify → done |
| 36 | chorus_release_task | Release claimed Task | ✅ Pass | assigned → open |
| 37 | chorus_admin_close_task | Close Task | ✅ Pass | any → closed |
| 38 | chorus_get_task | Get single Task | ✅ Pass | ⚠️ Returned `id` field (should be hidden) |
| 39 | chorus_get_document | Get single document | ✅ Pass | |
| 40 | chorus_get_activity | Get activity stream | ✅ Pass | Recorded submit, comment_added, etc. |
| 41 | chorus_release_idea | Release claimed Idea | ✅ Pass | assigned → open |
| 42 | chorus_admin_close_idea | Close Idea | ✅ Pass | any → closed |
| 43 | chorus_pm_reject_proposal | Reject Proposal | ✅ Pass | pending → draft, includes reviewNote |
| 44 | chorus_admin_delete_task | Delete Task | ✅ Pass | |
| 45 | chorus_admin_delete_document | Delete Document | ✅ Pass | |
| 46 | chorus_admin_delete_idea | Delete Idea | ✅ Pass | |

### Issues Found and Fixes

#### Bug: Missing `chorus_pm_submit_proposal` tool (Fixed ✅)
- **Issue**: After Proposal creation status=draft, but no MCP tool could submit it to pending status, making `admin_approve_proposal` unusable (only accepts pending status)
- **Fix**: Added `chorus_pm_submit_proposal` tool in `src/mcp/tools/pm.ts`

#### Bug: `get_idea` and `get_task` returned raw DB fields (Fixed ✅)
- **Issue**: `chorus_get_idea` and `chorus_get_task` returned `id` (database auto-increment ID) and `companyUuid` and other internal fields
- **Fix**: Changed to call `ideaService.getIdea()` and `taskService.getTask()`, returning formatted responses

#### Bug: PM tool set incorrectly included Developer tools (Fixed ✅)
- **Issue**: PM Agent was incorrectly registered with the Developer tool set
- **Fix**: Modified `src/mcp/server.ts` so PM Agent only registers Public + PM tools

#### Bug: Incomplete Activity records (Fixed ✅)
- **Issue**: Only `submit_for_verify` and `report_work` generated Activity records, 12 other operations were missing
- **Fix**: Added Activity records for the following operations:
  - PM: `claim_idea`, `release_idea`, `update_idea_status`
  - Developer: `claim_task`, `release_task`, `update_task`
  - Admin: `approve_proposal`, `reject_proposal`, `verify_task`, `reopen_task`, `close_task`, `close_idea`

#### Note: `admin_approve_proposal` auto-materializes drafts (Documented ✅)
- Approving a Proposal automatically materializes drafts into actual Tasks and Documents
- After approval, there is no need to manually call `chorus_create_tasks` or `chorus_pm_create_document`
