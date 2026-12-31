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
  // 3. keyboard focus with a visible focus ring/background, screenshot
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f4.ideaPending}`); await p.getByTestId("swarm-runs-section").waitFor();
  await p.getByRole("button", { name: /^actions$/i }).first().focus(); await p.keyboard.press("Enter"); await p.getByRole("menuitem").first().waitFor(); await p.waitForTimeout(500);
  let f = null; for (let i = 0; i < 30; i++) { await p.waitForTimeout(350); f = await p.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return { t: el.getAttribute("aria-label") ?? el.textContent, hl: el.hasAttribute("data-highlighted"), bg: s.backgroundColor, fg: s.color }; }); if (/Swarm/.test(f.t ?? "") && !/another/i.test(f.t ?? "")) break; await p.keyboard.press("ArrowDown"); }
  const menuBg = await p.locator("[role=menu]").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const visible = f.hl && f.bg !== "rgba(0, 0, 0, 0)" && f.bg !== menuBg;
  check(`${theme}: keyboard focus on the Swarm item is visibly highlighted (focused bg differs from menu bg)`, /Swarm/.test(f.t ?? "") && visible, JSON.stringify({ ...f, menuBg }));
  await p.locator("[role=menuitem][data-highlighted]").first().screenshot({ path: `.playwright-mcp/final-${theme}-keyboard-focus-item.png` }); await p.screenshot({ path: `.playwright-mcp/final-${theme}-keyboard-focus.png` }); await p.keyboard.press("Escape");
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-final-kb.json", JSON.stringify(results, null, 1)); console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
