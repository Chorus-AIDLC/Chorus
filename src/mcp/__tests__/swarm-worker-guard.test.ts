// add-swarm-run-single-agent §3.3 — deny-by-default proof for the MCP surface: build the
// REAL per-request server (createMcpServer, every registration module) for a worker
// context holding every permission bit, enumerate what got registered, and assert that
// only the worker allow-list survives.
import { beforeEach, describe, expect, it, vi } from "vitest";

const scope = vi.hoisted(() => ({ assert: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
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
vi.mock("@/services/swarm-scope.service", () => ({ assertInSwarmScope: scope.assert }));

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "@/mcp/server";
import { registerPermissionedTool } from "@/mcp/tools/register-helpers";
import {
  assertWorkerToolCallAllowed,
  enableSwarmWorkerGuard,
  forbiddenToolResult,
  isToolExposedToWorker,
} from "@/mcp/tools/swarm-worker-guard";
import { ALL_PERMISSIONS } from "@/lib/authz/types";
import { SWARM_WORKER_ALLOWED_TOOLS, SWARM_WORKER_TOOLS, SwarmWorkerForbiddenError, type SwarmWorkerAuthContext } from "@/lib/swarm-worker-guard";
import type { AgentAuthContext } from "@/types/auth";

const base: AgentAuthContext = {
  type: "agent", companyUuid: "co", actorUuid: "agent-1", agentName: "Clay", roles: [], permissions: [...ALL_PERMISSIONS],
};
const worker = (permissions = [...ALL_PERMISSIONS]): SwarmWorkerAuthContext => ({
  ...base,
  permissions,
  swarmWorker: { runUuid: "r", workerUuid: "w", attempt: 1, workerIndex: 2, credentialUuid: "k", rootIdeaUuid: "i", projectUuid: "p" },
});

function registeredNames(server: McpServer): string[] {
  return Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
}

describe("MCP swarm worker guard", () => {
  beforeEach(() => scope.assert.mockReset());

  it("createMcpServer exposes only the allow-list to a worker, even with every permission bit", () => {
    const full = registeredNames(createMcpServer(base));
    const exposed = registeredNames(createMcpServer(worker()));
    // Not vacuous: the full surface is large and contains denied tools.
    expect(full.length).toBeGreaterThan(60);
    expect(full).toEqual(expect.arrayContaining(["chorus_admin_verify_task", "chorus_add_comment", "chorus_create_session", "chorus_claim_task"]));
    expect(exposed.every((name) => SWARM_WORKER_ALLOWED_TOOLS.includes(name))).toBe(true);
    // The worker tools exist only for a worker context; every allow-listed read tool is exposed.
    expect(full.some((name) => SWARM_WORKER_TOOLS.includes(name as never))).toBe(false);
    expect(exposed).toEqual(full.filter((name) => SWARM_WORKER_ALLOWED_TOOLS.includes(name)).concat(SWARM_WORKER_TOOLS).sort());
    expect(exposed).toEqual([
      "chorus_get_document", "chorus_get_idea", "chorus_get_proposal", "chorus_get_task",
      "chorus_swarm_deliver", "chorus_swarm_heartbeat", "chorus_swarm_progress", "chorus_swarm_worker_context",
    ]);
    // The main-agent swarm tools are in the full surface and never reach a worker.
    expect(full).toEqual(expect.arrayContaining(["chorus_swarm_propose_plan", "chorus_swarm_finalize"]));
  });

  it("drops a read tool whose read bit the executing agent lacks", () => {
    const workerTools = [...SWARM_WORKER_TOOLS].sort();
    expect(registeredNames(createMcpServer(worker(["task:read"])))).toEqual(["chorus_get_task", ...workerTools]);
    expect(registeredNames(createMcpServer(worker([])))).toEqual(workerTools);
  });

  it("denies a newly added tool by default, whatever registration path it uses", () => {
    const names: string[] = [];
    const server = { registerTool: (name: string) => { names.push(name); } } as unknown as McpServer;
    enableSwarmWorkerGuard(server, worker());
    server.registerTool("chorus_brand_new_tool", {}, async () => ({ content: [] }));
    server.registerTool("chorus_swarm_deliver", {}, async () => ({ content: [] }));
    registerPermissionedTool(server, worker(), "task:read", "chorus_some_future_gated_tool", {}, async () => ({ content: [] }));
    expect(names).toEqual(["chorus_swarm_deliver"]);

    // registerPermissionedTool also guards on its own (server without the wrapper).
    const plain: string[] = [];
    const raw = { registerTool: (name: string) => { plain.push(name); } } as unknown as McpServer;
    registerPermissionedTool(raw, worker(), "task:admin", "chorus_admin_verify_task", {}, async () => ({ content: [] }));
    registerPermissionedTool(raw, base, "task:admin", "chorus_admin_verify_task", {}, async () => ({ content: [] }));
    expect(plain).toEqual(["chorus_admin_verify_task"]);
  });

  it("scope-checks every read call before the handler runs", async () => {
    let wrapped: ((params: Record<string, unknown>, extra: unknown) => Promise<unknown>) | undefined;
    const server = {
      registerTool: (_name: string, _config: unknown, handler: typeof wrapped) => { wrapped = handler; },
    } as unknown as McpServer;
    enableSwarmWorkerGuard(server, worker());
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "task" }] }));
    server.registerTool("chorus_get_task", {}, handler);

    expect(await wrapped!({ taskUuid: "in" }, {})).toEqual({ content: [{ type: "text", text: "task" }] });
    expect(scope.assert).toHaveBeenCalledWith(expect.objectContaining({ actorUuid: "agent-1" }), "task", "in");

    scope.assert.mockRejectedValueOnce(new SwarmWorkerForbiddenError("outside"));
    expect(await wrapped!({ taskUuid: "out" }, {})).toEqual(forbiddenToolResult("outside"));
    expect(handler).toHaveBeenCalledTimes(1);

    scope.assert.mockRejectedValueOnce(new Error("db down"));
    await expect(wrapped!({ taskUuid: "x" }, {})).rejects.toThrow("db down");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse(forbiddenToolResult("m").content[0].text)).toEqual({ error: "swarm_worker_forbidden", status: 403, message: "m" });
  });

  it("pre-flights tool calls for the MCP route", async () => {
    expect(isToolExposedToWorker("chorus_swarm_heartbeat", worker([]))).toBe(true);
    expect(isToolExposedToWorker("chorus_get_idea", worker([]))).toBe(false);
    await expect(assertWorkerToolCallAllowed(worker(), "chorus_pm_create_idea", {})).rejects.toBeInstanceOf(SwarmWorkerForbiddenError);
    await expect(assertWorkerToolCallAllowed(worker(), "", {})).rejects.toThrow(/this tool/);
    await assertWorkerToolCallAllowed(worker(), "chorus_swarm_progress", {});
    expect(scope.assert).not.toHaveBeenCalled();
    await assertWorkerToolCallAllowed(worker(), "chorus_get_proposal", { proposalUuid: "p1" });
    expect(scope.assert).toHaveBeenCalledWith(expect.anything(), "proposal", "p1");
  });
});
