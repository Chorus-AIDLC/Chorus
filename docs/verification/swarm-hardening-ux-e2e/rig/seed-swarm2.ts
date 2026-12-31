import { prisma } from "@/lib/prisma";
async function main() {
  const fx = JSON.parse(process.env.FX!);
  const run0 = await prisma.swarmRun.findFirstOrThrow({ where: { uuid: fx.queuedOnly } });
  const idea0 = await prisma.idea.findFirstOrThrow({ where: { uuid: fx.idea } });
  const idea = await prisma.idea.create({ data: { companyUuid: idea0.companyUuid, projectUuid: idea0.projectUuid, title: "Swarm healthy run idea", content: "fixture", status: "elaborated", assigneeType: "agent", assigneeUuid: idea0.assigneeUuid, assignedAt: new Date(), createdByUuid: idea0.createdByUuid } });
  const r = await prisma.swarmRun.create({ data: { ...Object.fromEntries(Object.entries(run0).filter(([k]) => !["id", "uuid", "createdAt", "updatedAt", "summary"].includes(k))), targetUuid: idea.uuid, rootIdeaUuid: idea.uuid, mainSessionId: idea.uuid, goal: "healthy: running", summary: undefined } as never });
  const w = await prisma.swarmWorker.create({ data: { companyUuid: r.companyUuid, runUuid: r.uuid, index: 1, goal: "Shard", input: {}, expectedOutput: "Report", status: "running", currentAttempt: 1, executorAgentUuid: r.mainAgentUuid, planKey: "pk-h-1" } });
  await prisma.swarmAttempt.create({ data: { companyUuid: r.companyUuid, workerUuid: w.uuid, runUuid: r.uuid, attempt: 1, sessionId: `swarm:${w.uuid}:1`, status: "running", ackAt: new Date(), lastHeartbeatAt: new Date(), executorAgentUuid: r.mainAgentUuid } });
  console.log(JSON.stringify({ ...fx, idea2: idea.uuid, healthy: r.uuid }));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
