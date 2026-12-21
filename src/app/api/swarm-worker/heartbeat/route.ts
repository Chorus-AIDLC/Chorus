// src/app/api/swarm-worker/heartbeat/route.ts
// add-swarm-run-single-agent §3.5 — POST with the `chw_` worker token (the daemon calls it
// every 30 s on the child's behalf): refresh the attempt's lastHeartbeatAt. Not an event.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { requireWorker } from "@/lib/swarm-route";
import { heartbeat } from "@/services/swarm-run.service";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireWorker(request);
  return success(await heartbeat(auth));
});
