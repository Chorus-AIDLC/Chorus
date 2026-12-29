// src/app/api/swarm-runs/executors/route.ts
// add-swarm-cross-agent-delegation §8 — GET ?targetType=&targetUuid=&mode=&runUuid=&candidateAgentUuids=&kinds= :
// the REST twin of chorus_swarm_list_executors. The service admits only the target's main
// agent or that agent's owner (the swarm request form's "Agents" multi-select).
// `candidateAgentUuids` and `kinds` are comma-separated; an empty or `default` kind entry is
// the mode default (e.g. `kinds=research,,review`).

import { NextRequest } from "next/server";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { requireAgentBit, requireAuth } from "@/lib/swarm-route";
import { listSwarmExecutors } from "@/services/swarm-executor.service";
import type { SwarmWorkerKind } from "@/services/swarm-run.types";

const list = (value: string | null) => (value === null ? null : value.split(",").map((entry) => entry.trim()));

export const GET = withErrorHandler(async (request: NextRequest) => {
  const auth = await requireAuth(request);
  requireAgentBit(auth, "task:write");
  const params = request.nextUrl.searchParams;
  const targetType = params.get("targetType");
  const targetUuid = params.get("targetUuid");
  const runUuid = params.get("runUuid");
  const mode = params.get("mode") ?? undefined;
  if (!runUuid && (!targetType || !targetUuid)) return errors.badRequest("targetType and targetUuid (or runUuid) are required");
  if (mode !== undefined && mode !== "readonly" && mode !== "writable") return errors.badRequest("mode must be readonly or writable");
  const candidateAgentUuids = list(params.get("candidateAgentUuids"))?.filter((uuid) => uuid !== "") ?? null;
  const kinds = list(params.get("kinds"))?.map((kind) => (kind === "" || kind === "default" ? null : kind as SwarmWorkerKind)) ?? null;
  return success(await listSwarmExecutors(auth, { targetType, targetUuid, runUuid, mode, candidateAgentUuids, kinds }));
});
