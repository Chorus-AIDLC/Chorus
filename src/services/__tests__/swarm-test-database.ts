import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import pg from "pg";

export async function openSwarmTestDatabase(migrate = true) {
  const connectionString = process.env.SWARM_TEST_DATABASE_URL;
  let pool: pg.Pool;
  let close: () => Promise<void>;
  let exec: (sql: string) => Promise<unknown>;
  if (connectionString) {
    const admin = new pg.Pool({ connectionString });
    const name = `swarm_test_${randomUUID().replaceAll("-", "")}`;
    const url = new URL(connectionString);
    url.pathname = `/${name}`;
    try { await admin.query(`CREATE DATABASE "${name}"`); }
    catch (error) { await admin.end(); throw error; }
    pool = new pg.Pool({ connectionString: url.toString() });
    exec = sql => pool.query(sql);
    close = async () => {
      try { await pool.end(); await admin.query(`DROP DATABASE "${name}"`); }
      finally { await admin.end(); }
    };
  } else {
    const database = new PGlite();
    const directory = await mkdtemp(join(tmpdir(), "chorus-swarm-test-"));
    const socket = new PGLiteSocketServer({ db: database, path: join(directory, ".s.PGSQL.5432") });
    await socket.start();
    pool = new pg.Pool({ host: directory, port: 5432, database: "postgres", user: "postgres", max: 1 });
    exec = sql => database.exec(sql);
    close = async () => {
      try { await pool.end(); await socket.stop(); await database.close(); }
      finally { await rm(directory, { recursive: true, force: true }); }
    };
  }
  try {
    if (migrate) {
      for (const migration of (await readdir("prisma/migrations")).filter(name => /^\d/.test(name)).sort()) {
        await exec(await readFile(join("prisma/migrations", migration, "migration.sql"), "utf8"));
      }
    }
    return { pool, exec, close };
  } catch (error) { await close(); throw error; }
}
