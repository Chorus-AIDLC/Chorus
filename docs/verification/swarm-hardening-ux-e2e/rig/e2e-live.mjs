import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const rig = JSON.parse(readFileSync("/tmp/e2e-rig/fx.json", "utf8")); const base = "http://localhost:8637";
const mode = process.argv[2] ?? "queued";
const results = []; const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 240) }); console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 240)); };
const b = await chromium.launch();
async function session(opts, locale = "en", theme = "light") {
  const ctx = await b.newContext({ colorScheme: theme, ...opts });
  await ctx.addInitScript((t) => localStorage.setItem("chorus-theme", t), theme);
  await ctx.addCookies([{ name: "chorus-locale", value: locale, url: base }]);
  const p = await ctx.newPage();
  await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER);
  await p.getByRole("button", { name: /continue|继续/i }).click(); await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD);
  await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"), { timeout: 60000 });
  return { ctx, p };
}
async function tri(p, idea, goalPrefix, T) {
  await p.goto(`${base}/projects/${rig.project}/dashboard?panel=${idea}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  const row = p.locator(`[data-testid=swarm-run-row][title^="${goalPrefix}"]`).first();
  const list = await row.getAttribute("data-health");
  await p.getByRole("button", { name: /^(actions|操作)$/i }).first().click();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  const item = p.getByRole("menuitem", { name: /swarm/i }).first();
  const menu = await item.locator("[data-testid=swarm-health-dot]").first().getAttribute("data-health").catch(() => null);
  const menuText = await item.textContent();
  await p.screenshot({ path: `.playwright-mcp/live-${mode}-${T}-menu.png` });
  await p.keyboard.press("Escape");
  await row.click(); await p.locator("[data-testid=swarm-progress],[data-testid=swarm-result]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800);
  const modal = await p.getByTestId("swarm-run-status").first().getAttribute("data-health");
  const callouts = await p.getByTestId("swarm-callout").count();
  await p.screenshot({ path: `.playwright-mcp/live-${mode}-${T}-modal.png` });
  return { list, menu, menuText, modal, callouts };
}
if (mode === "queued") {
  for (const theme of ["light", "dark"]) {
    const { ctx, p } = await session({ viewport: { width: 1400, height: 900 } }, "en", theme);
    const r = await tri(p, rig.ideas.queued, "live queued cap v3", theme);
    check(`live ${theme}: queued worker past dispatchWaitSec — drawer, menu dot and modal header all 'running', no callout`, r.list === "running" && r.menu === "running" && r.modal === "running" && r.callouts === 0, JSON.stringify(r));
    const lbl = await p.locator("[role=dialog]").textContent();
    check(`live ${theme}: modal labels the waiting worker as queued`, /Queued/i.test(lbl ?? ""), (lbl?.match(/.{0,30}Queued.{0,30}/i) ?? [""])[0]);
    await ctx.close();
  }
}
await b.close();
writeFileSync(`/tmp/e2e-live-${mode}.json`, JSON.stringify(results, null, 1));
console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
