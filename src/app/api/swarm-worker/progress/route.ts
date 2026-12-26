// src/app/api/swarm-worker/progress/route.ts
// add-swarm-run-single-agent §3.5 — POST { text, dedupeKey? } with the `chw_` worker token:
// one `progress` event on the run's log.

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success } from "@/lib/api-response";
import { readObject, requireWorker } from "@/lib/swarm-route";
import { progressNote } from "@/services/swarm-run.service";

export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireWorker(request);
  const body = await readObject(request);
  return success(await progressNote(auth, { text: body.text, dedupeKey: body.dedupeKey }));
});
