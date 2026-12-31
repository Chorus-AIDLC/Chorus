// src/mcp/tools/swarm-worker-guard.ts
// add-swarm-run-single-agent §3.3 — MCP side of the deny-by-default swarm worker guard.
// Installed by createMcpServer for a `chw_` context, it intercepts EVERY registerTool
// call (public, session, gated and future modules alike): a tool outside
// SWARM_WORKER_ALLOWED_TOOLS is never registered, and an allowed read tool is
// registered only when the agent holds its read bit and runs the `assertInSwarmScope`
// hook (a no-op since add-swarm-cross-agent-delegation §6: reads use the executor's
// project access) on every call before any other wrapper or the handler sees the arguments.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SWARM_WORKER_FORBIDDEN,
  SWARM_WORKER_READ_TOOLS,
  SwarmWorkerForbiddenError,
  isSwarmWorkerToolAllowed,
  type SwarmWorkerAuthContext,
} from "@/lib/swarm-worker-guard";
import { assertInSwarmScope } from "@/services/swarm-scope.service";

export function forbiddenToolResult(message: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: SWARM_WORKER_FORBIDDEN, status: 403, message }) }],
    isError: true,
  };
}

/** Whether a worker context may see this tool at all (allow-list + read permission). */
export function isToolExposedToWorker(name: string, auth: SwarmWorkerAuthContext): boolean {
  if (!isSwarmWorkerToolAllowed(name)) return false;
  const read = SWARM_WORKER_READ_TOOLS[name];
  return !read || auth.permissions.includes(read.permission);
}

/**
 * Pre-flight for the MCP route: reject (403) a `tools/call` the worker may not make,
 * before the transport runs any handler. Read calls are scope-checked here too.
 */
export async function assertWorkerToolCallAllowed(
  auth: SwarmWorkerAuthContext,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  if (!isToolExposedToWorker(name, auth)) {
    throw new SwarmWorkerForbiddenError(`A swarm worker may not call ${name || "this tool"}`);
  }
  const read = SWARM_WORKER_READ_TOOLS[name];
  if (read) await assertInSwarmScope(auth, read.entityType, args[read.uuidParam] as string);
}

export function enableSwarmWorkerGuard(server: McpServer, auth: SwarmWorkerAuthContext): void {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = function (name: string, config: unknown, handler: unknown) {
    if (!isToolExposedToWorker(name, auth)) return undefined;
    const read = SWARM_WORKER_READ_TOOLS[name];
    const originalHandler = handler as (params: Record<string, unknown>, extra: unknown) => Promise<unknown>;
    const guardedHandler = read
      ? async (params: Record<string, unknown>, extra: unknown) => {
          try {
            await assertInSwarmScope(auth, read.entityType, params?.[read.uuidParam] as string);
          } catch (error) {
            if (error instanceof SwarmWorkerForbiddenError) return forbiddenToolResult(error.message);
            throw error;
          }
          return originalHandler(params, extra);
        }
      : originalHandler;
    return originalRegisterTool(
      name,
      config as Parameters<typeof originalRegisterTool>[1],
      guardedHandler as Parameters<typeof originalRegisterTool>[2],
    );
  } as typeof server.registerTool;
}
