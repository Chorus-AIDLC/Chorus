// src/app/api/api-keys/[uuid]/route.ts
// API Keys API - Revoke (ARCHITECTURE.md §5.1, §9.1)
// UUID-Based Architecture: All operations use UUIDs

import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext, isUser } from "@/lib/auth";
import { revokeApiKey } from "@/services/agent.service";

type RouteContext = { params: Promise<{ uuid: string }> };

// DELETE /api/api-keys/[uuid] - Revoke API Key
export const DELETE = withErrorHandler<{ uuid: string }>(
  async (request: NextRequest, context: RouteContext) => {
    const auth = await getAuthContext(request);
    if (!auth) {
      return errors.unauthorized();
    }

    // Only users can revoke API Keys
    if (!isUser(auth)) {
      return errors.forbidden("Only users can revoke API keys");
    }

    const { uuid } = await context.params;

    const apiKey = await prisma.apiKey.findFirst({
      where: { uuid, companyUuid: auth.companyUuid },
      select: { uuid: true, revokedAt: true },
    });

    if (!apiKey) {
      return errors.notFound("API Key");
    }

    if (apiKey.revokedAt) {
      return errors.badRequest("API Key is already revoked");
    }

    // Revokes the key, stops the swarm workers its agent executes and publishes the change.
    // Only the agent's owner (or a workspace admin, logged) may: anyone else gets 403 from
    // the in-transaction check and nothing is revoked.
    const revoked = await revokeApiKey(apiKey.uuid, { companyUuid: auth.companyUuid, userUuid: auth.actorUuid });
    if (!revoked) {
      return errors.notFound("API Key");
    }
    return success({ revoked: true });
  }
);
