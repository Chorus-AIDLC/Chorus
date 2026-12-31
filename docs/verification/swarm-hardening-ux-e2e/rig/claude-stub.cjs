#!/usr/bin/env node
// Stub Claude Code CLI for the swarm live-daemon E2E: speaks just enough stream-json, and as a
// swarm worker delivers through the real worker REST API with its chw_ token. No model calls.
const fs = require("node:fs"), { execSync } = require("node:child_process");
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("2.1.283 (Claude Code)"); process.exit(0); }
const log = (m) => fs.appendFileSync(process.env.STUB_LOG || "/tmp/e2e-rig/stub.log", `[${new Date().toISOString()} pid=${process.pid} worker=${process.env.CHORUS_SWARM_WORKER_UUID || "-"} att=${process.env.CHORUS_SWARM_ATTEMPT || "-"}] ${m}\n`);
const sid = (() => { const i = argv.indexOf("--session-id"); const j = argv.indexOf("--resume"); return i >= 0 ? argv[i + 1] : j >= 0 ? argv[j + 1] : "stub-session"; })();
const out = (f) => process.stdout.write(JSON.stringify(f) + "\n");
let buf = ""; let started = false;
process.stdin.on("data", (d) => { buf += d; if (!started && buf.includes("\n")) { started = true; run(buf.split("\n")[0]).catch((e) => { log("error " + e); process.exit(1); }); } });
process.stdin.on("end", () => { if (!started) { started = true; run(buf).catch(() => process.exit(1)); } });
async function run(line) {
  let prompt = ""; try { const f = JSON.parse(line); prompt = typeof f.message?.content === "string" ? f.message.content : JSON.stringify(f.message?.content); } catch {}
  out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sid, model: "stub", permissionMode: "default", apiKeySource: "none", claude_code_version: "2.1.283", tools: [], mcp_servers: [{ name: "chorus", status: "connected" }] });
  const isWorker = process.env.CHORUS_SWARM_WORKER === "1";
  log(`start cwd=${process.cwd()} worker=${isWorker} prompt=${prompt.slice(0, 80).replace(/\n/g, " ")}`);
  if (isWorker) {
    const sleepFile = "/tmp/e2e-rig/sleep-" + process.env.CHORUS_SWARM_WORKER_UUID + "-" + process.env.CHORUS_SWARM_ATTEMPT;
    const goalSleep = /SLEEP=(\d+)/.exec(prompt); const secs = fs.existsSync(sleepFile) ? Number(fs.readFileSync(sleepFile, "utf8")) : goalSleep ? Number(goalSleep[1]) : 2;
    // SLEEP only on the FIRST attempt when goal says SLEEP1=…
    const first = /SLEEP1=(\d+)/.exec(prompt); const wait = first ? (process.env.CHORUS_SWARM_ATTEMPT === "1" ? Number(first[1]) : 2) : secs;
    log(`sleeping ${wait}s`); await new Promise((r) => setTimeout(r, wait * 1000));
    let commitSha = null, descends;
    if (process.env.CHORUS_SWARM_START_HEAD) {
      fs.writeFileSync(`stub-${process.env.CHORUS_SWARM_WORKER_UUID}.txt`, "stub work\n");
      execSync(`git add -A && git -c user.email=stub@e2e -c user.name=stub commit -qm "stub worker ${process.env.CHORUS_SWARM_WORKER_UUID}"`, { stdio: "ignore" });
      commitSha = execSync("git rev-parse HEAD").toString().trim(); descends = true;
    }
    const body = { outcome: "succeeded", summary: `stub delivery attempt ${process.env.CHORUS_SWARM_ATTEMPT}`, dedupeKey: `stub-${process.env.CHORUS_SWARM_ATTEMPT_UUID}`, ...(commitSha ? { commitSha, descendsFromStartHead: descends } : {}) };
    const r = await fetch(`${process.env.CHORUS_URL}/api/swarm-worker/deliver`, { method: "POST", headers: { authorization: `Bearer ${process.env.CHORUS_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    log(`deliver ${r.status} ${(await r.text()).slice(0, 160)}`);
  }
  out({ type: "assistant", message: { id: "stub", type: "message", role: "assistant", content: [{ type: "text", text: "stub done" }], model: "stub" }, session_id: sid });
  out({ type: "result", subtype: "success", is_error: false, duration_ms: 1, result: "stub done", session_id: sid, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
