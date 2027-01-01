import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
const { chromium } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
let fx = null; const base = "http://localhost:8637"; const results = [];
const parse = (c) => c.match(/[\d.]+/g).map(Number).slice(0, 3);
const lum = (rgb) => parse(rgb).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const api = (method, path, body) => JSON.parse(execFileSync("curl", ["-s", "-b", "/tmp/e2e-cj", "-X", method, `${base}${path}`, "-H", "content-type: application/json", ...(body ? ["-d", JSON.stringify(body)] : [])]).toString());
const b = await chromium.launch();
let cancelIdx = 0;
for (const theme of ["light", "dark"]) {
  fx = JSON.parse(execFileSync("npx", ["-y", "tsx", "--tsconfig", "tsconfig.json", ".playwright-mcp/seed-swarm.ts"], { env: { ...process.env, CHORUS_USE_PGLITE: "1", DATABASE_URL: "postgresql://postgres:postgres@localhost:5433/postgres?sslmode=disable" } }).toString().split("\n").find((l) => l.startsWith("{")));
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 }, colorScheme: theme }); await ctx.addInitScript((t) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", "en"); }, theme);
  const p = await ctx.newPage(); await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER); await p.getByRole("button", { name: /continue|继续/i }).click();
  await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD); await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"));
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 90000 }); await p.waitForTimeout(2500);
  await p.getByRole("button", { name: /^actions$/i }).first().focus(); await p.keyboard.press("Enter"); await p.getByRole("menuitem").first().waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  let f = null;
  for (let i = 0; i < 30; i++) { await p.waitForTimeout(300); f = await p.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return { t: el.getAttribute("aria-label") ?? el.textContent, shadow: s.boxShadow, bg: s.backgroundColor }; }); if (/Swarm ·/.test(f.t ?? "")) break; await p.keyboard.press("ArrowDown"); }
  const menuBg = await p.locator("[role=menu]").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const ring = (f.shadow.match(/rgba?\([^)]*\)/g) ?? []).filter((c) => !/, 0\)$/.test(c)).pop() ?? null;
  const cm = ring ? contrast(ring, menuBg) : 0, ci = ring ? contrast(ring, f.bg) : 0;
  results.push({ name: `${theme}: focus ring on the Swarm item (browser)`, ok: !!ring && cm >= 3 && ci >= 3, detail: JSON.stringify({ item: f.t, ring, vsMenu: cm.toFixed(2), vsItem: ci.toFixed(2) }) });
  await p.locator("[role=menuitem][data-highlighted]").first().screenshot({ path: `.playwright-mcp/focus2-${theme}-before.png` });
  // change progress while the menu is open and focused: cancel one live worker of the active run via the API (emits swarm_run_changed)
  const before = f.t;
  const active = api("GET", `/api/swarm-runs?ideaUuid=${fx.idea}`).data.find((r) => r.status === "running");
  const detail = api("GET", `/api/swarm-runs/${active.uuid}`).data;
  const live = detail.workers.filter((w) => !["succeeded", "failed", "cancelled"].includes(w.status));
  // Cancel every live worker, so the label certainly changes (the run moves to finishing).
  let res = { success: true }; for (const w of live) res = api("POST", `/api/swarm-runs/${active.uuid}/cancel`, { workerUuid: w.uuid });
  await p.waitForFunction((prev) => { const el = document.activeElement; const t = el?.getAttribute("aria-label") ?? el?.textContent ?? ""; return /Swarm ·/.test(t) && t !== prev; }, before, { timeout: 45000 }).catch(() => {});
  const after = await p.evaluate(() => { const el = document.activeElement; return { t: el?.getAttribute("aria-label") ?? el?.textContent, role: el?.getAttribute("role"), hl: el?.hasAttribute("data-highlighted") }; });
  results.push({ name: `${theme}: focus stays on the Swarm item while its progress text changes`, ok: after.role === "menuitem" && /Swarm ·/.test(after.t ?? "") && after.t !== before && after.hl, detail: JSON.stringify({ before, after, cancel: res.success }) });
  await p.locator("[role=menuitem][data-highlighted]").first().screenshot({ path: `.playwright-mcp/focus2-${theme}-after.png` }).catch(() => {});
  for (const r of results.slice(-2)) console.log(r.ok ? "PASS" : "FAIL", r.name, r.detail);
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-focus2.json", JSON.stringify(results, null, 1));
