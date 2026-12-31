import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8")); const f3 = JSON.parse(readFileSync("/tmp/e2e-fx3.json", "utf8")); const base = "http://localhost:8637";
const lum = (rgb) => { const [r, g, bb] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bb; };
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const results = []; const b = await chromium.launch();
for (const theme of ["light", "dark"]) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: theme }); await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage(); await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER); await p.getByRole("button", { name: /continue|继续/i }).click();
  await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD); await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"));
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaAttention}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  await p.locator("[data-testid=swarm-run-row]").first().click(); await p.getByTestId("swarm-progress").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800);
  const c = p.getByTestId("swarm-callout").first(); const t = await c.textContent().catch(() => null);
  const [fg, bg] = t ? await c.evaluate((el) => { const s = getComputedStyle(el); return [s.color, s.backgroundColor]; }) : ["rgb(0,0,0)", "rgb(0,0,0)"];
  const ok = !!t && /daemon/i.test(t) && /Reviewer agent/.test(t) && contrast(fg, bg) >= 4.5;
  results.push({ name: `${theme}: executor_offline wait-reason callout names the executor's daemon, contrast ≥4.5`, ok, detail: `${t} ${contrast(fg, bg).toFixed(2)}` }); console.log(ok ? "PASS" : "FAIL", theme, t, contrast(fg, bg).toFixed(2));
  await p.screenshot({ path: `.playwright-mcp/live-${theme}-wait-reason.png` }); await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-wait.json", JSON.stringify(results, null, 1));
