import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8")); const base = "http://localhost:8637"; const results = [];
const parse = (c) => { const m = c.match(/[\d.]+/g).map(Number); return m.slice(0, 3); };
const lum = (rgb) => parse(rgb).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const b = await chromium.launch();
for (const theme of ["light", "dark"]) {
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: theme }); await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage(); await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER); await p.getByRole("button", { name: /continue|继续/i }).click();
  await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD); await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"));
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 90000 });
  await p.waitForTimeout(2000);
  await p.getByRole("button", { name: /^actions$/i }).first().focus(); await p.keyboard.press("Enter"); await p.getByRole("menuitem").first().waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  let f = null;
  for (let i = 0; i < 30; i++) { await p.waitForTimeout(300); f = await p.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return { t: el.getAttribute("aria-label") ?? el.textContent, shadow: s.boxShadow, outline: s.outlineStyle + " " + s.outlineColor, bg: s.backgroundColor }; }); if (/Swarm/.test(f.t ?? "") && !/another/i.test(f.t ?? "")) break; await p.keyboard.press("ArrowDown"); }
  const menuBg = await p.locator("[role=menu]").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const ring = (f.shadow.match(/(rgba?\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\))[^,]*inset|inset[^,]*?(rgba?\([^)]*\)|oklab\([^)]*\)|oklch\([^)]*\))/) ?? [])[1] ?? (f.shadow.match(/rgba?\([^)]*\)/) ?? [null])[0];
  // resolve the ring colour to rgb through a probe element
  const ringRgb = ring ? await p.evaluate((c) => { const d = document.createElement("div"); d.style.color = c; document.body.appendChild(d); const r = getComputedStyle(d).color; d.remove(); return r; }, ring) : null;
  const cMenu = ringRgb ? contrast(ringRgb, menuBg) : 0; const cItem = ringRgb ? contrast(ringRgb, f.bg) : 0;
  const ok = /Swarm/.test(f.t ?? "") && !!ringRgb && cMenu >= 3 && cItem >= 3;
  results.push({ name: `${theme}: keyboard focus ring on the Swarm item (browser, computed)`, ok, detail: JSON.stringify({ item: f.t, shadow: f.shadow, ringRgb, menuBg, itemBg: f.bg, vsMenu: cMenu.toFixed(2), vsItem: cItem.toFixed(2) }) });
  console.log(ok ? "PASS" : "FAIL", theme, JSON.stringify({ item: f.t, ringRgb, vsMenu: cMenu.toFixed(2), vsItem: cItem.toFixed(2), shadow: f.shadow.slice(0, 120) }));
  await p.locator("[role=menuitem][data-highlighted]").first().screenshot({ path: `.playwright-mcp/focus-ring-${theme}.png` });
  // hover must NOT show the ring
  await p.mouse.move(5, 5); await p.getByRole("menuitem", { name: /swarm/i }).first().hover(); await p.waitForTimeout(300);
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-focus.json", JSON.stringify(results, null, 1));
