// src/app/api/mcp/route.ts
// Stateless MCP HTTP Endpoint — each request creates a fresh server+transport.
// No session state, no caching. Supports horizontal scaling natively.

import { NextRequest, NextResponse } from "next/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "@/mcp/server";
import { extractApiKey, validateApiKey } from "@/lib/api-key";
import { getProjectUuidsByGroup } from "@/services/project.service";
import { getGroupAccess } from "@/services/project-group-access.service";
import { accessibleProjectUuids } from "@/services/project-access.service";
import type { AgentAuthContext, AgentRole } from "@/types/auth";
import { computeEffectivePermissions } from "@/lib/authz/permissions";
import logger from "@/lib/logger";
import {
  SWARM_WORKER_FORBIDDEN,
  SWARM_WORKER_TOOLS,
  SwarmWorkerForbiddenError,
  extractMcpToolCalls,
} from "@/lib/swarm-worker-guard";
import { WORKER_TOKEN_PREFIX, recordStaleRejection, validateWorkerToken } from "@/services/swarm-credential.service";
import { assertWorkerToolCallAllowed } from "@/mcp/tools/swarm-worker-guard";

const mcpLogger = logger.child({ module: "mcp" });

function forbidden(error: SwarmWorkerForbiddenError) {
  return NextResponse.json(
    { success: false, error: { code: SWARM_WORKER_FORBIDDEN, message: error.message } },
    { status: 403 },
  );
}

/**
 * A `chw_` request. A stale credential calling a worker tool leaves one metadata-only
 * `delivery_rejected_stale` event per tool; any stale / unknown token is 401. A call to
 * anything outside the worker allow-list, or a read outside the run's scope, is an
 * HTTP 403 before the transport runs; the per-request server additionally registers
 * only the allow-listed tools (createMcpServer + enableSwarmWorkerGuard).
 */
async function handleWorkerRequest(request: NextRequest, token: string): Promise<Response> {
  const bodyText = await request.clone().text();
  const calls = extractMcpToolCalls(bodyText);
  const result = await validateWorkerToken(token);
  if (!result) {
    return NextResponse.json({ error: "Invalid worker token" }, { status: 401 });
  }
  if ("stale" in result) {
    const workerTools = new Set(calls.map((call) => call.name).filter((name) => (SWARM_WORKER_TOOLS as readonly string[]).includes(name)));
    for (const name of workerTools) {
      await recordStaleRejection(result.stale, {
        endpoint: `mcp:${name}`,
        bodyBytes: Buffer.byteLength(bodyText),
        reason: result.reason,
      });
    }
    return NextResponse.json({ error: "Worker token is no longer valid" }, { status: 401 });
  }
  const auth = result.ok;
  try {
    for (const call of calls) await assertWorkerToolCallAllowed(auth, call.name, call.args);
  } catch (error) {
    if (error instanceof SwarmWorkerForbiddenError) return forbidden(error);
    throw error;
  }
  const transport = new WebStandardStreamableHTTPServerTransport({});
  const server = createMcpServer(auth);
  await server.connect(transport);
  return transport.handleRequest(request);
}

// POST /api/mcp - MCP HTTP Endpoint
export async function POST(request: NextRequest) {
  try {
    // Validate API Key
    const authHeader = request.headers.get("authorization");
    const apiKey = extractApiKey(authHeader);

    if (!apiKey) {
      return NextResponse.json(
        { error: "Missing or invalid API key" },
        { status: 401 }
      );
    }

    // Swarm worker token: only the worker allow-list, never the agent's full surface.
    if (apiKey.startsWith(WORKER_TOKEN_PREFIX)) {
      // Awaited inside the try: a rejection gets the logged, structured 500 below.
      return await handleWorkerRequest(request, apiKey);
    }

    const validation = await validateApiKey(apiKey);
    if (!validation.valid || !validation.agent) {
      return NextResponse.json(
        { error: validation.error || "Invalid API key" },
        { status: 401 }
      );
    }

    // Build auth context (UUID-based)
    // Priority: X-Chorus-Project-Group > X-Chorus-Project
    let projectUuids: string[] | undefined;

    const projectGroupUuid = request.headers.get("x-chorus-project-group");
    const projectHeader = request.headers.get("x-chorus-project");

    if (!projectGroupUuid && projectHeader) {
      projectUuids = projectHeader.split(",").map((s) => s.trim()).filter(Boolean);
    }

    const effective = computeEffectivePermissions(
      validation.agent.roles,
      validation.agent.permissions,
    );
    const auth: AgentAuthContext = {
      type: "agent",
      companyUuid: validation.agent.companyUuid,
      actorUuid: validation.agent.uuid,
      roles: validation.agent.roles as AgentRole[],
      permissions: Array.from(effective),
      ownerUuid: validation.agent.ownerUuid ?? undefined,
      agentName: validation.agent.name,
      projectUuids,
    };
    if (projectGroupUuid) {
      const access = await getGroupAccess(auth, projectGroupUuid);
      if (!access.group) {
        return NextResponse.json({ error: "Project group not found" }, { status: 404 });
      }
      const [children, accessible] = await Promise.all([
        getProjectUuidsByGroup(auth.companyUuid, projectGroupUuid),
        accessibleProjectUuids(auth),
      ]);
      const visible = new Set(accessible);
      auth.projectUuids = children.filter((uuid) => visible.has(uuid));
    }

    // Stateless: fresh server+transport per request, no session state
    const transport = new WebStandardStreamableHTTPServerTransport({});
    const server = createMcpServer(auth);
    await server.connect(transport);

    const response = await transport.handleRequest(request);
    return response;
  } catch (error) {
    mcpLogger.error({ err: error }, "MCP endpoint error");
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

// DELETE /api/mcp - No sessions to close in stateless mode
export async function DELETE() {
  return new Response(null, { status: 405 });
}

// OPTIONS - CORS Preflight
export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, mcp-session-id, mcp-protocol-version",
    },
  });
}
