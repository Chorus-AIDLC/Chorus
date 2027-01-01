// src/services/swarm-turn-payload.ts
// add-swarm-run-single-agent §3.2 — the server→daemon wire contract of one swarm worker
// attempt: `DaemonSessionTurn.operationPayload = { swarm: {...} }` on a `swarm_worker`
// turn in session `swarm:<workerUuid>:<attempt>`.
//
// The raw `chw_` token lives ONLY here, is delivered only to the owning connection
// (pending-turns is origin/target scoped and returns `operationPayload` only with
// `operationProtocol=1`), is nulled at ack and with every credential revocation
// (swarm-credential `scrubAttemptTokens`), and is redacted from every turn view
// (`redactSwarmTurnPayload`). Dependency-free on purpose:
// daemon-session.service imports it on every turn write.

import { z } from "zod";

export const SWARM_WORKER_TRIGGER = "swarm_worker" as const;

const id = z.string().min(1).max(100);

export const swarmTurnPayloadSchema = z.object({
  swarm: z.object({
    version: z.literal(1),
    runUuid: id,
    workerUuid: id,
    workerIndex: z.number().int().min(1),
    attempt: z.number().int().min(1),
    attemptUuid: id,
    sessionId: z.string().min(1).max(200),
    rootIdeaUuid: id,
    projectUuid: id,
    mode: z.enum(["readonly", "writable"]),
    baseSha: z.string().nullable(),
    branch: z.string().nullable(),
    writeScope: z.array(z.string()),
    reportExecutionCapability: z.literal(true).optional(),
    timeoutSec: z.number().int().positive(),
    budget: z.object({
      workerBudgetTokens: z.number().int().positive().nullable(),
      workerBudgetUsd: z.number().positive().nullable(),
    }).strict(),
    /** Raw worker credential until the daemon acks; null afterwards. */
    token: z.string().startsWith("chw_").nullable(),
  }).strict(),
}).strict();

export type SwarmTurnPayload = z.infer<typeof swarmTurnPayloadSchema>;

/** Validate a swarm turn payload against the session it is written to. */
export function validateSwarmTurnPayload(
  raw: unknown,
  session: { sessionId: string; directIdeaUuid: string | null },
): SwarmTurnPayload {
  const payload = swarmTurnPayloadSchema.parse(raw);
  const { swarm } = payload;
  if (
    swarm.sessionId !== session.sessionId ||
    swarm.sessionId !== `swarm:${swarm.workerUuid}:${swarm.attempt}` ||
    swarm.rootIdeaUuid !== session.directIdeaUuid
  ) {
    throw new Error("Swarm payload does not match its session");
  }
  return payload;
}

/** The same payload with the credential removed (ack scrubs it). */
export function scrubSwarmToken(raw: unknown): unknown {
  const parsed = swarmTurnPayloadSchema.safeParse(raw);
  if (!parsed.success) return raw;
  return { swarm: { ...parsed.data.swarm, token: null } };
}

/** True when the value is a swarm turn payload still carrying a (non-null) token. */
export function hasSwarmToken(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const swarm = (raw as { swarm?: unknown }).swarm;
  return !!swarm && typeof swarm === "object" && !Array.isArray(swarm) &&
    (swarm as { token?: unknown }).token !== null && (swarm as { token?: unknown }).token !== undefined;
}

/**
 * Any turn payload as it may be SHOWN (turn / session DTOs, transcripts, SSE): a swarm
 * payload's `token` is nulled without schema validation, so even a malformed payload never
 * leaks it. Only the daemon's own pending-turns read hands out the raw payload.
 */
export function redactSwarmTurnPayload<T>(raw: T): T {
  if (!hasSwarmToken(raw)) return raw;
  const payload = raw as unknown as { swarm: Record<string, unknown> };
  return { ...payload, swarm: { ...payload.swarm, token: null } } as unknown as T;
}
