// add-swarm-cross-agent-delegation §2 — the delegation migration backfills phase-1 rows:
// every worker / attempt runs on the run's main agent, the worker inherits the run's place,
// and the run's pool is [main agent].
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { openSwarmTestDatabase } from "./swarm-test-database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = "20261227120000_swarm_delegation";

describe("swarm delegation migration backfill", () => {
  let database: Awaited<ReturnType<typeof openSwarmTestDatabase>>;
  beforeAll(async () => { database = await openSwarmTestDatabase(false); });
  afterAll(async () => { await database?.close(); });

  it("backfills executorAgentUuid, the worker place and the run pool, drops orphan rows, then enforces NOT NULL", async () => {
    const migrations = (await readdir("prisma/migrations")).filter((name) => /^\d/.test(name)).sort();
    expect(migrations).toContain(MIGRATION);
    const sql = (name: string) => readFile(join("prisma/migrations", name, "migration.sql"), "utf8");
    for (const name of migrations.filter((m) => m < MIGRATION)) await database.exec(await sql(name));

    await database.exec(`
      INSERT INTO "SwarmRun" ("uuid","companyUuid","projectUuid","targetType","targetUuid","rootIdeaUuid","mainAgentUuid","mainSessionId",
        "createdByType","createdByUuid","mode","status","goal","maxWorkers","workerTimeoutSec","executionHost","executionCwd","updatedAt")
      VALUES ('run-1','co','proj','task','t','i','agent-a','task:t','user','u','readonly','running','g',2,600,'box','/repo',now()),
             ('run-2','co','proj','idea','i','i','agent-b','i','user','u','readonly','pending_confirmation','g',1,600,NULL,NULL,now());
      INSERT INTO "SwarmWorker" ("uuid","companyUuid","runUuid","index","goal","input","expectedOutput","status","updatedAt")
      VALUES ('w-1','co','run-1',1,'g','{}','o','running',now()),
             ('w-2','co','run-1',2,'g','{}','o','pending',now()),
             ('w-3','co','run-2',1,'g','{}','o','pending',now());
      -- Orphans (their run is gone): removed so the NOT NULL constraint holds.
      INSERT INTO "SwarmWorker" ("uuid","companyUuid","runUuid","index","goal","input","expectedOutput","status","updatedAt")
      VALUES ('w-orphan','co','run-gone',1,'g','{}','o','pending',now());
      INSERT INTO "SwarmAttempt" ("uuid","companyUuid","workerUuid","runUuid","attempt","sessionId","status","updatedAt")
      VALUES ('a-1','co','w-1','run-1',1,'swarm:w-1:1','running',now()),
             ('a-orphan','co','w-orphan','run-gone',1,'swarm:w-orphan:1','running',now());
    `);
    await database.exec(await sql(MIGRATION));

    const runs = await database.pool.query<{ uuid: string; candidateAgentUuids: string[] }>(`SELECT "uuid","candidateAgentUuids" FROM "SwarmRun" ORDER BY "uuid"`);
    expect(runs.rows).toEqual([{ uuid: "run-1", candidateAgentUuids: ["agent-a"] }, { uuid: "run-2", candidateAgentUuids: ["agent-b"] }]);
    const workers = await database.pool.query(`SELECT "uuid","executorAgentUuid","executorSource","kind","executionHost","executionCwd","revokedBranch" FROM "SwarmWorker" ORDER BY "uuid"`);
    expect(workers.rows).toEqual([
      { uuid: "w-1", executorAgentUuid: "agent-a", executorSource: "default", kind: null, executionHost: "box", executionCwd: "/repo", revokedBranch: false },
      { uuid: "w-2", executorAgentUuid: "agent-a", executorSource: "default", kind: null, executionHost: "box", executionCwd: "/repo", revokedBranch: false },
      { uuid: "w-3", executorAgentUuid: "agent-b", executorSource: "default", kind: null, executionHost: null, executionCwd: null, revokedBranch: false },
    ]);
    const attempts = await database.pool.query(`SELECT "uuid","executorAgentUuid" FROM "SwarmAttempt"`);
    expect(attempts.rows).toEqual([{ uuid: "a-1", executorAgentUuid: "agent-a" }]);

    const orphans = await database.pool.query(`SELECT "uuid" FROM "SwarmWorker" WHERE "uuid" = 'w-orphan' UNION ALL SELECT "uuid" FROM "SwarmAttempt" WHERE "uuid" = 'a-orphan'`);
    expect(orphans.rows).toEqual([]);

    const indexes = await database.pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname LIKE '%executorAgentUuid%' ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "SwarmAttempt_executorAgentUuid_status_idx",
      "SwarmWorker_executorAgentUuid_status_idx",
      "SwarmWorker_runUuid_executorAgentUuid_idx",
    ]);
    await expect(database.exec(
      `INSERT INTO "SwarmWorker" ("uuid","companyUuid","runUuid","index","goal","input","expectedOutput","status","updatedAt")
       VALUES ('w-4','co','run-2',2,'g','{}','o','pending',now())`,
    )).rejects.toThrow(/executorAgentUuid/);
  }, 60_000);
});
