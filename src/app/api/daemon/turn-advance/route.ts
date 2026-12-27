// src/app/api/daemon/turn-advance/route.ts
// Daemon → server turn lifecycle advance (子1 — daemon-session-conversation).
//
// POST — the daemon advances the lifecycle of the turn it is executing
// (`pending → running → ended | interrupted`) on ONE of its OWN sessions. It identifies the turn by
// the session BUSINESS KEY (`sessionId` = the directIdeaUuid for an idea-anchored
// session, or the entity uuid for an ad-hoc one — the deterministic Claude session
// anchor the daemon already computes), NOT the server-side turn uuid, which the daemon
// never learns. The service resolves the agent's `(agentUuid, sessionId)` session and
// advances its most-recent turn through the single `advanceTurn` chokepoint (strict
// ordering + `transcript:{sessionUuid}` SSE publish enforced there).
//
// Auth mirrors the execution-state / transcript precedent EXACTLY: any valid auth
// context (notably an agent API key) is accepted, there is NO MCP tool and NO new
// permission bit, and the writable set is scoped to the caller's OWN sessions/turns by
// the service. The connectionUuid must belong to the authenticated agent (so the
// optional executionUuid linkage is resolved against a connection the agent owns); a
// connection or session the agent does not own (or that does not exist) yields 404 —
// never a 403 that would confirm another agent's resource exists.

import { NextRequest } from "next/server";
import { wakeErrorSchema } from "@/lib/daemon-wake-error";
import { z } from "zod";
import { withErrorHandler } from "@/lib/api-handler";
import { success, errors } from "@/lib/api-response";
import { getAuthContext } from "@/lib/auth";
import { connectionBelongsToAgent, EXECUTION_ENTITY_TYPES } from "@/services/daemon-execution.service";
import {
  TURN_STATUSES,
  DAEMON_REPORTABLE_INTERRUPT_REASONS,
  advanceTurnForWake,
} from "@/services/daemon-session.service";
import { normalizeTokenUsage, tokenUsageBodySchema } from "@/lib/token-usage-schema";
import { retryOnWriteConflict } from "@/lib/prisma-retry";
import { emitSwarmSessionUsageChanged } from "@/services/swarm-run.service";
import { recordTurnPlanLimits } from "@/services/plan-limit.service";

// Body: the connection reporting the advance, the session business key, the target
// status, and the OPTIONAL wake-triggering entity (for the weak executionUuid link).
// `startedAt`/`endedAt` are optional ISO-8601 strings (the service defaults them to the
// transition time for the running/terminal edges when omitted). `interruptedReason`
// MUST accompany `status = interrupted` (and only that status) — the reason column's
// "non-null iff interrupted" invariant is enforced at this boundary, not trusted to
// clients — and is restricted to the DAEMON-reportable subset (`user`/`crash`/
// `shutdown`): `offline` is the server reconcile's verdict about a dead daemon, which
// a daemon alive enough to report cannot truthfully claim.
const bodySchema = z
  .object({
    connectionUuid: z.string().min(1),
    sessionId: z.string().min(1),
    turnUuid: z.string().min(1).max(100).nullish(),
    wakeRecoveryProtocol: z.literal(1).optional(),
    admissionUuid: z.string().uuid().optional(),
    turnUuids: z.array(z.string().min(1).max(100)).min(1).optional(),
    backendSessionId: z.string().trim().min(1).max(200).nullish(),
    status: z.enum([...TURN_STATUSES]),
    // Number of same-session wakes the daemon coalesced into THIS batch (daemon-wake-
    // coalescing). Optional, defaults to 1 (a single, non-coalesced wake). Meaningful on the
    // running-transition: the service settles the next `coalescedCount − 1` pending turns of
    // the session to `merged`. Positive integer; a smaller/fractional value is a client bug.
    coalescedCount: z.number().int().min(1).default(1),
    entityType: z.enum([...EXECUTION_ENTITY_TYPES]).optional(),
    entityUuid: z.string().min(1).optional(),
    startedAt: z.coerce.date().nullish(),
    endedAt: z.coerce.date().nullish(),
    interruptedReason: z.enum([...DAEMON_REPORTABLE_INTERRUPT_REASONS]).nullish(),
    // Transcript-relay failure annotation (fix #444 follow-up): the daemon KNEW this turn's
    // transcript upload finally failed (retry exhausted / non-2xx / network) even though the
    // wake exited. Free-text cause (e.g. "transcript upload returned 502"); bounded so a
    // malformed/huge value can't bloat the row. Meaningful only on a terminal edge — the
    // service ignores it on → running.
    transcriptRelayError: z.string().min(1).max(500).nullish(),
    wakeError: wakeErrorSchema.nullish(),
    // Per-turn token usage (daemon-token-usage): the whole normalized TokenUsage object,
    // captured by the daemon from the Claude Code `result` envelope. Token fields are
    // non-negative ints (nullable — a backend fills only what it can report); `model` is a
    // bounded string; `source` names the producing backend. Meaningful only on a terminal
    // edge — the service persists it on → ended/interrupted and ignores it on → running.
    usage: tokenUsageBodySchema.nullish(),
    // Plan-limit snapshots; validated after the advance so a bad value never fails the turn.
    rateLimits: z.unknown().optional(),
  })
  .refine((b) => b.status === "interrupted" || b.interruptedReason == null, {
    message: "interruptedReason is only valid with status=interrupted",
    path: ["interruptedReason"],
  })
  .refine((b) => b.status !== "interrupted" || b.interruptedReason != null, {
    message: "interruptedReason is required with status=interrupted",
    path: ["interruptedReason"],
  })
  .refine((body) => body.wakeRecoveryProtocol !== 1 ||
    (!!body.turnUuid && !!body.admissionUuid && (body.status !== "running" || !!body.turnUuids)), {
    message: "Exact wake recovery requires turnUuid, admissionUuid and running turnUuids",
  })
  .refine((body) => !body.turnUuids || (body.wakeRecoveryProtocol === 1 &&
    new Set(body.turnUuids).size === body.turnUuids.length && body.turnUuids.includes(body.turnUuid ?? "")), {
    message: "Exact members must be unique and include the primary turn",
  })
  .refine((body) => !body.admissionUuid || body.wakeRecoveryProtocol === 1, {
    message: "admissionUuid requires wakeRecoveryProtocol=1",
  });

// POST /api/daemon/turn-advance — advance a turn's lifecycle by session business key.
export const POST = withErrorHandler(async (request: NextRequest) => {
  const auth = await getAuthContext(request);
  if (!auth) {
    return errors.unauthorized();
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return errors.badRequest("Invalid JSON body");
  }

  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return errors.validationError(parsed.error.flatten());
  }
  const {
    connectionUuid,
    sessionId,
    turnUuid,
    turnUuids,
    admissionUuid,
    wakeRecoveryProtocol,
    backendSessionId,
    status,
    coalescedCount,
    entityType,
    entityUuid,
    startedAt,
    endedAt,
    interruptedReason,
    transcriptRelayError,
    wakeError,
    usage,
    rateLimits,
  } = parsed.data;

  // Ownership fence: the connection must belong to the authenticated agent within its
  // company. A connection owned by another agent (or non-existent) is 404 — never 403
  // — so we never confirm another agent's connection exists. (Same posture as
  // execution-state POST.)
  const owns = await connectionBelongsToAgent(auth.companyUuid, auth.actorUuid, connectionUuid);
  if (!owns) {
    return errors.notFound("Connection");
  }

  // Workers and the main turn of a swarm run advance concurrently, so the Serializable
  // exact-wake advance can lose a write conflict (P2034). It rolled back, and a repeated
  // report for the SAME turnUuid is idempotent, so retry it (bounded, with backoff)
  // instead of surfacing a 500. Only retry when the report names its turn: the legacy
  // no-turnUuid path picks "the next pending turn", so a retry after a partial commit
  // there could advance a different turn.
  const advance = () => advanceTurnForWake({
    companyUuid: auth.companyUuid,
    agentUuid: auth.actorUuid,
    connectionUuid,
    sessionId,
    operationProtocol: request.nextUrl.searchParams.get("operationProtocol") === "1",
    researchMode: request.nextUrl.searchParams.get("researchProtocol") === "1" ? "isolated" : "legacy",
    turnUuid: turnUuid ?? undefined,
    ...(wakeRecoveryProtocol === 1 ? { wakeRecoveryProtocol, admissionUuid, turnUuids } : {}),
    backendSessionId: backendSessionId ?? undefined,
    status,
    coalescedCount,
    entityType: entityType ?? null,
    entityUuid: entityUuid ?? null,
    startedAt: startedAt ?? undefined,
    endedAt: endedAt ?? undefined,
    interruptedReason: interruptedReason ?? undefined,
    relayError: transcriptRelayError ?? undefined,
    wakeError: wakeError ?? undefined,
    usage: usage ? normalizeTokenUsage(usage) : undefined,
  });
  const result = turnUuid ? await retryOnWriteConflict(advance) : await advance();

  if (!result.ok) {
    if (result.reason === "invalid_operation_payload") {
      return errors.conflict("Invalid or unsupported operation payload; turn remains pending");
    }
    if (result.reason === "backend_session_conflict") {
      return errors.conflict("Backend session ID conflicts with the persisted value");
    }
    if (result.reason === "invalid_transition") {
      // The daemon reported a transition that is not the single legal forward edge
      // (e.g. a duplicate report). 409 conflict — surfaced, not silently swallowed.
      return errors.conflict(
        `Invalid turn transition ${result.from} → ${result.to}`,
      );
    }
    // 404 (not 403) — non-disclosure, indistinguishable from a non-existent session/turn.
    return errors.notFound("Turn");
  }

  if ((status === "ended" || status === "interrupted") && rateLimits != null) {
    await recordTurnPlanLimits({ companyUuid: auth.companyUuid, agentUuid: auth.actorUuid, turnUuid: result.turn.uuid, rateLimits });
  }
  // A swarm worker's usage lands here, usually after the run already completed: tell the
  // run's drawer / modal to re-read it.
  if (status !== "running") await emitSwarmSessionUsageChanged(auth.companyUuid, sessionId);

  return success({ turn: result.turn });
});
