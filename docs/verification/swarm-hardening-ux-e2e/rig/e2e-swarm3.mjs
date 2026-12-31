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
for (const [theme, locale] of [["light", "en"], ["dark", "en"], ["light", "zh"], ["dark", "zh"]]) {
  const T = `${theme}-${locale}`; const { ctx, p } = await session({ viewport: { width: 1400, height: 900 } }, locale, theme);
  // AC1: menu item with NO run / RUNNING / ATTENTION; trigger uncoloured; mark contrast on the menu surface
  for (const [label, idea, goal] of [["no run", f3.ideaNoRun, null], ["running", f3.ideaPresence, "ui6:"], ["attention", f3.ideaAttention, "ui1:"], ["completed", f3.ideaCompleted, "ui2:"]]) {
    await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${idea}`); await p.waitForTimeout(2500);
    const trig = await p.getByRole("button", { name: /^(actions|操作)$/i }).first().evaluate((el) => getComputedStyle(el).color + "|" + getComputedStyle(el).backgroundColor);
    const active = label === "running" || label === "attention"; const item = await openActions(p, active);
    const info = await item.evaluate((el) => ({ text: el.textContent, mark: !!el.querySelector("svg"), markColor: getComputedStyle(el.querySelector("svg")).color, dot: el.querySelector("[data-testid=swarm-health-dot]")?.getAttribute("data-health") ?? null }));
    const bg = await item.evaluate((el) => { let n = el; while (n) { const c = getComputedStyle(n).backgroundColor; if (c && !/rgba\(0, 0, 0, 0\)/.test(c)) return c; n = n.parentElement; } return "rgb(255,255,255)"; });
    const cr = contrast(info.markColor, bg); const idleBg = await item.evaluate((el) => getComputedStyle(el).backgroundColor);
    await item.hover(); await p.waitForTimeout(400); const hoverBg = await item.evaluate((el) => getComputedStyle(el).backgroundColor);
    await p.screenshot({ path: `.playwright-mcp/e3-${T}-menu-${label.replace(" ", "")}.png` });
    await p.keyboard.press("Escape");
    let modal = null;
    if (goal) { const r = await openRunModal(p, goal); modal = r.modal; check(`${T} ${label}: drawer row == menu dot == modal header`, r.list === r.modal && (active ? info.dot === r.modal : info.dot === null), `list=${r.list} menu=${info.dot} modal=${r.modal}`); await p.keyboard.press("Escape"); }
    check(`${T} ${label}: Swarm item recognisable (mark ${active ? "+ dot + progress" : "only, no dot"}), trigger neutral, mark contrast ≥3:1, hover feedback`,
      info.mark && (active ? !!info.dot && /\d+\/\d+/.test(info.text ?? "") : info.dot === null) && !/14, 100, 102|131, 222, 214/.test(trig) && cr >= 3 && hoverBg !== "rgba(0, 0, 0, 0)" && hoverBg !== idleBg,
      `text=${info.text} dot=${info.dot} contrast=${cr.toFixed(2)} idle=${idleBg} hover=${hoverBg} trig=${trig}`);
  }
  // requested: owner (main offline) vs non-owner
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaRequestedOwner}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  await openRunModal(p, "*"); const own = await p.getByTestId("swarm-request-card").textContent();
  check(`${T} requested (owner, main agent offline): offline hint shown`, /offline|离线/i.test(own ?? ""), own); await p.screenshot({ path: `.playwright-mcp/e3-${T}-requested-owner.png` }); await p.keyboard.press("Escape");
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaRequestedForeign}`); await p.getByTestId("swarm-runs-section").waitFor({ timeout: 60000 });
  await openRunModal(p, "*"); const frn = await p.getByTestId("swarm-request-card").textContent();
  check(`${T} requested (non-owner viewer): waiting label only, never claims offline`, !/offline|离线/i.test(frn ?? "") && /wait|等待/i.test(frn ?? ""), frn); await p.keyboard.press("Escape");
  // completed run modal
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaCompleted}`); await p.getByTestId("swarm-runs-section").waitFor();
  const cm = await openRunModal(p, "ui2:"); const ctext = await p.locator("[role=dialog]").textContent();
  check(`${T} completed: done everywhere, summary shown, no auto-finalized notice`, cm.list === "done" && cm.modal === "done" && /All good/.test(ctext ?? "") && (await p.getByTestId("swarm-auto-finalized").count()) === 0, JSON.stringify(cm)); await p.keyboard.press("Escape");
  // re-confirm with TWO swaps still visible after a further (non-escalating) edit — in the pending dialog
  await p.goto(`${base}/pending`); await p.waitForTimeout(2500);
  const cards = p.getByTestId("pending-open-swarm"); let found = false;
  for (let i = 0; i < await cards.count(); i++) { await cards.nth(i).click(); await p.waitForTimeout(1500);
    const re = await p.getByTestId("swarm-executor-reconfirm").first().textContent().catch(() => "");
    if ((re ?? "").includes("Audit") || /Worker 1|工作者 1/.test(re ?? "")) { const items = await p.getByTestId("swarm-reconfirm-change").allTextContents();
      check(`${T} re-confirm: both swapped workers listed after a further edit (plan v3)`, items.length === 2 && items.some((x) => /Clay → Reviewer/.test(x)) && items.some((x) => /Reviewer.* → Clay/.test(x)), JSON.stringify(items));
      await p.screenshot({ path: `.playwright-mcp/e3-${T}-reconfirm.png` }); found = true; await p.keyboard.press("Escape"); break; }
    await p.keyboard.press("Escape"); await p.waitForTimeout(400); }
  if (!found) check(`${T} re-confirm: both swapped workers listed after a further edit (plan v3)`, false, "dialog not found");
  // presence + capability chip in the running modal
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaPresence}`); await p.getByTestId("swarm-runs-section").waitFor();
  await openRunModal(p, "ui6:");
  const pres = await p.getByTestId("swarm-executor-online").evaluateAll((els) => els.map((e) => ({ name: e.closest("[data-testid=swarm-executor]")?.querySelector("[data-testid=swarm-executor-name]")?.textContent ?? e.parentElement?.textContent?.slice(0, 40), dot: e.querySelector("[data-testid=swarm-health-dot]")?.getAttribute("data-health") })));
  const by = (n) => pres.filter((x) => (x.name ?? "").includes(n)).map((x) => x.dot);
  check(`${T} presence: LiveB (live swarm daemon) online (or hidden once its worker finished), NonSwarm (non-swarm daemon) offline, long-name agent offline`, (by("LiveB").includes("done") || by("LiveB").length === 0) && !by("NonSwarm").includes("done") && by("NonSwarm").length > 0, JSON.stringify(pres));
  await p.getByTestId("swarm-worker-row").first().click(); await p.getByTestId("swarm-worker-detail").waitFor({ timeout: 20000 });
  await p.getByTestId("swarm-worker-details-toggle").click(); await p.getByTestId("swarm-worker-details").waitFor();
  const att = p.getByTestId("swarm-attempt").first(); await att.waitFor(); await p.waitForTimeout(400);
  if (!(await p.getByTestId("swarm-attempt-capability").count())) await att.getByRole("button").first().click();
  await p.waitForTimeout(600); const chip = await p.getByTestId("swarm-attempt-capability").first().textContent().catch(() => null);
  const chipStyle = chip ? await p.getByTestId("swarm-attempt-capability").first().evaluate((el) => ({ c: getComputedStyle(el).color, b: getComputedStyle(el).backgroundColor })) : null;
  check(`${T} attempt capability chip renders (none → cannot run code), neutral secondary styling`, !!chip && /cannot run code|不能运行代码|无法运行代码|不可运行代码/i.test(chip) && !/22, 163, 74|134, 239, 172|green/.test(JSON.stringify(chipStyle)), `${chip} ${JSON.stringify(chipStyle)}`);
  await p.screenshot({ path: `.playwright-mcp/e3-${T}-presence-capability.png` });
  await ctx.close();
}
// mobile, en + zh, long names
for (const locale of ["en", "zh"]) {
  const { ctx, p } = await session({ ...devices["iPhone 13"] }, locale, "dark");
  await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaPresence}`); await p.waitForTimeout(4000);
  await p.getByRole("button", { name: /^(actions|操作)$/i }).first().tap(); await p.waitForTimeout(1500);
  const sw = p.getByRole("button", { name: /swarm/i }).or(p.getByRole("menuitem", { name: /swarm/i })).first();
  const fits = (await sw.count()) ? await sw.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= window.innerWidth) : false;
  check(`mobile ${locale} dark: Swarm entry fits in the Actions sheet`, fits, `fits=${fits}`); await p.screenshot({ path: `.playwright-mcp/e3-mobile-${locale}-actions.png` });
  await p.keyboard.press("Escape").catch(() => {}); await p.goto(`${base}/projects/${fx.project}/dashboard?panel=${f3.ideaPresence}`); await p.waitForTimeout(3000);
  const sec = p.getByTestId("swarm-runs-section"); await sec.scrollIntoViewIfNeeded().catch(() => {});
  await sec.locator("[data-testid=swarm-run-row]").first().tap(); await p.locator("[data-testid=swarm-progress]").first().waitFor({ timeout: 60000 }); await p.waitForTimeout(800);
  const overflow = await p.evaluate(() => [...document.querySelectorAll("[role=dialog] [data-testid=swarm-executor-name]")].map((e) => ({ t: e.textContent, ok: e.getBoundingClientRect().right <= window.innerWidth + 1 })));
  check(`mobile ${locale} dark: long executor names stay inside the viewport`, overflow.length > 0 && overflow.every((x) => x.ok), JSON.stringify(overflow).slice(0, 200));
  await p.screenshot({ path: `.playwright-mcp/e3-mobile-${locale}-modal.png` });
  await ctx.close();
}
await b.close(); writeFileSync("/tmp/e2e-results3.json", JSON.stringify(results, null, 1));
console.log(`SUMMARY ${results.filter(r => r.ok).length}/${results.length}`);
