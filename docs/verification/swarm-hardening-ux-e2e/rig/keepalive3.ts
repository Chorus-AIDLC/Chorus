import { prisma } from "@/lib/prisma";
const f3 = JSON.parse(process.env.F3!);
async function tick() {
  const now = new Date(); const ago = (s: number) => new Date(now.getTime() - s * 1000);
  for (const run of [f3.runPresence, f3.runAttention]) {
    await prisma.swarmRun.updateMany({ where: { uuid: run }, data: { status: "running", endedAt: null } });
    const ws = await prisma.swarmWorker.findMany({ where: { runUuid: run }, orderBy: { index: "asc" } });
    for (const w of ws) {
      const waiting = run === f3.runAttention && w.index === 2;
      await prisma.swarmWorker.update({ where: { uuid: w.uuid }, data: waiting
        ? { status: "retrying", currentAttempt: 1, waitReason: "executor_offline", offlineSince: ago(100), dispatchWaitStartedAt: ago(100), failureReason: null }
        : { status: "running", currentAttempt: 1, waitReason: null, offlineSince: null, dispatchWaitStartedAt: null, failureReason: null, acceptedDeliveryUuid: null } });
      await prisma.swarmAttempt.deleteMany({ where: { workerUuid: w.uuid, attempt: { gt: 1 } } });
      await prisma.swarmAttempt.updateMany({ where: { workerUuid: w.uuid, attempt: 1 }, data: waiting ? { status: "lost", endedAt: ago(100) } : { status: "running", lastHeartbeatAt: now, ackAt: ago(200), endedAt: null, failureReason: null, deadlineAt: new Date(now.getTime() + 3600_000) } });
    }
  }
}
const end = Date.now() + Number(process.env.SECS ?? 600) * 1000;
(async () => { do { try { await tick(); } catch (e) { console.error(e); } if (process.env.ONCE === "1") break; await new Promise((r) => setTimeout(r, 4000)); } while (Date.now() < end); await prisma.$disconnect(); })();
