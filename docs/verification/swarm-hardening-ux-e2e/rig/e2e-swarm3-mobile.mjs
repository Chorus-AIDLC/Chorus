import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8")); const f3 = JSON.parse(readFileSync("/tmp/e2e-fx3.json", "utf8")); const base = "http://localhost:8637";
const results = []; const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 260) }); console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 260)); };
const b = await chromium.launch();
async function session(opts, locale, theme) {
  const ctx = await b.newContext({ colorScheme: theme, ...opts });
  await ctx.addInitScript(([t, l]) => { localStorage.setItem("chorus-theme", t); localStorage.setItem("chorus-locale", l); }, [theme, locale]);
  await ctx.addCookies([{ name: "chorus-locale", value: locale, url: base }]);
  const p = await ctx.newPage();
  await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER);
  await p.getByRole("button", { name: /continue|继续/i }).click(); await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD);
  await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"), { timeout: 60000 });
  return { ctx, p };
}
const lum = (rgb) => { const [r, g, bb] = rgb.match(/[\d.]+/g).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bb; };
const contrast = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const effBg = (el) => { let n = el; while (n) { const c = getComputedStyle(n).backgroundColor; if (c && !/rgba\(0, 0, 0, 0\)|transparent/.test(c) && !/, 0\)$/.test(c)) return c; n = n.parentElement; } return "rgb(255, 255, 255)"; };
async function openActions(p, active) { await p.getByRole("button", { name: /^(actions|操作)$/i }).first().click(); await p.getByRole("menuitem", { name: /swarm/i }).first().waitFor({ timeout: 30000 });
  await p.waitForFunction((act) => [...document.querySelectorAll("[role=menuitem]")].some((el) => act ? /Swarm ·/.test(el.textContent ?? "") : /Swarm/.test(el.textContent ?? "") && !/Checking|正在检查|检查/.test(el.textContent ?? "")), active, { timeout: 30000 }).catch(() => {}); await p.waitForTimeout(300); return p.getByRole("menuitem", { name: /swarm/i }).first(); }
async function openRunModal(p, goalPrefix) { const sa = p.getByTestId("swarm-runs-show-all"); if (await sa.count()) await sa.first().click().catch(() => {});
  const row = goalPrefix === "*" ? p.locator("[data-testid=swarm-run-row]").first() : p.locator(`[data-testid=swarm-run-row][title^="${goalPrefix}"]`).first(); const list = await row.getAttribute("data-health"); await row.click();
  await p.locator("[data-testid=swarm-progress],[data-testid=swarm-result]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(900);
  return { list, modal: await p.getByTestId("swarm-run-status").first().getAttribute("data-health") }; }
// mobile, en + zh, long names
for (const locale of ["en", "zh"]) {
  const { ctx, p } = await session({ ...devices["iPhone 13"] }, locale, "dark"); const errs = []; p.on("console", (m) => { if (m.type() === "error") errs.push(m.text().slice(0, 200)); }); p.on("pageerror", (e) => errs.push("PAGEERROR " + String(e).slice(0, 200)));
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaPresence}`); await p.waitForTimeout(4000);
  await p.getByRole("button", { name: /^(actions|操作)$/i }).first().tap(); await p.waitForTimeout(1500);
  const sw = p.getByRole("button", { name: /swarm/i }).or(p.getByRole("menuitem", { name: /swarm/i })).first();
  const fits = (await sw.count()) ? await sw.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth) : false;
  check(`mobile ${locale} dark: Swarm entry fits in the Actions sheet`, fits, `fits=${fits}`); await p.screenshot({ path: `.playwright-mcp/e3-mobile-${locale}-actions.png` });
  await p.keyboard.press("Escape").catch(() => {}); await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaPresence}`); await p.waitForTimeout(3000);
  const sec = p.getByTestId("swarm-runs-section"); await sec.scrollIntoViewIfNeeded().catch(() => {});
  await sec.locator("[data-testid=swarm-run-row]").first().click(); await p.locator("[role=dialog]").first().waitFor({ timeout: 60000 }); await p.getByTestId("swarm-worker-row").first().waitFor({ timeout: 90000 }); await p.waitForTimeout(800); const issues = []; p.on("console", (m) => { if (m.type() === "error") issues.push(m.text().slice(0, 160)); }); console.log("console", JSON.stringify(issues));
  const overflow = await p.evaluate(() => [...document.querySelectorAll("[role=dialog] [data-testid=swarm-executor-name], [role=dialog] [data-testid=swarm-worker-row]")].map((e) => ({ t: e.textContent, ok: e.getBoundingClientRect().right <= window.innerWidth + 1 })));
  check(`mobile ${locale} dark: long executor names stay inside the viewport`, overflow.length > 0 && overflow.every((x) => x.ok), JSON.stringify(overflow).slice(0, 200));
  await p.screenshot({ path: `.playwright-mcp/e3-mobile-${locale}-modal.png` }); console.log("ERRORS", locale, JSON.stringify(errs));
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-results3-mobile.json", JSON.stringify(results, null, 1));
console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
