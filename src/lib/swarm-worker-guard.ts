// src/lib/swarm-worker-guard.ts
// add-swarm-run-single-agent §3.3 — the deny-by-default guard for requests authenticated
// with a swarm worker token (`chw_`). A worker may only:
//   - call the worker tools (context / heartbeat / progress / deliver) of its own attempt;
//   - call the read tools in SWARM_WORKER_READ_TOOLS (each gated by one of the five `:read`
//     bits the worker context may carry), with its executor's full read access (any entity
//     the executor can read in a project its owner can access — the phase-1 root-Idea
//     subtree restriction was lifted by add-swarm-cross-agent-delegation §6).
// Everything else — every other MCP tool and every REST route outside
// `/api/swarm-worker/*` — is rejected with 403 `swarm_worker_forbidden`. The allow-lists
// below are the ONLY way in, so a newly added tool or route is denied by default.
//
// Dependency-free on purpose (no Prisma, no services): `src/lib/auth.ts` and the MCP
// route import it on every request.

import { NextResponse } from "next/server";
import { ApiError } from "./api-handler";
import type { Permission } from "@/lib/authz/types";
import type { AgentAuthContext, AuthContext, SwarmWorkerDescriptor } from "@/types/auth";

export const SWARM_WORKER_FORBIDDEN = "swarm_worker_forbidden";

export class SwarmWorkerForbiddenError extends ApiError {
  constructor(message = "This operation is not available to a swarm worker") {
    super(SWARM_WORKER_FORBIDDEN, message, 403);
    this.name = "SwarmWorkerForbiddenError";
  }
}

/** Worker tools (implemented in src/mcp/tools/swarm.ts). Authorised by the attempt binding, not by a permission bit. */
export const SWARM_WORKER_TOOLS = [
  "chorus_swarm_worker_context",
  "chorus_swarm_heartbeat",
  "chorus_swarm_progress",
  "chorus_swarm_deliver",
] as const;

export type SwarmScopeEntityType = "idea" | "proposal" | "task" | "document";

export interface SwarmWorkerReadTool {
  entityType: SwarmScopeEntityType;
  /** The tool argument carrying the entity uuid. */
  uuidParam: string;
  /** The executing agent must hold this read bit. */
  permission: Permission;
}

/** Read tools a worker may call; each call runs the `assertInSwarmScope` hook (currently a no-op) and the normal project-access check. */
export const SWARM_WORKER_READ_TOOLS: Readonly<Record<string, SwarmWorkerReadTool>> = {
  chorus_get_task: { entityType: "task", uuidParam: "taskUuid", permission: "task:read" },
  chorus_get_document: { entityType: "document", uuidParam: "documentUuid", permission: "document:read" },
  chorus_get_idea: { entityType: "idea", uuidParam: "ideaUuid", permission: "idea:read" },
  chorus_get_proposal: { entityType: "proposal", uuidParam: "proposalUuid", permission: "proposal:read" },
};

/** The complete MCP surface of a worker. */
export const SWARM_WORKER_ALLOWED_TOOLS: readonly string[] = [
  ...SWARM_WORKER_TOOLS,
  ...Object.keys(SWARM_WORKER_READ_TOOLS),
];

/** Permission bits a worker context can ever carry (agent permissions ∩ these). */
export const SWARM_WORKER_READ_PERMISSIONS: readonly Permission[] = [
  "idea:read", "proposal:read", "document:read", "task:read", "project:read",
];

/** REST surface of a worker (implemented by Task 3). */
export const SWARM_WORKER_ROUTE_PREFIX = "/api/swarm-worker";

export type SwarmWorkerAuthContext = AgentAuthContext & { swarmWorker: SwarmWorkerDescriptor };

export function isSwarmWorkerContext(auth: AuthContext | null | undefined): auth is SwarmWorkerAuthContext {
  return !!auth && auth.type === "agent" && !!(auth as AgentAuthContext).swarmWorker;
}

export function isSwarmWorkerToolAllowed(name: string): boolean {
  return SWARM_WORKER_ALLOWED_TOOLS.includes(name);
}

export function isSwarmWorkerRoute(pathname: string): boolean {
  return pathname === SWARM_WORKER_ROUTE_PREFIX || pathname.startsWith(`${SWARM_WORKER_ROUTE_PREFIX}/`);
}

/** Central REST gate, applied by `getAuthContext`: a worker reaches only `/api/swarm-worker/*`. */
export function assertSwarmWorkerRouteAllowed(auth: AuthContext, pathname: string): void {
  if (isSwarmWorkerContext(auth) && !isSwarmWorkerRoute(pathname)) {
    throw new SwarmWorkerForbiddenError(`A swarm worker may not call ${pathname}`);
  }
}

/** Explicit per-route helper for handlers that must never run for a worker. */
export function requireNotSwarmWorker(auth: AuthContext, operation = "this operation"): void {
  if (isSwarmWorkerContext(auth)) throw new SwarmWorkerForbiddenError(`A swarm worker may not perform ${operation}`);
}

/** The worker-denial response for routes not wrapped by `withErrorHandler`; null for any other error. */
export function swarmWorkerForbiddenResponse(error: unknown): NextResponse | null {
  if (!(error instanceof SwarmWorkerForbiddenError)) return null;
  return NextResponse.json(
    { success: false, error: { code: error.code, message: error.message } },
    { status: 403 },
  );
}

export interface McpToolCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * Extract the `tools/call` requests from a JSON-RPC body (single message or batch).
 * Anything unparseable yields no calls; the MCP transport then rejects the body itself.
 */
export function extractMcpToolCalls(bodyText: string): McpToolCall[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const calls: McpToolCall[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const { method, params } = message as { method?: unknown; params?: unknown };
    if (method !== "tools/call" || !params || typeof params !== "object") continue;
    const { name, arguments: args } = params as { name?: unknown; arguments?: unknown };
    calls.push({
      name: typeof name === "string" ? name : "",
      args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
    });
  }
  return calls;
}
