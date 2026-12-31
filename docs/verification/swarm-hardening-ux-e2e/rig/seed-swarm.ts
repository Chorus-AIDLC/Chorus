import { prisma } from "@/lib/prisma";
const now = new Date();
const ago = (s: number) => new Date(now.getTime() - s * 1000);
async function main() {
  const user = await prisma.user.findFirstOrThrow({ where: { email: "admin@chorus.local" } });
  const companyUuid = user.companyUuid;
  const project = await prisma.project.create({ data: { companyUuid, name: "Swarm UX E2E", description: "Fixture for unify-swarm-ux E2E", createdByUuid: user.uuid } });
  const clay = await prisma.agent.create({ data: { companyUuid, name: "Clay", roles: ["admin_agent"], ownerUuid: user.uuid } });
  const leo = await prisma.agent.create({ data: { companyUuid, name: "Leo", roles: ["developer_agent"], ownerUuid: user.uuid } });
  // Clay online + swarm-capable; Leo online but NOT swarm-capable (presence must not say online).
  await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: clay.uuid, clientType: "claude_code", host: "box", cwd: "/repo", capabilities: ["swarmWorker"], status: "online", lastSeenAt: now } });
  await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: leo.uuid, clientType: "codex", host: "box", cwd: "/repo2", capabilities: [], status: "online", lastSeenAt: now } });
  const idea = await prisma.idea.create({ data: { companyUuid, projectUuid: project.uuid, title: "Swarm E2E idea", content: "fixture", status: "elaborated", assigneeType: "agent", assigneeUuid: clay.uuid, assignedAt: now, createdByUuid: user.uuid } });
  const out: Record<string, string> = { project: project.uuid, idea: idea.uuid };
  let n = 0;
  async function run(key: string, status: string, opts: { mode?: string; cancelReason?: string; summary?: unknown; workers: Array<Record<string, unknown>>; events?: Array<{ type: string; payload: Record<string, unknown> }>; deliveries?: Array<{ w: number; capability?: string | null; summary: string; outcome?: string }>; createdAgo?: number }) {
    n++;
    const r = await prisma.swarmRun.create({ data: {
      companyUuid, projectUuid: project.uuid, targetType: "idea", targetUuid: idea.uuid, rootIdeaUuid: idea.uuid, mainAgentUuid: clay.uuid, mainSessionId: idea.uuid,
      createdByType: "user", createdByUuid: user.uuid, mode: opts.mode ?? "readonly", status, goal: `${key}: fixture run goal`, maxWorkers: 2, workerTimeoutSec: 1800,
      candidateAgentUuids: [clay.uuid, leo.uuid], cancelReason: opts.cancelReason ?? null, summary: (opts.summary ?? null) as never,
      startedAt: status === "requested" || status === "pending_confirmation" ? null : ago(600), endedAt: ["completed", "partially_failed", "failed", "cancelled"].includes(status) ? ago(60) : null,
      createdAt: ago((opts.createdAgo ?? 3000) - n * 10), executionHost: "box", executionCwd: "/repo",
    } });
    const workers = [];
    for (const [i, w] of opts.workers.entries()) {
      const worker = await prisma.swarmWorker.create({ data: { companyUuid, runUuid: r.uuid, index: i + 1, goal: (w.goal as string) ?? `Shard ${i + 1}`, input: {}, expectedOutput: "Report",
        status: w.status as string, currentAttempt: (w.attempt as number) ?? 0, executorAgentUuid: (w.exec as string) ?? clay.uuid, executorSource: (w.exec as string) === leo.uuid ? "plan" : "default",
        waitReason: (w.waitReason as string) ?? null, offlineSince: (w.offlineSince as Date) ?? null, dispatchWaitStartedAt: (w.waitReason ? ago(120) : null), planKey: `pk-${key}-${i + 1}`,
        failureReason: (w.failureReason as string) ?? null } });
      if ((w.attempt as number) > 0) {
        await prisma.swarmAttempt.create({ data: { companyUuid, workerUuid: worker.uuid, runUuid: r.uuid, attempt: w.attempt as number, sessionId: `swarm:${worker.uuid}:${w.attempt}`,
          status: (w.attemptStatus as string) ?? "running", ackAt: ago(500), lastHeartbeatAt: (w.hb as Date) ?? now, executorAgentUuid: worker.executorAgentUuid,
          readonlyEnforcement: "harness_sandbox", executionCapability: (w.capability as string | null) ?? null, endedAt: w.attemptStatus && w.attemptStatus !== "running" ? ago(70) : null } });
      }
      workers.push(worker);
    }
    let seq = 1;
    for (const e of opts.events ?? []) {
      await prisma.swarmRunEvent.create({ data: { companyUuid, runUuid: r.uuid, seq: seq++, dedupeKey: `${r.uuid}:${seq}`, type: e.type, actorType: "system", actorUuid: "system", actorLabel: "Chorus",
        payload: JSON.parse(JSON.stringify(e.payload).replaceAll("$W1", workers[0]?.planKey ?? "").replaceAll("$W2", workers[1]?.planKey ?? "").replaceAll("$CLAY", clay.uuid).replaceAll("$LEO", leo.uuid)) } });
    }
    for (const d of opts.deliveries ?? []) {
      const w = workers[d.w - 1];
      const del = await prisma.swarmDelivery.create({ data: { companyUuid, runUuid: r.uuid, workerUuid: w.uuid, attempt: 1, dedupeKey: `${w.uuid}:1:${n}`, accepted: true, outcome: d.outcome ?? "succeeded", summary: d.summary } });
      await prisma.swarmWorker.update({ where: { uuid: w.uuid }, data: { acceptedDeliveryUuid: del.uuid } });
    }
    await prisma.swarmRun.update({ where: { uuid: r.uuid }, data: { nextEventSeq: seq } });
    out[key] = r.uuid;
  }
  const created = { type: "plan_created", payload: { planVersion: 1, workers: [{ index: 1, executorAgentUuid: "$CLAY", executorName: "Clay" }, { index: 2, executorAgentUuid: "$CLAY", executorName: "Clay" }] } };
  await run("running", "running", { workers: [
    { status: "running", attempt: 1 },
    { status: "retrying", attempt: 1, attemptStatus: "lost", waitReason: "queued" },
    { status: "retrying", attempt: 1, attemptStatus: "lost", waitReason: "executor_offline", offlineSince: ago(30), exec: leo.uuid },
  ], events: [created, { type: "confirmed", payload: { planVersion: 1 } }], createdAgo: 900 });
  await run("queuedOnly", "running", { workers: [{ status: "running", attempt: 1 }, { status: "retrying", attempt: 1, attemptStatus: "lost", waitReason: "queued" }], events: [created], createdAgo: 1000 });
  await run("pending", "pending_confirmation", { workers: [{ status: "pending", goal: "Audit" }, { status: "pending", goal: "Build", exec: leo.uuid }], events: [created,
    { type: "plan_updated", payload: { planVersion: 2, escalated: true, executorChanges: [{ workerKey: "$W2", workerIndex: 2, goal: "Build", from: "$CLAY", to: "$LEO" }], poolAdded: ["$LEO"], escalationKeys: ["executor_changed", "pool_added"], agentNames: { "$CLAY": "Clay", "$LEO": "Leo" } } }], createdAgo: 1100 });
  await run("aggregating", "aggregating", { workers: [{ status: "succeeded", attempt: 1, attemptStatus: "succeeded", capability: "none" }], deliveries: [{ w: 1, capability: "none", summary: "Done. All tests passed." }], createdAgo: 1200 });
  await run("autoEmpty", "failed", { workers: [{ status: "failed", attempt: 1, attemptStatus: "failed", failureReason: "timed_out" }], events: [{ type: "finalized", payload: { auto: true, reason: "aggregation_timeout", status: "failed", conclusions: 0, mergedWorkerUuids: [] } }], createdAgo: 1300 });
  await run("autoWithDeliveries", "partially_failed", { workers: [{ status: "succeeded", attempt: 1, attemptStatus: "succeeded", capability: "restricted", exec: leo.uuid }, { status: "failed", attempt: 1, attemptStatus: "failed", failureReason: "timed_out" }],
    deliveries: [{ w: 1, summary: "Reviewed. All tests passed." }], summary: [{ text: "Worker 1 finding", deliveryUuid: "x", attempt: 1 }], events: [{ type: "finalized", payload: { auto: true, reason: "aggregation_timeout", status: "partially_failed", conclusions: 1, mergedWorkerUuids: [] } }], createdAgo: 1400 });
  await run("manualPartial", "partially_failed", { workers: [{ status: "succeeded", attempt: 1, attemptStatus: "succeeded" }, { status: "failed", attempt: 1, attemptStatus: "failed", failureReason: "worker_failed" }], deliveries: [{ w: 1, summary: "ok" }], summary: [{ text: "Manual summary", deliveryUuid: "y", attempt: 1 }], events: [{ type: "finalized", payload: { auto: false, status: "partially_failed" } }], createdAgo: 1500 });
  await run("declinedDefault", "cancelled", { cancelReason: "declined_by_agent", workers: [], createdAgo: 1600 });
  await run("declinedCustom", "cancelled", { cancelReason: "Not parallelisable: <b>one</b> sequential change", workers: [], createdAgo: 1700 });
  console.log(JSON.stringify(out));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
