// Mistral direct API and Vibe budgets must remain visibly separate in every
// language, including the billing warning on narrow cards. Offline API fixture.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { chromium, webkit } = require("playwright");
const assets = path.resolve(__dirname, "../assets");
const notice = "Since 2026-12-01, direct Mistral requests spend the API allowance. Use Vibe over ACP for the Vibe allowance.";
const quotas = [{ provider: "mistral", name: "Mistral", kind: "plan", plan: "Student", windows: [
  { name: "API · Month", used: 100, amount: 15, limit: 15, unit: "USD" },
  { name: "Vibe · Month", used: 0, amount: 0, limit: 150, unit: "USD", aside: true },
  { name: "Mistral", used: 0, display: notice, text: true, aside: true },
] }];
function serve(lang) {
  return async (route) => {
    const url = new URL(route.request().url());
    const json = (data) => route.fulfill({ json: data });
    if (url.pathname === "/boot.js") return route.fulfill({ contentType: "text/javascript", body: `window.bootPrefs = {lang:"${lang}",theme:"light",web:true};` });
    if (url.pathname === "/wails/runtime.js") return route.fulfill({ contentType: "text/javascript", body: "export const Window = {};" });
    if (url.pathname === "/api/state") return json({ agents: [], profiles: [], settings: { lang, theme: "light" } });
    if (url.pathname === "/api/providers") return json({ providers: [], presets: [], excluded: [], gateway: { running: true, window: true } });
    if (url.pathname === "/api/usage/quotas") return json(quotas);
    if (url.pathname === "/api/groups") return json({ groups: [], models: [] });
    if (url.pathname === "/api/plugins") return json({ plugins: [] });
    if (url.pathname.startsWith("/api/")) return json({});
    const file = path.join(assets, url.pathname === "/" ? "index.html" : url.pathname);
    const contentType = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(file)];
    try { await route.fulfill({ body: await fs.readFile(file), contentType }); } catch { await route.fulfill({ status: 404, body: "" }); }
  };
}


for (const engine of (process.env.BROWSER ? [process.env.BROWSER] : ["chromium", "webkit"])) {
  test(`${engine}: Mistral direct billing card separates API and Vibe`, async (t) => {
    const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
    t.after(() => browser.close());
    for (const lang of ["en", "zh", "zh-TW", "ja", "de"]) {
      for (const width of [900, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 800 }, reducedMotion: "reduce" });
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.route("**/*", serve(lang));
        await page.goto("http://magpie.test/?view=usage");
        const card = page.locator(".subscription-card", { hasText: "Mistral" });
        await card.locator(".quota-n").first().waitFor();
        const text = await card.innerText();
        assert.match(text, /API/);
        assert.match(text, /Vibe/);
        assert.match(text, /2026-12-01/);
        if (lang !== "en") assert.ok(!text.includes(notice), `${lang}: billing notice must be translated`);
        assert.equal(await card.locator(".quota").count(), 3);
        assert.equal(await card.locator(".quota").nth(2).locator(".quota-track").count(), 0, "notice must not invent an allowance");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${lang} ${width}: no horizontal overflow`);
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  });
}
