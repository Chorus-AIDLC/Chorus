import { z } from "zod";
import { ApiError, withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireAuth } from "@/lib/swarm-route";
import { ackAttempt } from "@/services/swarm-dispatch.service";

const field = z.string().nullish();
const ack = z.object({
  connectionUuid: z.string().min(1), readonlyEnforcement: field, budgetEnforcement: field,
  credentialIsolation: field, executionCapability: field, startHead: field, cliVersion: field,
  worktree: z.object({ workerUuid: field, baseSha: field, branch: field, path: field }).nullish(),
}).passthrough();

export const POST = withErrorHandler<{ uuid: string }>(async (request, context) => {
  const auth = await requireAuth(request);
  const body = ack.safeParse(await readObject(request));
  if (!body.success) throw new ApiError("invalid_ack", "Invalid attempt ACK", 400);
  const { uuid } = await context.params;
  return success(await ackAttempt(auth, uuid, body.data));
});
