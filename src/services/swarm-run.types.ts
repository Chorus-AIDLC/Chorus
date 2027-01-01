// src/services/swarm-run.types.ts
// Shared contract of the swarm-run module (add-swarm-run-single-agent): error type,
// state machine tables, plan schema and DTOs. Tasks 2, 3 and 6 build on these.

import { z } from "zod";
import { ApiError } from "@/lib/api-handler";

// ===== Errors =====

export const SWARM_ERROR_STATUS = {
  invalid_plan: 400,
  invalid_summary: 400,
  invalid_delivery: 400,
  credential_revoked: 401,
  forbidden: 403,
  user_only: 403,
  not_main_agent: 403,
  not_found: 404,
  attempt_not_found: 404,
  invalid_transition: 409,
  stale_plan_version: 409,
  target_not_actionable: 409,
  idempotency_conflict: 409,
  no_capable_daemon: 409,
  // The only swarm-capable daemon runs in `chorus` mode (capability `swarmReadonlyOnly`):
  // its workers have no file-edit tools, and the daemon is never escalated for a swarm.
  writable_requires_yolo: 409,
  no_agent_owner: 422,
  no_root_idea: 422,
  // add-swarm-cross-agent-delegation §3 (assertExecutorsValid, checked in this order):
  // a pool member or executor whose owner differs from the main agent's owner;
  executor_not_same_owner: 403,
  // an executor outside the run's candidate pool (or a pool wider than the authorised one);
  executor_not_in_pool: 422,
  // an executor that is not eligible (owner inactive, or no project access).
  executor_ineligible: 422,
  // §6: finalize lists a `revokedBranch` worker as merged without `confirmRevokedMerge`.
  revoked_merge_unconfirmed: 409,
  // §6: a revoked worker's retained branch has no daemon-verified SHA yet (pending the
  // executor daemon's final-HEAD report), or the reported HEAD has no commit to merge.
  revoked_branch_unverified: 409,
  // §6: finalize lists a `revokedBranch` worker whose verified SHA the main agent's owner has not
  // authorised (`revoked_merge_authorized`), or names a SHA other than the authorised one.
  revoked_merge_unauthorized: 409,
} as const;

export type SwarmErrorCode = keyof typeof SWARM_ERROR_STATUS;

/** Every swarm failure is a `SwarmError(code)`; `withErrorHandler` maps it to its status. */
export class SwarmError extends ApiError {
  constructor(public readonly swarmCode: SwarmErrorCode, message: string = swarmCode, details?: unknown) {
    super(swarmCode, message, SWARM_ERROR_STATUS[swarmCode], details);
    this.name = "SwarmError";
  }
}

// ===== State machine =====

export const SWARM_TARGET_TYPES = ["task", "proposal", "idea"] as const;
export type SwarmTargetType = (typeof SWARM_TARGET_TYPES)[number];

export const SWARM_MODES = ["readonly", "writable"] as const;
export type SwarmMode = (typeof SWARM_MODES)[number];

export const RUN_STATUSES = [
  "requested", "pending_confirmation", "running", "aggregating", "completed", "partially_failed", "failed", "cancelled",
] as const;
export type SwarmRunStatus = (typeof RUN_STATUSES)[number];

export const WORKER_STATUSES = [
  "pending", "dispatched", "running", "retrying", "succeeded", "failed", "cancelled",
] as const;
export type SwarmWorkerStatus = (typeof WORKER_STATUSES)[number];

export const ATTEMPT_STATUSES = [
  "dispatched", "received", "running", "succeeded", "failed", "timed_out", "lost", "cancelled", "superseded",
] as const;
export type SwarmAttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const RUN_TRANSITIONS: Readonly<Record<SwarmRunStatus, readonly SwarmRunStatus[]>> = {
  // simplify-swarm-goal-entry: a user goal request, waiting for the main agent to launch it.
  requested: ["running", "cancelled"],
  pending_confirmation: ["running", "cancelled"],
  running: ["aggregating", "cancelled"],
  aggregating: ["completed", "partially_failed", "failed"],
  completed: [],
  partially_failed: [],
  failed: [],
  cancelled: [],
};

export const WORKER_TRANSITIONS: Readonly<Record<SwarmWorkerStatus, readonly SwarmWorkerStatus[]>> = {
  pending: ["dispatched", "failed", "cancelled"],
  dispatched: ["running", "retrying", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled", "retrying"],
  retrying: ["dispatched", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

/** Transitions that end a worker without it having delivered — a reason is mandatory. */
const REASON_REQUIRED_FROM: readonly SwarmWorkerStatus[] = ["pending", "dispatched", "retrying"];

export const TERMINAL_WORKER_STATUSES: readonly SwarmWorkerStatus[] = ["succeeded", "failed", "cancelled"];
export const TERMINAL_RUN_STATUSES: readonly SwarmRunStatus[] = ["completed", "partially_failed", "failed", "cancelled"];
export const ACTIVE_ATTEMPT_STATUSES: readonly SwarmAttemptStatus[] = ["dispatched", "received", "running"];

/** Failure reasons for a worker that ends without ever delivering. */
export const WORKER_END_REASONS = [
  "budget_exhausted", "attempts_exhausted", "no_capable_daemon_timeout", "run_cancelled", "writable_requires_yolo",
] as const;

export function isTerminalWorker(status: string): boolean {
  return (TERMINAL_WORKER_STATUSES as readonly string[]).includes(status);
}

export function isTerminalRun(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

/**
 * The single gate for every swarm state change. Throws `invalid_transition` for any
 * edge not in the tables above, and for `pending|dispatched|retrying → failed|cancelled`
 * without a reason.
 */
export function assertTransition(kind: "run", from: string, to: string, reason?: string | null): void;
export function assertTransition(kind: "worker", from: string, to: string, reason?: string | null): void;
export function assertTransition(kind: "run" | "worker", from: string, to: string, reason?: string | null): void {
  const table = (kind === "run" ? RUN_TRANSITIONS : WORKER_TRANSITIONS) as Record<string, readonly string[]>;
  const allowed = table[from];
  if (!allowed || !allowed.includes(to)) {
    throw new SwarmError("invalid_transition", `Invalid ${kind} transition ${from} → ${to}`, { kind, from, to });
  }
  if (
    kind === "worker" &&
    (to === "failed" || to === "cancelled") &&
    (REASON_REQUIRED_FROM as readonly string[]).includes(from) &&
    !reason
  ) {
    throw new SwarmError("invalid_transition", `Worker transition ${from} → ${to} requires a reason`, { kind, from, to });
  }
}

// ===== Dispatch wait (harden-swarm-dispatch-resilience D1 / D2) =====

/**
 * Why an undispatched (`pending` / `retrying`) worker of a running run waits, recorded on
 * every dispatch pass. Only the counting reasons run the dispatch-wait clock.
 */
export const SWARM_WAIT_REASONS = ["queued", "executor_offline", "main_place_pending", "exit_confirm"] as const;
export type SwarmWaitReason = (typeof SWARM_WAIT_REASONS)[number];
export const COUNTING_WAIT_REASONS: readonly SwarmWaitReason[] = ["executor_offline", "main_place_pending", "exit_confirm"];
export const isCountingWaitReason = (reason: string | null | undefined): reason is SwarmWaitReason =>
  !!reason && (COUNTING_WAIT_REASONS as readonly string[]).includes(reason);

/** D2: a delegated `retrying` worker whose executor is offline waits this long (from `offlineSince`). */
export const DELEGATED_RETRY_GRACE_MS = 240_000;

/**
 * The one dispatch-wait timeout predicate (D1), shared by the sweeper's SQL selection and the
 * locked `failWorker` guard: only a classified counting wait can expire, at the earlier of the
 * total bound (`dispatchWaitStartedAt + dispatchWaitSec`) and — for a delegated retry offline —
 * the grace bound (`offlineSince + DELEGATED_RETRY_GRACE_MS`), attributed to whichever absolute
 * deadline came first. Null = not expired.
 */
export function dispatchWaitExpiry(
  worker: {
    status: string; waitReason: string | null; dispatchWaitStartedAt: Date | null; offlineSince: Date | null;
    executorAgentUuid: string;
  },
  run: { mainAgentUuid: string; dispatchWaitSec: number },
  now: Date,
): { deadline: "grace" | "total" } | null {
  if (worker.status !== "pending" && worker.status !== "retrying") return null;
  if (!isCountingWaitReason(worker.waitReason) || !worker.dispatchWaitStartedAt) return null;
  const t = now.getTime();
  const total = worker.dispatchWaitStartedAt.getTime() + run.dispatchWaitSec * 1000;
  const grace = worker.executorAgentUuid !== run.mainAgentUuid && worker.status === "retrying" &&
    worker.waitReason === "executor_offline" && worker.offlineSince !== null
    ? worker.offlineSince.getTime() + DELEGATED_RETRY_GRACE_MS
    : null;
  // Attribute the expiry to the EARLIER absolute deadline that has passed (a tie goes to the
  // total bound); when both have passed, the one that fired first wins.
  if (grace !== null && grace <= t && grace < total) return { deadline: "grace" };
  if (total <= t) return { deadline: "total" };
  return null;
}

// ===== Plan escalation (harden-swarm-dispatch-resilience D7 / I-4) =====

export const PLAN_ESCALATION_KEYS = ["executor_changed", "delegate_added", "pool_added", "mode", "limits", "budget"] as const;
export type PlanEscalationKey = (typeof PLAN_ESCALATION_KEYS)[number];

/** One executor change of a `plan_updated` event, identified by the worker's persisted plan key. */
export interface PlanExecutorChange {
  workerKey: string;
  /** Display fallbacks: the worker's index and goal at that plan version. */
  workerIndex: number;
  goal: string;
  from: string;
  to: string;
}

// ===== Plan =====

export const SWARM_LIMITS = {
  maxWorkers: 8,
  minWorkerTimeoutSec: 60,
  maxWorkerTimeoutSec: 4 * 60 * 60,
  maxAttemptsPerWorker: 5,
  minDispatchWaitSec: 60,
  maxDispatchWaitSec: 24 * 60 * 60,
} as const;

export const BASE_SHA_RE = /^[0-9a-f]{7,40}$/;

const text = (max: number) => z.string().trim().min(1).max(max);

export const SWARM_WORKER_KINDS = ["research", "development", "review"] as const;
export type SwarmWorkerKind = (typeof SWARM_WORKER_KINDS)[number];

/** Where a worker's executor came from: the plan, the recommender, or the main-agent default. */
export const SWARM_EXECUTOR_SOURCES = ["plan", "recommended", "default"] as const;
export type SwarmExecutorSource = (typeof SWARM_EXECUTOR_SOURCES)[number];

/** Max agents in a run's candidate pool (the main agent included), checked after normalisation. */
export const MAX_CANDIDATE_AGENTS = 50;
/**
 * harden-swarm-dispatch-resilience D6: a loose abuse bound on a RAW candidate list (before
 * de-duplication and before the main agent is added). The real cap is {@link assertPoolSize}.
 * Shared with the MCP tool schemas (src/mcp/tools/swarm.ts).
 */
export const MAX_CANDIDATE_INPUT = 200;

/**
 * The single candidate-pool cap (D6): runs once on every normalised pool (de-duplicated, main
 * agent included) — propose, update, start, confirm, launch, request and the Team default pool.
 * An oversized pool is rejected, never truncated.
 */
export function assertPoolSize(pool: readonly string[]): void {
  if (pool.length > MAX_CANDIDATE_AGENTS) {
    throw new SwarmError("invalid_plan", `At most ${MAX_CANDIDATE_AGENTS} candidate agents (the main agent included); got ${pool.length}`,
      { max: MAX_CANDIDATE_AGENTS, size: pool.length });
  }
}

const agentUuid = z.string().uuid().transform((value) => value.toLowerCase());
const candidateAgentUuids = z.array(agentUuid).max(MAX_CANDIDATE_INPUT);

export const swarmWorkerPlanSchema = z.object({
  goal: text(4000),
  input: z.unknown().optional(),
  expectedOutput: text(4000),
  writeScope: z.array(text(500)).max(50).optional(),
  /** The agent whose daemon runs this worker; omitted / null = the main agent. */
  executorAgentUuid: agentUuid.nullable().optional(),
  kind: z.enum(SWARM_WORKER_KINDS).optional(),
});

/**
 * A plan card. Unknown keys (e.g. a client-supplied `mainAgentUuid`, `mainSessionId`,
 * `executionHost`) are stripped: the main agent, the wake anchor and every execution place
 * are resolved server-side only. The plan MAY name per-worker executors and a candidate pool;
 * the server validates both (same owner as the main agent, pool membership, eligibility) and
 * never substitutes another executor.
 */
export const swarmPlanSchema = z.object({
  goal: text(4000),
  mode: z.enum(SWARM_MODES),
  maxWorkers: z.number().int().min(1).max(SWARM_LIMITS.maxWorkers),
  workerTimeoutSec: z.number().int().min(SWARM_LIMITS.minWorkerTimeoutSec).max(SWARM_LIMITS.maxWorkerTimeoutSec),
  maxAttemptsPerWorker: z.number().int().min(1).max(SWARM_LIMITS.maxAttemptsPerWorker).default(2),
  dispatchWaitSec: z.number().int().min(SWARM_LIMITS.minDispatchWaitSec).max(SWARM_LIMITS.maxDispatchWaitSec).default(1800),
  budgetTokens: z.number().int().positive().nullable().optional(),
  workerBudgetTokens: z.number().int().positive().nullable().optional(),
  workerBudgetUsd: z.number().positive().max(10_000).nullable().optional(),
  baseSha: z.string().trim().nullable().optional(),
  /** Agents the workers may be assigned to; the main agent is always added. */
  candidateAgentUuids: candidateAgentUuids.optional(),
  workers: z.array(swarmWorkerPlanSchema).min(1).max(SWARM_LIMITS.maxWorkers),
}).superRefine((plan, ctx) => {
  if (plan.workers.length > plan.maxWorkers) {
    ctx.addIssue({ code: "custom", path: ["workers"], message: `Plan declares ${plan.workers.length} workers but maxWorkers is ${plan.maxWorkers}` });
  }
  if (plan.mode === "readonly" && plan.baseSha && !BASE_SHA_RE.test(plan.baseSha)) {
    // harden-swarm-dispatch-resilience D8: optional for a read-only plan, but well-formed when set.
    ctx.addIssue({ code: "custom", path: ["baseSha"], message: "baseSha must be a commit SHA (7-40 lowercase hex)" });
  }
  if (plan.mode === "writable") {
    if (!plan.baseSha || !BASE_SHA_RE.test(plan.baseSha)) {
      ctx.addIssue({ code: "custom", path: ["baseSha"], message: "A writable plan requires a base commit SHA (7-40 lowercase hex)" });
    }
    plan.workers.forEach((worker, i) => {
      if (!worker.writeScope?.length) {
        ctx.addIssue({ code: "custom", path: ["workers", i, "writeScope"], message: "Every writable worker requires a write scope" });
      }
    });
  }
});

export type SwarmPlanInput = z.input<typeof swarmPlanSchema>;
export type SwarmPlan = z.output<typeof swarmPlanSchema>;

export function parsePlan(raw: unknown): SwarmPlan {
  const parsed = swarmPlanSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SwarmError(
      "invalid_plan",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "plan"}: ${issue.message}`).join("; "),
      parsed.error.issues,
    );
  }
  return parsed.data;
}

// ===== Goal request (simplify-swarm-goal-entry) =====

export const SWARM_BUDGET_TIER_NAMES = ["small", "medium", "large", "unlimited"] as const;
export type SwarmBudgetTier = (typeof SWARM_BUDGET_TIER_NAMES)[number];

/**
 * Run-level budget of each tier; `unlimited` leaves only the hard limits. The USD amount is a
 * real run ceiling: `deriveTierBudgets` splits it over workers × attempts (clamping attempts
 * when needed), because the per-worker USD cap applies to each attempt.
 */
export const SWARM_BUDGET_TIERS: Readonly<Record<SwarmBudgetTier, { usd: number; tokens: number } | null>> = {
  small: { usd: 1, tokens: 200_000 },
  medium: { usd: 5, tokens: 1_000_000 },
  large: { usd: 20, tokens: 4_000_000 },
  unlimited: null,
};

export const DEFAULT_BUDGET_TIER: SwarmBudgetTier = "medium";

/** A request that has not launched within this window is cancelled `request_expired`. */
export const SWARM_REQUEST_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** A plan still `pending_confirmation` after this window is cancelled `plan_expired`. */
export const SWARM_PLAN_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * An `aggregating` run whose main agent has not finalized within this window is finalized
 * `partially_failed` by the system (a summary citing every accepted delivery; nothing merged).
 */
export const SWARM_AGGREGATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Minimum per-attempt USD budget a tier derives. */
export const MIN_WORKER_BUDGET_USD = 0.05;

export const swarmRequestSchema = z.object({
  goal: text(4000),
  budgetTier: z.enum(SWARM_BUDGET_TIER_NAMES).default(DEFAULT_BUDGET_TIER),
  /** The human-selected candidate pool (accepted only from the main agent's owner). */
  candidateAgentUuids: candidateAgentUuids.optional(),
});
export type SwarmRequestInput = z.input<typeof swarmRequestSchema>;
export type SwarmRequest = z.output<typeof swarmRequestSchema>;

export function parseRequest(raw: unknown): SwarmRequest {
  const parsed = swarmRequestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SwarmError(
      "invalid_plan",
      parsed.error.issues.map((issue) => `request.${issue.path.join(".") || "request"}: ${issue.message}`).join("; "),
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export interface SwarmTierBudgets {
  budgetTokens: number | null;
  workerBudgetTokens: number | null;
  workerBudgetUsd: number | null;
  /** The plan's attempts per worker, clamped so the tier's USD stays a real run-level ceiling. */
  maxAttemptsPerWorker: number;
}

/**
 * The budget fields a tier derives for `workerCount` workers with `maxAttemptsPerWorker`
 * attempts each (design §3). A null tier falls back to the default tier (medium), exactly
 * like the wake message.
 *
 * - `budgetTokens` = the tier's run tokens (the dispatcher's run-level stop);
 *   `workerBudgetTokens` is, like the USD figure, a PER-ATTEMPT cap (the daemon's probe
 *   counts one attempt), so it is floor(tokens / (workers × attempts)) with the clamped
 *   attempts below: workers × attempts × workerBudgetTokens never exceeds the tier's tokens.
 * - `workerBudgetUsd` is a PER-ATTEMPT cap (every attempt gets the worker's USD budget), so
 *   the tier's USD is split over every attempt that can ever run:
 *   floor(usd × 100 / (workers × attempts)) / 100, at least 0.05. To keep that honest the
 *   attempts are first clamped to floor(usd / (workers × 0.05)) (at least 1), so
 *   workers × attempts × workerBudgetUsd never exceeds the tier's USD. With the tiers above
 *   and at most 8 workers the clamp only bites below 2.5 attempts (Small, 8 workers → 2).
 * - `unlimited` sets every budget to null and keeps the plan's attempts.
 */
export function deriveTierBudgets(
  tier: string | null | undefined,
  workerCount: number,
  maxAttemptsPerWorker = 1,
): SwarmTierBudgets {
  const budget = SWARM_BUDGET_TIERS[(tier ?? DEFAULT_BUDGET_TIER) as SwarmBudgetTier] ?? null;
  if (!budget || workerCount < 1) {
    return { budgetTokens: null, workerBudgetTokens: null, workerBudgetUsd: null, maxAttemptsPerWorker };
  }
  const affordable = Math.max(1, Math.floor(budget.usd / (workerCount * MIN_WORKER_BUDGET_USD)));
  const attempts = Math.max(1, Math.min(maxAttemptsPerWorker, affordable));
  return {
    budgetTokens: budget.tokens,
    workerBudgetTokens: Math.floor(budget.tokens / (workerCount * attempts)),
    workerBudgetUsd: Math.max(MIN_WORKER_BUDGET_USD, Math.floor((budget.usd * 100) / (workerCount * attempts)) / 100),
    maxAttemptsPerWorker: attempts,
  };
}

export const swarmSummaryItemSchema = z.object({
  text: text(4000),
  deliveryUuid: z.string().min(1),
  attempt: z.number().int().min(1),
  sha: z.string().trim().optional(),
});

/** A full 40-hex commit SHA (what the daemon records as `delivery.verifiedSha`). */
export const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export const finalizeSchema = z.object({
  status: z.enum(["completed", "partially_failed", "failed"]),
  summary: z.array(swarmSummaryItemSchema).max(100),
  /**
   * Writable: the workers whose commit was merged, each with the SHA that was actually
   * merged. Every `sha` must equal the worker's accepted delivery `verifiedSha`.
   */
  merged: z.array(z.object({
    workerUuid: z.string().min(1),
    sha: z.string().trim().toLowerCase().regex(FULL_SHA_RE, "merged[].sha must be the full 40-hex verifiedSha"),
  })).max(SWARM_LIMITS.maxWorkers).default([]),
  /**
   * @deprecated Readonly runs only. A writable run must use `merged` (worker + merged SHA);
   * `mergedWorkerUuids` there is rejected `invalid_summary`.
   */
  mergedWorkerUuids: z.array(z.string().min(1)).max(SWARM_LIMITS.maxWorkers).default([]),
  /**
   * add-swarm-cross-agent-delegation §6: required to list a worker whose executor was
   * revoked with a retained branch (`revokedBranch`) as merged. Not sufficient on its own:
   * finalize also requires the owner's `revoked_merge_authorized` event for the branch's
   * daemon-verified SHA, and the merged SHA must equal it (swarm-retained-branch).
   */
  confirmRevokedMerge: z.boolean().default(false),
  /** Writable: workers whose branch could not be merged; each becomes a `conflict` run event. */
  conflicts: z.array(z.object({
    workerUuid: z.string().min(1),
    files: z.array(text(500)).max(50).optional(),
    detail: z.string().trim().max(4000).optional(),
  })).max(SWARM_LIMITS.maxWorkers).default([]),
});
export type SwarmFinalizeInput = z.input<typeof finalizeSchema>;
export type SwarmFinalizeParsed = z.output<typeof finalizeSchema>;

export const deliverySchema = z.object({
  outcome: z.enum(["succeeded", "failed"]),
  summary: text(20_000),
  detail: z.unknown().optional(),
  commitSha: z.string().trim().regex(BASE_SHA_RE).nullable().optional(),
  /** Writable: `git merge-base --is-ancestor $CHORUS_SWARM_START_HEAD <commitSha>` succeeded. */
  descendsFromStartHead: z.boolean().optional(),
  dedupeKey: text(200),
});
export type SwarmDeliveryInput = z.input<typeof deliverySchema>;

// ===== Worker attempt context (filled by the chw_ credential, Task 2) =====

export interface SwarmWorkerContext {
  runUuid: string;
  workerUuid: string;
  attempt: number;
  workerIndex?: number;
  credentialUuid?: string;
}

export interface SwarmAttemptAuth {
  companyUuid: string;
  actorUuid: string;
  agentName?: string;
  swarmWorker: SwarmWorkerContext;
}

// ===== DTOs =====

export interface SwarmUsageDTO {
  knownInputTokens: number;
  knownOutputTokens: number;
  /** Prompt-cache reads (billed, usually at a discount). */
  knownCacheReadTokens: number;
  /** Prompt-cache writes. */
  knownCacheCreationTokens: number;
  /** input + output + cache read + cache creation (cost display). */
  knownTotalTokens: number;
  /**
   * input + output + cache creation — what the run budget counts, matching the daemon's
   * per-worker probe. Cache reads are excluded from every budget comparison.
   */
  budgetCountedTokens: number;
  reportedTurns: number;
  unreportedTurns: number;
}

export interface SwarmAttemptDTO {
  uuid: string;
  workerUuid: string;
  attempt: number;
  sessionId: string;
  daemonSessionUuid: string | null;
  connectionUuid: string | null;
  status: string;
  receivedAt: string | null;
  ackAt: string | null;
  lastHeartbeatAt: string | null;
  deadlineAt: string | null;
  exitConfirmedAt: string | null;
  endedAt: string | null;
  startHead: string | null;
  readonlyEnforcement: string | null;
  budgetEnforcement: string | null;
  credentialIsolation: string | null;
  cliVersion: string | null;
  failureReason: string | null;
  executorAgentUuid: string;
  createdAt: string;
}

export interface SwarmWorkerDTO {
  uuid: string;
  runUuid: string;
  index: number;
  goal: string;
  input: unknown;
  expectedOutput: string;
  writeScope: string[];
  status: string;
  currentAttempt: number;
  dispatchWaitStartedAt: string | null;
  /**
   * harden-swarm-dispatch-resilience D1: why an undispatched worker waits (see
   * {@link SWARM_WAIT_REASONS}); null once dispatched / ended and on rows from before the
   * migration. Optional for DTOs from an older server.
   */
  waitReason?: string | null;
  /** Start of the current `executor_offline` wait (the delegated retry grace window). */
  offlineSince?: string | null;
  /**
   * D7: the worker's stable plan identity across edits (`plan_updated.executorChanges[].workerKey`).
   * A legacy row without a stored key reads as `legacy:<uuid>` (never persisted or matched).
   */
  planKey?: string;
  failureReason: string | null;
  branch: string | null;
  worktreePath: string | null;
  worktreeState: string | null;
  acceptedDeliveryUuid: string | null;
  /** The agent whose daemon runs this worker (the main agent unless delegated). */
  executorAgentUuid: string;
  executorName: string | null;
  /**
   * The executor's roles in the main agent's owner's project Team ([] = none). Owner-private:
   * null for viewers other than that owner and the owner's agents.
   */
  executorTeamRoles?: string[] | null;
  kind: string | null;
  executorSource: string;
  recommendReason: string | null;
  executionHost: string | null;
  executionCwd: string | null;
  revokedBranch: boolean;
  attempts: SwarmAttemptDTO[];
  /**
   * harden-swarm-dispatch-resilience D8 (run detail, read-only): the worker's latest attempt
   * read a different commit than the run's `baseSha`. Absent when it matched or reported none.
   */
  headMismatch?: { expected: string; actual: string };
  /** unify-swarm-ux: the executor has an effectively-online, swarm-capable connection (detail only; null = unknown). */
  executorOnline?: boolean | null;
}

export interface SwarmDeliveryDTO {
  uuid: string;
  runUuid: string;
  workerUuid: string;
  attempt: number;
  accepted: boolean;
  outcome: string;
  summary: string;
  detail: unknown;
  commitSha: string | null;
  /** Writable: `pending` until the daemon checks the SHA at exit, then `verified` | `unverified`. */
  shaVerification: string | null;
  verifiedSha: string | null;
  createdAt: string;
}

export interface SwarmRunEventDTO {
  uuid: string;
  runUuid: string;
  seq: number;
  type: string;
  workerUuid: string | null;
  attempt: number | null;
  actorType: string;
  actorUuid: string;
  actorLabel: string;
  payload: unknown;
  wakeDeliveredAt: string | null;
  createdAt: string;
}

export interface SwarmRunDTO {
  uuid: string;
  projectUuid: string;
  targetType: string;
  targetUuid: string;
  rootIdeaUuid: string;
  mainAgentUuid: string;
  mainSessionId: string;
  createdByType: string;
  createdByUuid: string;
  mode: string;
  status: string;
  goal: string;
  /** Goal-request runs only: the user's goal and budget tier. */
  requestGoal: string | null;
  budgetTier: string | null;
  planVersion: number;
  confirmedVersion: number | null;
  confirmedByUuid: string | null;
  confirmedAt: string | null;
  spawnDepth: number;
  maxWorkers: number;
  workerTimeoutSec: number;
  maxAttemptsPerWorker: number;
  dispatchWaitSec: number;
  budgetTokens: number | null;
  workerBudgetTokens: number | null;
  workerBudgetUsd: number | null;
  baseSha: string | null;
  executionHost: string | null;
  executionCwd: string | null;
  /** The agents this run's workers may be assigned to (always contains the main agent once resolved). */
  candidateAgentUuids: string[];
  summary: unknown;
  cancelReason: string | null;
  lastEventSeq: number;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
  workerCounts: Record<string, number>;
  /**
   * harden-swarm-dispatch-resilience I-3: undispatched workers per wait reason. Absent from an
   * older server.
   */
  waitingCounts?: SwarmWaitingCounts;
  /**
   * I-3: workers whose derived state is attention (queued workers never count). List surfaces
   * use it when workers are not loaded; absent from an older server (neutral fallback).
   */
  attentionCount?: number;
  /** List rows (I-3): the reason of the first worker in attention, index order; null/absent from older servers. */
  attentionReason?: string | null;
}

export type SwarmWaitingCounts = Record<SwarmWaitReason, number>;

/** A drawer row: the run plus its target's title and the known-usage rollup. */
export interface SwarmRunListItemDTO extends SwarmRunDTO {
  targetTitle: string | null;
  usage: SwarmUsageDTO;
}

export interface SwarmRunDetailDTO extends SwarmRunDTO {
  workers: SwarmWorkerDTO[];
  /**
   * D8: a read-only run without `baseSha` whose attempts reported two or more distinct HEADs —
   * each HEAD with its workers (null otherwise). Optional for an older server.
   */
  headDivergence?: Array<{ head: string; workerUuids: string[] }> | null;
  deliveries: SwarmDeliveryDTO[];
  usage: SwarmUsageDTO;
  /** Known usage per worker uuid (workers with no finished turn are absent). */
  workerUsage: Record<string, SwarmUsageDTO>;
  /** Known usage per executing agent uuid (delegated workers included; the run total sums them). */
  executorUsage: Record<string, SwarmUsageDTO>;
}
