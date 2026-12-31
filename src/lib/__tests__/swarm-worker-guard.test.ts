import { describe, expect, it } from "vitest";
import {
  SWARM_WORKER_ALLOWED_TOOLS,
  SWARM_WORKER_READ_PERMISSIONS,
  SwarmWorkerForbiddenError,
  assertSwarmWorkerRouteAllowed,
  extractMcpToolCalls,
  isSwarmWorkerContext,
  isSwarmWorkerRoute,
  isSwarmWorkerToolAllowed,
  requireNotSwarmWorker,
  swarmWorkerForbiddenResponse,
} from "@/lib/swarm-worker-guard";
import type { AgentAuthContext, AuthContext } from "@/types/auth";

const agent: AgentAuthContext = {
  type: "agent", companyUuid: "c", actorUuid: "a", roles: [], permissions: ["task:read"], agentName: "Clay",
};
const worker: AgentAuthContext = {
  ...agent,
  swarmWorker: { runUuid: "r", workerUuid: "w", attempt: 1, workerIndex: 1, credentialUuid: "k", rootIdeaUuid: "i", projectUuid: "p" },
};
const user = { type: "user", companyUuid: "c", actorUuid: "u" } as AuthContext;

describe("swarm-worker-guard", () => {
  it("allows exactly the four worker tools and four read tools", () => {
    expect([...SWARM_WORKER_ALLOWED_TOOLS].sort()).toEqual([
      "chorus_get_document", "chorus_get_idea", "chorus_get_proposal", "chorus_get_task",
      "chorus_swarm_deliver", "chorus_swarm_heartbeat", "chorus_swarm_progress", "chorus_swarm_worker_context",
    ]);
    expect(isSwarmWorkerToolAllowed("chorus_get_task")).toBe(true);
    expect(isSwarmWorkerToolAllowed("chorus_admin_verify_task")).toBe(false);
    expect(isSwarmWorkerToolAllowed("chorus_swarm_propose_plan")).toBe(false);
    expect(SWARM_WORKER_READ_PERMISSIONS.every((p) => p.endsWith(":read"))).toBe(true);
  });

  it("recognises worker contexts only", () => {
    expect(isSwarmWorkerContext(worker)).toBe(true);
    expect(isSwarmWorkerContext(agent)).toBe(false);
    expect(isSwarmWorkerContext(user)).toBe(false);
    expect(isSwarmWorkerContext(null)).toBe(false);
    expect(isSwarmWorkerContext({ ...user, swarmWorker: worker.swarmWorker } as AuthContext)).toBe(false);
  });

  it("limits a worker to /api/swarm-worker/* and leaves other actors alone", () => {
    expect(isSwarmWorkerRoute("/api/swarm-worker")).toBe(true);
    expect(isSwarmWorkerRoute("/api/swarm-worker/deliver")).toBe(true);
    expect(isSwarmWorkerRoute("/api/swarm-workers")).toBe(false);
    expect(isSwarmWorkerRoute("/api/swarm-runs")).toBe(false);
    expect(() => assertSwarmWorkerRouteAllowed(worker, "/api/swarm-worker/heartbeat")).not.toThrow();
    expect(() => assertSwarmWorkerRouteAllowed(worker, "/api/tasks/x")).toThrow(SwarmWorkerForbiddenError);
    expect(() => assertSwarmWorkerRouteAllowed(agent, "/api/tasks/x")).not.toThrow();
    expect(() => assertSwarmWorkerRouteAllowed(user, "/api/tasks/x")).not.toThrow();
  });

  it("requireNotSwarmWorker throws a 403 swarm_worker_forbidden for workers only", () => {
    expect(() => requireNotSwarmWorker(agent)).not.toThrow();
    expect(() => requireNotSwarmWorker(worker, "verify")).toThrow(/may not perform verify/);
    try {
      requireNotSwarmWorker(worker);
    } catch (error) {
      expect(error).toMatchObject({ code: "swarm_worker_forbidden", status: 403, message: expect.stringContaining("this operation") });
    }
    expect(new SwarmWorkerForbiddenError().message).toMatch(/not available to a swarm worker/);
  });

  it("maps only the worker denial to a 403 response", async () => {
    expect(swarmWorkerForbiddenResponse(new Error("x"))).toBeNull();
    const response = swarmWorkerForbiddenResponse(new SwarmWorkerForbiddenError("no"))!;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: { code: "swarm_worker_forbidden", message: "no" } });
  });

  it("extracts tools/call requests from single and batch JSON-RPC bodies", () => {
    expect(extractMcpToolCalls("not json")).toEqual([]);
    expect(extractMcpToolCalls("null")).toEqual([]);
    expect(extractMcpToolCalls(JSON.stringify({ jsonrpc: "2.0", method: "tools/list" }))).toEqual([]);
    expect(extractMcpToolCalls(JSON.stringify({ method: "tools/call" }))).toEqual([]);
    expect(extractMcpToolCalls(JSON.stringify({ method: "tools/call", params: { name: "a", arguments: { x: 1 } } })))
      .toEqual([{ name: "a", args: { x: 1 } }]);
    expect(extractMcpToolCalls(JSON.stringify([
      7,
      { method: "tools/call", params: { name: 3, arguments: [1] } },
      { method: "tools/call", params: { name: "b" } },
    ]))).toEqual([{ name: "", args: {} }, { name: "b", args: {} }]);
  });
});
