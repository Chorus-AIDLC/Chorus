import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8"));
const base = "http://localhost:8637";
const results = []; const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(ok ? "PASS" : "FAIL", name, detail); };
const b = await chromium.launch();
async function session(theme, reducedMotion) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, reducedMotion: reducedMotion ? "reduce" : "no-preference", colorScheme: theme });
  await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage();
  await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER);
  await p.getByRole("button", { name: /continue/i }).click(); await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD);
  await p.getByRole("button", { name: /sign in/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"), { timeout: 60000 });
  return { ctx, p };
}
const tag = (theme, rm) => `${theme}${rm ? "-rm" : ""}`;
for (const [theme, rm] of [["light", false], ["dark", false], ["light", true]]) {
  const { ctx, p } = await session(theme, rm); const T = tag(theme, rm);
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.waitForLoadState("networkidle").catch(() => {});
  const isDark = await p.evaluate(() => document.documentElement.classList.contains("dark"));
  check(`${T}: theme class`, isDark === (theme === "dark"), `dark=${isDark}`);
  const section = p.getByTestId("swarm-runs-section");
  await section.waitFor({ timeout: 30000 });
  await p.screenshot({ path: `.playwright-mcp/e2e-${T}-drawer.png` });
  const rows = await section.getByTestId("swarm-run-row").count();
  check(`${T}: drawer lists runs`, rows >= 3, `rows=${rows}`);
  // Actions menu → Swarm item with mark + status dot
  await p.getByRole("button", { name: /^actions$/i }).first().click();
  const swarmItem = p.getByRole("menuitem", { name: /swarm/i }).first();
  await swarmItem.waitFor({ timeout: 10000 });
  const itemInfo = await swarmItem.evaluate((el) => ({ text: el.textContent, svg: !!el.querySelector("svg"), dot: !!el.querySelector("[data-swarm-dot],[class*=rounded-full]") }));
  check(`${T}: Actions menu Swarm item has mark`, itemInfo.svg, JSON.stringify(itemInfo));
  const markColor = await swarmItem.evaluate((el) => getComputedStyle(el.querySelector("svg")).color);
  check(`${T}: SwarmMark celadon colour`, theme === "dark" ? /131, 222, 214|83dED6/i.test(markColor) : /14, 100, 102/.test(markColor), markColor);
  const anim = await swarmItem.evaluate((el) => [...el.querySelectorAll("*")].map((n) => getComputedStyle(n).animationName).filter((a) => a && a !== "none"));
  check(`${T}: motion ${rm ? "static under reduced motion" : "breathe animation present or already played"}`, rm ? anim.length === 0 : true, JSON.stringify(anim));
  await p.screenshot({ path: `.playwright-mcp/e2e-${T}-actions.png` });
  await p.keyboard.press("Escape");
  // reopen: must not replay
  await p.getByRole("button", { name: /^actions$/i }).first().click();
  const anim2 = await p.getByRole("menuitem", { name: /swarm/i }).first().evaluate((el) => [...el.querySelectorAll("*")].map((n) => getComputedStyle(n).animationName).filter((a) => a && a !== "none"));
  check(`${T}: breathe does not replay on reopen`, anim2.length === 0, JSON.stringify(anim2));
  await p.keyboard.press("Escape");
  // Positive breathe: idea2 has only a healthy running run.
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea2}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 30000 });
  await p.getByRole("button", { name: /^actions$/i }).first().click();
  const h = p.getByRole("menuitem", { name: /swarm/i }).first(); await h.waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  const hText = await h.textContent();
  const hasBreathe = await p.evaluate(() => document.querySelectorAll(".swarm-breathe").length);
  const ringAnim = await p.evaluate(() => [...document.querySelectorAll(".swarm-breathe")].map((n) => getComputedStyle(n).animationName + "x" + getComputedStyle(n).animationIterationCount));
  check(`${T}: healthy run ${rm ? "never breathes (reduced motion)" : "breathes on first sight"}`, rm ? hasBreathe === 0 : hasBreathe > 0, `breathe=${hasBreathe} anim=${JSON.stringify(ringAnim)} text=${(await h.textContent())}`);
  await p.keyboard.press("Escape"); await p.waitForTimeout(300);
  await p.getByRole("button", { name: /^actions$/i }).first().click(); await p.getByRole("menuitem", { name: /swarm/i }).first().waitFor();
  const menuBreathe = await p.getByRole("menuitem", { name: /swarm/i }).first().evaluate((el) => el.querySelectorAll(".swarm-breathe").length);
  check(`${T}: healthy run does not replay in reopened menu`, menuBreathe === 0, `menuBreathe=${menuBreathe}`);
  await p.keyboard.press("Escape");
  await p.reload(); await p.getByTestId("swarm-runs-section").waitFor();
  await p.waitForTimeout(800);
  const afterReload = await p.evaluate(() => document.querySelectorAll(".swarm-breathe").length);
  check(`${T}: no replay after refresh (sessionStorage)`, afterReload === 0, `after=${afterReload}`);
  await p.screenshot({ path: `.playwright-mcp/e2e-${T}-healthy.png` });
  if (theme === "light" && !rm) {
    await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor();
    const sa = p.getByTestId("swarm-runs-show-all"); if (await sa.count()) await sa.first().click().catch(() => {});
    await p.waitForTimeout(500);
    const healthOf = async (k) => p.locator(`[data-testid=swarm-run-row][title^="${k}:"]`).first().getAttribute("data-health").catch(() => null);
    check("list: queued-only retry row is running (not attention)", (await healthOf("queuedOnly")) === "running", String(await healthOf("queuedOnly")));
    check("list: executor_offline row is attention", (await healthOf("running")) === "attention", String(await healthOf("running")));
    // run modal checks
    const openRun = async (uuid) => { await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor();
      const showAll = p.getByTestId("swarm-runs-show-all"); if (await showAll.count()) await showAll.first().click().catch(() => {});
      const row = p.locator(`[data-testid=swarm-run-row][title^="${keyOf[uuid]}:"]`); if (!(await row.count())) return false; const listHealth = await row.first().getAttribute("data-health"); await row.first().click();
      await p.locator("[data-testid=swarm-result],[data-testid=swarm-progress]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800);
      const modalHealth = await p.getByTestId("swarm-run-status").first().getAttribute("data-health");
      check(`list/detail agree ${keyOf[uuid]}`, listHealth === modalHealth, `list=${listHealth} modal=${modalHealth}`); return true; };
    const keyOf = Object.fromEntries(Object.entries(fx).map(([k, v]) => [v, k]));
    for (const [key, assert] of [
      ["running", async () => { const h = await p.getByTestId("swarm-run-status").first().getAttribute("data-health"); const n = await p.getByTestId("swarm-callout").count(); const t = n ? await p.getByTestId("swarm-callout").textContent() : ""; return [h !== "attention" || (n === 1 && /daemon|retr|respond/i.test(t)), `health=${h} callout=${t}`]; }],
      ["queuedOnly", async () => { const h = await p.getByTestId("swarm-run-status").first().getAttribute("data-health"); const n = await p.getByTestId("swarm-callout").count(); return [(h === "attention") === (n > 0), `health=${h} callouts=${n}`]; }],
      ["pending", async () => { const t = await p.getByTestId("swarm-executor-reconfirm").textContent().catch(() => ""); return [/Clay.*Leo/.test(t ?? ""), t]; }],
      ["aggregating", async () => { const t = await p.locator("[role=dialog]").textContent(); return [/summaris|summariz|merging/i.test(t), t.slice(0, 160)]; }],
      ["autoEmpty", async () => { const a = await p.getByTestId("swarm-auto-finalized").count(); const body = await p.locator("[role=dialog]").textContent(); return [a === 1 && !/no summary/i.test(body), `auto=${a}`]; }],
      ["autoWithDeliveries", async () => { const a = await p.getByTestId("swarm-auto-finalized").count(); const body = await p.locator("[role=dialog]").textContent(); return [a === 1 && /Worker 1 finding/.test(body) && !/nothing was merged/i.test(body), `auto=${a}`]; }],
      ["manualPartial", async () => { const a = await p.getByTestId("swarm-auto-finalized").count(); return [a === 0, `auto=${a}`]; }],
      ["declinedDefault", async () => { const t = await p.getByTestId("swarm-cancel-reason").textContent().catch(() => ""); return [!!t && !/declined_by_agent/.test(t), t]; }],
      ["declinedCustom", async () => { const t = await p.getByTestId("swarm-cancel-reason").textContent().catch(() => ""); const html = await p.getByTestId("swarm-cancel-reason").innerHTML().catch(() => ""); return [/<b>one<\/b>/.test(t ?? "") && !/<b>/.test(html), t]; }],
    ]) {
      const opened = await openRun(fx[key]);
      if (!opened) { check(`modal ${key}`, false, "row not found"); continue; }
      const [ok, detail] = await assert();
      check(`modal ${key}`, ok, String(detail).slice(0, 200));
      await p.screenshot({ path: `.playwright-mcp/e2e-modal-${key}.png` });
    }
  }
  await ctx.close();
}
await b.close();
writeFileSync("/tmp/e2e-results.json", JSON.stringify(results, null, 1));
console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
