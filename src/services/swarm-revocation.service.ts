// src/services/swarm-revocation.service.ts
// add-swarm-cross-agent-delegation §6 — revocation hook for swarm executors.
//
// `revokeForExecutor(tx, scope)` runs inside the transaction of the triggering change
// (project-access removal / demotion, agent deletion, owner deletion / deactivation, API
// key revocation) and, for every non-terminal worker of a running run it matches:
//   1. fails the worker `executor_revoked` (never reassigned), ending its live attempt;
//   2. revokes and scrubs the attempt's credential (`validateWorkerToken` then answers
//      `executor_revoked` → 401 on the next request, on every instance);
//   3. conservatively marks a writable worker that started `revokedBranch` (the branch /
//      worktree are retained pending verification: the executor daemon reports the final
//      HEAD, the owner authorises that SHA, and only then may finalize list it as merged);
//   4. writes an `executor_revoked` run event with `{ source }`.
// The returned `afterCommit()` must be called once the transaction has committed: it
// publishes the run changes, interrupts the ended attempts and delivers the completion
// wake for a run the revocation completed.
//
// Removal from a Chorus Team is deliberately NOT a source. Accepted deliveries are kept.
//
// The swarm-run module is imported lazily: the callers (agent / member / user services)
// are light modules and must not pull the whole swarm graph in at evaluation time.

import logger from "@/lib/logger";
import { computeProjectAccess, levelAtLeast, type ProjectAccessClient } from "@/services/project-access.service";
import { EXECUTOR_REVOKED_REASON, revokeForRun } from "@/services/swarm-credential.service";
import type { prisma } from "@/lib/prisma";

const revocationLogger = logger.child({ module: "swarm-revocation.service" });

type Tx = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;

export type ExecutorRevocationSource = "project_access" | "agent_deleted" | "owner_ineligible" | "api_key_revoked";

export interface ExecutorRevocationScope {
  companyUuid: string;
  /** The executor agent (agent deletion, API key revocation). */
  agentUuid?: string;
  /** Every agent of this owner (owner deletion / deactivation; with `projectUuid`: access loss). */
  ownerUuid?: string;
  /**
   * Project access loss of `ownerUuid` on these projects. Matches runs whose main agent OR
   * whose worker's executor belongs to the owner, and only when the owner — re-read inside
   * the transaction — no longer has ≥ viewer access (a public project, another membership
   * or a group role may still grant it).
   */
  projectUuid?: string | readonly string[];
  source: ExecutorRevocationSource;
}

export interface ExecutorRevocationResult {
  /** Workers failed `executor_revoked`. */
  workerUuids: string[];
  /** Call after the transaction committed (never inside it). Never throws. */
  afterCommit(): Promise<void>;
}

const LIVE_WORKER_STATUSES = ["pending", "dispatched", "running", "retrying"];
const NOOP: ExecutorRevocationResult = { workerUuids: [], afterCommit: async () => {} };

function projectList(value: ExecutorRevocationScope["projectUuid"]): string[] | null {
  if (value === undefined) return null;
  return [...new Set(typeof value === "string" ? [value] : value)];
}

async function ownerLostAccess(tx: Tx, companyUuid: string, ownerUuid: string, projectUuid: string): Promise<boolean> {
  const { level } = await computeProjectAccess(
    { type: "user", companyUuid, actorUuid: ownerUuid } as Parameters<typeof computeProjectAccess>[0],
    projectUuid,
    tx as unknown as ProjectAccessClient,
  );
  return !levelAtLeast(level, "viewer");
}

/**
 * A writable worker that STARTED, so its branch may hold a commit that was never merged. Kept
 * conservatively, even with no delivery: the worker reported a commit (any delivery with a
 * `commitSha`, accepted or late), a worktree was prepared for it, or an attempt was acked /
 * recorded a start HEAD. The server cannot see the branch's final HEAD: the executor daemon
 * reports it once the writer exited (`revoked_branch_head`, swarm-revoked-merge
 * `reportRetainedHead`). Until then the branch is retained pending verification and the owner
 * cannot authorise it. A worker that never started (no attempt reached the daemon) is not kept.
 */
async function startedWritableBranch(
  tx: Tx,
  run: { uuid: string; companyUuid: string; mode: string },
  worker: { uuid: string; worktreeState: string | null; worktreePath: string | null },
): Promise<boolean> {
  if (run.mode !== "writable" || worker.worktreeState === "merged" || worker.worktreeState === "removed") return false;
  if (worker.worktreePath) return true;
  const delivered = await tx.swarmDelivery.findFirst({
    where: { companyUuid: run.companyUuid, runUuid: run.uuid, workerUuid: worker.uuid, commitSha: { not: null } },
    select: { uuid: true },
  });
  if (delivered) return true;
  const started = await tx.swarmAttempt.findFirst({
    where: { companyUuid: run.companyUuid, workerUuid: worker.uuid, OR: [{ startHead: { not: null } }, { ackAt: { not: null } }] },
    select: { uuid: true },
  });
  return !!started;
}

export async function revokeForExecutor(tx: Tx, scope: ExecutorRevocationScope): Promise<ExecutorRevocationResult> {
  const { companyUuid, source } = scope;
  const projects = projectList(scope.projectUuid);
  if (!scope.agentUuid && !scope.ownerUuid) return NOOP;
  if (projects && (!scope.ownerUuid || projects.length === 0)) return NOOP;

  // The matched agents: the executor itself, or every agent of the owner.
  const agentUuids = new Set<string>(scope.agentUuid ? [scope.agentUuid] : []);
  if (scope.ownerUuid) {
    for (const agent of await tx.agent.findMany({ where: { companyUuid, ownerUuid: scope.ownerUuid }, select: { uuid: true } })) {
      agentUuids.add(agent.uuid);
    }
  }
  if (agentUuids.size === 0) return NOOP;
  const agents = [...agentUuids];

  let lostProjects: string[] | null = null;
  if (projects) {
    lostProjects = [];
    for (const projectUuid of projects) {
      if (await ownerLostAccess(tx, companyUuid, scope.ownerUuid!, projectUuid)) lostProjects.push(projectUuid);
    }
    if (lostProjects.length === 0) return NOOP;
  }

  const runs = await tx.swarmRun.findMany({
    where: {
      companyUuid,
      status: "running",
      ...(lostProjects ? { projectUuid: { in: lostProjects } } : {}),
    },
    select: { uuid: true, mainAgentUuid: true },
  });
  if (runs.length === 0) return NOOP;
  const mainOwned = new Set(runs.filter((run) => agentUuids.has(run.mainAgentUuid)).map((run) => run.uuid));
  const candidates = await tx.swarmWorker.findMany({
    where: {
      companyUuid,
      status: { in: LIVE_WORKER_STATUSES },
      runUuid: { in: runs.map((run) => run.uuid) },
      // Access loss of the main agent's owner ends every worker of its runs; otherwise only
      // the matched executors' workers.
      ...(lostProjects
        ? { OR: [{ executorAgentUuid: { in: agents } }, { runUuid: { in: [...mainOwned] } }] }
        : { executorAgentUuid: { in: agents } }),
    },
    select: { uuid: true, runUuid: true },
    orderBy: [{ runUuid: "asc" }, { index: "asc" }],
  });
  if (candidates.length === 0) return NOOP;

  const swarm = await import("@/services/swarm-run.service");
  const byRun = new Map<string, string[]>();
  for (const worker of candidates) byRun.set(worker.runUuid, [...(byRun.get(worker.runUuid) ?? []), worker.uuid]);

  const workerUuids: string[] = [];
  const pending: Array<{ run: { companyUuid: string; projectUuid: string; uuid: string }; completed: boolean; interrupt: Awaited<ReturnType<typeof swarm.endActiveAttempts>> }> = [];
  for (const [runUuid, uuids] of byRun) {
    const run = await swarm.lockRun(tx, companyUuid, runUuid);
    if (run.status !== "running") continue;
    const interrupt: Awaited<ReturnType<typeof swarm.endActiveAttempts>> = [];
    let changed = false;
    for (const workerUuid of uuids) {
      const worker = await tx.swarmWorker.findFirst({ where: { uuid: workerUuid, companyUuid, runUuid } });
      if (!worker || !LIVE_WORKER_STATUSES.includes(worker.status)) continue;
      const revokedBranch = await startedWritableBranch(tx, run, worker);
      await swarm.transitionWorker(tx, run, worker, "failed", {
        actor: swarm.SYSTEM_ACTOR,
        reason: EXECUTOR_REVOKED_REASON,
        payload: { source, executorAgentUuid: worker.executorAgentUuid },
        data: revokedBranch ? { revokedBranch: true, worktreeState: "retained" } : undefined,
      });
      interrupt.push(...await swarm.endActiveAttempts(tx, run, "failed", worker.uuid, EXECUTOR_REVOKED_REASON));
      await revokeForRun(tx, { companyUuid, runUuid, workerUuid: worker.uuid });
      await swarm.appendEvent(tx, run, {
        type: "executor_revoked",
        dedupeKey: `executor-revoked:${worker.uuid}:${worker.currentAttempt}`,
        actor: swarm.SYSTEM_ACTOR,
        workerUuid: worker.uuid,
        attempt: worker.currentAttempt || null,
        payload: {
          source,
          executorAgentUuid: worker.executorAgentUuid,
          revokedBranch,
          // The final HEAD is still unknown: the executor daemon reports it (revoked_branch_head).
          ...(revokedBranch ? { branch: worker.branch, path: worker.worktreePath, pendingVerification: true } : {}),
        },
      });
      workerUuids.push(worker.uuid);
      changed = true;
    }
    if (changed) pending.push({ run, completed: await swarm.maybeComplete(tx, run), interrupt });
  }
  if (pending.length === 0) return NOOP;

  return {
    workerUuids,
    afterCommit: async () => {
      for (const item of pending) {
        try {
          await swarm.afterCommit(item.run, { completed: item.completed, interrupt: item.interrupt });
        } catch (error) {
          revocationLogger.error({ err: error, runUuid: item.run.uuid, source }, "Swarm executor revocation after-commit failed");
        }
      }
    },
  };
}
