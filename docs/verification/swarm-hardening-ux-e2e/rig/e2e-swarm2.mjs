import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(import.meta.url)("/home/felix/.nvm/nvm-0.39.3/versions/node/v24.21.0/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const env = Object.fromEntries(readFileSync(".env", "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const fx = JSON.parse(readFileSync("/tmp/e2e-fixture.json", "utf8")); const base = "http://localhost:8637";
const results = []; const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 220) }); console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 220)); };
const b = await chromium.launch();
async function session(opts, locale, theme) {
  const ctx = await b.newContext(opts);
  await ctx.addInitScript(([t, l]) => { localStorage.setItem("chorus-theme", t); document.cookie = `chorus-locale=${l}; path=/`; }, [theme, locale]);
  await ctx.addCookies([{ name: "chorus-locale", value: locale, url: base }]);
  const p = await ctx.newPage();
  await p.goto(base + "/login"); await p.locator("input").first().fill(env.DEFAULT_USER);
  await p.getByRole("button", { name: /continue|继续/i }).click(); await p.locator("input[type=password]").fill(env.DEFAULT_PASSWORD);
  await p.getByRole("button", { name: /sign in|登录/i }).click(); await p.waitForURL(u => !u.pathname.startsWith("/login"), { timeout: 60000 });
  return { ctx, p };
}
// 1. zh locale, dark: Actions menu Swarm item, drawer, run modal terms
{
  const { ctx, p } = await session({ viewport: { width: 1400, height: 900 }, colorScheme: "dark" }, "zh", "dark");
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  const trigger = p.getByRole("button", { name: /^(actions|操作)$/i }).first();
  const trigBg = await trigger.evaluate((el) => getComputedStyle(el).backgroundColor + "|" + getComputedStyle(el).color);
  check("zh: Actions trigger is uncoloured (no swarm tone)", !/14, 100, 102|131, 222, 214/.test(trigBg), trigBg);
  await trigger.click();
  const item = p.getByRole("menuitem", { name: /swarm/i }).first(); await item.waitFor();
  await p.waitForFunction(() => [...document.querySelectorAll("[role=menuitem]")].some((el) => /Swarm ·/.test(el.textContent ?? "")), null, { timeout: 30000 }).catch(() => {});
  const txt = await item.textContent();
  check("zh: Swarm menu item shows localized health + progress", /需关注|需要关注|运行中|等待|收尾中/.test(txt ?? ""), txt);
  await p.screenshot({ path: ".playwright-mcp/e2e-zh-dark-actions.png" }); await p.keyboard.press("Escape");
  const body = await p.getByTestId("swarm-runs-section").textContent();
  check("zh: drawer has no legacy terms (集群/智能体/负责人)", !/集群|智能体|负责人/.test(body ?? ""), body?.slice(0, 120));
  const sa = p.getByTestId("swarm-runs-show-all"); if (await sa.count()) await sa.first().click().catch(() => {});
  await p.locator('[data-testid=swarm-run-row][title^="running:"]').first().click();
  await p.locator("[data-testid=swarm-progress]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800);
  const modal = await p.locator("[role=dialog]").textContent();
  check("zh: run modal uses glossary (工作者/守护进程, no 集群/智能体)", /守护进程|工作者|主 Agent/.test(modal ?? "") && !/集群|智能体电脑/.test(modal ?? ""), modal?.slice(0, 200));
  // label/value uses full-width colon in zh
  check("zh: kind label uses full-width colon", !/工作类型: /.test(modal ?? ""), (modal?.match(/工作类型.{0,8}/) ?? [""])[0]);
  await p.screenshot({ path: ".playwright-mcp/e2e-zh-dark-modal.png" });
  // executor presence dot: Leo is online but NOT swarm-capable → must not show online
  const dots = await p.getByTestId("swarm-executor-online").evaluateAll((els) => els.map((e) => (e.getAttribute("data-online") ?? e.getAttribute("aria-label") ?? e.textContent) + "@" + (e.closest("[data-testid]")?.textContent ?? "").slice(0, 40)));
  check("presence: non-swarm Leo daemon not shown online", !dots.some((d) => /^(true|online|在线).*Leo/i.test(d)), JSON.stringify(dots));
  await ctx.close();
}
// 2. light en: pending plan dialog (reconfirm both changes after a further edit) + pending list
{
  const { ctx, p } = await session({ viewport: { width: 1400, height: 900 } }, "en", "light");
  await p.goto(`${base}/pending`); await p.waitForLoadState("networkidle").catch(() => {});
  const open = p.getByTestId("pending-open-swarm").first();
  const hasPending = await open.count();
  check("pending list shows the swarm plan card", hasPending > 0, `count=${hasPending}`);
  if (hasPending) {
    const iconCls = await p.getByTestId("pending-open-swarm").first().evaluate((el) => el.innerHTML.includes("lucide-network") ? "network" : "ok");
    check("pending: no Network icon on swarm confirm", iconCls === "ok", iconCls);
    await open.click(); await p.getByTestId("pending-swarm-dialog").waitFor({ timeout: 30000 }).catch(() => {});
    await p.waitForTimeout(1200);
    const re = await p.getByTestId("swarm-executor-reconfirm").first().textContent().catch(() => "");
    check("pending dialog: re-confirm lists Worker 2 Clay → Leo + pool addition", /(Worker 2: |工作者 2：)Clay → Leo/.test(re ?? "") && /Leo/.test(re ?? ""), re);
    await p.screenshot({ path: ".playwright-mcp/e2e-light-pending-dialog.png" });
  }
  // network icon check across swarm surfaces on dashboard
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.getByTestId("swarm-runs-section").waitFor();
  const net = await p.evaluate(() => [...document.querySelectorAll("[data-testid^=swarm] svg.lucide-network, [data-testid^=swarm-] .lucide-network")].length);
  check("no Network icon on swarm drawer surfaces", net === 0, `n=${net}`);
  // keyboard focus visible on Actions → Swarm item
  await p.getByRole("button", { name: /^(actions|操作)$/i }).first().focus(); await p.keyboard.press("Enter");
  await p.getByRole("menuitem").first().waitFor();
  for (let i = 0; i < 20; i++) { const f = await p.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? ""); if (/Swarm/.test(f)) break; await p.keyboard.press("ArrowDown"); }
  const focused = await p.evaluate(() => ({ t: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent, hl: document.activeElement?.hasAttribute("data-highlighted"), bg: getComputedStyle(document.activeElement).backgroundColor, outline: getComputedStyle(document.activeElement).outlineStyle }));
  await p.screenshot({ path: ".playwright-mcp/e2e-keyboard-focus.png" });
  check("keyboard: Swarm item reachable with a visible focus state", /Swarm/.test(focused.t ?? "") && (focused.hl || focused.bg !== "rgba(0, 0, 0, 0)" || focused.outline !== "none"), JSON.stringify(focused));
  await p.keyboard.press("Escape");
  await ctx.close();
}
// 3. mobile viewport, zh, long names: Actions sheet + legibility
{
  const { ctx, p } = await session({ ...devices["iPhone 13"], colorScheme: "light" }, "zh", "light");
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea}`); await p.waitForTimeout(4000);
  const btn = p.getByRole("button", { name: /^(actions|操作)$/i }).first();
  const hasBtn = await btn.count(); check("mobile: Actions trigger present", hasBtn > 0, `n=${hasBtn}`);
  if (hasBtn) {
    await btn.tap().catch(() => btn.click());
    await p.waitForTimeout(1500);
    const sw = p.getByRole("button", { name: /swarm/i }).or(p.getByRole("menuitem", { name: /swarm/i })).first();
    const ok = await sw.count();
    const overflow = ok ? await sw.evaluate((el) => el.scrollWidth <= el.clientWidth + 1) : false;
    check("mobile: Swarm entry visible in Actions sheet without overflow", ok > 0 && overflow, `n=${ok} fits=${overflow}`);
    await p.screenshot({ path: ".playwright-mcp/e2e-mobile-zh-actions.png" });
  }
  await ctx.close();
}
// 4. eligibility Retry via keyboard and touch (block eligibility once)
for (const mode of ["keyboard", "touch"]) {
  const { ctx, p } = await session(mode === "touch" ? { ...devices["Pixel 7"] } : { viewport: { width: 1400, height: 900 } }, "en", "light");
  let fail = true;
  await p.route("**/api/swarm-runs/eligibility**", (route) => { if (fail) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ success: false, error: { code: "INTERNAL", message: "boom" } }) }); return route.continue(); });
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${fx.idea2}`); await p.waitForTimeout(3000);
  const btn = p.getByRole("button", { name: /^(actions|操作)$/i }).first();
  if (mode === "touch") await btn.tap(); else { await btn.focus(); await p.keyboard.press("Enter"); }
  await p.waitForTimeout(1500);
  const retry = p.getByRole("menuitem", { name: /retry|重试/i }).or(p.getByRole("button", { name: /retry|重试/i })).first();
  const has = await retry.count();
  check(`${mode}: eligibility Retry is offered after a failed check`, has > 0, `n=${has}`);
  if (has) {
    fail = false;
    if (mode === "touch") await retry.tap(); else { await retry.focus(); await p.keyboard.press("Enter"); }
    await p.waitForTimeout(2500);
    const stillRetry = await p.getByRole("menuitem", { name: /retry|重试/i }).or(p.getByRole("button", { name: /retry|重试/i })).count();
    check(`${mode}: Retry recovers (Retry item disappears)`, stillRetry === 0, `remaining=${stillRetry}`);
  }
  await ctx.close();
}
await b.close();
writeFileSync("/tmp/e2e-results2.json", JSON.stringify(results, null, 1));
console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
