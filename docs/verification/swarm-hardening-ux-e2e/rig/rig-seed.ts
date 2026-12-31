import { prisma } from "@/lib/prisma";
import { createApiKey } from "@/services/agent.service";
async function main() {
  const user = await prisma.user.findFirstOrThrow({ where: { email: "admin@chorus.local" } });
  const companyUuid = user.companyUuid;
  const project = await prisma.project.create({ data: { companyUuid, name: "Swarm live daemon E2E", description: "stub-CLI daemons", createdByUuid: user.uuid } });
  const a = await prisma.agent.create({ data: { companyUuid, name: "LiveA", roles: ["admin_agent"], ownerUuid: user.uuid } });
  const b = await prisma.agent.create({ data: { companyUuid, name: "LiveB", roles: ["developer_agent"], ownerUuid: user.uuid } });
  const ka = await createApiKey({ companyUuid, agentUuid: a.uuid, name: "rig-a" });
  const kb = await createApiKey({ companyUuid, agentUuid: b.uuid, name: "rig-b" });
  const mk = async (title: string) => (await prisma.idea.create({ data: { companyUuid, projectUuid: project.uuid, title, content: "live rig", status: "elaborated", assigneeType: "agent", assigneeUuid: a.uuid, assignedAt: new Date(), createdByUuid: user.uuid } })).uuid;
  const ideas = { retry: await mk("Live: delegated retry"), queued: await mk("Live: queued worker"), cleanup: await mk("Live: swarm_cleanup"), busy: await mk("Live: concurrent attempt") };
  console.log(JSON.stringify({ project: project.uuid, a: a.uuid, b: b.uuid, ka: ka.key, kb: kb.key, ideas }));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
