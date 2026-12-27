// GET /api/session-limits/activity — company-level audit entries for session limit changes.

import { NextRequest } from "next/server";
import { parsePagination, parseQuery, withErrorHandler } from "@/lib/api-handler";
import { errors, paginated } from "@/lib/api-response";
import { getAuthContext } from "@/lib/auth";
import { isSessionLimitAdmin, listSessionLimitActivity, SESSION_LIMIT_ACTIONS } from "@/services/session-limit.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await getAuthContext(request);
  if (!auth) return errors.unauthorized();
  if (!(await isSessionLimitAdmin(auth))) return errors.forbidden("Admin required");
  const requested = parseQuery(request).action;
  const action = SESSION_LIMIT_ACTIONS.find(a => a === requested);
  if (requested !== undefined && !action) {
    return errors.validationError({ action: `Must be one of ${SESSION_LIMIT_ACTIONS.join(", ")}` });
  }
  const { page, pageSize, skip, take } = parsePagination(request);
  const { activities, total } = await listSessionLimitActivity(auth.companyUuid, { skip, take, action });
  return paginated(activities.map(a => ({
    uuid: a.uuid, targetType: a.targetType, targetUuid: a.targetUuid,
    actor: { type: a.actorType, uuid: a.actorUuid },
    action: a.action, value: a.value, createdAt: a.createdAt.toISOString(),
  })), page, pageSize, total);
});
