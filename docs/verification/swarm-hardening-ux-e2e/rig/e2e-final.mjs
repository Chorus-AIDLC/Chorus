import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8")); const f4 = JSON.parse(readFileSync("/tmp/e2e-fx4.json", "utf8")); const rig = JSON.parse(readFileSync("/tmp/e2e-rig/fx.json", "utf8"));
const base = "http://localhost:8637"; const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) }); console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 300)); };
const lum = (rgb) => { const [r, g, bb] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bb; };
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const b = await chromium.launch();
async function session(theme) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: theme });
  await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage(); await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER); await p.getByRole("button", { name: /continue|继续/i }).click();
  await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD); await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login")); return { ctx, p };
}
async function tri(p, project, idea, rowSel, T, tag) {
  await p.goto(`${base}/projects/${project}/dashboard?panel=${idea}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  const row = p.locator(rowSel).first(); const list = await row.getAttribute("data-health");
  await p.getByRole("button", { name: /^actions$/i }).first().click();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  const item = p.getByRole("menuitem", { name: /swarm/i }).first();
  const menu = await item.locator("[data-testid=swarm-health-dot]").first().getAttribute("data-health").catch(() => null); const menuText = await item.textContent();
  await p.screenshot({ path: `.playwright-mcp/final-${T}-${tag}-menu.png` }); await p.keyboard.press("Escape");
  await row.click(); await p.locator("[data-testid=swarm-progress],[data-testid=swarm-result]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(900);
  const modal = await p.getByTestId("swarm-run-status").first().getAttribute("data-health"); const callouts = await p.getByTestId("swarm-callout").count();
  const body = await p.locator("[role=dialog]").first().textContent();
  await p.screenshot({ path: `.playwright-mcp/final-${T}-${tag}-modal.png` }); await p.keyboard.press("Escape");
  return { list, menu, menuText, modal, callouts, body };
}
for (const theme of ["light", "dark"]) {
  const { ctx, p } = await session(theme);
  // 1. live retrying + queued run (worker 2 crashed on attempt 1, retry held behind the cap; B's daemon online)
  const api = JSON.parse(execFileSync("curl", ["-s", "-b", "/tmp/e2e-cj", `${base}/api/swarm-runs/${readFileSync("/tmp/e2e-rig/run5.uuid", "utf8").trim()}`]).toString()).data;
  const w2 = api.workers.find((w) => w.index === 2);
  const r = await tri(p, rig.project, rig.ideas.retry, '[data-testid=swarm-run-row][title^="live retrying queued"]', theme, "retrying-queued");
  check(`${theme}: LIVE retrying + queued run (w2 ${w2.status}/${w2.waitReason}, attempt1 ${w2.attempts[0]?.status}) — drawer == menu dot == modal header == running, no callout`,
    w2.status === "retrying" && w2.waitReason === "queued" && r.list === "running" && r.menu === "running" && r.modal === "running" && r.callouts === 0, JSON.stringify({ list: r.list, menu: r.menu, menuText: r.menuText, modal: r.modal, callouts: r.callouts }));
  // 2. menu dot for needs-confirmation and finishing
  for (const [tag, idea, expect] of [["pending", f4.ideaPending, "needs_confirmation"], ["finishing", f4.ideaAgg, "finishing"]]) {
    const t = await tri(p, fx.project, idea, "[data-testid=swarm-run-row]", theme, tag);
    check(`${theme}: ${tag} run — drawer == menu dot == modal header == ${expect}`, t.list === expect && t.menu === expect && t.modal === expect, JSON.stringify({ list: t.list, menu: t.menu, menuText: t.menuText, modal: t.modal }));
  }
  // 3. keyboard focus with a visible focus ring/background, screenshot
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f4.ideaPending}`); await p.getByTestId("swarm-runs-section").waitFor();
  await p.getByRole("button", { name: /^actions$/i }).first().focus(); await p.keyboard.press("Enter"); await p.getByRole("menuitem").first().waitFor(); await p.waitForTimeout(500);
  let f = null; for (let i = 0; i < 30; i++) { await p.waitForTimeout(350); f = await p.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return { t: el.getAttribute("aria-label") ?? el.textContent, hl: el.hasAttribute("data-highlighted"), bg: s.backgroundColor, fg: s.color }; }); if (/Swarm/.test(f.t ?? "") && !/another/i.test(f.t ?? "")) break; await p.keyboard.press("ArrowDown"); }
  const menuBg = await p.locator("[role=menu]").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const visible = f.hl && f.bg !== "rgba(0, 0, 0, 0)" && f.bg !== menuBg;
  check(`${theme}: keyboard focus on the Swarm item is visibly highlighted (focused bg differs from menu bg)`, /Swarm/.test(f.t ?? "") && visible, JSON.stringify({ ...f, menuBg }));
  await p.locator("[role=menuitem][data-highlighted]").first().screenshot({ path: `.playwright-mcp/final-${theme}-keyboard-focus-item.png` }); await p.screenshot({ path: `.playwright-mcp/final-${theme}-keyboard-focus.png` }); await p.keyboard.press("Escape");
  // 4. concurrent edit while the re-confirm dialog is open — unique goal per theme, dialog located by that goal
  const goal = `live reconfirm ${theme} ${Date.now()}`;
  const plan = (e1, e2) => ({ goal, mode: "readonly", maxWorkers: 2, workerTimeoutSec: 900, maxAttemptsPerWorker: 1, dispatchWaitSec: 600, candidateAgentUuids: [rig.a, rig.b],
    workers: [{ goal: "Audit", expectedOutput: "r", ...(e1 ? { executorAgentUuid: e1 } : {}) }, { goal: "Build", expectedOutput: "r", ...(e2 ? { executorAgentUuid: e2 } : {}) }] });
  const mcp = (tool, args) => JSON.parse(execFileSync("chorus", ["mcp", "call", tool, JSON.stringify(args)], { env: { ...process.env, CHORUS_URL: base, CHORUS_API_KEY: rig.ka, CHORUS_AGENT_PROFILE: "" } }).toString());
  const proposed = mcp("chorus_swarm_propose_plan", { targetType: "idea", targetUuid: rig.ideas.busy, idempotencyKey: `rc-${theme}-${Date.now()}`, plan: plan(null, null) });
  const v2 = mcp("chorus_swarm_update_plan", { runUuid: proposed.uuid, planVersion: proposed.planVersion, plan: plan(null, rig.b) });
  await p.goto(`${base}/projects/${rig.project}/dashboard?panel=${rig.ideas.busy}`); await p.getByTestId("swarm-runs-section").waitFor();
  const sa = p.getByTestId("swarm-runs-show-all"); if (await sa.count()) await sa.first().click().catch(() => {});
  await p.locator(`[data-testid=swarm-run-row][title="${goal}"]`).first().click();
  const review = p.getByTestId("swarm-review-plan"); await review.waitFor({ timeout: 60000 }); await review.click();
  const top = () => p.locator("[role=dialog]").last();
  await top().getByTestId("swarm-executor-reconfirm").first().waitFor({ timeout: 30000 }); await p.waitForTimeout(800);
  const dialogGoal = await top().getByTestId("swarm-plan-summary-goal").first().textContent().catch(() => null);
  const before = await top().getByTestId("swarm-reconfirm-change").allTextContents();
  await p.screenshot({ path: `.playwright-mcp/final-${theme}-reconfirm-before.png` });
  mcp("chorus_swarm_update_plan", { runUuid: proposed.uuid, planVersion: v2.planVersion, plan: plan(rig.b, rig.b) });
  await p.waitForFunction(() => { const ds = document.querySelectorAll("[role=dialog]"); const d = ds[ds.length - 1]; return [...d.querySelectorAll("[data-testid=swarm-reconfirm-change]")].some((e) => /Worker 1/.test(e.textContent ?? "")); }, null, { timeout: 30000 }).catch(() => {});
  const after = await top().getByTestId("swarm-reconfirm-change").allTextContents();
  const re = top().getByTestId("swarm-executor-reconfirm").first(); const [rc, rb] = await re.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
  await p.screenshot({ path: `.playwright-mcp/final-${theme}-reconfirm-after.png` });
  check(`${theme}: concurrent edit while THIS run's dialog is open (goal "${goal}") — 1 change before, both after, without reopening; contrast ≥4.5`,
    dialogGoal?.trim() === goal && before.length === 1 && /Worker 2: LiveA → LiveB/.test(before[0]) && after.length === 2 && after.some((x) => /Worker 1: LiveA → LiveB/.test(x)) && contrast(rc, rb) >= 4.5,
    JSON.stringify({ dialogGoal, before, after, contrast: contrast(rc, rb).toFixed(2) }));
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-final.json", JSON.stringify(results, null, 1)); console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
