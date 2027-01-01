import { prisma } from "@/lib/prisma";
async function main() {
  const fx = JSON.parse(process.env.FX!); const now = new Date();
  const admin = await prisma.user.findFirstOrThrow({ where: { email: "admin@chorus.local" } });
  const clay = await prisma.agent.findFirstOrThrow({ where: { companyUuid: admin.companyUuid, name: "Clay" } });
  const out: Record<string, string> = {};
  for (const [key, status] of [["Pending", "pending_confirmation"], ["Agg", "aggregating"]] as const) {
    const idea = await prisma.idea.create({ data: { companyUuid: admin.companyUuid, projectUuid: fx.project, title: `UI: ${status} only`, content: "fixture", status: "elaborated", assigneeType: "agent", assigneeUuid: clay.uuid, assignedAt: now, createdByUuid: admin.uuid } });
    const r = await prisma.swarmRun.create({ data: { companyUuid: admin.companyUuid, projectUuid: fx.project, targetType: "idea", targetUuid: idea.uuid, rootIdeaUuid: idea.uuid, mainAgentUuid: clay.uuid, mainSessionId: idea.uuid,
      createdByType: "user", createdByUuid: admin.uuid, mode: "readonly", status, goal: `only ${status}`, maxWorkers: 1, workerTimeoutSec: 1800, candidateAgentUuids: [clay.uuid], startedAt: status === "aggregating" ? now : null } });
    await prisma.swarmWorker.create({ data: { companyUuid: admin.companyUuid, runUuid: r.uuid, index: 1, goal: "Shard", input: {}, expectedOutput: "r", status: status === "aggregating" ? "succeeded" : "pending", executorAgentUuid: clay.uuid, planKey: `p-${key}` } });
    out[`idea${key}`] = idea.uuid;
  }
  console.log(JSON.stringify(out)); await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
