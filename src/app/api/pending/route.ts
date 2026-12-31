// src/app/api/pending/route.ts
// Pending Actions — the current user's open waits (openspec add-pending-actions-view D3).
// GET /api/pending?projectUuid=<uuid>&type=<type|group>[,...]

import { NextRequest } from "next/server";
import { withErrorHandler, parseQuery } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext, isUser } from "@/lib/auth";
import { getPendingActions, parsePendingTypes } from "@/services/pending-actions.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await getAuthContext(request);
  if (!auth) return errors.unauthorized();
  if (!isUser(auth)) return errors.forbidden("Pending actions are only available to users");

  const query = parseQuery(request);
  const types = parsePendingTypes(query.type);
  if (types === null) return errors.badRequest("Invalid type filter");

  const projectUuids = query.projectUuid ? [query.projectUuid] : undefined;
  const result = await getPendingActions(auth, { projectUuids, types });
  return success(result);
});
