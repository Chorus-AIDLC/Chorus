// src/app/api/swarm-worker/deliver/route.ts
// add-swarm-run-single-agent §3.5 — POST { outcome, summary, detail?, commitSha?, dedupeKey }
// with the `chw_` worker token: the attempt's result. Accepted only from the worker's
// current attempt; anything else is stored as late.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireWorker } from "@/lib/swarm-route";
import { deliverAsWorker, type SwarmDeliveryInput } from "@/services/swarm-run.service";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireWorker(request);
  const body = await readObject(request);
  return success(await deliverAsWorker(auth, body as unknown as SwarmDeliveryInput));
});
