// src/services/swarm-run.service.ts
// add-swarm-run-single-agent design §3.1 — the SINGLE WRITER of swarm state.
//
// Every mutation runs in one `prisma.$transaction` that:
//   1. locks the run row (`lockRun`: a no-op UPDATE, so concurrent mutations of the same
//      run serialize and every later read in the transaction sees committed state);
//   2. checks the edge through `assertTransition`;
//   3. updates the rows with a CONDITIONAL write (`updateMany … where status = from`);
//   4. appends a `SwarmRunEvent` via `appendEvent` (run-scoped gapless `seq`, unique
//      `dedupeKey` — a duplicate key is an idempotent success returning the stored event);
// and emits `eventBus.emitChange({entityType: "swarm_run"})` only AFTER the commit.
//
// Later tasks plug in through injected hooks (`setSwarmRunHooks`): credential revoke
// (Task 2, wired by default to swarm-credential.service), interrupt control + dispatch
// (Task 3, no-ops by default).

import crypto, { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { parseSessionAnchor } from "@/lib/session-anchor";
import type { Prisma } from "@/generated/prisma/client";
import { eventBus } from "@/lib/event-bus";
import logger from "@/lib/logger";
import type { AuthContext } from "@/types/auth";
import {
  ProjectAccessDeniedError,
  ProjectNotFoundError,
  canActorAccessProject,
  requireEntityAccess,
  requireProjectAccess,
  resolveEntityProjectUuid,
} from "@/services/project-access.service";
import { STALE_THRESHOLD_MS, isEffectivelyOnline } from "@/services/daemon-connection.service";
import * as notificationService from "@/services/notification.service";
import { createTurnAndResolveTarget, resolveSwarmCapableConnection, SWARM_WORKER_CAPABILITY } from "@/services/notification-turn";
import { createWakeContext } from "@/services/daemon-wake-context";
import {
  resolveSwarmDelegator, revokeForRun, scrubAttemptTokens, swarmWorkerAudit, swarmWorkerLabel,
} from "@/services/swarm-credential.service";
import { createActivity } from "@/services/activity.service";
import { loadRetainedBranchStates, type RetainedBranchState } from "@/services/swarm-retained-branch";
import { ApiError } from "@/lib/api-handler";
import { isAgentOwnerEligible } from "@/lib/api-key";
import { isRevokedForRun, startedWritableBranch, revocationForRun, terminateWorkerForRevocation } from "./swarm-revocation.service";
import { effectiveKind, recommendSwarmExecutors, type SwarmMainPlace } from "@/services/swarm-executor.service";
import { projectTeamRolesByAgent } from "@/services/project-agent-team.service";
import type { AgentTeamRole } from "@/lib/agent-team-roles";
import type { SwarmWorkerAuthContext } from "@/lib/swarm-worker-guard";
import {
  isTargetActionable,
  readTargetStatus,
  resolveSwarmOwner,
  type SwarmOwner,
} from "@/services/swarm-owner.service";
import {
  ACTIVE_ATTEMPT_STATUSES,
  BASE_SHA_RE,
  DEFAULT_BUDGET_TIER,
  SWARM_AGGREGATION_TTL_MS,
  SWARM_BUDGET_TIERS,
  SWARM_LIMITS,
  SWARM_PLAN_EXPIRY_MS,
  SWARM_REQUEST_EXPIRY_MS,
  SWARM_TARGET_TYPES,
  SwarmError,
  assertTransition,
  deliverySchema,
  deriveTierBudgets,
  finalizeSchema,
  isTerminalWorker,
  parsePlan,
  parseRequest,
  type SwarmAttemptAuth,
  type SwarmBudgetTier,
  type SwarmAttemptDTO,
  type SwarmDeliveryDTO,
  type SwarmDeliveryInput,
  type SwarmExecutorSource,
  type SwarmWorkerKind,
  type SwarmFinalizeInput,
  type SwarmFinalizeParsed,
  type SwarmPlan,
  type SwarmRunDTO,
  type SwarmRunListItemDTO,
  type SwarmRunDetailDTO,
  type SwarmRunEventDTO,
  type SwarmMode,
  type SwarmTargetType,
  type SwarmUsageDTO,
  type SwarmWorkerDTO,
  type SwarmWorkerStatus,
} from "@/services/swarm-run.types";
// harden-swarm-dispatch-resilience (kept apart from the import block above for mergeability).
import {
  SWARM_WAIT_REASONS,
  assertPoolSize,
  dispatchWaitExpiry,
  type PlanEscalationKey,
  type PlanExecutorChange,
  type SwarmWaitReason,
  type SwarmWaitingCounts,
} from "@/services/swarm-run.types";
import { deriveWorkerState, type AttentionReason, type ConnectionLike } from "@/components/swarm/swarm-health";

export * from "@/services/swarm-run.types";
export { resolveSwarmOwner } from "@/services/swarm-owner.service";

const swarmLogger = logger.child({ module: "swarm-run.service" });

export type Tx = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;
type RunRow = Awaited<ReturnType<typeof prisma.swarmRun.findFirstOrThrow>>;
type WorkerRow = Awaited<ReturnType<typeof prisma.swarmWorker.findFirstOrThrow>>;
type AttemptRow = Awaited<ReturnType<typeof prisma.swarmAttempt.findFirstOrThrow>>;
type DeliveryRow = Awaited<ReturnType<typeof prisma.swarmDelivery.findFirstOrThrow>>;
type EventRow = Awaited<ReturnType<typeof prisma.swarmRunEvent.findFirstOrThrow>>;

// ===== Hooks (Tasks 2 / 3) =====

export interface SwarmAttemptRef {
  uuid: string;
  workerUuid: string;
  attempt: number;
  sessionId: string;
  connectionUuid: string | null;
}

export interface SwarmRunHooks {
  /** Revoke worker credentials inside the mutation's transaction (Task 2). */
  revokeCredentials(tx: Tx, scope: { companyUuid: string; runUuid: string; workerUuid?: string }): Promise<void>;
  /** After commit: send interrupt controls for attempts that were live (Task 3). */
  interruptAttempts(scope: { companyUuid: string; runUuid: string }, attempts: SwarmAttemptRef[]): Promise<void>;
  /** After commit: dispatch pending workers of a run that just started (Task 3). */
  dispatchPending(companyUuid: string, runUuid: string): Promise<void>;
  /**
   * harden-swarm-dispatch-resilience D9 — after a writable run's finalize commits: send
   * `swarm_cleanup` to its executors' online connections. Optional so older hook overrides
   * (tests) keep compiling; best-effort.
   */
  notifyExecutorCleanup?(scope: { companyUuid: string; runUuid: string }): Promise<void>;
}

// Credential revocation is wired to swarm-credential.service by default (Task 2), and
// interrupt + dispatch to swarm-dispatch.service (Task 3), so every process that mutates
// a run revokes tokens, interrupts and dispatches without any start-up registration.
const DEFAULT_HOOKS: SwarmRunHooks = {
  revokeCredentials: async (tx, scope) => {
    await revokeForRun(tx, scope);
  },
  // Task 3: the dispatcher (lazily imported — it imports this module).
  interruptAttempts: async (scope, attempts) => {
    const { interruptAttempts } = await import("@/services/swarm-dispatch.service");
    interruptAttempts(scope, attempts);
  },
  dispatchPending: async (companyUuid, runUuid) => {
    const { dispatchPending } = await import("@/services/swarm-dispatch.service");
    await dispatchPending(companyUuid, runUuid);
  },
  notifyExecutorCleanup: async (scope) => {
    const { notifyExecutorCleanup } = await import("@/services/swarm-dispatch.service");
    await notifyExecutorCleanup(scope);
  },
};

/** D9: after a finalize commit, best-effort (never undoes or fails the finalize). */
async function afterFinalizeCleanup(run: { companyUuid: string; uuid: string; mode: string }): Promise<void> {
  if (run.mode !== "writable") return;
  try {
    await hooks.notifyExecutorCleanup?.({ companyUuid: run.companyUuid, runUuid: run.uuid });
  } catch (error) {
    swarmLogger.warn({ err: error, runUuid: run.uuid }, "Swarm executor cleanup hook failed");
  }
}

let hooks: SwarmRunHooks = { ...DEFAULT_HOOKS };

export function setSwarmRunHooks(partial: Partial<SwarmRunHooks>): void {
  hooks = { ...hooks, ...partial };
}

export function resetSwarmRunHooks(): void {
  hooks = { ...DEFAULT_HOOKS };
}

// ===== Actors / helpers =====

export interface EventActor {
  actorType: string;
  actorUuid: string;
  actorLabel: string;
}

export const SYSTEM_ACTOR: EventActor = { actorType: "system", actorUuid: "system", actorLabel: "Chorus" };

function actorFromAuth(auth: AuthContext): EventActor {
  const named = auth as AuthContext & { agentName?: string; name?: string; email?: string };
  return {
    actorType: auth.type,
    actorUuid: auth.actorUuid,
    actorLabel: named.agentName || named.name || named.email || auth.type,
  };
}

/**
 * The actor of a worker's own event: the executor (the credential's agent), labelled
 * `<executor> · worker n`, plus ` (delegated by <main agent>)` for a delegated worker.
 */
async function workerActor(tx: Tx, auth: SwarmAttemptAuth, run: Pick<RunRow, "companyUuid" | "mainAgentUuid">): Promise<EventActor> {
  const delegator = await resolveSwarmDelegator(tx, run, auth.actorUuid);
  return {
    actorType: "worker",
    actorUuid: auth.actorUuid,
    actorLabel: swarmWorkerLabel(auth.agentName, auth.swarmWorker.workerIndex, delegator.initiatorName),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "P2002";
}

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

function json(value: unknown): Prisma.InputJsonValue {
  return (value ?? {}) as Prisma.InputJsonValue;
}

const SECRET_RE = /\b(?:cho|chw)_[A-Za-z0-9_-]{8,}/g;

/** Strip Chorus credentials from worker-authored text before it is stored or shown. */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") return value.replace(SECRET_RE, "[redacted]") as T;
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value).replace(SECRET_RE, "[redacted]")) as T;
}

/** RFC-4122-shaped (version 8) uuid derived from a key — stable across retries. */
export function deterministicUuid(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const completionDedupeKey = (runUuid: string): string => `swarm-complete:${runUuid}`;

function parseTargetType(value: string): SwarmTargetType {
  if (!(SWARM_TARGET_TYPES as readonly string[]).includes(value)) {
    throw new SwarmError("invalid_plan", `Unsupported swarm target type: ${value}`);
  }
  return value as SwarmTargetType;
}

function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length < 8 || value.length > 200) {
    throw new SwarmError("invalid_plan", "An idempotency key (8-200 chars) is required");
  }
  return value.trim();
}

function requireUser(auth: AuthContext): void {
  if (auth.type !== "user") throw new SwarmError("user_only", "Only a human user can start or confirm a swarm run");
}

function requireUserOrAgent(auth: AuthContext): void {
  if (auth.type !== "user" && auth.type !== "agent") throw new SwarmError("forbidden", "Unsupported actor");
}

export function emitRunChanged(run: { companyUuid: string; projectUuid: string; uuid: string }, action: "created" | "updated", actorUuid?: string): void {
  eventBus.emitChange({
    companyUuid: run.companyUuid,
    projectUuid: run.projectUuid,
    entityType: "swarm_run",
    entityUuid: run.uuid,
    action,
    ...(actorUuid ? { actorUuid } : {}),
  });
}

async function runTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(fn, { timeout: 20_000 });
}

/** Serialize mutations of one run: a no-op UPDATE takes the row lock, then re-read. */
export async function lockRun(tx: Tx, companyUuid: string, runUuid: string): Promise<RunRow> {
  const { count } = await tx.swarmRun.updateMany({
    where: { uuid: runUuid, companyUuid },
    data: { updatedAt: new Date() },
  });
  if (count === 0) throw new SwarmError("not_found", "Swarm run not found");
  return tx.swarmRun.findFirstOrThrow({ where: { uuid: runUuid, companyUuid } });
}

async function loadRun(companyUuid: string, runUuid: string): Promise<RunRow> {
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid } });
  if (!run) throw new SwarmError("not_found", "Swarm run not found");
  return run;
}

// ===== Event log =====

export interface AppendEventInput {
  type: string;
  dedupeKey: string;
  actor: EventActor;
  workerUuid?: string | null;
  attempt?: number | null;
  payload?: Record<string, unknown>;
}

/**
 * Append one event to the run's log inside the caller's transaction. `seq` is taken from
 * `run.nextEventSeq` (atomically incremented under the run row lock, so it is gapless and
 * strictly increasing). A `dedupeKey` that already exists returns the stored event with
 * `duplicate: true` and consumes no seq.
 */
export async function appendEvent(
  tx: Tx,
  run: { uuid: string; companyUuid: string },
  input: AppendEventInput,
): Promise<{ event: EventRow; duplicate: boolean }> {
  const existing = await tx.swarmRunEvent.findUnique({ where: { dedupeKey: input.dedupeKey } });
  if (existing) return { event: existing, duplicate: true };
  const { nextEventSeq } = await tx.swarmRun.update({
    where: { uuid: run.uuid },
    data: { nextEventSeq: { increment: 1 } },
    select: { nextEventSeq: true },
  });
  const event = await tx.swarmRunEvent.create({
    data: {
      companyUuid: run.companyUuid,
      runUuid: run.uuid,
      seq: nextEventSeq - 1,
      dedupeKey: input.dedupeKey,
      type: input.type,
      workerUuid: input.workerUuid ?? null,
      attempt: input.attempt ?? null,
      actorType: input.actor.actorType,
      actorUuid: input.actor.actorUuid,
      actorLabel: input.actor.actorLabel,
      payload: json(input.payload),
    },
  });
  return { event, duplicate: false };
}

// ===== Worker / attempt writers (shared with Task 3's dispatcher + sweeper) =====

const WORKER_EVENT: Record<SwarmWorkerStatus, string> = {
  pending: "plan_updated",
  dispatched: "dispatched",
  running: "ack",
  retrying: "retry",
  succeeded: "worker_succeeded",
  failed: "worker_failed",
  cancelled: "worker_cancelled",
};

export interface WorkerTransitionOptions {
  actor: EventActor;
  reason?: string | null;
  eventType?: string;
  payload?: Record<string, unknown>;
  /** Attempt number the event is attributed to (defaults to worker.currentAttempt). */
  attempt?: number;
  data?: Prisma.SwarmWorkerUpdateManyMutationInput;
}

/**
 * Move one worker through the state machine with a conditional write and one event.
 * Entering `retrying` restarts the dispatch-wait clock; entering `dispatched` clears it.
 */
export async function transitionWorker(
  tx: Tx,
  run: { uuid: string; companyUuid: string },
  worker: Pick<WorkerRow, "uuid" | "status" | "currentAttempt">,
  to: SwarmWorkerStatus,
  options: WorkerTransitionOptions,
): Promise<void> {
  assertTransition("worker", worker.status, to, options.reason);
  const data: Prisma.SwarmWorkerUpdateManyMutationInput = { ...options.data, status: to };
  if (to === "retrying") data.dispatchWaitStartedAt = new Date();
  if (to === "dispatched") data.dispatchWaitStartedAt = null;
  // harden-swarm-dispatch-resilience D1: the wait reason belongs to one undispatched spell.
  // Dispatch, a retry (a new attempt's wait) and every end clear it with the grace clock; the
  // next dispatch pass classifies a retrying worker afresh.
  if (to !== "pending") {
    data.waitReason = null;
    data.offlineSince = null;
    if (to === "dispatched" || to === "retrying") data.waitSeq = 0;
  }
  if ((to === "failed" || to === "cancelled") && options.reason) data.failureReason = options.reason;
  const { count } = await tx.swarmWorker.updateMany({
    where: { uuid: worker.uuid, companyUuid: run.companyUuid, runUuid: run.uuid, status: worker.status },
    data,
  });
  if (count === 0) {
    throw new SwarmError("invalid_transition", `Worker ${worker.uuid} is no longer ${worker.status}`);
  }
  const attempt = options.attempt ?? worker.currentAttempt;
  await appendEvent(tx, run, {
    type: options.eventType ?? WORKER_EVENT[to],
    dedupeKey: `worker:${worker.uuid}:${attempt}:${worker.status}>${to}`,
    actor: options.actor,
    workerUuid: worker.uuid,
    attempt: attempt || null,
    payload: { from: worker.status, to, ...(options.reason ? { reason: options.reason } : {}), ...options.payload },
  });
}

/**
 * Begin the next attempt of a `pending`/`retrying` worker of a running run: bump
 * `currentAttempt`, supersede any still-active earlier attempt, create the attempt row
 * (`dispatched`, no deadline yet — the deadline is set at ack) and log `dispatched`.
 * Task 3 composes this with credential issue + turn creation in ONE transaction.
 */
export async function beginAttempt(
  tx: Tx,
  run: Pick<RunRow, "uuid" | "companyUuid" | "status" | "maxAttemptsPerWorker">,
  worker: Pick<WorkerRow, "uuid" | "status" | "currentAttempt"> & { executorAgentUuid?: string },
  options: { actor?: EventActor; connectionUuid?: string | null } = {},
): Promise<AttemptRow> {
  if (run.status !== "running") throw new SwarmError("invalid_transition", "Only a running swarm run dispatches workers");
  const attempt = worker.currentAttempt + 1;
  if (attempt > run.maxAttemptsPerWorker) throw new SwarmError("invalid_transition", "Worker has no attempts left");
  // The attempt records the worker's executor (a retry never switches it).
  const executorAgentUuid = worker.executorAgentUuid ?? (await tx.swarmWorker.findFirstOrThrow({
    where: { uuid: worker.uuid, companyUuid: run.companyUuid },
    select: { executorAgentUuid: true },
  })).executorAgentUuid;
  await tx.swarmAttempt.updateMany({
    where: { workerUuid: worker.uuid, companyUuid: run.companyUuid, status: { in: [...ACTIVE_ATTEMPT_STATUSES] } },
    data: { status: "superseded", endedAt: new Date() },
  });
  await transitionWorker(tx, run, worker, "dispatched", {
    actor: options.actor ?? SYSTEM_ACTOR,
    attempt,
    data: { currentAttempt: attempt },
    payload: { connectionUuid: options.connectionUuid ?? null },
  });
  return tx.swarmAttempt.create({
    data: {
      companyUuid: run.companyUuid,
      runUuid: run.uuid,
      workerUuid: worker.uuid,
      attempt,
      sessionId: `swarm:${worker.uuid}:${attempt}`,
      connectionUuid: options.connectionUuid ?? null,
      status: "dispatched",
      executorAgentUuid,
    },
  });
}

export async function endActiveAttempts(
  tx: Tx,
  run: { uuid: string; companyUuid: string },
  status: "cancelled" | "failed",
  workerUuid?: string,
  failureReason?: string,
): Promise<SwarmAttemptRef[]> {
  const where = {
    runUuid: run.uuid,
    companyUuid: run.companyUuid,
    status: { in: [...ACTIVE_ATTEMPT_STATUSES] },
    ...(workerUuid ? { workerUuid } : {}),
  };
  const attempts = await tx.swarmAttempt.findMany({
    where,
    select: { uuid: true, workerUuid: true, attempt: true, sessionId: true, connectionUuid: true },
  });
  if (attempts.length > 0) {
    await tx.swarmAttempt.updateMany({
      where,
      data: { status, endedAt: new Date(), ...(failureReason ? { failureReason } : {}) },
    });
  }
  return attempts;
}

/**
 * If every worker of a `running` run is terminal, move the run to `aggregating`
 * (conditional on `running`, so two concurrent finishers complete it once) and append
 * the `completed` outbox event (dedupe `swarm-complete:<run>`, `wakeDeliveredAt = null`).
 * Returns true only for the call that performed the transition.
 */
export async function maybeComplete(tx: Tx, run: { uuid: string; companyUuid: string }): Promise<boolean> {
  const workers = await tx.swarmWorker.findMany({
    where: { runUuid: run.uuid, companyUuid: run.companyUuid },
    select: { status: true },
  });
  if (workers.length === 0 || workers.some((worker) => !isTerminalWorker(worker.status))) return false;
  assertTransition("run", "running", "aggregating");
  const { count } = await tx.swarmRun.updateMany({
    where: { uuid: run.uuid, companyUuid: run.companyUuid, status: "running" },
    data: { status: "aggregating" },
  });
  if (count === 0) return false;
  await appendEvent(tx, run, {
    type: "completed",
    dedupeKey: completionDedupeKey(run.uuid),
    actor: SYSTEM_ACTOR,
    payload: { counts: countStatuses(workers) },
  });
  return true;
}

function countStatuses(rows: ReadonlyArray<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

/** After commit: publish the change, then (only if this mutation completed the run) wake. */
export async function afterCommit(
  run: { companyUuid: string; projectUuid: string; uuid: string },
  options: { action?: "created" | "updated"; actorUuid?: string; completed?: boolean; interrupt?: SwarmAttemptRef[] } = {},
): Promise<void> {
  emitRunChanged(run, options.action ?? "updated", options.actorUuid);
  if (options.interrupt?.length) {
    try {
      await hooks.interruptAttempts({ companyUuid: run.companyUuid, runUuid: run.uuid }, options.interrupt);
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: run.uuid }, "Swarm interrupt hook failed");
    }
  }
  if (options.completed) {
    try {
      await deliverCompletion(run.companyUuid, run.uuid);
    } catch (error) {
      // The completion event is an outbox: the sweeper re-drives it.
      swarmLogger.error({ err: error, runUuid: run.uuid }, "Swarm completion delivery failed; sweeper will retry");
    }
  }
}

// ===== Plan creation / authorisation =====

function planRunData(plan: SwarmPlan) {
  return {
    goal: plan.goal,
    mode: plan.mode,
    maxWorkers: plan.maxWorkers,
    workerTimeoutSec: plan.workerTimeoutSec,
    maxAttemptsPerWorker: plan.maxAttemptsPerWorker,
    dispatchWaitSec: plan.dispatchWaitSec,
    budgetTokens: plan.budgetTokens ?? null,
    workerBudgetTokens: plan.workerBudgetTokens ?? null,
    workerBudgetUsd: plan.workerBudgetUsd ?? null,
    // harden-swarm-dispatch-resilience D8: a read-only plan keeps its optional baseSha too (the
    // HEAD-drift reference); the schema validates it (7-40 hex) for both modes.
    baseSha: plan.baseSha ? plan.baseSha : null,
  };
}

function planPayload(plan: SwarmPlan, planVersion: number, delegation: SwarmDelegation): Record<string, unknown> {
  return {
    planVersion,
    ...planRunData(plan),
    candidateAgentUuids: delegation.pool,
    workers: plan.workers.map((worker, i) => ({
      index: i + 1,
      goal: worker.goal,
      ...delegation.workers[i],
    })),
  };
}

async function createWorkers(
  tx: Tx,
  run: { uuid: string; companyUuid: string },
  plan: SwarmPlan,
  started: Date | null,
  delegation: SwarmDelegation,
  /**
   * harden-swarm-dispatch-resilience D7: the persisted plan key per worker index — a matched
   * stored worker's key; null / missing = a fresh random key (never index-derived, never reused).
   */
  planKeys: ReadonlyArray<string | null> = [],
) {
  await tx.swarmWorker.createMany({
    data: plan.workers.map((worker, i) => ({
      planKey: planKeys[i] ?? crypto.randomUUID(),
      companyUuid: run.companyUuid,
      runUuid: run.uuid,
      index: i + 1,
      goal: worker.goal,
      input: json(worker.input),
      expectedOutput: worker.expectedOutput,
      writeScope: plan.mode === "writable" ? worker.writeScope ?? [] : [],
      status: "pending",
      dispatchWaitStartedAt: started,
      executorAgentUuid: delegation.workers[i].executorAgentUuid,
      executorSource: delegation.workers[i].executorSource,
      kind: delegation.workers[i].kind,
      recommendReason: delegation.workers[i].recommendReason,
    })),
  });
}

// ===== Executors and candidate pool (add-swarm-cross-agent-delegation §3) =====

/** One worker's resolved executor, as stored on the worker and shown in the plan payload. */
export interface SwarmWorkerExecutor {
  executorAgentUuid: string;
  executorName: string | null;
  executorSource: SwarmExecutorSource;
  kind: SwarmWorkerKind | null;
  recommendReason: string | null;
}

/** A plan's validated candidate pool (main agent first) and per-worker executors (by index). */
export interface SwarmDelegation {
  pool: string[];
  workers: SwarmWorkerExecutor[];
}

/** The main agent first, then every other agent once, in order. */
export function normalizePool(mainAgentUuid: string, agents: readonly string[] | null | undefined): string[] {
  return [...new Set([mainAgentUuid, ...(agents ?? [])])];
}

/** A stored pool; a phase-1 row (empty pool) is `[main agent]`. */
function storedPool(run: Pick<RunRow, "mainAgentUuid" | "candidateAgentUuids">): string[] {
  return normalizePool(run.mainAgentUuid, run.candidateAgentUuids);
}

const mainAgentRevoked = () => Object.assign(new ApiError("main_agent_revoked", "The main agent lost access to this run", 409), { swarmCode: "main_agent_revoked" });

async function agentEligible(tx: Tx, target: ExecutorTarget, agent: { uuid: string; ownerUuid: string | null }) {
  // The ONE owner-eligibility rule (shared with API-key and worker-token auth), read in this tx.
  if (!await isAgentOwnerEligible({ companyUuid: target.companyUuid, ownerUuid: agent.ownerUuid }, tx)) return false;
  return canActorAccessProject(target.companyUuid, { type: "agent", uuid: agent.uuid }, target.projectUuid, "viewer", tx);
}

async function ineligibleForRun(tx: Tx, run: RunRow, agentUuid = run.mainAgentUuid) {
  const { companyUuid, createdAt: runCreatedAt } = run;
  if (await isRevokedForRun({ companyUuid, agentUuid, runCreatedAt, runUuid: run.uuid }, tx)) return true;
  const agent = await tx.agent.findFirst({ where: { companyUuid, uuid: agentUuid }, select: { uuid: true, ownerUuid: true } });
  return !agent || !await agentEligible(tx, run, agent);
}

interface ExecutorTarget {
  createdAt?: Date;
  /** Set when the target is an existing run: owner-at-issue revocation matching. */
  uuid?: string;
  companyUuid: string;
  projectUuid: string;
  mainAgentUuid: string;
}

export async function assertExecutorsValid(
  target: ExecutorTarget,
  pool: readonly string[],
  executors: ReadonlyArray<string | null | undefined>,
  options: { allowedPool?: readonly string[]; tx?: Tx } = {},
): Promise<Map<string, string>> {
  const tx = options.tx ?? prisma;
  const { companyUuid, mainAgentUuid } = target;
  // harden-swarm-dispatch-resilience D6: the ONE pool cap, on the normalised pool (de-duplicated,
  // main agent included). Every path that sets or changes a pool — propose (incl. the Team
  // default pool), update, start, confirm (incl. a main-agent change), launch and request —
  // validates through here.
  assertPoolSize(pool);
  const resolved = executors.map((executor) => executor ?? mainAgentUuid);
  const others = [...new Set([...pool, ...resolved])];
  const agents = await tx.agent.findMany({
    where: { companyUuid, uuid: { in: others } },
    select: { uuid: true, name: true, ownerUuid: true, companyUuid: true },
  });
  const byUuid = new Map(agents.map((agent) => [agent.uuid, agent]));
  const mainOwner = byUuid.get(mainAgentUuid)?.ownerUuid ?? null;
  const sameOwner = (uuid: string) =>
    uuid === mainAgentUuid || (mainOwner !== null && byUuid.get(uuid)?.ownerUuid === mainOwner);

  for (const uuid of others) {
    if (uuid === mainAgentUuid) continue;
    const agent = byUuid.get(uuid);
    const revoked = target.createdAt && await isRevokedForRun({ companyUuid, agentUuid: uuid, runCreatedAt: target.createdAt, runUuid: target.uuid ?? null }, tx);
    if (revoked || (agent && sameOwner(uuid) && !await agentEligible(tx, target, agent))) {
      const workerIndex = resolved.indexOf(uuid) + 1;
      throw new SwarmError("executor_ineligible", workerIndex ? `Worker ${workerIndex}'s executor is not eligible` : `Candidate ${uuid} is not eligible`, { agentUuid: uuid, ...(workerIndex ? { workerIndex } : {}) });
    }
  }
  for (const uuid of pool) {
    if (!sameOwner(uuid)) {
      throw new SwarmError("executor_not_same_owner", `Candidate agent ${uuid} does not share the main agent's owner`, { agentUuid: uuid });
    }
  }
  resolved.forEach((uuid, i) => {
    if (!sameOwner(uuid)) {
      throw new SwarmError("executor_not_same_owner", `Worker ${i + 1}'s executor does not share the main agent's owner`, { workerIndex: i + 1, agentUuid: uuid });
    }
  });

  if (options.allowedPool) {
    const allowed = new Set(options.allowedPool);
    for (const uuid of pool) {
      if (!allowed.has(uuid)) {
        throw new SwarmError("executor_not_in_pool", `Candidate agent ${uuid} is not in the requested pool`, { agentUuid: uuid });
      }
    }
  }
  const inPool = new Set(pool);
  resolved.forEach((uuid, i) => {
    if (!inPool.has(uuid)) {
      throw new SwarmError("executor_not_in_pool", `Worker ${i + 1}'s executor is not in the run's candidate pool`, { workerIndex: i + 1, agentUuid: uuid });
    }
  });

  return new Map(agents.map((agent) => [agent.uuid, agent.name]));
}

/**
 * The owner's project Team `worker` members (the default pool of an agent-proposed plan
 * without a pool). Only agents of that owner count; no Team → none.
 */
async function teamWorkerMembers(companyUuid: string, ownerUuid: string, projectUuid: string): Promise<string[]> {
  const config = await prisma.projectAgentTeam.findFirst({ where: { companyUuid, ownerUuid, projectUuid } });
  if (!config) return [];
  const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
  const roleOf = (value: unknown, role: string): unknown =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[role] : undefined;
  const override = roleOf(config.overrides, "worker");
  let members: string[];
  if (override !== undefined) {
    members = listOf(override);
  } else if (config.templateUuid) {
    const template = await prisma.agentTeam.findFirst({
      where: { uuid: config.templateUuid, companyUuid, ownerUuid },
      include: { members: { where: { role: "worker" }, select: { agentUuid: true } } },
    });
    members = template ? template.members.map((member) => member.agentUuid) : listOf(roleOf(config.snapshot, "worker"));
  } else {
    members = listOf(roleOf(config.snapshot, "worker"));
  }
  if (members.length === 0) return [];
  const agents = await prisma.agent.findMany({
    where: { companyUuid, ownerUuid, uuid: { in: members } },
    select: { uuid: true },
  });
  const owned = new Set(agents.map((agent) => agent.uuid));
  return members.filter((uuid) => owned.has(uuid));
}

/** The main agent's owner (null = none, or the agent is gone). */
async function mainAgentOwner(companyUuid: string, mainAgentUuid: string, client: Tx = prisma): Promise<string | null> {
  const agent = await client.agent.findFirst({ where: { companyUuid, uuid: mainAgentUuid }, select: { ownerUuid: true } });
  return agent?.ownerUuid ?? null;
}

/**
 * A human-selected pool (request form, plan card) beyond the main agent is accepted only
 * from the main agent's owner: nobody else may put the owner's other agents to work.
 */
async function assertPoolSelector(
  auth: AuthContext,
  target: ExecutorTarget,
  agents: readonly string[],
  options: { allowMainAgent?: boolean; tx?: Tx } = {},
): Promise<void> {
  if (agents.every((uuid) => uuid === target.mainAgentUuid)) return;
  // The main agent may widen its own pending plan (it then waits for a human confirmation).
  if (options.allowMainAgent && auth.type === "agent" && auth.actorUuid === target.mainAgentUuid) return;
  const owner = await mainAgentOwner(target.companyUuid, target.mainAgentUuid, options.tx);
  if (auth.type !== "user" || owner === null || owner !== auth.actorUuid) {
    throw new SwarmError("forbidden", "Only the main agent's owner can select the candidate agents");
  }
}

/** Validate a plan against `pool` and resolve each worker's executor (no executor = the main agent). */
async function resolveDelegation(
  target: ExecutorTarget,
  plan: SwarmPlan,
  pool: string[],
  options: { allowedPool?: readonly string[] } = {},
): Promise<SwarmDelegation> {
  const names = await assertExecutorsValid(target, pool, plan.workers.map((worker) => worker.executorAgentUuid), options);
  return {
    pool,
    workers: plan.workers.map((worker) => {
      const executorAgentUuid = worker.executorAgentUuid ?? target.mainAgentUuid;
      return {
        executorAgentUuid,
        executorName: names.get(executorAgentUuid) ?? null,
        executorSource: worker.executorAgentUuid ? "plan" : "default",
        kind: worker.kind ?? null,
        recommendReason: null,
      };
    }),
  };
}

/**
 * The main agent's place for the writable repository check of a recommendation: the
 * connection the run is (or will be) fixed on — the same one dispatch compares against.
 */
function mainPlaceOf(owner: Pick<SwarmOwner, "connection">): SwarmMainPlace | null {
  return owner.connection ? { host: owner.connection.host, cwd: owner.connection.cwd, connectionUuid: owner.connection.uuid } : null;
}

/**
 * Fill the workers the plan left without an executor from the owner's project Team
 * (add-swarm-cross-agent-delegation §4). Runs ONLY at propose / start (incl. launching a
 * requested run) — never on update or confirm, so a later Team change never rewrites a plan.
 * Recommended executors come from the already-validated pool and are same-owner, eligible,
 * online and capable for the mode, so they need no re-validation.
 */
async function applyExecutorRecommendations(
  target: ExecutorTarget,
  context: { rootIdeaUuid: string | null; mode: SwarmMode; mainPlace: SwarmMainPlace | null },
  plan: SwarmPlan,
  delegation: SwarmDelegation,
): Promise<SwarmDelegation> {
  const { workers } = await recommendSwarmExecutors({
    companyUuid: target.companyUuid,
    projectUuid: target.projectUuid,
    mainAgentUuid: target.mainAgentUuid,
    rootIdeaUuid: context.rootIdeaUuid,
    mode: context.mode,
    pool: delegation.pool,
    mainPlace: context.mainPlace,
    workers: plan.workers.map((worker) => ({ executorAgentUuid: worker.executorAgentUuid ?? null, kind: worker.kind ?? null })),
  });
  const recommended = workers.filter((worker) => worker && worker.executorAgentUuid !== target.mainAgentUuid);
  const names = recommended.length === 0 ? new Map<string, string>() : new Map(
    (await prisma.agent.findMany({
      where: { companyUuid: target.companyUuid, uuid: { in: recommended.map((worker) => worker!.executorAgentUuid) } },
      select: { uuid: true, name: true },
    })).map((agent) => [agent.uuid, agent.name]),
  );
  return {
    pool: delegation.pool,
    workers: delegation.workers.map((current, i) => {
      const pick = workers[i];
      if (!pick) return current;
      return {
        ...current,
        executorAgentUuid: pick.executorAgentUuid,
        executorName: pick.executorAgentUuid === current.executorAgentUuid ? current.executorName : names.get(pick.executorAgentUuid) ?? null,
        executorSource: pick.executorSource,
        recommendReason: pick.recommendReason,
      };
    }),
  };
}

function budgetRaised(before: number | null, after: number | null | undefined): boolean {
  if (before === null) return false; // adding a limit never raises spend
  if (after === null || after === undefined) return true; // removing a limit raises it
  return after > before;
}

/** The executors and pool of a plan before an edit (index-ordered executors; missing = main agent). */
export interface PlanDelegationBefore {
  mainAgentUuid: string;
  pool: readonly string[];
  executors: ReadonlyArray<string>;
}

/** True when any worker's executor changes, or the pool gains an agent. */
function delegationEscalated(before: PlanDelegationBefore, after: { pool: readonly string[]; executors: ReadonlyArray<string> }): boolean {
  const poolBefore = new Set(normalizePool(before.mainAgentUuid, before.pool));
  if (after.pool.some((uuid) => !poolBefore.has(uuid))) return true;
  return after.executors.some((uuid, i) => uuid !== (before.executors[i] ?? before.mainAgentUuid));
}

/**
 * True when an edit widens what the run may do (re-confirmation required): mode, limits,
 * budgets, and (with `delegation`) an executor change or a pool addition.
 */
export function isPlanEscalation(
  run: Pick<RunRow, "mode" | "maxWorkers" | "workerTimeoutSec" | "maxAttemptsPerWorker" | "dispatchWaitSec" | "budgetTokens" | "workerBudgetTokens"> & { workerBudgetUsd: unknown },
  plan: SwarmPlan,
  delegation?: { before: PlanDelegationBefore; after: { pool: readonly string[]; executors: ReadonlyArray<string> } },
): boolean {
  const usd = run.workerBudgetUsd === null || run.workerBudgetUsd === undefined ? null : Number(run.workerBudgetUsd);
  if (delegation && delegationEscalated(delegation.before, delegation.after)) return true;
  return (
    (run.mode === "readonly" && plan.mode === "writable") ||
    plan.maxWorkers > run.maxWorkers ||
    plan.workerTimeoutSec > run.workerTimeoutSec ||
    plan.maxAttemptsPerWorker > run.maxAttemptsPerWorker ||
    plan.dispatchWaitSec > run.dispatchWaitSec ||
    budgetRaised(run.budgetTokens, plan.budgetTokens) ||
    budgetRaised(run.workerBudgetTokens, plan.workerBudgetTokens) ||
    budgetRaised(usd, plan.workerBudgetUsd)
  );
}

function assertActionable(owner: SwarmOwner): void {
  if (!isTargetActionable(owner.targetType, owner.targetStatus)) {
    throw new SwarmError("target_not_actionable", `The ${owner.targetType} is ${owner.targetStatus}`);
  }
}

interface KeyedCreate {
  targetType: string;
  targetUuid: string;
  /** `request` = a goal request (requestRun), `plan` = a plan card (startPlan / proposePlan). */
  kind: "request" | "plan";
}

/**
 * The run an idempotency key already created, or null. Keys are unique per company, never
 * across companies. A key reused by another actor, for another target, or for the other
 * kind of create (goal request vs plan card) is an `idempotency_conflict` — a replay never
 * returns a run the new call did not describe. A replay re-checks the caller's read access
 * to the run's project (access may have been revoked since the first call).
 * `scope: "propose"` looks up the agent propose key instead of the start / confirm key.
 */
async function findRunByKey(
  auth: AuthContext,
  key: string,
  expected?: KeyedCreate,
  scope: "start" | "propose" = "start",
): Promise<RunRow | null> {
  const run = scope === "propose"
    ? await prisma.swarmRun.findUnique({ where: { companyUuid_proposeIdempotencyKey: { companyUuid: auth.companyUuid, proposeIdempotencyKey: key } } })
    : await prisma.swarmRun.findUnique({ where: { companyUuid_startIdempotencyKey: { companyUuid: auth.companyUuid, startIdempotencyKey: key } } });
  if (!run) return null;
  const ownKey = scope === "propose"
    ? run.createdByUuid === auth.actorUuid
    : run.createdByUuid === auth.actorUuid || run.confirmedByUuid === auth.actorUuid;
  if (!ownKey) throw new SwarmError("idempotency_conflict", "Idempotency key already used");
  if (expected && (
    run.targetType !== expected.targetType ||
    run.targetUuid !== expected.targetUuid ||
    (run.requestGoal !== null) !== (expected.kind === "request")
  )) {
    throw new SwarmError("idempotency_conflict", "Idempotency key already used for a different swarm run");
  }
  await requireProjectAccess(auth, run.projectUuid, "viewer");
  return run;
}

/**
 * Agent path: create a run in `pending_confirmation` (nothing dispatches until a human
 * confirms). The proposing agent must be the target's resolved main agent.
 */
export async function proposePlan(
  auth: AuthContext,
  input: { targetType: string; targetUuid: string; plan: unknown; idempotencyKey?: unknown },
): Promise<SwarmRunDetailDTO> {
  requireUserOrAgent(auth);
  // Optional: a transport retry with the same key returns the same pending plan.
  const key = input.idempotencyKey === undefined || input.idempotencyKey === null ? null : parseIdempotencyKey(input.idempotencyKey);
  const keyed: KeyedCreate = { targetType: input.targetType, targetUuid: input.targetUuid, kind: "plan" };
  if (key) {
    const replay = await findRunByKey(auth, key, keyed, "propose");
    if (replay) {
      if (await ineligibleForRun(prisma, replay)) throw mainAgentRevoked();
      return getRunDetail(auth.companyUuid, replay.uuid, auth);
    }
  }
  const targetType = parseTargetType(input.targetType);
  const plan = parsePlan(input.plan);
  // Access first: an outsider learns nothing about the target's owner or lineage.
  await requireEntityAccess(auth, targetType, input.targetUuid, "editor");
  const owner = await resolveSwarmOwner(auth.companyUuid, targetType, input.targetUuid, { actor: auth, mode: plan.mode });
  assertActionable(owner);
  const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: owner.projectUuid, mainAgentUuid: owner.mainAgentUuid };
  // No pool in the plan: the main agent plus the owner's Team `worker` members. They were
  // never human-selected, but an agent-proposed plan always waits for a human confirmation.
  let poolSource = plan.candidateAgentUuids;
  if (!poolSource) {
    const ownerUuid = await mainAgentOwner(auth.companyUuid, owner.mainAgentUuid);
    poolSource = ownerUuid ? await teamWorkerMembers(auth.companyUuid, ownerUuid, owner.projectUuid) : [];
  }
  const delegation = await applyExecutorRecommendations(
    target, { rootIdeaUuid: owner.rootIdeaUuid, mode: plan.mode, mainPlace: mainPlaceOf(owner) }, plan,
    await resolveDelegation(target, plan, normalizePool(owner.mainAgentUuid, poolSource)),
  );
  const actor = actorFromAuth(auth);
  let run: RunRow;
  try {
    run = await runTx(async (tx) => {
      const created = await tx.swarmRun.create({
        data: {
          companyUuid: auth.companyUuid,
          projectUuid: owner.projectUuid,
          targetType,
          targetUuid: input.targetUuid,
          rootIdeaUuid: owner.rootIdeaUuid,
          mainAgentUuid: owner.mainAgentUuid,
          mainSessionId: owner.mainSessionId,
          createdByType: auth.type,
          createdByUuid: auth.actorUuid,
          status: "pending_confirmation",
          proposeIdempotencyKey: key,
          candidateAgentUuids: delegation.pool,
          ...planRunData(plan),
        },
      });
      if (await ineligibleForRun(tx, created)) throw mainAgentRevoked();
      await assertExecutorsValid(created, delegation.pool, delegation.workers.map(worker => worker.executorAgentUuid), { tx });
      await createWorkers(tx, created, plan, null, delegation);
      await appendEvent(tx, created, {
        type: "plan_created",
        dedupeKey: `plan:${created.uuid}:1`,
        actor,
        payload: planPayload(plan, 1, delegation),
      });
      return created;
    });
  } catch (error) {
    if (key && isUniqueViolation(error)) {
      const winner = await findRunByKey(auth, key, keyed, "propose");
      if (winner) return getRunDetail(auth.companyUuid, winner.uuid, auth);
    }
    throw error;
  }
  await afterCommit(run, { action: "created", actorUuid: auth.actorUuid });
  return getRunDetail(auth.companyUuid, run.uuid, auth);
}

/**
 * User path: create AND start a run in one call (the click is the authorisation).
 * Repeated / concurrent calls with the same idempotency key return the same run and
 * dispatch once.
 */
export async function startPlan(
  auth: AuthContext,
  input: { targetType: string; targetUuid: string; plan: unknown; idempotencyKey: unknown },
): Promise<SwarmRunDetailDTO> {
  requireUser(auth);
  const key = parseIdempotencyKey(input.idempotencyKey);
  const keyed: KeyedCreate = { targetType: input.targetType, targetUuid: input.targetUuid, kind: "plan" };
  const replay = await findRunByKey(auth, key, keyed);
  if (replay) return getRunDetail(auth.companyUuid, replay.uuid, auth);
  const targetType = parseTargetType(input.targetType);
  const plan = parsePlan(input.plan);
  await requireEntityAccess(auth, targetType, input.targetUuid, "editor");
  const owner = await resolveSwarmOwner(auth.companyUuid, targetType, input.targetUuid, { mode: plan.mode });
  assertActionable(owner);
  // A user-authored plan card stores its own selection (plus the main agent).
  const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: owner.projectUuid, mainAgentUuid: owner.mainAgentUuid };
  const pool = normalizePool(owner.mainAgentUuid, plan.candidateAgentUuids);
  await assertPoolSelector(auth, target, pool);
  const delegation = await applyExecutorRecommendations(
    target, { rootIdeaUuid: owner.rootIdeaUuid, mode: plan.mode, mainPlace: mainPlaceOf(owner) }, plan,
    await resolveDelegation(target, plan, pool),
  );
  const actor = actorFromAuth(auth);
  const now = new Date();
  let run: RunRow;
  try {
    run = await runTx(async (tx) => {
      const status = await readTargetStatus(tx, auth.companyUuid, targetType, input.targetUuid);
      if (!isTargetActionable(targetType, status)) {
        throw new SwarmError("target_not_actionable", `The ${targetType} is ${status ?? "deleted"}`);
      }
      const created = await tx.swarmRun.create({
        data: {
          companyUuid: auth.companyUuid,
          projectUuid: owner.projectUuid,
          targetType,
          targetUuid: input.targetUuid,
          rootIdeaUuid: owner.rootIdeaUuid,
          mainAgentUuid: owner.mainAgentUuid,
          mainSessionId: owner.mainSessionId,
          createdByType: "user",
          createdByUuid: auth.actorUuid,
          status: "running",
          confirmedVersion: 1,
          confirmedByUuid: auth.actorUuid,
          confirmedAt: now,
          startIdempotencyKey: key,
          startedAt: now,
          executionHost: owner.connection?.host ?? null,
          executionCwd: owner.connection?.cwd ?? null,
          candidateAgentUuids: delegation.pool,
          ...planRunData(plan),
        },
      });
      await createWorkers(tx, created, plan, now, delegation);
      await appendEvent(tx, created, { type: "plan_created", dedupeKey: `plan:${created.uuid}:1`, actor, payload: planPayload(plan, 1, delegation) });
      await appendEvent(tx, created, { type: "confirmed", dedupeKey: `confirm:${created.uuid}:1`, actor, payload: { planVersion: 1 } });
      // harden-swarm-dispatch-resilience D4: no start-time `no_capable_daemon` — the dispatch
      // pass records it only when a main-agent worker actually waits `executor_offline`.
      return created;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await findRunByKey(auth, key, keyed);
      if (winner) return getRunDetail(auth.companyUuid, winner.uuid, auth);
    }
    throw error;
  }
  await afterCommit(run, { action: "created", actorUuid: auth.actorUuid });
  await dispatchAfterStart(run);
  return getRunDetail(auth.companyUuid, run.uuid, auth);
}

async function dispatchAfterStart(run: RunRow): Promise<void> {
  try {
    await hooks.dispatchPending(run.companyUuid, run.uuid);
  } catch (error) {
    // Dispatch is re-driven by the sweeper; a failure here never undoes the start.
    swarmLogger.error({ err: error, runUuid: run.uuid }, "Swarm dispatch after start failed");
  }
}

interface PlanExecutor {
  index: number;
  executorAgentUuid: string;
  executorSource: SwarmExecutorSource;
  recommendReason: string | null;
  goal: string;
  kind: string | null;
  planKey: string | null;
}

/** A pending plan's stored executors by worker index. */
async function readPlanExecutors(
  client: Pick<typeof prisma, "swarmWorker">,
  companyUuid: string,
  runUuid: string,
): Promise<Map<number, PlanExecutor>> {
  const rows = await client.swarmWorker.findMany({
    where: { runUuid, companyUuid },
    orderBy: { index: "asc" },
    select: { index: true, executorAgentUuid: true, executorSource: true, recommendReason: true, goal: true, kind: true, planKey: true },
  });
  return new Map(rows.map((row) => [row.index, { ...row, executorSource: row.executorSource as SwarmExecutorSource }]));
}

const sameExecutor = (a: PlanExecutor, b: PlanExecutor | undefined) =>
  b !== undefined && a.executorAgentUuid === b.executorAgentUuid && a.executorSource === b.executorSource && a.recommendReason === b.recommendReason;

/**
 * Worker identity across a plan edit (plans carry no worker id): a new worker is the stored one
 * with the same goal + kind (survives reordering); else — only when the list keeps its length —
 * the one at the same position with the same kind (an in-place text edit). A changed kind, a
 * reordered or shortened list without a goal match, or a new worker matches nothing. Each stored
 * worker matches at most once.
 */
function matchPlanWorkers(
  stored: ReadonlyMap<number, PlanExecutor>,
  workers: ReadonlyArray<{ goal: string; kind?: string | null }>,
): Array<PlanExecutor | null> {
  const rows = [...stored.values()];
  const matched = new Array<PlanExecutor | null>(workers.length).fill(null);
  const consumed = new Set<number>();
  workers.forEach((worker, i) => {
    const same = rows.find((row) => !consumed.has(row.index) && row.goal === worker.goal && row.kind === (worker.kind ?? null));
    if (same) { matched[i] = same; consumed.add(same.index); }
  });
  if (workers.length === rows.length) {
    workers.forEach((worker, i) => {
      const row = stored.get(i + 1);
      if (!matched[i] && row && !consumed.has(row.index) && row.kind === (worker.kind ?? null)) { matched[i] = row; consumed.add(row.index); }
    });
  }
  return matched;
}

/**
 * harden-swarm-dispatch-resilience D7 — the delegation part of an edit's escalation, by worker
 * identity (never by position, so a pure reorder escalates nothing):
 * - a matched worker whose executor changes (`executor_changed`);
 * - an unmatched new worker on an executor other than the main agent (`delegate_added`,
 *   listed as a change from the main agent);
 * - an agent added to the pool (`pool_added`).
 */
function delegationChanges(
  mainAgentUuid: string,
  poolBefore: readonly string[],
  identity: ReadonlyArray<PlanExecutor | null>,
  plan: SwarmPlan,
  delegation: SwarmDelegation,
  workerKeys: readonly string[],
): { keys: PlanEscalationKey[]; executorChanges: PlanExecutorChange[]; poolAdded: string[] } {
  const keys = new Set<PlanEscalationKey>();
  const executorChanges: PlanExecutorChange[] = [];
  delegation.workers.forEach((worker, i) => {
    const match = identity[i];
    const to = worker.executorAgentUuid;
    const from = match ? match.executorAgentUuid : mainAgentUuid;
    if (match ? from === to : to === mainAgentUuid) return;
    keys.add(match ? "executor_changed" : "delegate_added");
    executorChanges.push({ workerKey: workerKeys[i], workerIndex: i + 1, goal: plan.workers[i].goal, from, to });
  });
  const before = new Set(normalizePool(mainAgentUuid, poolBefore));
  const poolAdded = delegation.pool.filter((uuid) => !before.has(uuid));
  if (poolAdded.length) keys.add("pool_added");
  return { keys: [...keys], executorChanges, poolAdded };
}

/** The unchanged mode / limit / budget escalation rules, as `plan_updated.escalationKeys`. */
function planEscalationKeys(run: Parameters<typeof isPlanEscalation>[0], plan: SwarmPlan): PlanEscalationKey[] {
  const usd = run.workerBudgetUsd === null || run.workerBudgetUsd === undefined ? null : Number(run.workerBudgetUsd);
  const keys: PlanEscalationKey[] = [];
  if (run.mode === "readonly" && plan.mode === "writable") keys.push("mode");
  if (plan.maxWorkers > run.maxWorkers || plan.workerTimeoutSec > run.workerTimeoutSec ||
    plan.maxAttemptsPerWorker > run.maxAttemptsPerWorker || plan.dispatchWaitSec > run.dispatchWaitSec) keys.push("limits");
  if (budgetRaised(run.budgetTokens, plan.budgetTokens) || budgetRaised(run.workerBudgetTokens, plan.workerBudgetTokens) ||
    budgetRaised(usd, plan.workerBudgetUsd)) keys.push("budget");
  return keys;
}

async function namesOf(client: Pick<Tx, "agent">, companyUuid: string, uuids: readonly string[]): Promise<Record<string, string>> {
  const unique = [...new Set(uuids)];
  if (unique.length === 0) return {};
  const agents = await client.agent.findMany({ where: { companyUuid, uuid: { in: unique } }, select: { uuid: true, name: true } });
  return Object.fromEntries(agents.map((agent) => [agent.uuid, agent.name]));
}

/** Edit a pending plan: always bumps `planVersion`; an escalation clears any confirmation. */
export async function updatePlan(auth: AuthContext, runUuid: string, rawPlan: unknown): Promise<SwarmRunDetailDTO> {
  requireUserOrAgent(auth);
  const edit = parsePlan(rawPlan);
  const pre = await loadRun(auth.companyUuid, runUuid);
  await assertRunOperator(auth, pre);
  if (await ineligibleForRun(prisma, pre)) throw mainAgentRevoked();
  // No pool in the edit: the run keeps its pool.
  const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: pre.projectUuid, mainAgentUuid: pre.mainAgentUuid, createdAt: pre.createdAt };
  const pool = edit.candidateAgentUuids ? normalizePool(pre.mainAgentUuid, edit.candidateAgentUuids) : storedPool(pre);
  // A worker whose executor the edit does not touch (omitted, or the same agent) keeps its
  // executor, source and reason — an edit of goals / budgets never drops a recommendation.
  // Moving it to the main agent takes an explicit value (`null` = default, or A's UUID).
  const before = await readPlanExecutors(prisma, auth.companyUuid, runUuid);
  // Worker identity: plans carry no worker id, so a worker is the stored one with the same
  // goal + kind (survives reordering); else — only when the list keeps its length — the one at
  // the same position with the same kind (an in-place text edit). A changed kind, a reordered
  // or shortened list without a goal match, or a new worker keeps nothing.
  const matched = matchPlanWorkers(before, edit.workers);
  // A mode change invalidates every recommendation (capability and the default kind are
  // mode-specific): only explicit `plan` executors survive it; recommended / default workers
  // go back to the main agent with no reason.
  const modeChanged = edit.mode !== pre.mode;
  const kept = edit.workers.map((worker, i) => {
    const current = matched[i];
    if (!current || (worker.executorAgentUuid !== undefined && worker.executorAgentUuid !== current.executorAgentUuid)) return null;
    if (modeChanged && current.executorSource !== "plan") return null;
    // A narrowed pool that drops the executor falls back to the main agent.
    return pool.includes(current.executorAgentUuid) ? current : null;
  });
  const plan: SwarmPlan = {
    ...edit,
    workers: edit.workers.map((worker, i) => (kept[i] ? { ...worker, executorAgentUuid: kept[i].executorAgentUuid } : worker)),
  };
  const resolved = await resolveDelegation(target, plan, pool);
  const delegation: SwarmDelegation = {
    pool: resolved.pool,
    workers: resolved.workers.map((worker, i) => {
      const current = kept[i];
      return current ? { ...worker, executorSource: current.executorSource, recommendReason: current.recommendReason } : worker;
    }),
  };
  // A user edit that selects other agents (pool or executors) is the owner's call only; the
  // main agent may widen its own pending plan (a human still has to confirm it).
  await assertPoolSelector(
    auth, target, [...delegation.pool, ...delegation.workers.map((worker) => worker.executorAgentUuid)], { allowMainAgent: true },
  );
  const actor = actorFromAuth(auth);
  const run = await runTx(async (tx) => {
    const locked = await lockRun(tx, auth.companyUuid, runUuid);
    if (await ineligibleForRun(tx, locked)) throw mainAgentRevoked();
    for (const [index, current] of matched.entries()) {
      if (current && edit.workers[index].executorAgentUuid === undefined && !delegation.pool.includes(current.executorAgentUuid) &&
          await ineligibleForRun(tx, locked, current.executorAgentUuid)) {
        throw new SwarmError("executor_ineligible", `Worker ${index + 1} needs a replacement executor`, { workerIndex: index + 1, agentUuid: current.executorAgentUuid });
      }
    }
    if (!edit.candidateAgentUuids) delegation.pool = storedPool(locked);
    await assertExecutorsValid(locked, delegation.pool, delegation.workers.map(worker => worker.executorAgentUuid), { tx });
    if (locked.status !== "pending_confirmation") {
      throw new SwarmError("invalid_transition", "Only a plan awaiting confirmation can be edited");
    }
    const previous = await readPlanExecutors(tx, auth.companyUuid, runUuid);
    // The kept executors were read before the lock: a concurrent edit that changed one of
    // them makes this edit stale instead of resurrecting the overwritten executor.
    if (kept.some((current) => current && !sameExecutor(current, previous.get(current.index)))) {
      throw new SwarmError("stale_plan_version", "The plan changed concurrently; re-read it and retry");
    }
    // harden-swarm-dispatch-resilience D7: identity-based delegation escalation (the same
    // matcher, on the locked rows) plus the unchanged mode / limit / budget rules.
    const identity = matchPlanWorkers(previous, plan.workers);
    const planKeys = identity.map((row) => row?.planKey ?? null);
    const freshKeys = planKeys.map((key) => key ?? crypto.randomUUID());
    const change = delegationChanges(locked.mainAgentUuid, storedPool(locked), identity, plan, delegation, freshKeys);
    const escalationKeys: PlanEscalationKey[] = [...change.keys, ...planEscalationKeys(locked, plan)];
    const escalated = escalationKeys.length > 0;
    const planVersion = locked.planVersion + 1;
    await tx.swarmRun.updateMany({
      where: { uuid: runUuid, companyUuid: auth.companyUuid, status: "pending_confirmation" },
      data: {
        ...planRunData(plan),
        candidateAgentUuids: delegation.pool,
        planVersion,
        ...(escalated ? { confirmedVersion: null, confirmedByUuid: null, confirmedAt: null } : {}),
      },
    });
    await tx.swarmWorker.deleteMany({ where: { runUuid, companyUuid: auth.companyUuid } });
    await createWorkers(tx, locked, plan, null, delegation, freshKeys);
    const agentNames = await namesOf(tx, auth.companyUuid, [...change.poolAdded, ...change.executorChanges.flatMap((c) => [c.from, c.to])]);
    await appendEvent(tx, locked, {
      type: "plan_updated",
      dedupeKey: `plan:${runUuid}:${planVersion}`,
      actor,
      payload: {
        ...planPayload(plan, planVersion, delegation), escalated,
        // I-4: the re-confirm change list (workerKey = the persisted SwarmWorker.planKey).
        executorChanges: change.executorChanges, poolAdded: change.poolAdded, escalationKeys, agentNames,
        workerKeys: freshKeys,
      },
    });
    return locked;
  });
  await afterCommit(run, { actorUuid: auth.actorUuid });
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

/**
 * Human confirmation of an agent-proposed plan. Re-checks, in one transaction: write
 * access, target still actionable (else the run is cancelled `target_not_actionable`),
 * the confirmed version equals the current one, and a writable base SHA. Idempotent:
 * a repeat for the same version (or key) returns the same running run, dispatching once.
 */
export async function confirmPlan(
  auth: AuthContext,
  runUuid: string,
  input: { planVersion: number; idempotencyKey: unknown },
): Promise<SwarmRunDetailDTO> {
  requireUser(auth);
  const key = parseIdempotencyKey(input.idempotencyKey);
  const byKey = await findRunByKey(auth, key);
  if (byKey) {
    if (byKey.uuid !== runUuid) throw new SwarmError("idempotency_conflict", "Idempotency key already used");
    return getRunDetail(auth.companyUuid, runUuid, auth);
  }
  const pre = await loadRun(auth.companyUuid, runUuid);
  await requireProjectAccess(auth, pre.projectUuid, "editor");
  let owner: SwarmOwner | null = null;
  try {
    owner = await resolveSwarmOwner(auth.companyUuid, pre.targetType as SwarmTargetType, pre.targetUuid, { mode: pre.mode as SwarmMode });
    await requireEntityAccess(auth, owner.targetType, owner.targetUuid, "editor");
  } catch (error) {
    // A deleted target is "not actionable" (cancel below); every other failure propagates.
    if (!(error instanceof SwarmError && (error.swarmCode === "not_found" || (error.swarmCode === "no_agent_owner" && await ineligibleForRun(prisma, pre))))) throw error;
  }
  const actor = actorFromAuth(auth);
  const now = new Date();
  const outcome = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, runUuid);
    if (run.status === "running" && run.confirmedVersion === input.planVersion) {
      return { run, kind: "replay" as const };
    }
    if (run.status !== "pending_confirmation") {
      throw new SwarmError("invalid_transition", `Run is ${run.status}`);
    }
    if (run.planVersion !== input.planVersion) {
      throw new SwarmError("stale_plan_version", `Plan version ${input.planVersion} is stale (current ${run.planVersion})`);
    }
    if (await ineligibleForRun(tx, run) || (owner && owner.mainAgentUuid !== run.mainAgentUuid && await ineligibleForRun(tx, run, owner.mainAgentUuid))) {
      return { run, kind: "revoked" as const, attempts: await cancelInTx(tx, run, actor, "main_agent_revoked") };
    }
    let confirmedPool: string[] | null = null;
    if (owner) {
      // Re-validate the stored executors (owners, access and eligibility may have changed since
      // the plan was proposed), using the pool from the locked row.
      const workers = await tx.swarmWorker.findMany({
        where: { runUuid, companyUuid: auth.companyUuid },
        orderBy: { index: "asc" },
        select: { executorAgentUuid: true, executorSource: true },
      });
      // Checked against the RE-RESOLVED main agent (the run's main agent is rewritten below);
      // a `default` worker follows the main agent, an assigned executor never changes.
      const executors = workers.map((worker) => (worker.executorSource === "default" ? null : worker.executorAgentUuid));
      const delegated = executors.filter((uuid): uuid is string => uuid !== null && uuid !== owner!.mainAgentUuid);
      // A plan that delegates nothing keeps no pool beyond the main agent: if the target was
      // reassigned, the pool becomes the new main agent (phase-1 behaviour), never [new, old].
      confirmedPool = owner.mainAgentUuid !== run.mainAgentUuid && delegated.length === 0
        ? [owner.mainAgentUuid]
        : normalizePool(owner.mainAgentUuid, run.candidateAgentUuids);
      const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: run.projectUuid, mainAgentUuid: owner.mainAgentUuid, createdAt: run.createdAt };
      await assertExecutorsValid(target, confirmedPool, executors, { tx });
      // Confirming a plan that runs workers on other agents is the owner's decision.
      await assertPoolSelector(auth, target, delegated, { tx });
    }
    const status = await readTargetStatus(tx, auth.companyUuid, run.targetType as SwarmTargetType, run.targetUuid);
    if (!owner || !isTargetActionable(run.targetType as SwarmTargetType, status)) {
      const attempts = await cancelInTx(tx, run, actor, "target_not_actionable");
      return { run, kind: "cancelled" as const, status, attempts };
    }
    if (run.mode === "writable" && !BASE_SHA_RE.test(run.baseSha ?? "")) {
      throw new SwarmError("invalid_plan", "A writable plan requires a base commit SHA");
    }
    assertTransition("run", run.status, "running");
    await tx.swarmRun.updateMany({
      where: { uuid: runUuid, companyUuid: auth.companyUuid, status: "pending_confirmation", planVersion: input.planVersion },
      data: {
        status: "running",
        confirmedVersion: input.planVersion,
        confirmedByUuid: auth.actorUuid,
        confirmedAt: now,
        startIdempotencyKey: key,
        startedAt: now,
        mainAgentUuid: owner.mainAgentUuid,
        mainSessionId: owner.mainSessionId,
        rootIdeaUuid: owner.rootIdeaUuid,
        executionHost: owner.connection?.host ?? null,
        executionCwd: owner.connection?.cwd ?? null,
        candidateAgentUuids: confirmedPool ?? normalizePool(owner.mainAgentUuid, run.candidateAgentUuids),
      },
    });
    if (owner.mainAgentUuid !== run.mainAgentUuid) {
      await tx.swarmWorker.updateMany({
        where: { runUuid, companyUuid: auth.companyUuid, executorSource: "default" },
        data: { executorAgentUuid: owner.mainAgentUuid },
      });
    }
    // The dispatch-wait clock starts at confirmation, never during pending_confirmation.
    await tx.swarmWorker.updateMany({
      where: { runUuid, companyUuid: auth.companyUuid, status: "pending" },
      data: { dispatchWaitStartedAt: now },
    });
    await appendEvent(tx, run, {
      type: "confirmed",
      dedupeKey: `confirm:${runUuid}:${input.planVersion}`,
      actor,
      payload: { planVersion: input.planVersion },
    });
    return { run, kind: "started" as const };
  });
  if (outcome.kind === "revoked") {
    await afterCommit(outcome.run, { interrupt: outcome.attempts });
    if (outcome.run.requestGoal) await notifyRequestCancelled(outcome.run, "main_agent_revoked", actor);
    throw mainAgentRevoked();
  }
  if (outcome.kind === "cancelled") {
    await afterCommit(outcome.run, { actorUuid: auth.actorUuid, interrupt: outcome.attempts });
    throw new SwarmError(
      "target_not_actionable",
      `The ${outcome.run.targetType} is ${outcome.status ?? "deleted"}; the swarm run was cancelled`,
    );
  }
  if (outcome.kind === "started") {
    await afterCommit(outcome.run, { actorUuid: auth.actorUuid });
    await dispatchAfterStart(outcome.run);
  }
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

// ===== Goal request (simplify-swarm-goal-entry) =====

/** Placeholder worker timeout of a `requested` run (the launch overwrites every plan column). */
const REQUEST_PLACEHOLDER_TIMEOUT_SEC = 1800;

export const requestWakeKey = (runUuid: string): string => `swarm-request:${runUuid}`;
export const requestWakeNotificationUuid = (runUuid: string): string => deterministicUuid(`${requestWakeKey(runUuid)}:wake`);

function describeTier(raw: string | null): string {
  // Same null fallback as deriveTierBudgets: the default tier.
  const tier = raw ?? DEFAULT_BUDGET_TIER;
  const budget = SWARM_BUDGET_TIERS[tier as SwarmBudgetTier];
  if (!budget) return `${tier} (no budget beyond the hard limits)`;
  return `${tier} ($${budget.usd}, ${budget.tokens} tokens)`;
}

/** Appended to the `swarm_requested` text when the main agent's daemon runs in chorus mode. */
export const REQUEST_READONLY_ONLY_NOTE =
  " Note: writable mode is unavailable for this request: your daemon runs in chorus mode (readonly swarm workers only), " +
  "so a writable launch is refused with writable_requires_yolo. Plan mode readonly, or cancel with a reason if the goal needs code changes.";

/**
 * The `swarm_requested` wake text: it must carry the run UUID, goal and tier (the wake's
 * entity is the TARGET). `writableUnavailable` adds the chorus-mode note (the prompt template
 * itself is shared byte for byte by every plugin, so the server-side message carries it).
 */
export function buildRequestMessage(
  run: Pick<RunRow, "uuid" | "requestGoal" | "goal" | "budgetTier">,
  options: { writableUnavailable?: boolean } = {},
): string {
  const text = `Swarm request ${run.uuid}, budget tier ${describeTier(run.budgetTier)}. Goal: ${run.requestGoal ?? run.goal}`;
  return options.writableUnavailable ? text + REQUEST_READONLY_ONLY_NOTE : text;
}

/** True when the run's main agent can run readonly swarm attempts but no writable ones (chorus-mode daemon only). */
async function writableUnavailableFor(run: RunRow): Promise<boolean> {
  const lookup = {
    companyUuid: run.companyUuid, agentUuid: run.mainAgentUuid, projectUuid: run.projectUuid,
    entityType: run.targetType as SwarmTargetType, entityUuid: run.targetUuid, directIdeaUuid: run.rootIdeaUuid,
  };
  const readonly = await resolveSwarmCapableConnection(lookup);
  if (!readonly?.readonlyOnly) return false;
  return !(await resolveSwarmCapableConnection({ ...lookup, mode: "writable" }));
}

/**
 * User path: a goal + budget tier. Creates a run in `requested` with NO workers (the
 * submission is the authorisation for the owner agent to plan and launch it within the
 * tier and the hard limits) and wakes the main agent with `swarm_requested`. Idempotent
 * on the key.
 */
export async function requestRun(
  auth: AuthContext,
  input: { targetType: string; targetUuid: string; request: unknown; idempotencyKey: unknown },
): Promise<SwarmRunDetailDTO> {
  requireUser(auth);
  const key = parseIdempotencyKey(input.idempotencyKey);
  const keyed: KeyedCreate = { targetType: input.targetType, targetUuid: input.targetUuid, kind: "request" };
  const replay = await findRunByKey(auth, key, keyed);
  if (replay) return getRunDetail(auth.companyUuid, replay.uuid, auth);
  const targetType = parseTargetType(input.targetType);
  const request = parseRequest(input.request);
  await requireEntityAccess(auth, targetType, input.targetUuid, "editor");
  const owner = await resolveSwarmOwner(auth.companyUuid, targetType, input.targetUuid);
  assertActionable(owner);
  // The human-selected pool plus the main agent; only the main agent's owner may select one.
  const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: owner.projectUuid, mainAgentUuid: owner.mainAgentUuid };
  const pool = normalizePool(owner.mainAgentUuid, request.candidateAgentUuids);
  await assertPoolSelector(auth, target, pool);
  await assertExecutorsValid(target, pool, []);
  const actor = actorFromAuth(auth);
  let run: RunRow;
  try {
    run = await runTx(async (tx) => {
      const status = await readTargetStatus(tx, auth.companyUuid, targetType, input.targetUuid);
      if (!isTargetActionable(targetType, status)) {
        throw new SwarmError("target_not_actionable", `The ${targetType} is ${status ?? "deleted"}`);
      }
      const created = await tx.swarmRun.create({
        data: {
          companyUuid: auth.companyUuid,
          projectUuid: owner.projectUuid,
          targetType,
          targetUuid: input.targetUuid,
          rootIdeaUuid: owner.rootIdeaUuid,
          mainAgentUuid: owner.mainAgentUuid,
          mainSessionId: owner.mainSessionId,
          createdByType: "user",
          createdByUuid: auth.actorUuid,
          status: "requested",
          startIdempotencyKey: key,
          requestGoal: request.goal,
          budgetTier: request.budgetTier,
          candidateAgentUuids: pool,
          // Placeholders for the NOT NULL plan columns; launchRequestedRun overwrites them.
          goal: request.goal,
          mode: "readonly",
          maxWorkers: SWARM_LIMITS.maxWorkers,
          workerTimeoutSec: REQUEST_PLACEHOLDER_TIMEOUT_SEC,
        },
      });
      await appendEvent(tx, created, {
        type: "request_created",
        dedupeKey: `request:${created.uuid}`,
        actor,
        payload: { goal: request.goal, budgetTier: request.budgetTier, candidateAgentUuids: pool },
      });
      return created;
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await findRunByKey(auth, key, keyed);
      if (winner) return getRunDetail(auth.companyUuid, winner.uuid, auth);
    }
    throw error;
  }
  await afterCommit(run, { action: "created", actorUuid: auth.actorUuid });
  try {
    await deliverRequestWake(run.companyUuid, run.uuid);
  } catch (error) {
    // The request is committed; the sweeper re-drives the wake.
    swarmLogger.error({ err: error, runUuid: run.uuid }, "Swarm request wake failed; sweeper will retry");
  }
  return getRunDetail(auth.companyUuid, run.uuid, auth);
}

/**
 * Wake the main agent of a `requested` run with ONE `swarm_requested` turn in the run's
 * resolved anchor (deterministic notification uuid, so a retry collides). While the main
 * agent's daemon is offline no turn exists yet (online-only wake); the sweeper re-drives
 * it. `delivered` is true only for the call that saw the turn appear.
 */
export async function deliverRequestWake(
  companyUuid: string,
  runUuid: string,
): Promise<{ delivered: boolean; wakeNotificationUuid: string }> {
  const wakeNotificationUuid = requestWakeNotificationUuid(runUuid);
  const run = await prisma.swarmRun.findFirst({ where: { uuid: runUuid, companyUuid } });
  const hasTurn = async () =>
    !!(await prisma.daemonSessionTurn.findUnique({ where: { wakeNotificationUuid }, select: { uuid: true } }));
  if (!run || run.status !== "requested" || (await hasTurn())) return { delivered: false, wakeNotificationUuid };
  const [project, title, name, writableUnavailable] = await Promise.all([
    prisma.project.findFirst({ where: { uuid: run.projectUuid, companyUuid }, select: { name: true } }),
    targetTitle(companyUuid, run.targetType, run.targetUuid),
    actorName(companyUuid, run.createdByType, run.createdByUuid),
    writableUnavailableFor(run),
  ]);
  try {
    await ensureWakeTurn({
      companyUuid,
      projectUuid: run.projectUuid,
      entityType: run.targetType,
      entityUuid: run.targetUuid,
      entityTitle: title,
      projectName: project?.name ?? "",
      action: "swarm_requested",
      message: buildRequestMessage(run, { writableUnavailable }),
      actorType: run.createdByType,
      actorUuid: run.createdByUuid,
      actorName: name,
      recipientType: "agent",
      recipientUuid: run.mainAgentUuid,
      sessionAnchorHint: completionAnchorHint(run),
    }, wakeNotificationUuid);
  } catch (error) {
    if (!tolerated(error)) throw error;
    swarmLogger.warn({ err: error, runUuid }, "Swarm request wake already delivered or recipient lost access");
  }
  const delivered = await hasTurn();
  if (delivered) await stampRequestWake(companyUuid, runUuid);
  return { delivered, wakeNotificationUuid };
}

/** The wake turn exists: the request leaves the re-drive pass for good. */
async function stampRequestWake(companyUuid: string, runUuid: string): Promise<void> {
  await prisma.swarmRun.updateMany({
    where: { uuid: runUuid, companyUuid, requestWakeDeliveredAt: null },
    data: { requestWakeDeliveredAt: new Date() },
  });
}

/**
 * Agents with at least one online daemon connection right now. The wake re-drive passes
 * select only runs whose main agent is in this set: while an agent is offline nothing can
 * change (online-only wakes), so its runs never occupy a batch slot.
 */
async function onlineAgentUuids(now: Date): Promise<string[]> {
  const rows = await prisma.daemonConnection.findMany({
    where: { status: "online", lastSeenAt: { gte: new Date(now.getTime() - STALE_THRESHOLD_MS) } },
    select: { agentUuid: true },
    distinct: ["agentUuid"],
  });
  return rows.map((row) => row.agentUuid);
}

/**
 * Sweeper: re-drive `swarm_requested` wakes of requests whose turn does not exist yet. Only
 * unstamped requests (`requestWakeDeliveredAt` null) of a main agent with an online daemon
 * are selected, oldest first, so requests that are merely waiting never fill the batch.
 */
export async function redriveRequestWakes(options: { olderThanMs?: number; limit?: number; now?: Date } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const online = await onlineAgentUuids(now);
  if (online.length === 0) return 0;
  const runs = await prisma.swarmRun.findMany({
    where: {
      status: "requested",
      requestWakeDeliveredAt: null,
      mainAgentUuid: { in: online },
      createdAt: { lt: new Date(now.getTime() - (options.olderThanMs ?? 5_000)) },
    },
    select: { companyUuid: true, uuid: true },
    orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
    take: options.limit ?? 200,
  });
  let delivered = 0;
  for (const run of runs) {
    try {
      const wakeUuid = requestWakeNotificationUuid(run.uuid);
      if (await prisma.daemonSessionTurn.findUnique({ where: { wakeNotificationUuid: wakeUuid }, select: { uuid: true } })) {
        await stampRequestWake(run.companyUuid, run.uuid);
        continue;
      }
      if ((await deliverRequestWake(run.companyUuid, run.uuid)).delivered) delivered++;
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: run.uuid }, "Swarm request wake re-drive failed");
    }
  }
  return delivered;
}

/** Tell the requesting user that their goal request was declined, expired or cancelled. */
export async function notifyRequestCancelled(run: RunRow, reason: string, by: EventActor): Promise<void> {
  if (run.createdByType !== "user") return;
  const uuid = deterministicUuid(`${requestWakeKey(run.uuid)}:cancelled`);
  try {
    if (await prisma.notification.findFirst({ where: { uuid, companyUuid: run.companyUuid }, select: { uuid: true } })) return;
    const [project, title] = await Promise.all([
      prisma.project.findFirst({ where: { uuid: run.projectUuid, companyUuid: run.companyUuid }, select: { name: true } }),
      targetTitle(run.companyUuid, run.targetType, run.targetUuid),
    ]);
    await notificationService.create({
      uuid,
      companyUuid: run.companyUuid,
      projectUuid: run.projectUuid,
      entityType: run.targetType,
      entityUuid: run.targetUuid,
      entityTitle: title,
      projectName: project?.name ?? "",
      action: "swarm_request_cancelled",
      message: reason === "request_expired"
        ? `Swarm request ${run.uuid} expired: it was not launched within 24 hours.`
        : `Swarm request ${run.uuid} was cancelled by ${by.actorLabel}: ${reason}`,
      actorType: by.actorType,
      actorUuid: by.actorUuid,
      actorName: by.actorLabel,
      recipientType: "user",
      recipientUuid: run.createdByUuid,
    });
  } catch (error) {
    // The cancellation is committed; a lost notice is logged, never undone.
    swarmLogger.warn({ err: error, runUuid: run.uuid }, "Swarm request cancellation notice failed");
  }
}

/** A goal request that already left `requested` by launching (the idempotent-replay case). */
const wasLaunched = (run: RunRow): boolean => run.requestGoal !== null && run.status !== "requested" && run.startedAt !== null;

/**
 * Main-agent path: plan and start a `requested` goal request. The plan is validated by the
 * plan schema and hard limits; its budget fields are REPLACED by the request's tier. The
 * user's request is the authorisation, so the run goes `requested → running` and
 * dispatches with no further confirmation. A repeated launch returns the same run.
 */
export async function launchRequestedRun(auth: AuthContext, runUuid: string, rawPlan: unknown): Promise<SwarmRunDetailDTO> {
  const pre = await loadRun(auth.companyUuid, runUuid);
  if (auth.type !== "agent" || auth.actorUuid !== pre.mainAgentUuid) {
    throw new SwarmError("not_main_agent", "Only the run's main agent can launch it");
  }
  try {
    await requireProjectAccess(auth, pre.projectUuid, "editor");
  } catch (error) {
    if (error instanceof ProjectNotFoundError && pre.status === "requested") {
      const outcome = await runTx(async tx => {
        const run = await lockRun(tx, auth.companyUuid, runUuid);
        if (run.status !== "requested" || !await ineligibleForRun(tx, run)) return null;
        return { run, attempts: await cancelInTx(tx, run, SYSTEM_ACTOR, "main_agent_revoked") };
      });
      if (outcome) {
        await afterCommit(outcome.run, { interrupt: outcome.attempts });
        await notifyRequestCancelled(outcome.run, "main_agent_revoked", SYSTEM_ACTOR);
      }
    }
    throw error;
  }
  if (wasLaunched(pre)) return getRunDetail(auth.companyUuid, runUuid, auth);
  const plan = parsePlan(rawPlan);
  // Re-resolve the owner AS the caller (like proposePlan). If the target was reassigned since
  // the request, the caller is no longer its main agent: the request is cancelled
  // `owner_changed` (the requester is notified and can request again for the new owner) and
  // the call fails `not_main_agent`. The new owner cannot launch it either — the run's
  // mainAgentUuid is the agent that was woken — so a foreign host / cwd is never written.
  let owner: SwarmOwner | null = null;
  let ownerChanged = false;
  try {
    owner = await resolveSwarmOwner(auth.companyUuid, pre.targetType as SwarmTargetType, pre.targetUuid, { actor: auth, mode: plan.mode });
  } catch (error) {
    if (!(error instanceof SwarmError)) throw error;
    if (error.swarmCode === "not_main_agent" || error.swarmCode === "no_agent_owner") ownerChanged = true;
    // A deleted target is "not actionable" (cancel below); every other failure propagates.
    else if (error.swarmCode !== "not_found") throw error;
  }
  // The request's pool is the authorisation: the plan may narrow it, never widen it.
  let delegation: SwarmDelegation | null = null;
  if (owner && !ownerChanged && pre.status === "requested" && !await ineligibleForRun(prisma, pre)) {
    const requested = storedPool(pre);
    const target: ExecutorTarget = { companyUuid: auth.companyUuid, projectUuid: pre.projectUuid, mainAgentUuid: pre.mainAgentUuid, createdAt: pre.createdAt };
    delegation = await applyExecutorRecommendations(
      target, { rootIdeaUuid: owner.rootIdeaUuid, mode: plan.mode, mainPlace: mainPlaceOf(owner) }, plan,
      await resolveDelegation(
        target, plan, plan.candidateAgentUuids ? normalizePool(pre.mainAgentUuid, plan.candidateAgentUuids) : requested,
        { allowedPool: requested },
      ),
    );
  }
  const actor = actorFromAuth(auth);
  const now = new Date();
  const outcome = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, runUuid);
    if (run.status !== "requested") {
      if (wasLaunched(run)) return { run, kind: "replay" as const };
      throw new SwarmError("invalid_transition", `Run is ${run.status}`);
    }
    if (await ineligibleForRun(tx, run)) return { run, kind: "revoked" as const, attempts: await cancelInTx(tx, run, actor, "main_agent_revoked") };
    if (delegation) {
      if (!plan.candidateAgentUuids) delegation.pool = storedPool(run);
      await assertExecutorsValid(run, delegation.pool, delegation.workers.map(worker => worker.executorAgentUuid), { tx, allowedPool: storedPool(run) });
    }
    if (ownerChanged) {
      const attempts = await cancelInTx(tx, run, actor, "owner_changed");
      return { run, kind: "owner_changed" as const, attempts };
    }
    const status = await readTargetStatus(tx, auth.companyUuid, run.targetType as SwarmTargetType, run.targetUuid);
    if (!owner || !delegation || !isTargetActionable(run.targetType as SwarmTargetType, status)) {
      const attempts = await cancelInTx(tx, run, actor, "target_not_actionable");
      return { run, kind: "cancelled" as const, status, attempts };
    }
    const budgets = deriveTierBudgets(run.budgetTier, plan.workers.length, plan.maxAttemptsPerWorker);
    const effective: SwarmPlan = { ...plan, ...budgets };
    assertTransition("run", run.status, "running");
    await tx.swarmRun.updateMany({
      where: { uuid: runUuid, companyUuid: auth.companyUuid, status: "requested" },
      data: {
        ...planRunData(effective),
        status: "running",
        planVersion: 2,
        confirmedVersion: 2,
        confirmedByUuid: run.createdByUuid,
        confirmedAt: now,
        startedAt: now,
        executionHost: owner.connection?.host ?? null,
        executionCwd: owner.connection?.cwd ?? null,
        candidateAgentUuids: delegation.pool,
      },
    });
    await createWorkers(tx, run, effective, now, delegation);
    await appendEvent(tx, run, {
      type: "launched",
      dedupeKey: `launch:${runUuid}`,
      actor,
      payload: { ...planPayload(effective, 2, delegation), budgetTier: run.budgetTier, derivedBudgets: budgets },
    });
    return { run, kind: "started" as const };
  });
  if (outcome.kind === "owner_changed") {
    await afterCommit(outcome.run, { actorUuid: auth.actorUuid, interrupt: outcome.attempts });
    await notifyRequestCancelled(outcome.run, "owner_changed", actor);
    throw new SwarmError("not_main_agent", "The target was reassigned since the request; the swarm request was cancelled");
  }
  if (outcome.kind === "revoked") {
    await afterCommit(outcome.run, { interrupt: outcome.attempts });
    if (outcome.run.requestGoal) await notifyRequestCancelled(outcome.run, "main_agent_revoked", actor);
    throw mainAgentRevoked();
  }
  if (outcome.kind === "cancelled") {
    await afterCommit(outcome.run, { actorUuid: auth.actorUuid, interrupt: outcome.attempts });
    await notifyRequestCancelled(outcome.run, "target_not_actionable", actor);
    throw new SwarmError(
      "target_not_actionable",
      `The ${outcome.run.targetType} is ${outcome.status ?? "deleted"}; the swarm run was cancelled`,
    );
  }
  if (outcome.kind === "started") {
    await afterCommit(outcome.run, { actorUuid: auth.actorUuid });
    await dispatchAfterStart(outcome.run);
  }
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

/** Sweeper: cancel goal requests that were not launched within 24 hours (`request_expired`). */
export async function expireRequestedRuns(options: { now?: Date; limit?: number } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const runs = await prisma.swarmRun.findMany({
    where: { status: "requested", createdAt: { lt: new Date(now.getTime() - SWARM_REQUEST_EXPIRY_MS) } },
    select: { companyUuid: true, uuid: true },
    orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
    take: options.limit ?? 200,
  });
  let expired = 0;
  for (const snapshot of runs) {
    try {
      const run = await runTx(async (tx) => {
        const locked = await lockRun(tx, snapshot.companyUuid, snapshot.uuid);
        if (locked.status !== "requested") return null;
        await cancelInTx(tx, locked, SYSTEM_ACTOR, "request_expired");
        return locked;
      });
      if (!run) continue;
      expired++;
      await afterCommit(run);
      await notifyRequestCancelled(run, "request_expired", SYSTEM_ACTOR);
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: snapshot.uuid }, "Swarm request expiry failed");
    }
  }
  return expired;
}

/** Sweeper: cancel plans left `pending_confirmation` for 7 days (`plan_expired`); nothing ever dispatched. */
export async function expirePendingPlans(options: { now?: Date; limit?: number } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const runs = await prisma.swarmRun.findMany({
    where: { status: "pending_confirmation", createdAt: { lt: new Date(now.getTime() - SWARM_PLAN_EXPIRY_MS) } },
    select: { companyUuid: true, uuid: true },
    orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
    take: options.limit ?? 200,
  });
  let expired = 0;
  for (const snapshot of runs) {
    try {
      const run = await runTx(async (tx) => {
        const locked = await lockRun(tx, snapshot.companyUuid, snapshot.uuid);
        if (locked.status !== "pending_confirmation") return null;
        await cancelInTx(tx, locked, SYSTEM_ACTOR, "plan_expired");
        return locked;
      });
      if (!run) continue;
      expired++;
      await afterCommit(run);
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: snapshot.uuid }, "Swarm plan expiry failed");
    }
  }
  return expired;
}

// ===== Cancellation =====

/**
 * Who may edit or cancel a run: its main agent, or a user with editor access on the run's
 * project AND its target entity (the same gate as start / confirm). A target deleted since
 * the run started cannot be resolved; the project editor check alone then decides, so the
 * run can still be stopped. A target the user merely cannot see is NOT treated as deleted.
 */
async function assertRunOperator(auth: AuthContext, run: RunRow): Promise<void> {
  if (auth.type === "agent") {
    if (auth.actorUuid !== run.mainAgentUuid) throw new SwarmError("not_main_agent", "Only the run's main agent can do this");
  } else if (auth.type !== "user") {
    throw new SwarmError("forbidden", "Unsupported actor");
  }
  await requireProjectAccess(auth, run.projectUuid, "editor");
  // Only a target that no longer exists skips the entity check; a target the user cannot
  // see (access level none) is refused like any other missing editor role.
  if (auth.type === "user" && await resolveEntityProjectUuid(auth.companyUuid, run.targetType as SwarmTargetType, run.targetUuid)) {
    await requireEntityAccess(auth, run.targetType as SwarmTargetType, run.targetUuid, "editor");
  }
}

/** Cancel a run inside a transaction: every live worker and attempt ends `cancelled`. */
export async function cancelInTx(tx: Tx, run: RunRow, actor: EventActor, reason: string): Promise<SwarmAttemptRef[]> {
  assertTransition("run", run.status, "cancelled");
  const workers = await tx.swarmWorker.findMany({ where: { runUuid: run.uuid, companyUuid: run.companyUuid } });
  for (const worker of workers) {
    if (isTerminalWorker(worker.status)) continue;
    await transitionWorker(tx, run, worker, "cancelled", { actor, reason: "run_cancelled" });
  }
  const attempts = await endActiveAttempts(tx, run, "cancelled");
  await hooks.revokeCredentials(tx, { companyUuid: run.companyUuid, runUuid: run.uuid });
  await tx.swarmRun.updateMany({
    where: { uuid: run.uuid, companyUuid: run.companyUuid, status: run.status },
    data: { status: "cancelled", cancelReason: reason, endedAt: new Date() },
  });
  await appendEvent(tx, run, { type: "cancelled", dedupeKey: `cancel:${run.uuid}`, actor, payload: { reason, from: run.status } });
  return attempts;
}

function defaultCancelReason(auth: AuthContext, status: string): string {
  if (auth.type === "user") return "user_cancelled";
  return status === "requested" ? "declined_by_agent" : "agent_cancelled";
}

export interface CancelRunOptions {
  reason?: string;
  /**
   * Precondition, checked under the run lock: cancel only while the run is still in this
   * status (e.g. `pending_confirmation` from "Cancel plan"), so a plan another editor
   * confirmed meanwhile is never interrupted. A mismatch throws `stale_plan_version` (409).
   */
  expectedStatus?: string;
  /** Precondition, checked under the run lock: the plan version the caller saw. */
  expectedPlanVersion?: number;
}

/**
 * Cancel a run. The main agent may also decline its own `requested` goal request (default
 * reason `declined_by_agent`); the requesting user is then notified. An already-cancelled
 * run is an idempotent success; otherwise the optional expected status / plan version must
 * still hold.
 */
export async function cancelRun(auth: AuthContext, runUuid: string, options: CancelRunOptions = {}): Promise<SwarmRunDetailDTO> {
  const pre = await loadRun(auth.companyUuid, runUuid);
  await assertRunOperator(auth, pre);
  const actor = actorFromAuth(auth);
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, runUuid);
    if (run.status === "cancelled") return { run, attempts: null, reason: null };
    if (options.expectedStatus !== undefined && run.status !== options.expectedStatus) {
      throw new SwarmError("stale_plan_version", `The run is ${run.status}, not ${options.expectedStatus}; re-read it`);
    }
    if (options.expectedPlanVersion !== undefined && run.planVersion !== options.expectedPlanVersion) {
      throw new SwarmError("stale_plan_version", `Plan version ${options.expectedPlanVersion} is stale (current ${run.planVersion})`);
    }
    const reason = options.reason?.trim().slice(0, 500) || defaultCancelReason(auth, run.status);
    return { run, attempts: await cancelInTx(tx, run, actor, reason), reason };
  });
  if (result.attempts) {
    await afterCommit(result.run, { actorUuid: auth.actorUuid, interrupt: result.attempts });
    if (result.run.status === "requested" && auth.actorUuid !== result.run.createdByUuid) {
      await notifyRequestCancelled(result.run, result.reason!, actor);
    }
  }
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

export async function cancelWorker(auth: AuthContext, workerUuid: string): Promise<SwarmRunDetailDTO> {
  const worker = await prisma.swarmWorker.findFirst({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
  if (!worker) throw new SwarmError("not_found", "Swarm worker not found");
  const pre = await loadRun(auth.companyUuid, worker.runUuid);
  await assertRunOperator(auth, pre);
  const actor = actorFromAuth(auth);
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, worker.runUuid);
    const current = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: workerUuid, companyUuid: auth.companyUuid } });
    if (current.status === "cancelled") return { run, attempts: null, completed: false };
    if (run.status !== "running") throw new SwarmError("invalid_transition", `Run is ${run.status}`);
    await transitionWorker(tx, run, current, "cancelled", { actor, reason: "worker_cancelled" });
    const attempts = await endActiveAttempts(tx, run, "cancelled", workerUuid);
    await hooks.revokeCredentials(tx, { companyUuid: run.companyUuid, runUuid: run.uuid, workerUuid });
    return { run, attempts, completed: await maybeComplete(tx, run) };
  });
  if (result.attempts) {
    await afterCommit(result.run, { actorUuid: auth.actorUuid, interrupt: result.attempts, completed: result.completed });
  }
  return getRunDetail(auth.companyUuid, worker.runUuid, auth);
}

// ===== System-side worker termination (dispatcher / sweeper, Task 3) =====

/**
 * End one worker as `failed` with a reason (`attempts_exhausted`,
 * `no_capable_daemon_timeout`, `budget_exhausted`, …) without creating an attempt.
 * A terminal worker is left unchanged. Counts toward completion like any terminal state.
 */
export async function failWorker(
  companyUuid: string,
  workerUuid: string,
  reason: string,
  actor: EventActor = SYSTEM_ACTOR,
  options: {
    /**
     * Dispatch-wait timeout guard: fail only if, re-read UNDER the run lock, the worker still
     * passes `dispatchWaitExpiry` at `now` — the same predicate as the sweeper's SQL: a classified
     * counting wait reason whose total (dispatchWaitStartedAt + dispatchWaitSec) or delegated
     * retry grace (offlineSince + 240 s) deadline has passed. The sweep selects candidates outside
     * the lock, so a worker dispatched, re-classified `queued`, or whose retry clock was reset in
     * between must be left untouched. The `worker_failed` payload names the executor, the wait
     * reason and the deadline that fired.
     */
    dispatchWaitExpiredAt?: Date;
    /**
     * Dispatch-time failure guard (no_capable_daemon / executor_repo_mismatch /
     * writable_requires_yolo): the dispatcher decides the failure from a worker row and a
     * connection lookup read OUTSIDE the run lock. Fail only if, re-read UNDER the lock, the
     * worker is still waiting (`pending` / `retrying`) on the SAME `currentAttempt` — a
     * concurrent pass that dispatched it (or a newer attempt that already ended) in between
     * must be left untouched, never killed.
     */
    undispatchedAttempt?: number;
    /** Extra metadata for the `worker_failed` event (e.g. the delegated executor). */
    payload?: Record<string, unknown>;
  } = {},
): Promise<{ changed: boolean; completed: boolean }> {
  const worker = await prisma.swarmWorker.findFirst({ where: { uuid: workerUuid, companyUuid } });
  if (!worker) throw new SwarmError("not_found", "Swarm worker not found");
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, companyUuid, worker.runUuid);
    const current = await tx.swarmWorker.findFirstOrThrow({ where: { uuid: workerUuid, companyUuid } });
    if (isTerminalWorker(current.status) || run.status !== "running") return { run, changed: false, completed: false, attempts: [] };
    let waitPayload: Record<string, unknown> | null = null;
    if (options.dispatchWaitExpiredAt) {
      // The sweeper's SQL predicate, re-evaluated on the LOCKED row with the same `now`: only a
      // classified counting wait (never queued / null) whose total or grace deadline passed.
      const expiry = dispatchWaitExpiry(current, run, options.dispatchWaitExpiredAt);
      if (!expiry) return { run, changed: false, completed: false, attempts: [] };
      waitPayload = { executorAgentUuid: current.executorAgentUuid, waitReason: current.waitReason, deadline: expiry.deadline };
    }
    if (options.undispatchedAttempt !== undefined) {
      const waiting = current.status === "pending" || current.status === "retrying";
      if (!waiting || current.currentAttempt !== options.undispatchedAttempt) return { run, changed: false, completed: false, attempts: [] };
    }
    if (options.undispatchedAttempt !== undefined || options.dispatchWaitExpiredAt) {
      if (await isRevokedForRun({ companyUuid, agentUuid: run.mainAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid }, tx)) return { run, changed: false, completed: false, attempts: [] };
      const record = await revocationForRun({ companyUuid, agentUuid: current.executorAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid }, tx);
      if (record) {
        const ended = await terminateWorkerForRevocation(tx, { run, worker: current, attempt: current.currentAttempt, source: record.source });
        return { run, changed: true, completed: await maybeComplete(tx, run), attempts: ended ? [ended] : [] };
      }
    }
    const payload = waitPayload ? { ...options.payload, ...waitPayload } : options.payload;
    await transitionWorker(tx, run, current, "failed", { actor, reason, ...(payload ? { payload } : {}) });
    const attempts = await endActiveAttempts(tx, run, "failed", workerUuid, reason);
    await hooks.revokeCredentials(tx, { companyUuid, runUuid: run.uuid, workerUuid });
    return { run, changed: true, completed: await maybeComplete(tx, run), attempts };
  });
  if (result.changed) await afterCommit(result.run, { completed: result.completed, interrupt: result.attempts });
  return { changed: result.changed, completed: result.completed };
}

/**
 * Dispatch stopped (e.g. the advisory budget is spent): every `pending` / `retrying`
 * worker of the run becomes `failed` with `reason` and no new attempt; the run then
 * aggregates once if nothing else is live.
 */
export async function failUndispatchedWorkers(
  companyUuid: string,
  runUuid: string,
  reason: string,
  actor: EventActor = SYSTEM_ACTOR,
): Promise<{ failed: number; completed: boolean }> {
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, companyUuid, runUuid);
    if (run.status !== "running") return { run, failed: 0, completed: false, attempts: [] as SwarmAttemptRef[] };
    const workers = await tx.swarmWorker.findMany({
      where: { runUuid, companyUuid, status: { in: ["pending", "retrying"] } },
    });
    const attempts: SwarmAttemptRef[] = [];
    for (const worker of workers) {
      await transitionWorker(tx, run, worker, "failed", { actor, reason });
      // A retrying worker may still own a live earlier attempt (e.g. a writable retry
      // waiting for exit confirmation): end it and revoke its token with the worker.
      attempts.push(...await endActiveAttempts(tx, run, "failed", worker.uuid, reason));
      await hooks.revokeCredentials(tx, { companyUuid, runUuid, workerUuid: worker.uuid });
    }
    return { run, failed: workers.length, completed: await maybeComplete(tx, run), attempts };
  });
  if (result.failed) {
    await afterCommit(result.run, { completed: result.completed, interrupt: result.attempts });
  }
  return { failed: result.failed, completed: result.completed };
}

// ===== Deliveries (worker side) =====

/**
 * Accept a worker's result only from the CURRENT attempt of a live (dispatched/running)
 * worker of a running run. A repeated `dedupeKey` returns the stored delivery.
 *
 * Cancel / supersede races are decided BEFORE this function, at the auth layer: every path
 * that ends a worker or attempt (run or worker cancel, `failWorker`, lost / timed out /
 * exited attempts via swarm-dispatch `retryOrFailInTx`, a superseding attempt) revokes the
 * attempt's credential in the same transaction, and `validateWorkerToken` also refuses a
 * terminal worker, a superseded attempt or a run that is no longer running. So a worker that
 * finishes just after it was cancelled gets 401 and its delivery is NOT stored: the attempt
 * leaves one metadata-only `delivery_rejected_stale` event (swarm-credential
 * `recordStaleRejection`) and the result is lost. The revocation is re-checked here under
 * the run lock (`credential_revoked`) for a cancel that commits between authentication and
 * this transaction.
 *
 * `accepted=false` + `delivery_late` (stored, no state change) is therefore reachable only
 * for a delivery whose credential is still valid while its worker / attempt / run is no
 * longer live — i.e. a context without a credential binding. It never changes state.
 */
export async function deliver(
  auth: SwarmAttemptAuth,
  rawInput: SwarmDeliveryInput,
): Promise<{ delivery: SwarmDeliveryDTO; accepted: boolean; duplicate: boolean }> {
  const parsed = deliverySchema.safeParse(rawInput);
  if (!parsed.success) throw new SwarmError("invalid_plan", parsed.error.issues.map((i) => i.message).join("; "));
  const input = parsed.data;
  const ctx = auth.swarmWorker;
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, ctx.runUuid);
    const actor = await workerActor(tx, auth, run);
    const worker = await tx.swarmWorker.findFirst({ where: { uuid: ctx.workerUuid, runUuid: run.uuid, companyUuid: auth.companyUuid } });
    const attempt = worker
      ? await tx.swarmAttempt.findFirst({ where: { workerUuid: worker.uuid, attempt: ctx.attempt, companyUuid: auth.companyUuid } })
      : null;
    if (!worker || !attempt) throw new SwarmError("attempt_not_found", "Swarm attempt not found");
    const dedupeKey = `${attempt.uuid}:${input.dedupeKey}`;
    const existing = await tx.swarmDelivery.findUnique({ where: { dedupeKey } });
    if (existing) return { run, delivery: existing, accepted: existing.accepted, duplicate: true, completed: false };
    if (run.mode === "writable") {
      // Single writer per worktree: a writable result is a commit on the worker's branch that
      // descends from the HEAD recorded under the worktree lock — late commits of an earlier
      // attempt never count as this attempt's delivery.
      // The worker's flag is only its own claim: the daemon re-checks the delivered SHA at
      // exit (verifyDeliverySha) and finalize cites / merges only `verified` deliveries.
      // A failed worker may report its failure without committing anything.
      if (input.outcome === "succeeded" && !input.commitSha) {
        throw new SwarmError("invalid_delivery", "A succeeded writable delivery must carry the commitSha of the worker branch head");
      }
      if (input.outcome === "succeeded" && input.descendsFromStartHead !== true) {
        throw new SwarmError("invalid_delivery",
          "A succeeded writable delivery must confirm descendsFromStartHead (git merge-base --is-ancestor $CHORUS_SWARM_START_HEAD <commitSha>)");
      }
    }
    if (ctx.credentialUuid) {
      const credential = await tx.swarmWorkerCredential.findFirst({
        where: { uuid: ctx.credentialUuid, companyUuid: auth.companyUuid },
        select: { revokedAt: true },
      });
      if (!credential || credential.revokedAt) throw new SwarmError("credential_revoked", "Worker credential is revoked");
    }
    const accepted =
      run.status === "running" &&
      attempt.attempt === worker.currentAttempt &&
      (worker.status === "dispatched" || worker.status === "running");
    const delivery = await tx.swarmDelivery.create({
      data: {
        companyUuid: auth.companyUuid,
        runUuid: run.uuid,
        workerUuid: worker.uuid,
        attempt: attempt.attempt,
        dedupeKey,
        accepted,
        outcome: input.outcome,
        summary: redactSecrets(input.summary),
        ...(input.detail === undefined ? {} : { detail: json(redactSecrets(input.detail)) }),
        commitSha: input.commitSha ?? null,
        shaVerification: run.mode === "writable" && input.commitSha ? "pending" : null,
      },
    });
    if (!accepted) {
      await appendEvent(tx, run, {
        type: "delivery_late",
        dedupeKey: `delivery:${dedupeKey}`,
        actor,
        workerUuid: worker.uuid,
        attempt: attempt.attempt,
        payload: {
          deliveryUuid: delivery.uuid,
          outcome: input.outcome,
          workerStatus: worker.status,
          runStatus: run.status,
          currentAttempt: worker.currentAttempt,
        },
      });
      return { run, delivery, accepted, duplicate: false, completed: false };
    }
    let live: Pick<WorkerRow, "uuid" | "status" | "currentAttempt"> = worker;
    if (worker.status === "dispatched") {
      // The result raced the daemon's ack: record the implicit start first.
      await transitionWorker(tx, run, worker, "running", { actor, payload: { implicit: true } });
      live = { ...worker, status: "running" };
    }
    await transitionWorker(tx, run, live, input.outcome, {
      actor,
      eventType: "delivery_accepted",
      reason: input.outcome === "failed" ? "delivered_failure" : null,
      data: { acceptedDeliveryUuid: delivery.uuid },
      payload: {
        deliveryUuid: delivery.uuid, outcome: input.outcome, commitSha: input.commitSha ?? null,
        ...(run.mode === "writable" ? {
          startHead: attempt.startHead ?? null,
          workerClaimsDescends: input.descendsFromStartHead ?? null,
          shaVerification: input.commitSha ? "pending" : null,
        } : {}),
      },
    });
    await tx.swarmAttempt.updateMany({
      where: { uuid: attempt.uuid, companyUuid: auth.companyUuid },
      data: { status: input.outcome, endedAt: new Date() },
    });
    // A delivery that raced the daemon's ack leaves the token in the turn payload: the
    // attempt is over, so it is never needed again.
    await scrubAttemptTokens(tx, { uuid: attempt.uuid, companyUuid: auth.companyUuid });
    return { run, delivery, accepted, duplicate: false, completed: await maybeComplete(tx, run) };
  });
  if (!result.duplicate) await afterCommit(result.run, { completed: result.completed });
  return { delivery: toDeliveryDTO(result.delivery), accepted: result.accepted, duplicate: result.duplicate };
}

// ===== Completion outbox =====

function completionAnchorHint(run: Pick<RunRow, "mainSessionId">): string {
  return run.mainSessionId.startsWith("task:") ? run.mainSessionId : "idea";
}

async function actorName(companyUuid: string, type: string, uuid: string): Promise<string> {
  if (type === "user") {
    const user = await prisma.user.findFirst({ where: { companyUuid, uuid }, select: { name: true, email: true } });
    return user?.name || user?.email || "User";
  }
  const agent = await prisma.agent.findFirst({ where: { companyUuid, uuid }, select: { name: true } });
  return agent?.name || "Agent";
}

async function targetTitle(companyUuid: string, type: string, uuid: string): Promise<string> {
  const where = { companyUuid, uuid };
  const select = { title: true } as const;
  const row = type === "task"
    ? await prisma.task.findFirst({ where, select })
    : type === "idea"
      ? await prisma.idea.findFirst({ where, select })
      : await prisma.proposal.findFirst({ where, select });
  return row?.title ?? "Swarm run";
}

export function buildCompletionMessage(counts: Record<string, number>, usage: SwarmUsageDTO, runUuid?: string): string {
  const unreported = usage.unreportedTurns ? `, ${usage.unreportedTurns} turns not reported` : "";
  // The run UUID must be in the wake text: the notification's entity is the run's TARGET
  // (Task / Idea / Proposal), and a target can carry several runs, so without it the main
  // agent cannot tell which run to read and finalize.
  return (
    `Swarm run ${runUuid ? `${runUuid} ` : ""}finished: ${counts.succeeded ?? 0} succeeded, ${counts.failed ?? 0} failed, ` +
    `${counts.cancelled ?? 0} cancelled. Known usage ${usage.knownTotalTokens} tokens` +
    ` across ${usage.reportedTurns} turns${unreported}.`
  );
}

/** One read-only HEAD warning of the completion summary (D8). */
export interface ReadonlyHeadWarning {
  type: "readonly_head_mismatch" | "readonly_head_divergence";
  payload: unknown;
}

/** A group of workers whose latest attempt started on the same HEAD. */
export interface ReadonlyHeadGroup {
  head: string;
  workerUuids: string[];
}

/**
 * D8: every worker's LATEST reported start HEAD, grouped by HEAD — regrouped from the attempts
 * (never from the last divergence event, which only names the workers known when it was
 * written). Null when fewer than two distinct HEADs were read.
 */
export function readonlyHeadGroups(attempts: ReadonlyArray<Pick<AttemptRow, "workerUuid" | "attempt" | "startHead">>): ReadonlyHeadGroup[] | null {
  const latest = new Map<string, string>();
  for (const attempt of [...attempts].sort((a, b) => a.attempt - b.attempt)) {
    if (attempt.startHead) latest.set(attempt.workerUuid, attempt.startHead);
  }
  const groups = new Map<string, string[]>();
  for (const [workerUuid, head] of latest) groups.set(head, [...(groups.get(head) ?? []), workerUuid]);
  return groups.size > 1 ? [...groups].map(([head, workerUuids]) => ({ head, workerUuids })) : null;
}

/**
 * harden-swarm-dispatch-resilience D8: the completion wake's HEAD-drift lines, so the main agent
 * can weigh read-only results that read different code. Empty when nothing drifted. `groups`
 * (from {@link readonlyHeadGroups}) is the divergence source; without it (older callers) the
 * last `readonly_head_divergence` event is used.
 */
export function readonlyHeadSummary(
  warnings: readonly ReadonlyHeadWarning[],
  indexOf: ReadonlyMap<string, number>,
  groups?: ReadonlyArray<ReadonlyHeadGroup> | null,
): string {
  const worker = (uuid: unknown) => (typeof uuid === "string" && indexOf.has(uuid) ? `worker ${indexOf.get(uuid)}` : "a worker");
  const lines: string[] = [];
  for (const warning of warnings) {
    const p = (warning.payload ?? {}) as Record<string, unknown>;
    if (warning.type === "readonly_head_mismatch") {
      lines.push(`${worker(p.workerUuid)} attempt ${String(p.attempt)} read ${String(p.actual)}, expected baseSha ${String(p.expected)}`);
    }
  }
  const divergence = warnings.filter((w) => w.type === "readonly_head_divergence").at(-1);
  const heads: ReadonlyArray<{ head?: unknown; workerUuids?: unknown }> = groups !== undefined
    ? groups ?? []
    : Array.isArray((divergence?.payload as { heads?: unknown } | undefined)?.heads)
      ? ((divergence!.payload as { heads: Array<{ head?: unknown; workerUuids?: unknown }> }).heads)
      : [];
  if (heads.length > 1) {
    lines.push(`workers read different commits (no baseSha set): ${heads.map((h) =>
      `${String(h.head)} (${(Array.isArray(h.workerUuids) ? h.workerUuids : []).map(worker).join(", ")})`).join("; ")}`);
  }
  return lines.length ? ` Read-only HEAD warnings: ${lines.join("; ")}.` : "";
}

function tolerated(error: unknown): boolean {
  return isUniqueViolation(error) || error instanceof ProjectAccessDeniedError;
}

type WakeParams = Parameters<typeof notificationService.createReturningTurn>[0];

/**
 * Create the wake notification (uuid `wakeNotificationUuid`) and its turn, or — when the
 * notification already exists but its turn does not (a crash between the two writes, or the
 * main agent's daemon was offline) — re-run only the turn step. The turn is unique on
 * `wakeNotificationUuid`, so this can never create a second one.
 */
async function ensureWakeTurn(wake: WakeParams, wakeNotificationUuid: string): Promise<void> {
  const existing = await prisma.notification.findFirst({ where: { uuid: wakeNotificationUuid, companyUuid: wake.companyUuid } });
  if (!existing) {
    await notificationService.createReturningTurn({ ...wake, uuid: wakeNotificationUuid });
    return;
  }
  const turn = await prisma.daemonSessionTurn.findUnique({ where: { wakeNotificationUuid }, select: { uuid: true } });
  if (!turn) await createTurnAndResolveTarget({ ...wake, wakeContext: createWakeContext(existing) });
}

/**
 * Deliver the run's completion exactly once (idempotent outbox drain): wake the main agent
 * with `swarm_run_completed` in `run.mainSessionId` using a notification uuid derived from
 * the dedupe key (so a retry collides instead of creating a second turn), notify a human
 * creator with the summary, then stamp `wakeDeliveredAt`. Safe to call repeatedly and
 * concurrently; the sweeper re-drives undelivered completions.
 *
 * `wakeDeliveredAt` is stamped only once the wake TURN exists (or the main agent can never
 * receive it: no project access). While the main agent's daemon is offline the wake
 * notification exists but no turn does (online-only wake), so the event stays undelivered
 * and the sweeper re-drives it; once a daemon reconnects the re-drive creates exactly one
 * turn (unique on the deterministic `wakeNotificationUuid`).
 */
export async function deliverCompletion(
  companyUuid: string,
  runUuid: string,
): Promise<{ delivered: boolean; wakeNotificationUuid: string; awaitingDaemon?: boolean }> {
  const dedupeKey = completionDedupeKey(runUuid);
  const wakeNotificationUuid = deterministicUuid(`${dedupeKey}:wake`);
  const event = await prisma.swarmRunEvent.findFirst({ where: { companyUuid, dedupeKey } });
  if (!event || event.wakeDeliveredAt) return { delivered: false, wakeNotificationUuid };
  const run = await loadRun(companyUuid, runUuid);
  if (run.status !== "aggregating") {
    // Already finalized (by the main agent or the 24 h auto-finalize): nothing is left to
    // wake the main agent for. Close the outbox entry without a wake turn or notification.
    await prisma.swarmRunEvent.updateMany({
      where: { uuid: event.uuid, companyUuid, wakeDeliveredAt: null },
      data: { wakeDeliveredAt: new Date() },
    });
    return { delivered: false, wakeNotificationUuid };
  }
  const [workers, project, title, name, headWarnings, headAttempts] = await Promise.all([
    prisma.swarmWorker.findMany({ where: { runUuid, companyUuid }, select: { status: true, uuid: true, index: true } }),
    prisma.project.findFirst({ where: { uuid: run.projectUuid, companyUuid }, select: { name: true } }),
    targetTitle(companyUuid, run.targetType, run.targetUuid),
    actorName(companyUuid, run.createdByType, run.createdByUuid),
    run.mode === "readonly"
      ? prisma.swarmRunEvent.findMany({
        where: { runUuid, companyUuid, type: { in: ["readonly_head_mismatch", "readonly_head_divergence"] } },
        orderBy: { seq: "asc" },
        select: { type: true, payload: true },
      })
      : Promise.resolve([]),
    run.mode === "readonly" && !run.baseSha
      ? prisma.swarmAttempt.findMany({ where: { runUuid, companyUuid }, select: { workerUuid: true, attempt: true, startHead: true } })
      : Promise.resolve([]),
  ]);
  const usage = await computeUsage(companyUuid, run);
  // With a baseSha there is no divergence (mismatch lines only); without one, regroup every
  // worker's latest HEAD from the attempts.
  const headLines = readonlyHeadSummary(
    headWarnings as ReadonlyHeadWarning[],
    new Map(workers.map((w) => [w.uuid, w.index])),
    run.mode === "readonly" ? (run.baseSha ? null : readonlyHeadGroups(headAttempts)) : undefined,
  );
  const base = {
    companyUuid,
    projectUuid: run.projectUuid,
    entityType: run.targetType,
    entityUuid: run.targetUuid,
    entityTitle: title,
    projectName: project?.name ?? "",
    action: "swarm_run_completed",
    message: buildCompletionMessage(countStatuses(workers), usage, run.uuid) + headLines,
    actorType: run.createdByType,
    actorUuid: run.createdByUuid,
    actorName: name,
  };
  const wake = { ...base, recipientType: "agent", recipientUuid: run.mainAgentUuid, sessionAnchorHint: completionAnchorHint(run) };
  const canReceive = await canActorAccessProject(companyUuid, { type: "agent", uuid: run.mainAgentUuid }, run.projectUuid, "viewer");
  try {
    await ensureWakeTurn(wake, wakeNotificationUuid);
  } catch (error) {
    if (!tolerated(error)) throw error;
    swarmLogger.warn({ err: error, runUuid }, "Swarm completion wake already delivered or recipient lost access");
  }
  if (run.createdByType === "user") {
    const summaryUuid = deterministicUuid(`${dedupeKey}:creator`);
    try {
      const existing = await prisma.notification.findFirst({ where: { uuid: summaryUuid, companyUuid }, select: { uuid: true } });
      if (!existing) {
        await notificationService.create({ ...base, uuid: summaryUuid, recipientType: "user", recipientUuid: run.createdByUuid });
      }
    } catch (error) {
      if (!tolerated(error)) throw error;
      swarmLogger.warn({ err: error, runUuid }, "Swarm creator summary already delivered or creator lost access");
    }
  }
  const turn = canReceive
    ? await prisma.daemonSessionTurn.findUnique({ where: { wakeNotificationUuid }, select: { uuid: true } })
    : null;
  if (canReceive && !turn) {
    // Online-only wake: no daemon of the main agent is reachable. Keep the outbox entry
    // open; the sweeper re-drives it once a daemon reconnects.
    return { delivered: false, wakeNotificationUuid, awaitingDaemon: true };
  }
  const { count } = await prisma.swarmRunEvent.updateMany({
    where: { uuid: event.uuid, companyUuid, wakeDeliveredAt: null },
    data: { wakeDeliveredAt: new Date() },
  });
  if (count > 0) emitRunChanged(run, "updated");
  return { delivered: count > 0, wakeNotificationUuid };
}

/**
 * Sweeper entry point: re-drive completion events still lacking `wakeDeliveredAt`. Only
 * events whose main agent has an online daemon are selected (oldest first): an offline
 * agent's wake cannot be delivered until it reconnects, so it never fills the batch.
 */
export async function redriveCompletions(options: { olderThanMs?: number; limit?: number; now?: Date } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const online = await onlineAgentUuids(now);
  if (online.length === 0) return 0;
  const events = await prisma.swarmRunEvent.findMany({
    where: {
      type: "completed",
      wakeDeliveredAt: null,
      createdAt: { lt: new Date(now.getTime() - (options.olderThanMs ?? 5_000)) },
      run: { mainAgentUuid: { in: online } },
    },
    select: { companyUuid: true, runUuid: true },
    orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
    take: options.limit ?? 200,
  });
  let delivered = 0;
  for (const event of events) {
    try {
      if ((await deliverCompletion(event.companyUuid, event.runUuid)).delivered) delivered++;
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: event.runUuid }, "Swarm completion re-drive failed");
    }
  }
  return delivered;
}

// ===== Finalize (main agent, aggregating only) =====

/**
 * The merged workers of a finalize, keyed by worker uuid with the merged SHA (null for a
 * readonly run). Writable runs must name, per worker, the SHA that was actually merged
 * (`merged: [{ workerUuid, sha }]`), and it must equal the worker's accepted delivery
 * `verifiedSha`: the daemon verified exactly that commit, never a later branch tip. The
 * deprecated `mergedWorkerUuids` (no SHA) is accepted for readonly runs only.
 *
 * A worker whose executor was revoked with a retained branch (`revokedBranch`, set by
 * swarm-revocation `revokeForExecutor`) has no accepted delivery to verify against. It may be
 * listed only with `confirmRevokedMerge: true` (else `revoked_merge_unconfirmed`) AND only when
 * the server-side human authorisation exists (swarm-retained-branch): the branch has a
 * daemon-verified SHA, the main agent's current human owner recorded a `revoked_merge_authorized`
 * event for exactly that SHA, and the named merged SHA equals it. Otherwise 409
 * `revoked_branch_unverified` / `revoked_merge_unauthorized`, and the branch stays retained.
 * Checked inside the finalize transaction, after the run lock.
 */
async function resolveMerged(
  tx: Tx,
  run: RunRow,
  input: SwarmFinalizeParsed,
  revokedBranchWorkers: ReadonlySet<string> = new Set(),
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const revokedListed = [...input.merged.map((item) => item.workerUuid), ...input.mergedWorkerUuids]
    .find((uuid) => revokedBranchWorkers.has(uuid));
  if (revokedListed && !input.confirmRevokedMerge) {
    throw new SwarmError("revoked_merge_unconfirmed",
      `Worker ${revokedListed} was stopped by an executor revocation and its branch is retained; ` +
      "merge it only after a human authorised it, with confirmRevokedMerge: true");
  }
  const revokedMerged = input.merged.filter((item) => revokedBranchWorkers.has(item.workerUuid));
  const revokedStates = revokedMerged.length
    ? await loadRetainedBranchStates(tx, {
      companyUuid: run.companyUuid,
      runUuid: run.uuid,
      ownerUuid: (await tx.agent.findFirst({
        where: { companyUuid: run.companyUuid, uuid: run.mainAgentUuid }, select: { ownerUuid: true },
      }))?.ownerUuid ?? null,
      workerUuids: revokedMerged.map((item) => item.workerUuid),
    })
    : new Map<string, RetainedBranchState>();
  if (run.mode !== "writable") {
    if (input.merged.length) throw new SwarmError("invalid_summary", "A readonly run has no commits to merge");
    for (const uuid of input.mergedWorkerUuids) result.set(uuid, null);
    return result;
  }
  if (input.mergedWorkerUuids.length) {
    throw new SwarmError("invalid_summary",
      "mergedWorkerUuids is deprecated for writable runs: pass merged: [{ workerUuid, sha }] with the verifiedSha you merged");
  }
  if (!input.merged.length) return result;
  const deliveries = await tx.swarmDelivery.findMany({
    where: {
      runUuid: run.uuid, companyUuid: run.companyUuid, accepted: true, shaVerification: "verified",
      workerUuid: { in: input.merged.map((item) => item.workerUuid) },
    },
    select: { workerUuid: true, verifiedSha: true },
  });
  const verifiedOf = new Map<string, Set<string>>();
  for (const delivery of deliveries) {
    if (!delivery.verifiedSha) continue;
    const set = verifiedOf.get(delivery.workerUuid) ?? new Set<string>();
    set.add(delivery.verifiedSha.toLowerCase());
    verifiedOf.set(delivery.workerUuid, set);
  }
  for (const item of input.merged) {
    if (result.has(item.workerUuid)) throw new SwarmError("invalid_summary", `Worker ${item.workerUuid} is listed twice in merged`);
    if (revokedBranchWorkers.has(item.workerUuid)) {
      const branch = revokedStates.get(item.workerUuid);
      if (!branch?.verifiedSha || !branch.hasCommits) {
        throw new SwarmError("revoked_branch_unverified",
          `Worker ${item.workerUuid}: its retained branch has no daemon-verified commit yet; it stays retained`);
      }
      if (!branch.authorized) {
        throw new SwarmError("revoked_merge_unauthorized",
          `Worker ${item.workerUuid}: the main agent's owner has not allowed merging its retained branch at ${branch.verifiedSha} ` +
          "(the \"Allow merge\" action records that authorisation); it stays retained");
      }
      if (item.sha !== branch.verifiedSha) {
        throw new SwarmError("revoked_merge_unauthorized",
          `Worker ${item.workerUuid}: merged sha ${item.sha} is not the authorised retained-branch commit ${branch.verifiedSha}`);
      }
      result.set(item.workerUuid, item.sha);
      continue;
    }
    const verified = verifiedOf.get(item.workerUuid);
    if (!verified) {
      throw new SwarmError("invalid_summary", `Worker ${item.workerUuid} has no daemon-verified commit and cannot be marked merged`);
    }
    if (!verified.has(item.sha)) {
      throw new SwarmError("invalid_summary",
        `Worker ${item.workerUuid}: merged sha ${item.sha} is not its verified commit; merge the delivery's verifiedSha, not the branch tip`);
    }
    result.set(item.workerUuid, item.sha);
  }
  return result;
}

export async function finalizeRun(auth: AuthContext, runUuid: string, rawInput: SwarmFinalizeInput): Promise<SwarmRunDetailDTO> {
  const parsed = finalizeSchema.safeParse(rawInput);
  if (!parsed.success) throw new SwarmError("invalid_summary", parsed.error.issues.map((i) => i.message).join("; "));
  const input = parsed.data;
  const pre = await loadRun(auth.companyUuid, runUuid);
  if (auth.type !== "agent" || auth.actorUuid !== pre.mainAgentUuid) {
    throw new SwarmError("not_main_agent", "Only the run's main agent can finalize it");
  }
  await requireProjectAccess(auth, pre.projectUuid, "editor");
  const actor = actorFromAuth(auth);
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, runUuid);
    if (await tx.swarmRunEvent.findUnique({ where: { dedupeKey: autoFinalizeDedupeKey(runUuid) } })) {
      throw new SwarmError("invalid_transition",
        "The run was already finalized automatically (partially_failed) after 24 hours in aggregating; " +
        "your summary and merged list were not recorded");
    }
    if (run.status === input.status && (await tx.swarmRunEvent.findUnique({ where: { dedupeKey: `finalize:${runUuid}` } }))) {
      return { run, changed: false };
    }
    if (run.status === "aggregating" && await ineligibleForRun(tx, run)) throw mainAgentRevoked();
    assertTransition("run", run.status, input.status);
    const deliveries = await tx.swarmDelivery.findMany({
      where: { runUuid, companyUuid: auth.companyUuid, accepted: true, uuid: { in: input.summary.map((item) => item.deliveryUuid) } },
    });
    const byUuid = new Map(deliveries.map((delivery) => [delivery.uuid, delivery]));
    input.summary.forEach((item, i) => {
      const delivery = byUuid.get(item.deliveryUuid);
      if (!delivery || delivery.attempt !== item.attempt) {
        throw new SwarmError("invalid_summary", `Summary item ${i + 1} must link an accepted delivery and its attempt`);
      }
      if (run.mode !== "writable") return;
      // A failed writable delivery that committed nothing is cited without a SHA.
      if (!delivery.commitSha && delivery.outcome === "failed" && !item.sha) return;
      if (!item.sha || !BASE_SHA_RE.test(item.sha) || !delivery.commitSha || delivery.commitSha !== item.sha) {
        throw new SwarmError("invalid_summary", `Summary item ${i + 1} must link the delivered commit SHA`);
      }
      if (delivery.shaVerification !== "verified") {
        throw new SwarmError("invalid_summary",
          `Summary item ${i + 1} cites a commit the daemon has not verified (${delivery.shaVerification ?? "unchecked"})`);
      }
    });
    const workers = await tx.swarmWorker.findMany({ where: { runUuid, companyUuid: auth.companyUuid } });
    const workerUuids = new Set(workers.map((worker) => worker.uuid));
    if (run.mode === "writable") {
      for (const worker of workers) {
        if (!worker.revokedBranch && await isRevokedForRun({ companyUuid: run.companyUuid, agentUuid: worker.executorAgentUuid, runCreatedAt: run.createdAt, runUuid: run.uuid }, tx) && await startedWritableBranch(tx, run, worker)) {
          await tx.swarmWorker.update({ where: { uuid: worker.uuid }, data: { revokedBranch: true, worktreeState: "retained" } });
          worker.revokedBranch = true;
        }
      }
    }
    const revokedBranchWorkers = new Set(workers.filter((worker) => worker.revokedBranch).map((worker) => worker.uuid));
    const mergedShas = await resolveMerged(tx, run, input, revokedBranchWorkers);
    const unknown = [...mergedShas.keys()].find((uuid) => !workerUuids.has(uuid));
    if (unknown) throw new SwarmError("invalid_summary", `Worker ${unknown} is not part of this run`);
    const merged = new Set(mergedShas.keys());
    const conflictUnknown = input.conflicts.find((c) => !workerUuids.has(c.workerUuid));
    if (conflictUnknown) throw new SwarmError("invalid_summary", `Worker ${conflictUnknown.workerUuid} is not part of this run`);
    const conflictMerged = input.conflicts.find((c) => merged.has(c.workerUuid));
    if (conflictMerged) {
      throw new SwarmError("invalid_summary", `Worker ${conflictMerged.workerUuid} is reported as a conflict and cannot also be marked merged`);
    }
    const retained = workers
      .filter((worker) => !merged.has(worker.uuid) && worker.worktreePath && worker.worktreeState !== "removed")
      .map((worker) => worker.uuid);
    if (merged.size) {
      await tx.swarmWorker.updateMany({ where: { runUuid, companyUuid: auth.companyUuid, uuid: { in: [...merged] } }, data: { worktreeState: "merged" } });
    }
    if (retained.length) {
      await tx.swarmWorker.updateMany({ where: { runUuid, companyUuid: auth.companyUuid, uuid: { in: retained } }, data: { worktreeState: "retained" } });
    }
    const endedAt = new Date();
    await tx.swarmRun.updateMany({
      where: { uuid: runUuid, companyUuid: auth.companyUuid, status: "aggregating" },
      data: { status: input.status, summary: json(redactSecrets(input.summary)), endedAt },
    });
    // The main agent finalized, so it no longer needs the completion wake: close the outbox
    // in the same transaction (a later re-drive must not wake it for a finished run).
    await tx.swarmRunEvent.updateMany({
      where: { runUuid, companyUuid: auth.companyUuid, type: "completed", wakeDeliveredAt: null },
      data: { wakeDeliveredAt: endedAt },
    });
    const workerByUuid = new Map(workers.map((worker) => [worker.uuid, worker]));
    for (const conflict of input.conflicts) {
      const worker = workerByUuid.get(conflict.workerUuid)!;
      await appendEvent(tx, run, {
        type: "conflict",
        dedupeKey: `conflict:${runUuid}:${conflict.workerUuid}`,
        workerUuid: conflict.workerUuid,
        attempt: worker.currentAttempt || undefined,
        actor,
        payload: redactSecrets({ branch: worker.branch, files: conflict.files ?? [], detail: conflict.detail ?? null }),
      });
    }
    await appendEvent(tx, run, {
      type: "finalized",
      dedupeKey: `finalize:${runUuid}`,
      actor,
      payload: {
        status: input.status, conclusions: input.summary.length, mergedWorkerUuids: [...merged], retainedWorkerUuids: retained,
        ...(run.mode === "writable" ? { merged: [...mergedShas].map(([workerUuid, sha]) => ({ workerUuid, sha })) } : {}),
        conflictWorkerUuids: input.conflicts.map((c) => c.workerUuid),
        ...(input.confirmRevokedMerge ? {
          revokedMergeConfirmed: [...merged].filter((uuid) => revokedBranchWorkers.has(uuid)),
        } : {}),
      },
    });
    return { run, changed: true };
  });
  if (result.changed) {
    await afterCommit(result.run, { actorUuid: auth.actorUuid });
    await afterFinalizeCleanup(result.run);
  }
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

// ===== Aggregation TTL (sweeper) =====

const AUTO_FINALIZE_REASON = "aggregation_timeout";
export const autoFinalizeDedupeKey = (runUuid: string): string => `auto-finalize:${runUuid}`;
const AUTO_SUMMARY_CHARS = 2000;

/** The system summary of an auto-finalized run: one item per accepted delivery, labelled as unreviewed. */
function autoSummary(
  deliveries: DeliveryRow[],
  indexOf: Map<string, number>,
): Array<{ text: string; deliveryUuid: string; attempt: number; sha?: string }> {
  return deliveries.map((delivery) => ({
    text: `[Auto-finalized, not reviewed by the main agent] Worker ${indexOf.get(delivery.workerUuid) ?? "?"} ` +
      `(${delivery.outcome}): ${delivery.summary.slice(0, AUTO_SUMMARY_CHARS)}`,
    deliveryUuid: delivery.uuid,
    attempt: delivery.attempt,
    ...(delivery.verifiedSha ? { sha: delivery.verifiedSha } : {}),
  }));
}

/** Tell the run's human (creator, else the confirming user) that the system finalized it. */
async function notifyAutoFinalized(run: RunRow, cited: number): Promise<void> {
  const recipientUuid = run.createdByType === "user" ? run.createdByUuid : run.confirmedByUuid;
  if (!recipientUuid) return;
  const uuid = deterministicUuid(`swarm-autofinalize:${run.uuid}:creator`);
  try {
    if (await prisma.notification.findFirst({ where: { uuid, companyUuid: run.companyUuid }, select: { uuid: true } })) return;
    const [project, title] = await Promise.all([
      prisma.project.findFirst({ where: { uuid: run.projectUuid, companyUuid: run.companyUuid }, select: { name: true } }),
      targetTitle(run.companyUuid, run.targetType, run.targetUuid),
    ]);
    await notificationService.create({
      uuid,
      companyUuid: run.companyUuid,
      projectUuid: run.projectUuid,
      entityType: run.targetType,
      entityUuid: run.targetUuid,
      entityTitle: title,
      projectName: project?.name ?? "",
      action: "swarm_run_auto_finalized",
      message:
        `Swarm run ${run.uuid} was finalized automatically as partially_failed: its main agent did not finalize it ` +
        `within 24 hours. The summary cites ${cited} accepted ${cited === 1 ? "delivery" : "deliveries"}; nothing was merged ` +
        `and every worktree was kept.`,
      actorType: SYSTEM_ACTOR.actorType,
      actorUuid: SYSTEM_ACTOR.actorUuid,
      actorName: SYSTEM_ACTOR.actorLabel,
      recipientType: "user",
      recipientUuid,
    });
  } catch (error) {
    // The finalize is committed; a lost notice is logged, never undone.
    swarmLogger.warn({ err: error, runUuid: run.uuid }, "Swarm auto-finalize notice failed");
  }
}

/**
 * Sweeper: a run whose main agent has not finalized within 24 h of entering `aggregating`
 * (the `completed` event) is finalized `partially_failed` by the system. Its summary cites
 * every accepted delivery as unreviewed, nothing is marked merged (worktrees are
 * `retained`), the completion outbox is closed, and the run's human is notified.
 */
export async function autoFinalizeStaleRuns(options: { now?: Date; limit?: number; revokedRun?: { companyUuid: string; runUuid: string } } = {}): Promise<number> {
  const now = options.now ?? new Date();
  const stale = await prisma.swarmRunEvent.findMany({
    where: { type: "completed", ...(options.revokedRun ?? { createdAt: { lt: new Date(now.getTime() - SWARM_AGGREGATION_TTL_MS) } }), run: { status: "aggregating" } },
    select: { companyUuid: true, runUuid: true },
    orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
    take: options.limit ?? 200,
  });
  let finalized = 0;
  for (const snapshot of stale) {
    try {
      const result = await runTx(async (tx) => {
        const run = await lockRun(tx, snapshot.companyUuid, snapshot.runUuid);
        if (run.status !== "aggregating") return null;
        assertTransition("run", run.status, "partially_failed");
        const [workers, deliveries] = await Promise.all([
          tx.swarmWorker.findMany({ where: { runUuid: run.uuid, companyUuid: run.companyUuid } }),
          tx.swarmDelivery.findMany({
            where: { runUuid: run.uuid, companyUuid: run.companyUuid, accepted: true },
            orderBy: [{ createdAt: "asc" }, { uuid: "asc" }],
          }),
        ]);
        const summary = autoSummary(deliveries, new Map(workers.map((worker) => [worker.uuid, worker.index])));
        const retained = workers.filter((worker) => worker.worktreePath && worker.worktreeState !== "removed").map((worker) => worker.uuid);
        if (retained.length) {
          await tx.swarmWorker.updateMany({ where: { runUuid: run.uuid, companyUuid: run.companyUuid, uuid: { in: retained } }, data: { worktreeState: "retained" } });
        }
        await hooks.revokeCredentials(tx, { companyUuid: run.companyUuid, runUuid: run.uuid });
        await tx.swarmRun.updateMany({
          where: { uuid: run.uuid, companyUuid: run.companyUuid, status: "aggregating" },
          data: { status: "partially_failed", summary: json(summary), endedAt: now },
        });
        // Nothing is left to wake the main agent for: close the completion outbox.
        await tx.swarmRunEvent.updateMany({
          where: { runUuid: run.uuid, companyUuid: run.companyUuid, type: "completed", wakeDeliveredAt: null },
          data: { wakeDeliveredAt: now },
        });
        await appendEvent(tx, run, {
          type: "finalized",
          // Distinct from the main agent's `finalize:<run>`: a late agent finalize must never
          // replay against the system's and be reported as its own success.
          dedupeKey: autoFinalizeDedupeKey(run.uuid),
          actor: SYSTEM_ACTOR,
          payload: {
            status: "partially_failed", auto: true, reason: AUTO_FINALIZE_REASON, conclusions: summary.length,
            mergedWorkerUuids: [], retainedWorkerUuids: retained, conflictWorkerUuids: [],
          },
        });
        return { run, cited: summary.length };
      });
      if (!result) continue;
      finalized++;
      await afterCommit(result.run);
      await afterFinalizeCleanup(result.run);
      await notifyAutoFinalized(result.run, result.cited);
    } catch (error) {
      swarmLogger.error({ err: error, runUuid: snapshot.runUuid }, "Swarm auto-finalize failed");
    }
  }
  return finalized;
}

// ===== Readers =====

const emptyUsage = (): SwarmUsageDTO => ({
  knownInputTokens: 0, knownOutputTokens: 0, knownCacheReadTokens: 0, knownCacheCreationTokens: 0,
  knownTotalTokens: 0, budgetCountedTokens: 0, reportedTurns: 0, unreportedTurns: 0,
});

/**
 * Known vs unreported token usage over every attempt session of the run (deduped per turn).
 * A turn that has not ended yet counts as unreported: the run usually completes (last
 * delivery accepted) while the worker turns are still running, and their usage arrives with
 * the terminal turn-advance a few seconds later. Unreported usage is never shown as zero.
 * Known totals include prompt-cache reads and writes (they are billed), also shown apart.
 */
export async function computeUsage(companyUuid: string, run: Pick<RunRow, "uuid" | "mainAgentUuid">): Promise<SwarmUsageDTO> {
  return (await computeUsageBreakdown(companyUuid, run)).total;
}

/** Turn statuses that can still produce a usage report (`merged` turns never run). */
const OPEN_TURN_STATUSES = ["pending", "running"];
const SETTLED_TURN_STATUSES = ["ended", "interrupted"];

export interface SwarmUsageBreakdown {
  total: SwarmUsageDTO;
  byWorker: Record<string, SwarmUsageDTO>;
  /** One rollup per executing agent (keyed by agent uuid): delegated turns count too. */
  byExecutor: Record<string, SwarmUsageDTO>;
}

const emptyBreakdown = (): SwarmUsageBreakdown => ({ total: emptyUsage(), byWorker: {}, byExecutor: {} });

/** The run total plus one rollup per worker and per executor, from the same three reads. */
export async function computeUsageBreakdown(
  companyUuid: string,
  run: Pick<RunRow, "uuid" | "mainAgentUuid">,
): Promise<SwarmUsageBreakdown> {
  return (await computeUsageForRuns(companyUuid, [run])).get(run.uuid) ?? emptyBreakdown();
}

const usageNumber = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * `computeUsageBreakdown` for many runs at once in a CONSTANT number of queries (attempts,
 * sessions, turns), whatever the number of runs — the drawer lists every run of an Idea.
 * Every attempt counts, whichever agent executed it: sessions link by the attempt's
 * `daemonSessionUuid`, with the business key (attempt executor + `swarm:<worker>:<n>`)
 * as the fallback — so a delegated worker's turns land in the run total (the advisory
 * budget) and in `byExecutor[executor]`.
 */
export async function computeUsageForRuns(
  companyUuid: string,
  runs: ReadonlyArray<Pick<RunRow, "uuid" | "mainAgentUuid">>,
): Promise<Map<string, SwarmUsageBreakdown>> {
  const out = new Map<string, SwarmUsageBreakdown>(runs.map((run) => [run.uuid, emptyBreakdown()]));
  if (runs.length === 0) return out;
  const attempts = await prisma.swarmAttempt.findMany({
    where: { runUuid: { in: runs.map((run) => run.uuid) }, companyUuid },
    select: { runUuid: true, sessionId: true, daemonSessionUuid: true, workerUuid: true, executorAgentUuid: true },
  });
  if (attempts.length === 0) return out;
  type Owner = { runUuid: string; workerUuid: string; executorAgentUuid: string };
  const ownerOf = (a: (typeof attempts)[number]): Owner => ({ runUuid: a.runUuid, workerUuid: a.workerUuid, executorAgentUuid: a.executorAgentUuid });
  // Session ids embed the worker uuid (`swarm:<worker>:<attempt>`), so they are unique per run.
  const ownerOfSessionId = new Map<string, Owner>(attempts.map((a) => [a.sessionId, ownerOf(a)]));
  const ownerOfLinkedSession = new Map<string, Owner>(
    attempts.flatMap((a) => (a.daemonSessionUuid ? [[a.daemonSessionUuid, ownerOf(a)] as const] : [])),
  );
  // The attempt's own session link first, the (executor, anchor) business key as fallback.
  const sessions = await prisma.daemonSession.findMany({
    where: {
      companyUuid,
      OR: [
        ...(ownerOfLinkedSession.size > 0 ? [{ uuid: { in: [...ownerOfLinkedSession.keys()] } }] : []),
        { agentUuid: { in: [...new Set(attempts.map((a) => a.executorAgentUuid))] }, sessionId: { in: [...ownerOfSessionId.keys()] } },
      ],
    },
    select: { uuid: true, sessionId: true, agentUuid: true },
  });
  const ownerOfSession = new Map<string, Owner>();
  for (const session of sessions) {
    const linked = ownerOfLinkedSession.get(session.uuid);
    const byAnchor = ownerOfSessionId.get(session.sessionId);
    const owner = linked ?? (byAnchor && byAnchor.executorAgentUuid === session.agentUuid ? byAnchor : undefined);
    if (owner) ownerOfSession.set(session.uuid, owner);
  }
  if (ownerOfSession.size === 0) return out;
  const turns = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid: { in: [...ownerOfSession.keys()] }, status: { in: [...OPEN_TURN_STATUSES, ...SETTLED_TURN_STATUSES] } },
    select: { uuid: true, sessionUuid: true, status: true, usage: true },
  });
  const seen = new Set<string>();
  for (const turn of turns) {
    if (seen.has(turn.uuid)) continue;
    seen.add(turn.uuid);
    const owner = ownerOfSession.get(turn.sessionUuid)!;
    const breakdown = out.get(owner.runUuid)!;
    const targets = [
      breakdown.total,
      (breakdown.byWorker[owner.workerUuid] ??= emptyUsage()),
      (breakdown.byExecutor[owner.executorAgentUuid] ??= emptyUsage()),
    ];
    const reported = (turn.usage ?? null) as Record<string, unknown> | null;
    const settled = SETTLED_TURN_STATUSES.includes(turn.status);
    const values = settled && reported
      ? {
          input: usageNumber(reported.inputTokens),
          output: usageNumber(reported.outputTokens),
          cacheRead: usageNumber(reported.cacheReadTokens),
          cacheCreation: usageNumber(reported.cacheCreationTokens),
        }
      : null;
    const known = values !== null && (values.input !== null || values.output !== null);
    for (const usage of targets) {
      if (!known) {
        usage.unreportedTurns++;
        continue;
      }
      usage.reportedTurns++;
      usage.knownInputTokens += values!.input ?? 0;
      usage.knownOutputTokens += values!.output ?? 0;
      usage.knownCacheReadTokens += values!.cacheRead ?? 0;
      usage.knownCacheCreationTokens += values!.cacheCreation ?? 0;
      usage.budgetCountedTokens = usage.knownInputTokens + usage.knownOutputTokens + usage.knownCacheCreationTokens;
      usage.knownTotalTokens = usage.budgetCountedTokens + usage.knownCacheReadTokens;
    }
  }
  return out;
}

/**
 * A terminal turn-advance on a swarm worker session (`swarm:<worker>:<attempt>`) carries
 * that attempt's usage. Emit a run change so the drawer and modal re-read the totals — the
 * run has usually completed already, so no other run event would follow. Best effort.
 */
export async function emitSwarmSessionUsageChanged(companyUuid: string, sessionId: string): Promise<void> {
  const anchor = parseSessionAnchor(sessionId);
  if (anchor.kind !== "swarm") return;
  try {
    const worker = await prisma.swarmWorker.findFirst({
      where: { uuid: anchor.workerUuid, companyUuid },
      select: { run: { select: { uuid: true, companyUuid: true, projectUuid: true } } },
    });
    if (worker?.run) emitRunChanged(worker.run, "updated");
  } catch (error) {
    swarmLogger.warn({ err: error, sessionId }, "Swarm usage change event failed");
  }
}

/** The worker fields the I-3 list aggregation reads (`waitingCounts` / `attentionCount`). */
type WaitAggregateRow = { status: string } & Partial<Pick<WorkerRow, "uuid" | "index" | "currentAttempt" | "waitReason" | "dispatchWaitStartedAt">>;

/** The attempt fields the aggregation reads to see a started worker's stalled heartbeat / offline connection. */
type AggregateAttempt = Pick<AttemptRow, "workerUuid" | "attempt" | "status" | "ackAt" | "lastHeartbeatAt" | "connectionUuid">;

/**
 * The list-row attention reason: the reason of the FIRST worker (by index) in attention — the
 * same worker and reason the detail's `deriveSwarmHealth` names. Optional for an older client.
 */
export interface SwarmListAttention {
  attentionReason?: AttentionReason | null;
}

interface WaitAggregates extends SwarmListAttention {
  waitingCounts: SwarmWaitingCounts;
  attentionCount: number;
}

/**
 * harden-swarm-dispatch-resilience I-3: undispatched workers per wait reason, and the workers
 * whose derived state is attention — the client's own `deriveWorkerState` on each worker with
 * its attempts and connections, so a started worker whose heartbeat stalled (or whose
 * connection is offline) counts like in the detail, and queued workers never count.
 * `attentionReason` is the reason of the first worker in attention in index order.
 */
function waitAggregates(
  workers: ReadonlyArray<WaitAggregateRow>,
  attempts: ReadonlyArray<AggregateAttempt> = [],
  connections: readonly ConnectionLike[] | null = null,
  now: number = Date.now(),
): WaitAggregates {
  const waitingCounts: SwarmWaitingCounts = { queued: 0, executor_offline: 0, main_place_pending: 0, exit_confirm: 0 };
  let attentionCount = 0;
  let attentionReason: AttentionReason | null = null;
  const byWorker = new Map<string, AggregateAttempt[]>();
  for (const attempt of attempts) byWorker.set(attempt.workerUuid, [...(byWorker.get(attempt.workerUuid) ?? []), attempt]);
  const ordered = [...workers].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  for (const worker of ordered) {
    const reason = worker.waitReason ?? null;
    if ((worker.status === "pending" || worker.status === "retrying") && reason && (SWARM_WAIT_REASONS as readonly string[]).includes(reason)) {
      waitingCounts[reason as SwarmWaitReason]++;
    }
    const view = {
      status: worker.status,
      currentAttempt: worker.currentAttempt ?? 0,
      waitReason: reason,
      dispatchWaitStartedAt: worker.dispatchWaitStartedAt ? worker.dispatchWaitStartedAt.toISOString() : null,
      attempts: (worker.uuid ? byWorker.get(worker.uuid) ?? [] : []).map((attempt) => ({
        attempt: attempt.attempt,
        status: attempt.status,
        ackAt: iso(attempt.ackAt),
        lastHeartbeatAt: iso(attempt.lastHeartbeatAt),
        connectionUuid: attempt.connectionUuid,
      })),
    } as unknown as Parameters<typeof deriveWorkerState>[0];
    const health = deriveWorkerState(view, connections, now);
    if (health.state !== "attention" || !health.reason) continue;
    attentionCount++;
    attentionReason ??= health.reason;
  }
  return { waitingCounts, attentionCount, attentionReason };
}

/** Presence of the connections the active attempts run on (the client's `ConnectionLike`). */
async function attemptConnections(attempts: ReadonlyArray<AggregateAttempt>): Promise<ConnectionLike[]> {
  const uuids = [...new Set(attempts.map((attempt) => attempt.connectionUuid).filter((uuid): uuid is string => !!uuid))];
  if (uuids.length === 0) return [];
  const rows = await prisma.daemonConnection.findMany({ where: { uuid: { in: uuids } }, select: { uuid: true, status: true, lastSeenAt: true } });
  return rows.map((row) => ({ uuid: row.uuid, effectiveStatus: isEffectivelyOnline(row.status, row.lastSeenAt) ? "online" : "offline" }));
}

function toRunDTO(
  run: RunRow,
  workers: ReadonlyArray<WaitAggregateRow>,
  attempts: ReadonlyArray<AggregateAttempt> = [],
  connections: readonly ConnectionLike[] | null = null,
): SwarmRunDTO & SwarmListAttention {
  return {
    uuid: run.uuid,
    projectUuid: run.projectUuid,
    targetType: run.targetType,
    targetUuid: run.targetUuid,
    rootIdeaUuid: run.rootIdeaUuid,
    mainAgentUuid: run.mainAgentUuid,
    mainSessionId: run.mainSessionId,
    createdByType: run.createdByType,
    createdByUuid: run.createdByUuid,
    mode: run.mode,
    status: run.status,
    goal: run.goal,
    requestGoal: run.requestGoal,
    budgetTier: run.budgetTier,
    planVersion: run.planVersion,
    confirmedVersion: run.confirmedVersion,
    confirmedByUuid: run.confirmedByUuid,
    confirmedAt: iso(run.confirmedAt),
    spawnDepth: run.spawnDepth,
    maxWorkers: run.maxWorkers,
    workerTimeoutSec: run.workerTimeoutSec,
    maxAttemptsPerWorker: run.maxAttemptsPerWorker,
    dispatchWaitSec: run.dispatchWaitSec,
    budgetTokens: run.budgetTokens,
    workerBudgetTokens: run.workerBudgetTokens,
    workerBudgetUsd: run.workerBudgetUsd === null ? null : Number(run.workerBudgetUsd),
    baseSha: run.baseSha,
    executionHost: run.executionHost,
    executionCwd: run.executionCwd,
    candidateAgentUuids: storedPool(run),
    summary: run.summary,
    cancelReason: run.cancelReason,
    lastEventSeq: run.nextEventSeq - 1,
    startedAt: iso(run.startedAt),
    endedAt: iso(run.endedAt),
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    workerCounts: countStatuses(workers),
    ...waitAggregates(workers, attempts, connections),
  };
}

export function toAttemptDTO(attempt: AttemptRow): SwarmAttemptDTO & { executionCapability: string | null } {
  return {
    uuid: attempt.uuid,
    workerUuid: attempt.workerUuid,
    attempt: attempt.attempt,
    sessionId: attempt.sessionId,
    daemonSessionUuid: attempt.daemonSessionUuid,
    connectionUuid: attempt.connectionUuid,
    status: attempt.status,
    receivedAt: iso(attempt.receivedAt),
    ackAt: iso(attempt.ackAt),
    lastHeartbeatAt: iso(attempt.lastHeartbeatAt),
    deadlineAt: iso(attempt.deadlineAt),
    exitConfirmedAt: iso(attempt.exitConfirmedAt),
    endedAt: iso(attempt.endedAt),
    startHead: attempt.startHead,
    readonlyEnforcement: attempt.readonlyEnforcement,
    executionCapability: attempt.executionCapability,
    budgetEnforcement: attempt.budgetEnforcement,
    credentialIsolation: attempt.credentialIsolation,
    cliVersion: attempt.cliVersion ?? null,
    failureReason: attempt.failureReason,
    executorAgentUuid: attempt.executorAgentUuid,
    createdAt: attempt.createdAt.toISOString(),
  };
}

function toWorkerDTO(
  worker: WorkerRow,
  attempts: AttemptRow[],
  agentNames: ReadonlyMap<string, string> = new Map(),
  teamRoles: ReadonlyMap<string, AgentTeamRole[]> | null = null,
): SwarmWorkerDTO {
  return {
    uuid: worker.uuid,
    runUuid: worker.runUuid,
    index: worker.index,
    goal: worker.goal,
    input: worker.input,
    expectedOutput: worker.expectedOutput,
    writeScope: worker.writeScope,
    status: worker.status,
    currentAttempt: worker.currentAttempt,
    dispatchWaitStartedAt: iso(worker.dispatchWaitStartedAt),
    waitReason: worker.waitReason,
    offlineSince: iso(worker.offlineSince),
    planKey: worker.planKey ?? `legacy:${worker.uuid}`,
    failureReason: worker.failureReason,
    branch: worker.branch,
    worktreePath: worker.worktreePath,
    worktreeState: worker.worktreeState,
    acceptedDeliveryUuid: worker.acceptedDeliveryUuid,
    executorAgentUuid: worker.executorAgentUuid,
    executorName: agentNames.get(worker.executorAgentUuid) ?? null,
    executorTeamRoles: teamRoles ? teamRoles.get(worker.executorAgentUuid) ?? [] : null,
    kind: worker.kind,
    executorSource: worker.executorSource,
    recommendReason: worker.recommendReason,
    executionHost: worker.executionHost,
    executionCwd: worker.executionCwd,
    revokedBranch: worker.revokedBranch,
    attempts: attempts.filter((attempt) => attempt.workerUuid === worker.uuid).map(toAttemptDTO),
  };
}

function toDeliveryDTO(delivery: DeliveryRow): SwarmDeliveryDTO {
  return {
    uuid: delivery.uuid,
    runUuid: delivery.runUuid,
    workerUuid: delivery.workerUuid,
    attempt: delivery.attempt,
    accepted: delivery.accepted,
    outcome: delivery.outcome,
    summary: delivery.summary,
    detail: delivery.detail,
    commitSha: delivery.commitSha,
    shaVerification: delivery.shaVerification,
    verifiedSha: delivery.verifiedSha,
    createdAt: delivery.createdAt.toISOString(),
  };
}

export function toEventDTO(event: EventRow): SwarmRunEventDTO {
  return {
    uuid: event.uuid,
    runUuid: event.runUuid,
    seq: event.seq,
    type: event.type,
    workerUuid: event.workerUuid,
    attempt: event.attempt,
    actorType: event.actorType,
    actorUuid: event.actorUuid,
    actorLabel: event.actorLabel,
    payload: event.payload,
    wakeDeliveredAt: iso(event.wakeDeliveredAt),
    createdAt: event.createdAt.toISOString(),
  };
}

/**
 * Executor Team roles for the run detail (spec swarm-delegation-ui "Team role tag"): the roles
 * each executor holds in the main agent's owner's project Team. The Team roster is owner-private,
 * so only that owner (or the owner's agents) gets them; everyone else gets null.
 */
async function executorTeamRolesFor(
  viewer: Pick<AuthContext, "type" | "actorUuid" | "ownerUuid"> | undefined,
  run: RunRow,
): Promise<Map<string, AgentTeamRole[]> | null> {
  const viewerOwner = viewer?.type === "user" ? viewer.actorUuid : viewer?.type === "agent" ? viewer.ownerUuid ?? null : null;
  if (!viewerOwner) return null;
  try {
    const main = await prisma.agent.findFirst({ where: { companyUuid: run.companyUuid, uuid: run.mainAgentUuid }, select: { ownerUuid: true } });
    if (!main?.ownerUuid || main.ownerUuid !== viewerOwner) return null;
    return await projectTeamRolesByAgent(run.companyUuid, viewerOwner, run.projectUuid);
  } catch (error) {
    swarmLogger.warn({ err: error, runUuid: run.uuid }, "Swarm executor Team roles lookup failed");
    return null;
  }
}

/** Prefix comparison of two commit SHAs (a `baseSha` may be 7-40 hex characters). */
export function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y);
}

/**
 * D8 for the run detail: per worker, its latest reporting attempt's HEAD vs the run's baseSha;
 * without baseSha, the distinct HEADs (with their workers) once two or more exist. Read-only only.
 */
function readonlyHeadDrift(
  run: RunRow,
  workers: readonly WorkerRow[],
  attempts: readonly AttemptRow[],
): { mismatch: Map<string, { expected: string; actual: string }>; divergence: Array<{ head: string; workerUuids: string[] }> | null } {
  const mismatch = new Map<string, { expected: string; actual: string }>();
  if (run.mode !== "readonly") return { mismatch, divergence: null };
  const latest = new Map<string, string>();
  for (const attempt of [...attempts].sort((a, b) => a.attempt - b.attempt)) {
    if (attempt.startHead) latest.set(attempt.workerUuid, attempt.startHead);
  }
  if (run.baseSha) {
    for (const worker of workers) {
      const head = latest.get(worker.uuid);
      if (head && !sameCommit(run.baseSha, head)) mismatch.set(worker.uuid, { expected: run.baseSha, actual: head });
    }
    return { mismatch, divergence: null };
  }
  const groups = new Map<string, string[]>();
  for (const [workerUuid, head] of latest) groups.set(head, [...(groups.get(head) ?? []), workerUuid]);
  return { mismatch, divergence: groups.size > 1 ? [...groups].map(([head, workerUuids]) => ({ head, workerUuids })) : null };
}

/** unify-swarm-ux: executors with an effectively-online connection that declared `swarmWorker`. */
async function swarmCapableOnline(companyUuid: string, agentUuids: string[]): Promise<Set<string>> {
  if (agentUuids.length === 0) return new Set();
  const rows = await prisma.daemonConnection.findMany({
    where: { companyUuid, agentUuid: { in: agentUuids }, capabilities: { has: SWARM_WORKER_CAPABILITY } },
    select: { agentUuid: true, status: true, lastSeenAt: true },
  });
  return new Set(rows.filter((row) => isEffectivelyOnline(row.status, row.lastSeenAt)).map((row) => row.agentUuid));
}

async function getRunDetail(companyUuid: string, runUuid: string, viewer?: Pick<AuthContext, "type" | "actorUuid" | "ownerUuid">): Promise<SwarmRunDetailDTO> {
  const run = await loadRun(companyUuid, runUuid);
  const [workers, attempts, deliveries, usage] = await Promise.all([
    prisma.swarmWorker.findMany({ where: { runUuid, companyUuid }, orderBy: { index: "asc" } }),
    prisma.swarmAttempt.findMany({ where: { runUuid, companyUuid }, orderBy: [{ workerUuid: "asc" }, { attempt: "asc" }] }),
    prisma.swarmDelivery.findMany({ where: { runUuid, companyUuid }, orderBy: { createdAt: "asc" } }),
    computeUsageBreakdown(companyUuid, run),
  ]);
  const teamRoles = await executorTeamRolesFor(viewer, run);
  const executors = [...new Set(workers.map((worker) => worker.executorAgentUuid))];
  const agentNames = executors.length === 0 ? new Map<string, string>() : new Map(
    (await prisma.agent.findMany({ where: { companyUuid, uuid: { in: executors } }, select: { uuid: true, name: true } }))
      .map((agent) => [agent.uuid, agent.name]),
  );
  const drift = readonlyHeadDrift(run, workers, attempts);
  const [onlineExecutors, connections] = await Promise.all([
    swarmCapableOnline(companyUuid, executors),
    attemptConnections(attempts.filter((attempt) => (ACTIVE_ATTEMPT_STATUSES as readonly string[]).includes(attempt.status))),
  ]);
  return {
    ...toRunDTO(run, workers, attempts, connections),
    workers: workers.map((worker) => ({
      ...toWorkerDTO(worker, attempts, agentNames, teamRoles),
      executorOnline: onlineExecutors.has(worker.executorAgentUuid),
      ...(drift.mismatch.has(worker.uuid) ? { headMismatch: drift.mismatch.get(worker.uuid)! } : {}),
    })),
    headDivergence: drift.divergence,
    deliveries: deliveries.map(toDeliveryDTO),
    usage: usage.total,
    workerUsage: usage.byWorker,
    executorUsage: usage.byExecutor,
  };
}

async function loadReadableRun(auth: AuthContext, runUuid: string): Promise<RunRow> {
  const run = await loadRun(auth.companyUuid, runUuid);
  await requireProjectAccess(auth, run.projectUuid, "viewer");
  return run;
}

/** Run + workers + attempts + deliveries + cost rollup (project viewers). */
export async function getRun(auth: AuthContext, runUuid: string): Promise<SwarmRunDetailDTO> {
  await loadReadableRun(auth, runUuid);
  return getRunDetail(auth.companyUuid, runUuid, auth);
}

/** The drawer lists at most this many runs of one Idea (newest first). */
export const MAX_RUNS_PER_IDEA = 100;

/**
 * The newest runs rooted at the Idea — including runs on its Proposals and Tasks — in a
 * constant number of queries (runs + titles + one batched usage rollup).
 */
export async function listRunsForIdea(auth: AuthContext, ideaUuid: string): Promise<SwarmRunListItemDTO[]> {
  await requireEntityAccess(auth, "idea", ideaUuid, "viewer");
  const runs = await prisma.swarmRun.findMany({
    where: { companyUuid: auth.companyUuid, rootIdeaUuid: ideaUuid },
    orderBy: [{ createdAt: "desc" }, { uuid: "desc" }],
    include: { workers: { select: { uuid: true, index: true, status: true, currentAttempt: true, waitReason: true, dispatchWaitStartedAt: true } } },
    take: MAX_RUNS_PER_IDEA,
  });
  if (runs.length === 0) return [];
  // I-3: the live runs' active attempts (and their connections), so a started worker whose
  // heartbeat stalled counts toward `attentionCount` like in the detail.
  const liveRuns = runs.filter((run) => run.status === "running").map((run) => run.uuid);
  const activeAttempts = liveRuns.length === 0 ? [] : await prisma.swarmAttempt.findMany({
    where: { companyUuid: auth.companyUuid, runUuid: { in: liveRuns }, status: { in: [...ACTIVE_ATTEMPT_STATUSES] } },
    select: { runUuid: true, workerUuid: true, attempt: true, status: true, ackAt: true, lastHeartbeatAt: true, connectionUuid: true },
  });
  const connections = await attemptConnections(activeAttempts);
  const idsOf = (type: string) => [...new Set(runs.filter((run) => run.targetType === type).map((run) => run.targetUuid))];
  const [tasks, proposals, ideas, usages] = await Promise.all([
    idsOf("task").length > 0
      ? prisma.task.findMany({ where: { companyUuid: auth.companyUuid, uuid: { in: idsOf("task") } }, select: { uuid: true, title: true } })
      : Promise.resolve([]),
    idsOf("proposal").length > 0
      ? prisma.proposal.findMany({ where: { companyUuid: auth.companyUuid, uuid: { in: idsOf("proposal") } }, select: { uuid: true, title: true } })
      : Promise.resolve([]),
    idsOf("idea").length > 0
      ? prisma.idea.findMany({ where: { companyUuid: auth.companyUuid, uuid: { in: idsOf("idea") } }, select: { uuid: true, title: true } })
      : Promise.resolve([]),
    computeUsageForRuns(auth.companyUuid, runs),
  ]);
  const titles = new Map<string, string>([
    ...tasks.map((row) => [`task:${row.uuid}`, row.title] as [string, string]),
    ...proposals.map((row) => [`proposal:${row.uuid}`, row.title] as [string, string]),
    ...ideas.map((row) => [`idea:${row.uuid}`, row.title] as [string, string]),
  ]);
  return runs.map(({ workers, ...run }) => ({
    ...toRunDTO(run as RunRow, workers, activeAttempts.filter((attempt) => attempt.runUuid === run.uuid), connections),
    targetTitle: titles.get(`${run.targetType}:${run.targetUuid}`) ?? null,
    usage: usages.get(run.uuid)?.total ?? emptyUsage(),
  }));
}

export const MAX_EVENT_PAGE = 500;

/** Events with `seq > afterSeq`, in order — the replay source of truth (SSE only signals). */
export async function listEvents(
  auth: AuthContext,
  runUuid: string,
  afterSeq = 0,
  limit = 200,
): Promise<SwarmRunEventDTO[]> {
  await loadReadableRun(auth, runUuid);
  const events = await prisma.swarmRunEvent.findMany({
    where: { runUuid, companyUuid: auth.companyUuid, seq: { gt: Math.max(0, Math.floor(afterSeq) || 0) } },
    orderBy: { seq: "asc" },
    take: Math.min(Math.max(1, Math.floor(limit) || 1), MAX_EVENT_PAGE),
  });
  return events.map(toEventDTO);
}

export async function listDeliveries(auth: AuthContext, runUuid: string): Promise<SwarmDeliveryDTO[]> {
  await loadReadableRun(auth, runUuid);
  const deliveries = await prisma.swarmDelivery.findMany({
    where: { runUuid, companyUuid: auth.companyUuid },
    orderBy: { createdAt: "asc" },
  });
  return deliveries.map(toDeliveryDTO);
}

// ===== Worker side (a `chw_` attempt context) =====

export interface SwarmWorkerContextDTO {
  identity: { mainAgentUuid: string; mainAgentName: string | null; executorAgentUuid: string; executorAgentName: string | null; delegated: boolean;
    kind: string | null; effectiveKind: string; executorSource: string; recommendReason: string | null };
  runUuid: string;
  runGoal: string;
  mode: string;
  targetType: string;
  targetUuid: string;
  rootIdeaUuid: string;
  projectUuid: string;
  baseSha: string | null;
  workerTimeoutSec: number;
  budget: { workerBudgetTokens: number | null; workerBudgetUsd: number | null };
  worker: {
    uuid: string;
    index: number;
    goal: string;
    input: unknown;
    expectedOutput: string;
    writeScope: string[];
    branch: string | null;
    worktreePath: string | null;
  };
  attempt: { uuid: string; attempt: number; status: string; ackAt: string | null; deadlineAt: string | null };
}

async function loadWorkerAttempt(client: Tx, auth: SwarmAttemptAuth) {
  const ctx = auth.swarmWorker;
  const [run, worker, attempt] = await Promise.all([
    client.swarmRun.findFirst({ where: { uuid: ctx.runUuid, companyUuid: auth.companyUuid } }),
    client.swarmWorker.findFirst({ where: { uuid: ctx.workerUuid, runUuid: ctx.runUuid, companyUuid: auth.companyUuid } }),
    client.swarmAttempt.findFirst({ where: { workerUuid: ctx.workerUuid, attempt: ctx.attempt, companyUuid: auth.companyUuid } }),
  ]);
  if (!run || !worker || !attempt) throw new SwarmError("attempt_not_found", "Swarm attempt not found");
  return { run, worker, attempt };
}

/** The worker's own assignment (no secrets): run goal, shard, mode, scope, limits. */
export async function getWorkerContext(auth: SwarmAttemptAuth): Promise<SwarmWorkerContextDTO> {
  const { run, worker, attempt } = await loadWorkerAttempt(prisma, auth);
  if (attempt.executorAgentUuid !== auth.actorUuid || attempt.runUuid !== run.uuid || worker.currentAttempt !== attempt.attempt) throw new SwarmError("attempt_not_found");
  const agents = await prisma.agent.findMany({ where: { companyUuid: auth.companyUuid, uuid: { in: [run.mainAgentUuid, attempt.executorAgentUuid] } }, select: { uuid: true, name: true } });
  const name = (uuid: string) => agents.find(agent => agent.uuid === uuid)?.name ?? null;
  return {
    identity: { mainAgentUuid: run.mainAgentUuid, mainAgentName: name(run.mainAgentUuid), executorAgentUuid: attempt.executorAgentUuid, executorAgentName: name(attempt.executorAgentUuid), delegated: attempt.executorAgentUuid !== run.mainAgentUuid,
      kind: worker.kind, effectiveKind: effectiveKind(worker.kind as SwarmWorkerKind | null, run.mode as SwarmMode), executorSource: worker.executorSource, recommendReason: worker.recommendReason },
    runUuid: run.uuid,
    runGoal: run.goal,
    mode: run.mode,
    targetType: run.targetType,
    targetUuid: run.targetUuid,
    rootIdeaUuid: run.rootIdeaUuid,
    projectUuid: run.projectUuid,
    baseSha: run.baseSha,
    workerTimeoutSec: run.workerTimeoutSec,
    budget: {
      workerBudgetTokens: run.workerBudgetTokens,
      workerBudgetUsd: run.workerBudgetUsd === null ? null : Number(run.workerBudgetUsd),
    },
    worker: {
      uuid: worker.uuid,
      index: worker.index,
      goal: worker.goal,
      input: worker.input,
      expectedOutput: worker.expectedOutput,
      writeScope: worker.writeScope,
      branch: worker.branch,
      worktreePath: worker.worktreePath,
    },
    attempt: {
      uuid: attempt.uuid,
      attempt: attempt.attempt,
      status: attempt.status,
      ackAt: iso(attempt.ackAt),
      deadlineAt: iso(attempt.deadlineAt),
    },
  };
}

/**
 * Liveness ping of the worker's attempt: updates `lastHeartbeatAt` only (heartbeats are
 * deliberately not events). `accepted: false` once the attempt is no longer live.
 */
export async function heartbeat(auth: SwarmAttemptAuth, now: Date = new Date()): Promise<{ accepted: boolean; lastHeartbeatAt: string | null }> {
  const ctx = auth.swarmWorker;
  const { count } = await prisma.swarmAttempt.updateMany({
    where: {
      companyUuid: auth.companyUuid,
      runUuid: ctx.runUuid,
      workerUuid: ctx.workerUuid,
      attempt: ctx.attempt,
      status: { in: [...ACTIVE_ATTEMPT_STATUSES] },
    },
    data: { lastHeartbeatAt: now },
  });
  return { accepted: count > 0, lastHeartbeatAt: count > 0 ? now.toISOString() : null };
}

export const MAX_PROGRESS_CHARS = 4000;

/** A short progress note from the worker's live attempt — one `progress` event (under the run lock). */
export async function progressNote(
  auth: SwarmAttemptAuth,
  input: { text: unknown; dedupeKey?: unknown },
): Promise<SwarmRunEventDTO> {
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) throw new SwarmError("invalid_plan", "A progress note needs text");
  const clientKey = typeof input.dedupeKey === "string" && input.dedupeKey.trim()
    ? input.dedupeKey.trim().slice(0, 200)
    : crypto.randomUUID();
  const result = await runTx(async (tx) => {
    const run = await lockRun(tx, auth.companyUuid, auth.swarmWorker.runUuid);
    const actor = await workerActor(tx, auth, run);
    const { worker, attempt } = await loadWorkerAttempt(tx, auth);
    if (run.status !== "running" || worker.currentAttempt !== attempt.attempt || isTerminalWorker(worker.status)) {
      throw new SwarmError("invalid_transition", "This attempt is no longer live");
    }
    const appended = await appendEvent(tx, run, {
      type: "progress",
      dedupeKey: `progress:${attempt.uuid}:${clientKey}`,
      actor,
      workerUuid: worker.uuid,
      attempt: attempt.attempt,
      payload: { text: redactSecrets(text).slice(0, MAX_PROGRESS_CHARS) },
    });
    return { run, ...appended };
  });
  if (!result.duplicate) emitRunChanged(result.run, "updated");
  return toEventDTO(result.event);
}

/**
 * `deliver` for a request authenticated with the worker credential, plus the audit
 * Activity on the run target, attributed to the executor. Its `sessionName` is the
 * credential-bound `<executor> · worker <n> (delegated by <main agent>)` label
 * (`swarmWorkerAudit`), never client input; its value carries both agent uuids.
 */
export async function deliverAsWorker(
  auth: SwarmWorkerAuthContext,
  input: SwarmDeliveryInput,
): Promise<{ delivery: SwarmDeliveryDTO; accepted: boolean; duplicate: boolean }> {
  const result = await deliver(auth, input);
  if (result.accepted && !result.duplicate) {
    try {
      const run = await loadRun(auth.companyUuid, auth.swarmWorker.runUuid);
      const audit = swarmWorkerAudit(auth, await resolveSwarmDelegator(prisma, run, auth.actorUuid));
      await createActivity({
        companyUuid: auth.companyUuid,
        projectUuid: run.projectUuid,
        targetType: run.targetType as "task" | "idea" | "proposal",
        targetUuid: run.targetUuid,
        actorType: audit.actorType,
        actorUuid: audit.actorUuid,
        action: "swarm_worker_delivered",
        value: {
          runUuid: run.uuid, workerUuid: audit.workerUuid, attempt: audit.attempt, outcome: result.delivery.outcome,
          deliveryUuid: result.delivery.uuid,
          initiatorAgentUuid: audit.initiatorAgentUuid, executorAgentUuid: audit.executorAgentUuid,
        },
        sessionName: audit.sessionName,
      });
    } catch (error) {
      // The delivery is committed; a lost audit row is logged, never undone.
      swarmLogger.error({ err: error, runUuid: auth.swarmWorker.runUuid }, "Swarm delivery activity failed");
    }
  }
  return result;
}

// ===== Eligibility (UI "Use swarm" gate) =====

export type SwarmIneligibleReason =
  | "not_found" | "forbidden" | "no_agent_owner" | "no_root_idea" | "not_main_agent" | "target_not_actionable";

export interface SwarmEligibilityDTO {
  eligible: boolean;
  reason: SwarmIneligibleReason | null;
  mainAgentUuid: string | null;
  /** False while the main agent has no online `swarmWorker` connection: a run may still start, its workers wait. */
  capableDaemon: boolean;
  /**
   * False when the only capable daemon runs in chorus mode (`swarmReadonlyOnly`): a writable
   * run is refused with `writable_requires_yolo`; readonly runs work as usual.
   */
  writableAvailable: boolean;
  connection: { uuid: string; host: string; cwd: string | null; clientType: string; readonlyOnly: boolean } | null;
}

/** Why "Use swarm" is (un)available on a target, for the caller. Never throws for a missing / foreign target. */
export async function getSwarmEligibility(
  auth: AuthContext,
  rawTargetType: string,
  targetUuid: string,
): Promise<SwarmEligibilityDTO> {
  const targetType = parseTargetType(rawTargetType);
  const none = (reason: SwarmIneligibleReason, mainAgentUuid: string | null = null): SwarmEligibilityDTO => ({
    eligible: false, reason, mainAgentUuid, capableDaemon: false, writableAvailable: false, connection: null,
  });
  try {
    await requireEntityAccess(auth, targetType, targetUuid, "viewer");
  } catch {
    return none("not_found");
  }
  let owner: SwarmOwner;
  try {
    owner = await resolveSwarmOwner(auth.companyUuid, targetType, targetUuid);
  } catch (error) {
    if (error instanceof SwarmError && ["no_agent_owner", "no_root_idea", "not_found"].includes(error.swarmCode)) {
      return none(error.swarmCode as SwarmIneligibleReason);
    }
    throw error;
  }
  const connection = owner.connection
    ? {
      uuid: owner.connection.uuid, host: owner.connection.host, cwd: owner.connection.cwd,
      clientType: owner.connection.clientType, readonlyOnly: owner.connection.readonlyOnly,
    }
    : null;
  // The readonly pick is chorus-mode: writable works only if another (yolo) connection qualifies.
  const writableAvailable = !connection?.readonlyOnly || !!(await resolveSwarmCapableConnection({
    companyUuid: auth.companyUuid, agentUuid: owner.mainAgentUuid, projectUuid: owner.projectUuid,
    entityType: targetType, entityUuid: targetUuid, directIdeaUuid: owner.rootIdeaUuid, mode: "writable",
  }));
  const result = (reason: SwarmIneligibleReason | null): SwarmEligibilityDTO => ({
    eligible: reason === null, reason, mainAgentUuid: owner.mainAgentUuid, capableDaemon: !!connection, writableAvailable, connection,
  });
  try {
    await requireEntityAccess(auth, targetType, targetUuid, "editor");
  } catch {
    return result("forbidden");
  }
  if (auth.type === "agent" && auth.actorUuid !== owner.mainAgentUuid) return result("not_main_agent");
  if (auth.type !== "user" && auth.type !== "agent") return result("forbidden");
  if (!isTargetActionable(owner.targetType, owner.targetStatus)) return result("target_not_actionable");
  return result(null);
}
