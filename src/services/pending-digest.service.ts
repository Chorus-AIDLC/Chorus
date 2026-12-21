// src/services/pending-digest.service.ts
// Daily in-app pending digest (openspec change add-pending-actions-view, D9).
//
// Once a day, after PENDING_DIGEST_HOUR (server-local, default 9), every active
// user whose `pendingDigest` preference is on and who has ≥1 open pending item
// (buildPendingItems) receives ONE `pending_digest` notification per project
// that has items. Idempotency is per (recipient, project, day): a digest that
// already exists since local midnight is never repeated, so the hourly tick
// and restarts are safe. Already-digested projects are excluded BEFORE the
// pending list is built (and the build is skipped when none remain), so the
// hourly ticks after the first pass cost one lookup per user, while a project
// whose items appear later in the day still gets its own digest. Multi-instance safety comes from a Postgres advisory
// lock, so exactly one instance produces digests per run.
//
// Recipients are users only. A user-recipient `pending_digest` notification is
// not a wake trigger, so the notification chokepoint never creates a daemon
// turn for it (notification-turn.ts returns early for non-agent recipients and
// non-wake actions); the job additionally refuses any non-user recipient.

import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import type { AuthContext } from "@/types/auth";
import * as notificationService from "@/services/notification.service";
import type { NotificationCreateParams } from "@/services/notification.service";
import { accessibleProjectUuids } from "@/services/project-access.service";
import {
  buildPendingItems,
  PENDING_ITEM_TYPES,
  type PendingItem,
  type PendingItemType,
} from "@/services/pending-actions.service";

const digestLogger = logger.child({ module: "pending-digest" });

export const PENDING_DIGEST_ACTION = "pending_digest";
/** Arbitrary constant key for pg_try_advisory_xact_lock ("chorus-pending-digest"). */
export const PENDING_DIGEST_LOCK_KEY = 7_265_340_101;
export const DEFAULT_PENDING_DIGEST_HOUR = 9;
const HOUR_MS = 60 * 60 * 1000;
/** Long enough for a full digest pass; the lock is released when the transaction ends. */
const LOCK_TRANSACTION_TIMEOUT_MS = 30 * 60 * 1000;
const SYSTEM_ACTOR = { actorType: "system", actorUuid: "system", actorName: "Chorus" } as const;

export function pendingDigestHour(raw: string | undefined = process.env.PENDING_DIGEST_HOUR): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PENDING_DIGEST_HOUR;
  const hour = Number(raw);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_PENDING_DIGEST_HOUR;
}

export function startOfLocalDay(now: Date): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}

const TYPE_LABELS: Record<PendingItemType, [singular: string, plural: string]> = {
  proposal_pending: ["proposal awaiting approval", "proposals awaiting approval"],
  task_to_verify: ["task to verify", "tasks to verify"],
  elaboration_pending: ["elaboration awaiting answers", "elaborations awaiting answers"],
  exec_interrupted: ["interrupted execution", "interrupted executions"],
  exec_failed_turn: ["failed agent turn", "failed agent turns"],
  agent_offline: ["offline agent with work", "offline agents with work"],
  swarm_plan_pending: ["swarm plan to confirm", "swarm plans to confirm"],
};

/** English summary stored on the row (the popup renders the localized type label). */
export function buildDigestMessage(projectName: string, items: PendingItem[]): string {
  const parts: string[] = [];
  for (const type of PENDING_ITEM_TYPES) {
    const count = items.filter((item) => item.type === type).length;
    if (count > 0) parts.push(`${count} ${TYPE_LABELS[type][count === 1 ? 0 : 1]}`);
  }
  const noun = items.length === 1 ? "item" : "items";
  return `${items.length} ${noun} waiting on you in "${projectName}": ${parts.join(", ")}`;
}

// ===== Lock =====

export type LockOutcome<T> = { acquired: true; value: T } | { acquired: false };

class LockUnavailableError extends Error {}

/**
 * Run `fn` while holding the digest advisory lock; `{ acquired: false }` when another
 * instance holds it.
 *
 * Uses the transaction-scoped variant (`pg_try_advisory_xact_lock`) inside an interactive
 * transaction: Prisma's pg.Pool may serve consecutive raw queries from different
 * connections, so a session-level `pg_try_advisory_lock` / `pg_advisory_unlock` pair could
 * unlock on the wrong connection and leak the lock. The transaction pins one connection
 * for the lock's lifetime and releases it automatically on commit/rollback, even if the
 * process crashes. `fn` runs on the regular client (other pool connections).
 *
 * Embedded PGlite (CHORUS_USE_PGLITE=1): advisory locks are supported, but the pool is
 * pinned to max=1, so holding a transaction would starve `fn`'s own queries. Embedded mode
 * is single-instance by construction, so the lock is a no-op there. If the lock query
 * itself fails (a backend without advisory locks), the job also falls back to running
 * unlocked; the per-(user, project, day) dedup still prevents duplicates.
 */
export async function withPendingDigestLock<T>(fn: () => Promise<T>): Promise<LockOutcome<T>> {
  if (process.env.CHORUS_USE_PGLITE === "1") {
    return { acquired: true, value: await fn() };
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        let locked: boolean;
        try {
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${PENDING_DIGEST_LOCK_KEY}::bigint) AS locked`;
          locked = rows[0]?.locked === true;
        } catch (err) {
          throw new LockUnavailableError(err instanceof Error ? err.message : String(err));
        }
        if (!locked) return { acquired: false } as const;
        return { acquired: true, value: await fn() } as const;
      },
      { maxWait: 10_000, timeout: LOCK_TRANSACTION_TIMEOUT_MS },
    );
  } catch (err) {
    if (!(err instanceof LockUnavailableError)) throw err;
    digestLogger.warn({ err: err.message }, "Advisory lock unavailable; running pending digest unlocked");
    return { acquired: true, value: await fn() };
  }
}

// ===== Job =====

export interface PendingDigestResult {
  status: "too_early" | "lock_not_acquired" | "already_running" | "ran";
  created: number;
  usersConsidered: number;
  skippedOptOut: number;
  skippedNoItems: number;
  skippedAlreadySent: number;
}

export interface RunPendingDigestOptions {
  now?: Date;
  hour?: number;
  /** Injectable lock for tests; defaults to the advisory lock. */
  lock?: <T>(fn: () => Promise<T>) => Promise<LockOutcome<T>>;
}

let running = false;

function emptyResult(status: PendingDigestResult["status"]): PendingDigestResult {
  return { status, created: 0, usersConsidered: 0, skippedOptOut: 0, skippedNoItems: 0, skippedAlreadySent: 0 };
}

export async function runPendingDigest(options: RunPendingDigestOptions = {}): Promise<PendingDigestResult> {
  const now = options.now ?? new Date();
  const hour = options.hour ?? pendingDigestHour();
  if (now.getHours() < hour) return emptyResult("too_early");
  // In-process overlap guard (a slow pass must not overlap the next tick).
  if (running) return emptyResult("already_running");
  running = true;
  try {
    const lock = options.lock ?? withPendingDigestLock;
    const outcome = await lock(() => digestPass(now));
    if (!outcome.acquired) return emptyResult("lock_not_acquired");
    return outcome.value;
  } finally {
    running = false;
  }
}

async function digestPass(now: Date): Promise<PendingDigestResult> {
  const result = emptyResult("ran");
  const since = startOfLocalDay(now);

  const [users, optedOut] = await Promise.all([
    prisma.user.findMany({
      where: { status: "active", deletedAt: null },
      select: { uuid: true, companyUuid: true },
    }),
    prisma.notificationPreference.findMany({
      where: { ownerType: "user", pendingDigest: false },
      select: { ownerUuid: true },
    }),
  ]);
  const optedOutUuids = new Set(optedOut.map((p) => p.ownerUuid));

  for (const user of users) {
    result.usersConsidered += 1;
    if (optedOutUuids.has(user.uuid)) {
      result.skippedOptOut += 1;
      continue;
    }
    try {
      const created = await digestForUser(user.companyUuid, user.uuid, since, result);
      result.created += created;
    } catch (err) {
      // One user's failure never aborts the rest of the pass.
      digestLogger.error({ err, userUuid: user.uuid }, "Pending digest failed for user");
    }
  }

  digestLogger.info({ ...result }, "Pending digest pass finished");
  return result;
}

async function digestForUser(
  companyUuid: string,
  userUuid: string,
  since: Date,
  result: PendingDigestResult,
): Promise<number> {
  const auth: AuthContext = { type: "user", companyUuid, actorUuid: userUuid };
  const accessible = await accessibleProjectUuids(auth);
  if (accessible.length === 0) {
    result.skippedNoItems += 1;
    return 0;
  }

  // Dedup is per (user, project, day): look up today's digests first and only
  // build the pending list for projects that have not been digested yet.
  const existing = await prisma.notification.findMany({
    where: {
      companyUuid,
      recipientType: "user",
      recipientUuid: userUuid,
      action: PENDING_DIGEST_ACTION,
      projectUuid: { in: accessible },
      createdAt: { gte: since },
    },
    select: { projectUuid: true },
  });
  const alreadySent = new Set(existing.map((n) => n.projectUuid));
  const remaining = accessible.filter((p) => !alreadySent.has(p));
  result.skippedAlreadySent += accessible.length - remaining.length;
  if (remaining.length === 0) return 0;

  const items = await buildPendingItems(auth, { projectUuids: remaining });
  if (items.length === 0) {
    result.skippedNoItems += 1;
    return 0;
  }

  const byProject = new Map<string, PendingItem[]>();
  for (const item of items) {
    const group = byProject.get(item.projectUuid);
    if (group) group.push(item);
    else byProject.set(item.projectUuid, [item]);
  }

  const notifications: NotificationCreateParams[] = [];
  for (const [projectUuid, projectItems] of byProject) {
    const projectName = projectItems[0].projectName;
    notifications.push({
      companyUuid,
      projectUuid,
      recipientType: "user",
      recipientUuid: userUuid,
      entityType: "project",
      entityUuid: projectUuid,
      entityTitle: projectName,
      projectName,
      action: PENDING_DIGEST_ACTION,
      message: buildDigestMessage(projectName, projectItems),
      ...SYSTEM_ACTOR,
    });
  }
  // Users only: a digest must never reach an agent recipient (no wake path).
  const userOnly = notifications.filter((n) => n.recipientType === "user");
  if (userOnly.length === 0) return 0;
  const created = await notificationService.createBatch(userOnly);
  return created.length;
}

// ===== Scheduler =====

const schedulerState = globalThis as unknown as {
  __chorusPendingDigestTimer?: ReturnType<typeof setInterval>;
  __chorusPendingDigestInitial?: ReturnType<typeof setTimeout>;
};

/**
 * Register the hourly in-process digest tick (Node runtime only; called from
 * src/instrumentation.ts). Idempotent across dev hot reloads. A first tick runs
 * shortly after startup so a restart after the digest hour still catches up today.
 */
export function startPendingDigestScheduler(): void {
  if (schedulerState.__chorusPendingDigestTimer) return;
  const tick = () => {
    runPendingDigest().catch((err) => digestLogger.error({ err }, "Pending digest tick failed"));
  };
  const initial = setTimeout(tick, 60_000);
  initial.unref?.();
  schedulerState.__chorusPendingDigestInitial = initial;
  const timer = setInterval(tick, HOUR_MS);
  timer.unref?.();
  schedulerState.__chorusPendingDigestTimer = timer;
}

/** Test helper: clear the scheduler registration. */
export function stopPendingDigestScheduler(): void {
  if (schedulerState.__chorusPendingDigestInitial) {
    clearTimeout(schedulerState.__chorusPendingDigestInitial);
    schedulerState.__chorusPendingDigestInitial = undefined;
  }
  if (schedulerState.__chorusPendingDigestTimer) {
    clearInterval(schedulerState.__chorusPendingDigestTimer);
    schedulerState.__chorusPendingDigestTimer = undefined;
  }
}
