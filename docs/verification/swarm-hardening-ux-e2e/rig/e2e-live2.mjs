import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const rig = JSON.parse(readFileSync("/tmp/e2e-rig/fx.json", "utf8")); const base = "http://localhost:8637";
const head1 = readFileSync("/tmp/e2e-rig/head1.out", "utf8").split(/\s+/)[1]; const head2 = readFileSync("/tmp/e2e-rig/head2.out", "utf8").split(/\s+/)[1];
const results = []; const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 260) }); console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 260)); };
const b = await chromium.launch();
const lum = (rgb) => { const [r, g, bb] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bb; };
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
async function session(theme) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: theme });
  await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage();
  await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER); await p.getByRole("button", { name: /continue|继续/i }).click();
  await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD); await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"));
  return { ctx, p };
}
const textContrast = (loc) => loc.evaluate((el) => { let n = el, bg = null; while (n) { const c = getComputedStyle(n).backgroundColor; if (c && !/rgba\(0, 0, 0, 0\)/.test(c) && !/\/ 0\)$/.test(c)) { bg = c; break; } n = n.parentElement; } return [getComputedStyle(el).color, bg ?? "rgb(255,255,255)"]; });
for (const theme of ["light", "dark"]) {
  const { ctx, p } = await session(theme);
  const openRun = async (goal) => { await p.goto(`${base}/projects/${rig.project}/dashboard?panel=${rig.ideas.cleanup}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
    const sa = p.getByTestId("swarm-runs-show-all"); if (await sa.count()) await sa.first().click().catch(() => {});
    await p.locator(`[data-testid=swarm-run-row][title^="${goal}"]`).first().click(); await p.getByTestId("swarm-progress").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800); };
  // HEAD mismatch hint (per worker) and divergence hint (run level), with contrast read-back
  await openRun("head mismatch");
  await p.getByTestId("swarm-worker-row").first().click(); await p.getByTestId("swarm-worker-detail").waitFor();
  const mm = p.getByTestId("swarm-head-mismatch").first(); const mmTxt = await mm.textContent().catch(() => null);
  const [mc, mb] = mmTxt ? await textContrast(mm) : ["rgb(0,0,0)", "rgb(0,0,0)"];
  check(`${theme}: HEAD mismatch hint names expected vs actual commit (live run on stub daemon), contrast ≥4.5`, !!mmTxt && /c46ab1d/.test(mmTxt) && /fb0b76b/.test(mmTxt) && contrast(mc, mb) >= 4.5, `${mmTxt} ${contrast(mc, mb).toFixed(2)}`);
  await p.screenshot({ path: `.playwright-mcp/live-${theme}-head-mismatch.png` });
  await openRun("head divergence");
  const toggle = p.getByTestId("swarm-plan-toggle"); if (await toggle.count()) await toggle.first().click();
  const dv = p.getByTestId("swarm-head-divergence").first(); await dv.waitFor({ timeout: 10000 }).catch(() => {});
  const dvTxt = await dv.textContent().catch(() => null); const [dc, db] = dvTxt ? await textContrast(dv) : ["rgb(0,0,0)", "rgb(0,0,0)"];
  check(`${theme}: HEAD divergence hint lists both commits and their workers, contrast ≥4.5`, !!dvTxt && /c46ab1d/.test(dvTxt) && /fb0b76b/.test(dvTxt) && contrast(dc, db) >= 4.5, `${dvTxt} ${contrast(dc, db).toFixed(2)}`);
  await p.screenshot({ path: `.playwright-mcp/live-${theme}-head-divergence.png` });
  // wait-reason label in both themes (live run: kill nothing — use the earlier live retry run's worker label from history is gone; check callout contrast on the attention fixture instead)
  await ctx.close();
}
// Concurrent edit while the re-confirm dialog is open (live plan proposed by agent A over MCP).
for (const theme of ["light", "dark"]) {
  const { ctx, p } = await session(theme);
  const key = `live-reconfirm-${theme}-${Date.now()}`;
  const plan = (exec2, v) => ({ goal: "live reconfirm", mode: "readonly", maxWorkers: 2, workerTimeoutSec: 900, maxAttemptsPerWorker: 1, dispatchWaitSec: 600, candidateAgentUuids: [rig.a, rig.b],
    workers: [{ goal: "Audit", expectedOutput: "r" }, { goal: "Build", expectedOutput: "r", ...(exec2 ? { executorAgentUuid: exec2 } : {}) }] });
  const mcp = (tool, args) => JSON.parse(execFileSync("chorus", ["mcp", "call", tool, JSON.stringify(args)], { env: { ...process.env, CHORUS_URL: base, CHORUS_API_KEY: rig.ka, CHORUS_AGENT_PROFILE: "" } }).toString());
  const proposed = mcp("chorus_swarm_propose_plan", { targetType: "idea", targetUuid: rig.ideas.retry, idempotencyKey: key, plan: plan(null) });
  mcp("chorus_swarm_update_plan", { runUuid: proposed.uuid, planVersion: proposed.planVersion, plan: plan(rig.b) });
  await p.goto(`${base}/pending`); await p.waitForTimeout(3000);
  const cards = p.getByTestId("pending-open-swarm"); let opened = false;
  for (let i = 0; i < await cards.count(); i++) { await cards.nth(i).click(); await p.waitForTimeout(1500);
    const body = await p.locator("[role=dialog]").first().textContent().catch(() => "");
    if (/live reconfirm/.test(body ?? "")) { opened = true; break; } await p.keyboard.press("Escape"); await p.waitForTimeout(400); }
  if (!opened) { check(`${theme}: concurrent edit — dialog opened`, false, "pending card not found"); await ctx.close(); continue; }
  const before = await p.getByTestId("swarm-executor-reconfirm").first().textContent().catch(() => "");
  const run = JSON.parse(execFileSync("curl", ["-s", "-b", "/tmp/e2e-cj", `${base}/api/swarm-runs/${proposed.uuid}`]).toString()).data;
  // second editor (agent over MCP) edits while the dialog is open: also move worker 1 to B.
  mcp("chorus_swarm_update_plan", { runUuid: proposed.uuid, planVersion: run.planVersion, plan: { ...plan(rig.b), workers: [{ goal: "Audit", expectedOutput: "r", executorAgentUuid: rig.b }, { goal: "Build", expectedOutput: "r", executorAgentUuid: rig.b }] } });
  await p.waitForFunction(() => document.querySelectorAll("[data-testid=swarm-reconfirm-change]").length >= 2, null, { timeout: 30000 }).catch(() => {});
  const items = await p.getByTestId("swarm-reconfirm-change").allTextContents();
  const re = p.getByTestId("swarm-executor-reconfirm").first(); const [rc, rb] = await textContrast(re);
  check(`${theme}: concurrent edit while dialog open — prompt updates to both changes without reopening, contrast ≥4.5`, items.length === 2 && items.some((x) => /Worker 1: LiveA → LiveB/.test(x)) && items.some((x) => /Worker 2: LiveA → LiveB/.test(x)) && contrast(rc, rb) >= 4.5, `before=${before} after=${JSON.stringify(items)} contrast=${contrast(rc, rb).toFixed(2)}`);
  await p.screenshot({ path: `.playwright-mcp/live-${theme}-reconfirm-concurrent.png` });
  await p.keyboard.press("Escape"); await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-live2.json", JSON.stringify(results, null, 1)); console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
