// src/app/api/swarm-worker/context/route.ts
// add-swarm-run-single-agent §3.5 — GET with the `chw_` worker token: the attempt's assignment.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { requireWorker } from "@/lib/swarm-route";
import { getWorkerContext } from "@/services/swarm-run.service";

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireWorker(request);
  return success(await getWorkerContext(auth));
});
