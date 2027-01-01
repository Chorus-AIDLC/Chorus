import { ApiError, withErrorHandler } from "@/lib/api-handler";
import { isSwarmWorkerContext } from "@/lib/swarm-worker-guard";
import { success } from "@/lib/api-response";
import { readObject, requireAuth } from "@/lib/swarm-route";
import { acknowledgeStop } from "@/services/swarm-revocation.service";

export const POST = withErrorHandler<{ uuid: string }>(async (request, context) => {
  const auth = await requireAuth(request);
  if (auth.type !== "agent" || isSwarmWorkerContext(auth)) throw new ApiError("forbidden", "Agent key required", 403);
  const { uuid } = await context.params;
  const { outcome } = await readObject(request);
  return success(await acknowledgeStop(auth.companyUuid, auth.actorUuid, uuid, outcome));
});
