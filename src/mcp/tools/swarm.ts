// src/mcp/tools/swarm.ts
// add-swarm-run-single-agent §3.4 — swarm MCP tools.
//
// Main-agent tools are permission-gated (see permission-map.ts) and additionally
// authorised by the service (the caller must be the run's / target's main agent, or a
// project reader for the read tools). There is deliberately NO agent-side start or
// confirm of a plan: a run starts only through a user action — a started plan card, a
// confirmation, or a goal request the main agent then launches (chorus_swarm_launch).
//
// Worker tools exist only for a `chw_` worker context; they are authorised by the
// credential's attempt binding, not by a permission bit (swarm-worker-guard allow-list).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentAuthContext } from "@/types/auth";
import { ApiError } from "@/lib/api-handler";
import { isSwarmWorkerContext } from "@/lib/swarm-worker-guard";
import * as swarm from "@/services/swarm-run.service";
import { listSwarmExecutors } from "@/services/swarm-executor.service";
import { registerPermissionedTool } from "./register-helpers";
import { enforceToolClassification } from "./collection-contract";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Run a service call; a typed API error becomes an MCP error result (code + status). */
async function call(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    if (error instanceof ApiError) {
      return {
        content: [{ type: "text", text: JSON.stringify({ error: error.code, status: error.status, message: error.message }) }],
        isError: true,
      };
    }
    throw error;
  }
}

const targetType = z.enum(["task", "proposal", "idea"]).describe("Entity the swarm run attaches to");
const planSchema = z.record(z.string(), z.unknown()).describe(
  "Plan card: {goal, mode: readonly|writable, maxWorkers, workerTimeoutSec, maxAttemptsPerWorker?, dispatchWaitSec?, " +
    "budgetTokens?, workerBudgetTokens?, workerBudgetUsd?, baseSha? (writable), candidateAgentUuids?, " +
    "workers: [{goal, expectedOutput, input?, writeScope? (writable), executorAgentUuid?, kind?: research|development|review}]}. " +
    "executorAgentUuid (default: you) must share your owner and be in the run's candidate pool.",
);

export function registerSwarmTools(server: McpServer, auth: AgentAuthContext): void {
  server = enforceToolClassification(server);

  // ===== Main agent =====

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_propose_plan", {
    description:
      "Propose a swarm plan (parallel swarm workers, run by you or delegated to same-owner executors) on a Task, Idea or Proposal you own. " +
      "The run waits in pending_confirmation until a human confirms it; nothing is dispatched before that. " +
      "Pass an idempotencyKey so a retried call returns the same run. A writable plan fails writable_requires_yolo " +
      "when your only swarm-capable daemon runs in chorus mode (readonly workers only).",
    inputSchema: z.object({
      targetType,
      targetUuid: z.string().describe("Target UUID"),
      plan: planSchema,
      idempotencyKey: z.string().min(8).max(200).optional()
        .describe("Optional key (8-200 chars): a retry with the same key returns the same pending run"),
    }),
  }, async ({ targetType: type, targetUuid, plan, idempotencyKey }) =>
    call(() => swarm.proposePlan(auth, { targetType: type, targetUuid, plan, idempotencyKey })));

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_list_executors", {
    description:
      "Read-only: the agents you may delegate swarm workers to on a target you own (your owner's agents), each with " +
      "teamRoles, eligible, readPermissions, online, swarmCapable, writableCapable, load and inDefaultPool, plus teamState " +
      "(none | active | paused) and a per-kind (research | development | review) recommendation for ONE worker " +
      "(null with no Team). Pass runUuid (a goal request or pending plan) or candidateAgentUuids to recommend within " +
      "that pool, and kinds (one per planned worker, in order) to get workers[]: per-worker picks with in-plan load " +
      "accounting. Never copy one recommendation into many workers (that skips load balancing): use workers[] or " +
      "simply leave executors empty — the server fills empty workers the same way at propose / launch.",
    inputSchema: z.object({
      targetType: targetType.optional().describe("Entity the swarm run attaches to (optional with runUuid)"),
      targetUuid: z.string().optional().describe("Target UUID (optional with runUuid)"),
      runUuid: z.string().optional()
        .describe("Preview within this run's pool, mode and fixed place (e.g. the requested run from a swarm_requested wake)"),
      mode: z.enum(["readonly", "writable"]).optional()
        .describe("Run mode for the capability checks (default: the run's mode, else readonly)"),
      candidateAgentUuids: z.array(z.string().uuid()).max(swarm.MAX_CANDIDATE_INPUT).optional()
        .describe("Preview within this pool (you are always added; a requested run's pool can only be narrowed)"),
      kinds: z.array(z.enum(["research", "development", "review"]).nullable()).min(1).max(8).optional()
        .describe("The planned workers' kinds in order (null = mode default); returns workers[] with in-plan load accounting"),
    }),
  }, async ({ targetType: type, targetUuid, runUuid, mode, candidateAgentUuids, kinds }) =>
    call(() => listSwarmExecutors(auth, { targetType: type, targetUuid, runUuid, mode, candidateAgentUuids, kinds })));

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_update_plan", {
    description:
      "Edit a swarm plan still awaiting confirmation (bumps planVersion; widening it requires re-confirmation). " +
      "A worker whose executorAgentUuid is omitted (or unchanged) keeps its current executor, source and reason; " +
      "pass null to move it back to you.",
    inputSchema: z.object({ runUuid: z.string().describe("Swarm run UUID"), plan: planSchema }),
  }, async ({ runUuid, plan }) => call(() => swarm.updatePlan(auth, runUuid, plan)));

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_launch", {
    description:
      "Launch a swarm goal request (status requested) that a human submitted on a target you own, after a " +
      "swarm_requested wake. The request is the authorisation: the run goes to running and dispatches with no " +
      "further confirmation. The budget comes from the requested tier — budget fields in the plan are ignored. " +
      "Idempotent: a repeat returns the same run. Decline instead with chorus_swarm_cancel and a reason. " +
      "A writable plan fails writable_requires_yolo when your only swarm-capable daemon runs in chorus mode.",
    inputSchema: z.object({ runUuid: z.string().describe("Swarm run UUID (from the swarm_requested wake)"), plan: planSchema }),
  }, async ({ runUuid, plan }) => call(() => swarm.launchRequestedRun(auth, runUuid, plan)));

  registerPermissionedTool(server, auth, "task:read", "chorus_swarm_get_run", {
    description: "Get a swarm run: workers, attempts, deliveries and known vs unreported usage.",
    inputSchema: z.object({ runUuid: z.string().describe("Swarm run UUID") }),
  }, async ({ runUuid }) => call(() => swarm.getRun(auth, runUuid)));

  registerPermissionedTool(server, auth, "task:read", "chorus_swarm_list_events", {
    description: "List a swarm run's events with seq > afterSeq, in order (max 500).",
    inputSchema: z.object({
      runUuid: z.string().describe("Swarm run UUID"),
      afterSeq: z.number().int().min(0).optional().describe("Return events after this seq (default 0)"),
      limit: z.number().int().min(1).max(swarm.MAX_EVENT_PAGE).optional().describe("Max events (default 200)"),
    }),
  }, async ({ runUuid, afterSeq, limit }) =>
    call(async () => {
      const events = await swarm.listEvents(auth, runUuid, afterSeq ?? 0, limit ?? 200);
      return { events, lastSeq: events.at(-1)?.seq ?? afterSeq ?? 0 };
    }));

  registerPermissionedTool(server, auth, "task:read", "chorus_swarm_get_deliveries", {
    description: "List a swarm run's deliveries (accepted and late) for aggregation.",
    inputSchema: z.object({ runUuid: z.string().describe("Swarm run UUID") }),
  }, async ({ runUuid }) => call(async () => ({ deliveries: await swarm.listDeliveries(auth, runUuid) })));

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_cancel", {
    description:
      "Cancel a swarm run you own, or only one of its workers (workerUuid). On a requested goal request this " +
      "declines it (default reason declined_by_agent) and notifies the requesting user.",
    inputSchema: z.object({
      runUuid: z.string().describe("Swarm run UUID"),
      workerUuid: z.string().optional().describe("Cancel only this worker"),
      reason: z.string().max(500).optional().describe("Cancellation reason"),
    }),
  }, async ({ runUuid, workerUuid, reason }) =>
    call(async () => {
      if (!workerUuid) return swarm.cancelRun(auth, runUuid, { reason });
      const run = await swarm.getRun(auth, runUuid);
      if (!run.workers.some((worker) => worker.uuid === workerUuid)) throw new swarm.SwarmError("not_found", "Swarm worker not found");
      return swarm.cancelWorker(auth, workerUuid);
    }));

  registerPermissionedTool(server, auth, "task:write", "chorus_swarm_finalize", {
    description:
      "Finalize an aggregating swarm run: status completed | partially_failed | failed, a summary whose every " +
      "item links an accepted delivery + attempt (+ commit sha for writable runs), and, for a writable run, the " +
      "merged workers with the SHA you merged: merged [{ workerUuid, sha }], where sha is the delivery's verifiedSha " +
      "(merge that SHA with git merge --no-ff <verifiedSha>, never the branch tip).",
    inputSchema: z.object({
      runUuid: z.string().describe("Swarm run UUID"),
      status: z.enum(["completed", "partially_failed", "failed"]),
      summary: z.array(z.object({
        text: z.string(),
        deliveryUuid: z.string(),
        attempt: z.number().int().min(1),
        sha: z.string().optional(),
      })),
      merged: z.array(z.object({
        workerUuid: z.string(),
        sha: z.string().describe("The full 40-hex SHA you merged; must equal the accepted delivery's verifiedSha"),
      })).optional().describe("Writable: the workers whose verified commit you merged, each with that SHA"),
      mergedWorkerUuids: z.array(z.string()).optional()
        .describe("Deprecated, readonly runs only (a writable run must use merged). Rejected for writable runs."),
      conflicts: z.array(z.object({
        workerUuid: z.string(),
        files: z.array(z.string()).optional().describe("Conflicting file paths"),
        detail: z.string().optional().describe("What conflicted and what you did (e.g. merge aborted, branch kept)"),
      })).optional().describe("Writable: workers whose branch could not be merged. Each is logged as a `conflict` run event; do not also list them in merged."),
      confirmRevokedMerge: z.boolean().optional().describe(
        "Required to list a worker whose executor was revoked (revokedBranch = true, branch retained) in merged; " +
        "without it finalize fails 409 revoked_merge_unconfirmed. The flag alone is not enough: the server also " +
        "requires the main agent's owner to have allowed the merge in the UI (a revoked_merge_authorized run event " +
        "for the branch's daemon-verified SHA, also posted as a comment naming that SHA), and the merged sha must " +
        "equal it; else 409 revoked_branch_unverified / revoked_merge_unauthorized and the branch stays retained.",
      ),
    }),
  }, async ({ runUuid, status, summary, merged, mergedWorkerUuids, conflicts, confirmRevokedMerge }) =>
    call(() => swarm.finalizeRun(auth, runUuid, {
      status, summary, merged: merged ?? [], mergedWorkerUuids: mergedWorkerUuids ?? [], conflicts: conflicts ?? [],
      confirmRevokedMerge: confirmRevokedMerge ?? false,
    })));

  // ===== Worker (chw_ credential only) =====

  if (!isSwarmWorkerContext(auth)) return;
  const worker = auth;

  server.registerTool("chorus_swarm_worker_context", {
    description: "Your server-asserted identity (main agent, executor, delegation and assignment source) and swarm assignment: run goal, shard goal and input, expected output, mode, write scope, limits.",
    inputSchema: z.object({}),
  }, async () => call(() => swarm.getWorkerContext(worker)));

  server.registerTool("chorus_swarm_heartbeat", {
    description: "Optional liveness ping for your attempt (the daemon already heartbeats every 30 s).",
    inputSchema: z.object({}),
  }, async () => call(() => swarm.heartbeat(worker)));

  server.registerTool("chorus_swarm_progress", {
    description: "Post a short progress note to the swarm run's message board.",
    inputSchema: z.object({
      text: z.string().min(1).max(swarm.MAX_PROGRESS_CHARS),
      dedupeKey: z.string().max(200).optional(),
    }),
  }, async ({ text, dedupeKey }) => call(() => swarm.progressNote(worker, { text, dedupeKey })));

  server.registerTool("chorus_swarm_deliver", {
    description:
      "Deliver your shard's result exactly once: outcome succeeded | failed, a summary, optional structured detail, " +
      "and a stable dedupeKey (a retry with the same key counts once). A succeeded writable delivery MUST pass commitSha (your " +
      "branch head, `git rev-parse HEAD`, after committing) and descendsFromStartHead: true only when " +
      "`git merge-base --is-ancestor \"$CHORUS_SWARM_START_HEAD\" <commitSha>` exits 0; the daemon re-verifies that commit after " +
      "you exit. A failed writable delivery may omit commitSha — never commit broken work just to have one.",
    inputSchema: z.object({
      outcome: z.enum(["succeeded", "failed"]),
      summary: z.string().min(1).max(20_000),
      detail: z.unknown().optional(),
      commitSha: z.string().optional(),
      descendsFromStartHead: z.boolean().optional(),
      dedupeKey: z.string().min(1).max(200),
    }),
  }, async (input) => call(() => swarm.deliverAsWorker(worker, input)));
}
