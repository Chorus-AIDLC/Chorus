import { prisma } from "@/lib/prisma";
const now = new Date(); const ago = (s: number) => new Date(now.getTime() - s * 1000);
async function main() {
  const fx = JSON.parse(process.env.FX!); const rig = JSON.parse(process.env.RIG!);
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@chorus.local" } });
  const companyUuid = admin.companyUuid; const projectUuid = fx.project;
  const other = await prisma.user.create({ data: { companyUuid, email: `other-${Date.now()}@chorus.local`, name: "Other owner", authType: "oidc", status: "active", oidcSub: `other-${Date.now()}` } as never });
  const clay = await prisma.agent.findFirstOrThrow({ where: { companyUuid, name: "Clay" } });
  const longName = await prisma.agent.create({ data: { companyUuid, name: "Reviewer agent with a really long display name 长名字执行代理", roles: ["developer_agent"], ownerUuid: admin.uuid } });
  const foreign = await prisma.agent.create({ data: { companyUuid, name: "Foreign main", roles: ["admin_agent"], ownerUuid: other.uuid } });
  const nonSwarm = await prisma.agent.create({ data: { companyUuid, name: "NonSwarm", roles: ["developer_agent"], ownerUuid: admin.uuid } });
  await prisma.daemonConnection.create({ data: { companyUuid, agentUuid: nonSwarm.uuid, clientType: "codex", host: "box", cwd: "/ns", capabilities: [], status: "online", lastSeenAt: now } });
  const idea = async (title: string, assignee = clay.uuid) => (await prisma.idea.create({ data: { companyUuid, projectUuid, title, content: "fixture", status: "elaborated", assigneeType: "agent", assigneeUuid: assignee, assignedAt: now, createdByUuid: admin.uuid } })).uuid;
  const out: Record<string, string> = { other: other.uuid, longName: longName.uuid, foreign: foreign.uuid, nonSwarm: nonSwarm.uuid };
  out.ideaNoRun = await idea("UI: no run");
  out.ideaAttention = await idea("UI: attention run");
  out.ideaCompleted = await idea("UI: completed run");
  out.ideaRequestedOwner = await idea("UI: requested (owner, main offline)");
  out.ideaRequestedForeign = await idea("UI: requested (non-owner)", foreign.uuid);
  out.ideaReconfirm = await idea("UI: reconfirm two swaps");
  out.ideaPresence = await idea("UI: presence + long names");
  let n = 0;
  async function run(ideaUuid: string, status: string, main: string, workers: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}, events: Array<{ type: string; payload: unknown }> = []) {
    n++;
    const r = await prisma.swarmRun.create({ data: { companyUuid, projectUuid, targetType: "idea", targetUuid: ideaUuid, rootIdeaUuid: ideaUuid, mainAgentUuid: main, mainSessionId: ideaUuid,
      createdByType: "user", createdByUuid: admin.uuid, mode: "readonly", status, goal: `ui${n}: ${status}`, maxWorkers: Math.max(1, workers.length), workerTimeoutSec: 1800,
      candidateAgentUuids: [main], startedAt: status === "requested" || status === "pending_confirmation" ? null : ago(300), endedAt: status === "completed" ? ago(30) : null, requestGoal: status === "requested" ? "Please plan this" : null, ...extra } as never });
    const ws = [];
    for (const [i, w] of workers.entries()) {
      const worker = await prisma.swarmWorker.create({ data: { companyUuid, runUuid: r.uuid, index: i + 1, goal: (w.goal as string) ?? `Shard ${i + 1}`, input: {}, expectedOutput: "Report", status: w.status as string,
        currentAttempt: (w.attempt as number) ?? 0, executorAgentUuid: (w.exec as string) ?? main, executorSource: w.exec ? "plan" : "default", waitReason: (w.waitReason as string) ?? null,
        offlineSince: (w.offlineSince as Date) ?? null, dispatchWaitStartedAt: (w.dws as Date) ?? null, planKey: `k${n}-${i + 1}` } });
      if ((w.attempt as number) > 0) await prisma.swarmAttempt.create({ data: { companyUuid, workerUuid: worker.uuid, runUuid: r.uuid, attempt: w.attempt as number, sessionId: `swarm:${worker.uuid}:${w.attempt}`,
        status: (w.attemptStatus as string) ?? "running", ackAt: ago(200), lastHeartbeatAt: now, deadlineAt: new Date(now.getTime() + 3600_000), executorAgentUuid: worker.executorAgentUuid, executionCapability: (w.capability as string) ?? null, readonlyEnforcement: "tool_denylist", endedAt: w.attemptStatus && w.attemptStatus !== "running" ? ago(40) : null } });
      ws.push(worker);
    }
    let seq = 1;
    for (const e of events) await prisma.swarmRunEvent.create({ data: { companyUuid, runUuid: r.uuid, seq: seq++, dedupeKey: `${r.uuid}:${seq}`, type: e.type, actorType: "system", actorUuid: "system", actorLabel: "Chorus",
      payload: JSON.parse(JSON.stringify(e.payload).replaceAll("$K1", ws[0]?.planKey ?? "").replaceAll("$K2", ws[1]?.planKey ?? "")) } });
    if (status === "completed") for (const w of ws) { const d = await prisma.swarmDelivery.create({ data: { companyUuid, runUuid: r.uuid, workerUuid: w.uuid, attempt: 1, dedupeKey: `${w.uuid}:d`, accepted: true, outcome: "succeeded", summary: "fine" } }); await prisma.swarmWorker.update({ where: { uuid: w.uuid }, data: { acceptedDeliveryUuid: d.uuid } }); }
    await prisma.swarmRun.update({ where: { uuid: r.uuid }, data: { nextEventSeq: seq, ...(status === "completed" ? { summary: [{ text: "All good", deliveryUuid: "x", attempt: 1 }] } : {}) } });
    return r.uuid;
  }
  // attention: delegated retry waiting executor_offline for longer than the UI threshold (fresh heartbeat on worker 1)
  out.runAttention = await run(out.ideaAttention, "running", clay.uuid, [{ status: "running", attempt: 1 }, { status: "retrying", attempt: 1, attemptStatus: "lost", waitReason: "executor_offline", offlineSince: ago(100), dws: ago(100), exec: longName.uuid }]);
  out.runCompleted = await run(out.ideaCompleted, "completed", clay.uuid, [{ status: "succeeded", attempt: 1, attemptStatus: "succeeded", capability: "restricted" }]);
  out.runRequestedOwner = await run(out.ideaRequestedOwner, "requested", clay.uuid, []);
  out.runRequestedForeign = await run(out.ideaRequestedForeign, "requested", foreign.uuid, []);
  const created = { type: "plan_created", payload: { planVersion: 1, workers: [{ index: 1, executorAgentUuid: clay.uuid, executorName: "Clay" }, { index: 2, executorAgentUuid: longName.uuid, executorName: longName.name }] } };
  out.runReconfirm = await run(out.ideaReconfirm, "pending_confirmation", clay.uuid, [{ status: "pending", goal: "Audit", exec: longName.uuid }, { status: "pending", goal: "Build" }], { planVersion: 3, candidateAgentUuids: [clay.uuid, longName.uuid] }, [created,
    { type: "plan_updated", payload: { planVersion: 2, escalated: true, executorChanges: [{ workerKey: "$K1", workerIndex: 1, goal: "Audit", from: clay.uuid, to: longName.uuid }, { workerKey: "$K2", workerIndex: 2, goal: "Build", from: longName.uuid, to: clay.uuid }], poolAdded: [], escalationKeys: ["executor_changed"], agentNames: { [clay.uuid]: "Clay", [longName.uuid]: longName.name } } },
    { type: "plan_updated", payload: { planVersion: 3, escalated: false, executorChanges: [], poolAdded: [], escalationKeys: [] } }]);
  // presence: executors LiveB (online, swarm-capable live daemon) and NonSwarm (online, not swarm-capable)
  out.runPresence = await run(out.ideaPresence, "running", clay.uuid, [{ status: "running", attempt: 1, exec: rig.b, capability: "none" }, { status: "running", attempt: 1, exec: nonSwarm.uuid }, { status: "running", attempt: 1, exec: longName.uuid }], { candidateAgentUuids: [clay.uuid, rig.b, nonSwarm.uuid, longName.uuid] });
  console.log(JSON.stringify(out));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
