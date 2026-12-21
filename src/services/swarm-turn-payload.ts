// src/services/swarm-turn-payload.ts
// add-swarm-run-single-agent §3.2 — the server→daemon wire contract of one swarm worker
// attempt: `DaemonSessionTurn.operationPayload = { swarm: {...} }` on a `swarm_worker`
// turn in session `swarm:<workerUuid>:<attempt>`.
//
// The raw `chw_` token lives ONLY here, is delivered only to the owning connection
// (pending-turns is origin/target scoped and returns `operationPayload` only with
// `operationProtocol=1`), and is nulled by `ackAttempt`. Dependency-free on purpose:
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
