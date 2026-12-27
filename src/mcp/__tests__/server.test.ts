import { describe, it, expect, vi, beforeEach } from "vitest";

// ===== Module mocks (hoisted) =====
// The tests only care about which tool names get registered; handler behavior is
// not exercised, so we stub every service as an empty object. Prisma is also
// stubbed — none of its methods are called during registration.

vi.mock("@/lib/prisma", () => ({
  prisma: {},
}));

vi.mock("@/services/project.service", () => ({}));
vi.mock("@/services/task.service", () => ({}));
vi.mock("@/services/proposal.service", () => ({}));
vi.mock("@/services/activity.service", () => ({}));
vi.mock("@/services/session.service", () => ({}));
vi.mock("@/services/checkin.service", () => ({}));
vi.mock("@/services/idea.service", () => ({}));
vi.mock("@/services/document.service", () => ({}));
vi.mock("@/services/comment.service", () => ({}));
vi.mock("@/services/assignment.service", () => ({}));
vi.mock("@/services/notification.service", () => ({}));
vi.mock("@/services/elaboration.service", () => ({}));
vi.mock("@/services/project-group.service", () => ({}));
vi.mock("@/services/mention.service", () => ({}));
vi.mock("@/services/search.service", () => ({}));
vi.mock("@/services/agent.service", () => ({ getAgentByUuid: vi.fn() }));

import type { AgentAuthContext } from "@/types/auth";
import type { Permission } from "@/lib/authz/types";
import { ROLE_PRESETS } from "@/lib/authz/presets";
import { registerPmTools } from "@/mcp/tools/pm";
import { registerDeveloperTools } from "@/mcp/tools/developer";
import { registerAdminTools } from "@/mcp/tools/admin";
import { registerPublicTools } from "@/mcp/tools/public";
import { registerSessionTools } from "@/mcp/tools/session";
import { registerSwarmTools } from "@/mcp/tools/swarm";
import {
  TOOL_PERMISSIONS,
  TOOL_PROJECT_ACCESS_OVERRIDES,
  getToolProjectAccessPolicy,
} from "@/mcp/tools/permission-map";
import { enablePresence } from "@/mcp/tools/presence";
import {
  assertCollectionToolsInventoried,
  enforceToolClassification,
  isCollectionToolConfig,
  TOOL_COLLECTION_CLASSIFICATION,
} from "@/mcp/tools/collection-contract";

// Minimal McpServer stand-in: records every tool name that gets registered.
function makeCapturingServer() {
  const names: string[] = [];
  const server = {
    registerTool: (name: string) => {
      names.push(name);
    },
  };
  return { server, names };
}

function registeredTools(): Array<{ name: string; collection: boolean }> {
  const tools: Array<{ name: string; collection: boolean }> = [];
  const server = {
    registerTool: (name: string, config: unknown) => {
      tools.push({ name, collection: isCollectionToolConfig(config) });
    },
  };
  const auth = makeAuth([...ROLE_PRESETS.admin_agent]);
  auth.roles = ["admin_agent"];

  // Exercise the same production registration modules as createMcpServer.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPublicTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerSessionTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPmTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerDeveloperTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerAdminTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerSwarmTools(server as any, auth);
  // The swarm worker tools exist only for a chw_ worker context.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerSwarmTools(server as any, { ...auth, swarmWorker: WORKER_DESCRIPTOR });

  return tools;
}

const WORKER_DESCRIPTOR = {
  runUuid: "r", workerUuid: "w", attempt: 1, workerIndex: 1, credentialUuid: "c", rootIdeaUuid: "i", projectUuid: "p",
};

function makeAuth(permissions: Permission[]): AgentAuthContext {
  return {
    type: "agent",
    companyUuid: "co-1",
    actorUuid: "agent-1",
    agentName: "Test Agent",
    roles: [],
    permissions,
  };
}

// Register every gated tool module (pm/developer/admin and the public-namespaced
// gated tools in public.ts) with the given permissions, then keep only the names
// that appear in TOOL_PERMISSIONS — i.e. tools that go through
// `registerPermissionedTool`. Non-gated public.ts tools (chorus_get_project,
// chorus_add_comment, etc.) are intentionally filtered out so the assertions
// below stay focused on the gated surface.
function registeredFor(permissions: Permission[]): Set<string> {
  const { server, names } = makeCapturingServer();
  const auth = makeAuth(permissions);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPmTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerDeveloperTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerAdminTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerPublicTools(server as any, auth);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerSwarmTools(server as any, auth);
  const gated = new Set(Object.keys(TOOL_PERMISSIONS));
  return new Set(names.filter((n) => gated.has(n)));
}

describe("collection tool inventory", () => {
  it("covers every collection-returning tool discovered from production registration", () => {
    const registered = registeredTools()
      .filter(({ collection }) => collection)
      .map(({ name }) => name);

    expect(registered.length).toBeGreaterThan(0);
    expect(() => assertCollectionToolsInventoried(registered)).not.toThrow();
  });

  it("requires review of every real production registration without trusting metadata", () => {
    const names = registeredTools().map(({ name }) => name).sort();

    expect(names).toEqual(Object.keys(TOOL_COLLECTION_CLASSIFICATION).sort());
  });

  it("rejects adding a production registration without a classification entry", () => {
    const registerTool = vi.fn();
    const server = enforceToolClassification({ registerTool });

    expect(() =>
      server.registerTool("chorus_synthetic_collection", {}, vi.fn())
    ).toThrow(
      "MCP tool missing explicit collection classification: chorus_synthetic_collection",
    );
    expect(registerTool).not.toHaveBeenCalled();
  });

  it("rejects explicitly classifying a registration as collection without inventory", () => {
    const registerTool = vi.fn();
    expect(() =>
      enforceToolClassification(
        { registerTool },
        {
          ...TOOL_COLLECTION_CLASSIFICATION,
          chorus_synthetic_collection: "collection",
        },
      )
    ).toThrow(
      "MCP collection tools missing from COLLECTION_TOOL_INVENTORY: chorus_synthetic_collection",
    );
    expect(registerTool).not.toHaveBeenCalled();
  });
});

describe("project access tool inventory", () => {
  it("explicitly classifies every production tool, including company and filtered exceptions", () => {
    const names = registeredTools().map(({ name }) => name).sort();
    const classified = [...new Set([
      ...Object.keys(TOOL_PERMISSIONS),
      ...Object.keys(TOOL_PROJECT_ACCESS_OVERRIDES),
    ])].sort();
    expect(names).toEqual(classified);
    for (const name of names) expect(getToolProjectAccessPolicy(name)).toBeDefined();
  });

  it("rejects unclassified tools on the production wrapper registration path", () => {
    const registerTool = vi.fn();
    const server = { registerTool };
    enablePresence(server as never, makeAuth([...ROLE_PRESETS.admin_agent]));
    expect(() => server.registerTool("chorus_unknown_write", {}, vi.fn())).toThrow(
      "MCP tool missing explicit project access classification: chorus_unknown_write",
    );
    expect(registerTool).not.toHaveBeenCalled();
  });

  it("keeps governance at editor and project management visibility-dependent", () => {
    expect(getToolProjectAccessPolicy("chorus_admin_verify_task")).toEqual({ scope: "resource", required: "editor" });
    expect(getToolProjectAccessPolicy("chorus_admin_approve_proposal")).toEqual({ scope: "resource", required: "editor" });
    expect(getToolProjectAccessPolicy("chorus_admin_move_project_to_group")).toEqual({ scope: "resource", required: "manage_project" });
    expect(getToolProjectAccessPolicy("chorus_admin_delete_project_group")).toEqual({ scope: "resource", required: "manage_project" });
  });
});

// 0.6.x tool lists captured from pm.ts / developer.ts / admin.ts before this
// refactor. Used for strict-equality / superset assertions.
//
// 0.9.0 note (proposal e35b558c): three redundant pm-surface tools were removed
// from this baseline — the deprecated batch-create-tasks alias (covered by the
// public batch-create-tasks tool) and the two add/remove-task-dependency tools
// (covered by the update-task tool's incremental dependency arrays). See
// permission-map.ts and pm.ts; the names are intentionally not spelled here so
// downstream grep checks stay clean.
//
// Note: chorus_pm_validate_elaboration is gated on idea:admin, so it is NOT a
// pm-surface (idea:write) tool and intentionally does not appear in this
// idea:write baseline. It surfaces only for admin_agent; see the admin_agent
// expectation and the dedicated validate assertions below.
const OLD_PM_TOOLS = [
  "chorus_claim_idea",
  "chorus_release_idea",
  "chorus_pm_create_proposal",
  "chorus_pm_validate_proposal",
  "chorus_pm_submit_proposal",
  "chorus_pm_create_document",
  "chorus_pm_update_document",
  "chorus_pm_add_document_draft",
  "chorus_pm_add_task_draft",
  "chorus_pm_update_document_draft",
  "chorus_pm_update_task_draft",
  "chorus_pm_remove_document_draft",
  "chorus_pm_remove_task_draft",
  "chorus_pm_assign_task",
  "chorus_pm_start_elaboration",
  "chorus_pm_skip_elaboration",
  "chorus_move_idea",
  "chorus_pm_reject_proposal",
  "chorus_pm_revoke_proposal",
  "chorus_pm_create_idea",
];

const OLD_DEVELOPER_TOOLS = [
  "chorus_claim_task",
  "chorus_release_task",
  "chorus_submit_for_verify",
  "chorus_report_criteria_self_check",
  "chorus_report_work",
];

// add-swarm-run-single-agent: main-agent swarm tools (task:read / task:write). There is
// deliberately no agent-side start or confirm tool.
const SWARM_READ_TOOLS = ["chorus_swarm_get_run", "chorus_swarm_list_events", "chorus_swarm_get_deliveries"];
const SWARM_WRITE_TOOLS = [
  "chorus_swarm_propose_plan", "chorus_swarm_update_plan", "chorus_swarm_launch", "chorus_swarm_cancel", "chorus_swarm_finalize",
  "chorus_swarm_list_executors",
];

const OLD_ADMIN_TOOLS = [
  "chorus_admin_create_project",
  "chorus_admin_approve_proposal",
  "chorus_admin_close_proposal",
  "chorus_admin_verify_task",
  "chorus_admin_reopen_task",
  "chorus_mark_acceptance_criteria",
  "chorus_admin_close_task",
  "chorus_admin_delete_idea",
  "chorus_admin_delete_task",
  "chorus_admin_delete_document",
  "chorus_admin_create_project_group",
  "chorus_admin_update_project_group",
  "chorus_admin_delete_project_group",
  "chorus_admin_move_project_to_group",
];

describe("MCP tool permission wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("permission-map coverage (AC2)", () => {
    it("maps every gated tool that pm/developer/admin register", () => {
      // Gather the full set of tools registered when the agent holds every permission.
      const allPerms: Permission[] = [...ROLE_PRESETS.admin_agent];
      const registered = registeredFor(allPerms);
      const mapped = new Set(Object.keys(TOOL_PERMISSIONS));
      expect(registered).toEqual(mapped);
    });
  });

  describe("backward-compat: developer_agent preset (AC4)", () => {
    it("developer_agent with empty custom permissions sees exactly the 0.6.x developer tool set", () => {
      const registered = registeredFor([...ROLE_PRESETS.developer_agent]);
      expect(registered).toEqual(new Set([...OLD_DEVELOPER_TOOLS, ...SWARM_READ_TOOLS, ...SWARM_WRITE_TOOLS]));
    });
  });

  describe("backward-compat+: pm_agent preset (AC5)", () => {
    it("pm_agent is a strict superset of the 0.6.x pm tool set (no previously-visible tool is removed)", () => {
      const registered = registeredFor([...ROLE_PRESETS.pm_agent]);
      for (const old of OLD_PM_TOOLS) {
        expect(registered.has(old)).toBe(true);
      }
    });

    it("pm_agent gains the 5 project:write tools introduced in 0.7.0", () => {
      const registered = registeredFor([...ROLE_PRESETS.pm_agent]);
      for (const newTool of [
        "chorus_admin_create_project",
        "chorus_admin_create_project_group",
        "chorus_admin_update_project_group",
        "chorus_admin_delete_project_group",
        "chorus_admin_move_project_to_group",
      ]) {
        expect(registered.has(newTool)).toBe(true);
      }
    });

    it("pm_agent does not see any admin-only tool (proposal:admin / task:admin / *:admin)", () => {
      const registered = registeredFor([...ROLE_PRESETS.pm_agent]);
      for (const adminOnly of [
        "chorus_admin_approve_proposal",
        "chorus_admin_close_proposal",
        "chorus_admin_verify_task",
        "chorus_admin_reopen_task",
        "chorus_admin_close_task",
        "chorus_mark_acceptance_criteria",
        "chorus_admin_delete_task",
        "chorus_admin_delete_idea",
        "chorus_admin_delete_document",
      ]) {
        expect(registered.has(adminOnly)).toBe(false);
      }
    });
  });

  describe("backward-compat: admin_agent preset (AC6)", () => {
    it("admin_agent sees exactly the union of 0.6.x admin + pm + developer tool sets plus 0.9.0 chorus_create_report, 0.9.4 chorus_pm_validate_elaboration, and 0.10.0 chorus_edit_idea", () => {
      const registered = registeredFor([...ROLE_PRESETS.admin_agent]);
      const expected = new Set([
        ...OLD_ADMIN_TOOLS,
        ...OLD_PM_TOOLS,
        ...OLD_DEVELOPER_TOOLS,
        // 0.9.0: public-namespaced, document:write-gated. admin_agent carries
        // document:write so the tool is visible to admin presets.
        "chorus_create_report",
        // 0.9.4 (simplify-elaboration-flow): chorus_pm_validate_elaboration is
        // now idea:admin-gated (the simplified resolve action). admin_agent
        // carries idea:admin; pm_agent (idea:write only) does not.
        "chorus_pm_validate_elaboration",
        // 0.10.0 (add-idea-lineage): chorus_edit_idea is idea:write-gated.
        // Both pm_agent and admin_agent carry idea:write, so it is visible to both.
        "chorus_edit_idea",
        // Agent Team ③: idea:write-gated product delegation by the Idea orchestrator.
        "chorus_delegate_team_product",
        // 0.14.0 (reference-artifacts): three document:write-gated reference
        // write tools. admin_agent carries document:write, so all three are
        // visible; developer_agent (no document:write) sees none of them.
        "chorus_add_reference",
        "chorus_update_reference",
        "chorus_remove_reference",
        // 0.16.3 (add-assign-idea-mcp-tool): chorus_pm_assign_idea is
        // idea:admin-gated (a directed reassignment/takeover). admin_agent
        // carries idea:admin; pm_agent (idea:write only) does not.
        "chorus_pm_assign_idea",
        // add-swarm-run-single-agent: task:read / task:write-gated main-agent swarm tools.
        ...SWARM_READ_TOOLS,
        ...SWARM_WRITE_TOOLS,
      ]);
      expect(registered).toEqual(expected);
    });
  });

  describe("fine-grained custom permissions (AC7)", () => {
    it("a permissions:['task:read'] agent sees only the swarm read tools (other read-only tools live in public.ts)", () => {
      const registered = registeredFor(["task:read"]);
      expect(registered).toEqual(new Set(SWARM_READ_TOOLS));
    });

    it("adding task:write exposes exactly the 5 developer.ts tools plus the swarm write tools", () => {
      const registered = registeredFor(["task:read", "task:write"]);
      expect(registered).toEqual(new Set([...OLD_DEVELOPER_TOOLS, ...SWARM_READ_TOOLS, ...SWARM_WRITE_TOOLS]));
    });

    it("registers no agent-side swarm start / confirm tool for any permission set", () => {
      const registered = registeredFor([...ROLE_PRESETS.admin_agent]);
      expect([...registered].filter((name) => /swarm_(start|confirm)/.test(name))).toEqual([]);
      expect(TOOL_PERMISSIONS.chorus_swarm_propose_plan).toBe("task:write");
      expect(TOOL_PERMISSIONS.chorus_swarm_get_run).toBe("task:read");
    });
  });

  describe("permission-map semantic assertions (AC8)", () => {
    it("admin proposal tools require proposal:admin", () => {
      expect(TOOL_PERMISSIONS.chorus_admin_approve_proposal).toBe("proposal:admin");
      expect(TOOL_PERMISSIONS.chorus_admin_close_proposal).toBe("proposal:admin");
    });

    it("admin task state tools require task:admin", () => {
      expect(TOOL_PERMISSIONS.chorus_admin_verify_task).toBe("task:admin");
      expect(TOOL_PERMISSIONS.chorus_admin_reopen_task).toBe("task:admin");
      expect(TOOL_PERMISSIONS.chorus_admin_close_task).toBe("task:admin");
    });

    it("proposal create and all draft tools require proposal:write", () => {
      expect(TOOL_PERMISSIONS.chorus_pm_create_proposal).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_add_document_draft).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_add_task_draft).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_update_document_draft).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_update_task_draft).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_remove_document_draft).toBe("proposal:write");
      expect(TOOL_PERMISSIONS.chorus_pm_remove_task_draft).toBe("proposal:write");
    });

    it("admin_create_project and ProjectGroup mutations require project:write", () => {
      expect(TOOL_PERMISSIONS.chorus_admin_create_project).toBe("project:write");
      expect(TOOL_PERMISSIONS.chorus_admin_create_project_group).toBe("project:write");
      expect(TOOL_PERMISSIONS.chorus_admin_update_project_group).toBe("project:write");
      expect(TOOL_PERMISSIONS.chorus_admin_delete_project_group).toBe("project:write");
      expect(TOOL_PERMISSIONS.chorus_admin_move_project_to_group).toBe("project:write");
    });

    it("chorus_create_report is gated on document:write (AC2 of add-idea-completion-report)", () => {
      expect(TOOL_PERMISSIONS.chorus_create_report).toBe("document:write");
    });
  });

  // chorus_pm_validate_elaboration marks an Idea's elaboration complete and is
  // gated on idea:admin (admin-only).
  describe("elaboration validate tool wiring", () => {
    it("chorus_pm_validate_elaboration is registered for an idea:admin agent", () => {
      const registered = registeredFor(["idea:admin"]);
      expect(registered.has("chorus_pm_validate_elaboration")).toBe(true);
    });

    it("chorus_pm_validate_elaboration is NOT registered for an idea:write-only agent", () => {
      const registered = registeredFor(["idea:write"]);
      expect(registered.has("chorus_pm_validate_elaboration")).toBe(false);
    });

    it("chorus_pm_validate_elaboration is mapped to idea:admin in the permission map", () => {
      expect(
        (TOOL_PERMISSIONS as Record<string, string>).chorus_pm_validate_elaboration
      ).toBe("idea:admin");
    });
  });

  // Reference artifact write tools (0.14.0, reference-artifacts). All three
  // reuse the `document` resource — gated on document:write, no new bit. The
  // read path is inline on chorus_get_proposal / chorus_get_task, so there is
  // deliberately no chorus_get_references tool.
  describe("reference artifact write tools wiring", () => {
    const REFERENCE_WRITE_TOOLS = [
      "chorus_add_reference",
      "chorus_update_reference",
      "chorus_remove_reference",
    ];

    it("all three reference write tools are mapped to document:write in the permission map", () => {
      const map = TOOL_PERMISSIONS as Record<string, string>;
      for (const tool of REFERENCE_WRITE_TOOLS) {
        expect(map[tool]).toBe("document:write");
      }
    });

    it("an agent WITH document:write sees all three reference write tools", () => {
      const registered = registeredFor(["document:read", "document:write"]);
      for (const tool of REFERENCE_WRITE_TOOLS) {
        expect(registered.has(tool)).toBe(true);
      }
    });

    it("an agent WITHOUT document:write sees none of the reference write tools", () => {
      const registered = registeredFor(["document:read"]);
      for (const tool of REFERENCE_WRITE_TOOLS) {
        expect(registered.has(tool)).toBe(false);
      }
    });

    it("does NOT register a standalone chorus_get_references read tool for any permission set", () => {
      const allPerms: Permission[] = [...ROLE_PRESETS.admin_agent];
      const { server, names } = makeCapturingServer();
      const auth = makeAuth(allPerms);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      registerPmTools(server as any, auth);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      registerPublicTools(server as any, auth);
      expect(names).not.toContain("chorus_get_references");
    });
  });
});

describe("chorus_get_agent_plan_limits", () => {
  const tool = "chorus_get_agent_plan_limits";

  it.each(["admin_agent", "pm_agent", "admin", "pm"] as const)("registers through presence for %s", (role) => {
    const auth = makeAuth([]);
    auth.roles = [role];
    const { server, names } = makeCapturingServer();
    enablePresence(server as never, auth);
    registerPublicTools(server as never, auth);
    expect(names).toContain(tool);
    expect(TOOL_PERMISSIONS).not.toHaveProperty(tool);
    expect(getToolProjectAccessPolicy(tool)).toEqual({ scope: "company" });
    expect(TOOL_COLLECTION_CLASSIFICATION[tool]).toBe("non-collection");
  });

  it.each([false, true])("excludes developers with custom proposal permission = %s", (custom) => {
    const auth = makeAuth(custom ? ["proposal:write"] : []);
    auth.roles = ["developer_agent"];
    const { server, names } = makeCapturingServer();
    registerPublicTools(server as never, auth);
    expect(names).not.toContain(tool);
  });

  it("rechecks roles before reading data", async () => {
    const auth = makeAuth(["proposal:write"]);
    auth.roles = ["pm_agent"];
    const registerTool = vi.fn();
    registerPublicTools({ registerTool } as never, auth);
    const handler = registerTool.mock.calls.find(([name]) => name === tool)![2];
    auth.roles = ["developer_agent"];
    expect(await handler({})).toEqual({ isError: true, content: [{ type: "text", text: "Forbidden" }] });
  });
});
