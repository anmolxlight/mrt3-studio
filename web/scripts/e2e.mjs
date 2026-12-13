// Playwright check against the LIVE backend. Run with the app on PORT (default 3311): node scripts/e2e.mjs
import { chromium } from "playwright";
import fs from "node:fs";

const APP = process.env.APP || `http://localhost:${process.env.PORT || 3311}`;
const SHOTS = new URL("../screens/", import.meta.url).pathname;
fs.mkdirSync(SHOTS, { recursive: true });
const out = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"] });
const page = await ctx.newPage();
page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text()));
page.on("pageerror", (e) => console.log("pageerror:", e.message));

await page.goto(APP);
const t0 = Date.now();
await page.getByTestId("ready").waitFor({ timeout: 200000 });
out.readyAfterS = (Date.now() - t0) / 1000;
out.readyText = await page.getByTestId("ready").textContent();
await page.getByRole("option").first().waitFor();
out.presetsShown = await page.getByRole("option").count();
const tab = (name) => page.getByRole("tab", { name });

// Render a file
await tab("Render a file").click();
await page.locator('[data-slot="tabs-panel"][data-selected] input[type=file]').setInputFiles("/tmp/mrt_in.wav");
await page.getByRole("button", { name: "Render", exact: true }).click();
await page.getByTestId("render-result").waitFor({ timeout: 240000 });
out.render = await page.evaluate(() => window.__render);
await page.screenshot({ path: SHOTS + "render-1440.png", fullPage: true });

// Live with fake mic
await tab("Live").click();
await page.getByRole("button", { name: /Start/ }).click();
await page.waitForFunction(() => document.querySelector('[data-testid="t-conn"]')?.textContent === "streaming", null, { timeout: 200000 });
const samples = [];
for (let i = 0; i < 10; i++) {
  await sleep(1000);
  samples.push(
    await page.evaluate(() => {
      const a = window.__mrt.outAnalyser;
      const b = new Float32Array(a.fftSize);
      a.getFloatTimeDomainData(b);
      const rms = Math.sqrt(b.reduce((s, v) => s + v * v, 0) / b.length);
      const t = window.__tel;
      return { frameMs: t.frameMs, lagMs: Math.round(t.lagMs), fillMs: Math.round(t.fillMs), backlog: t.backlog, underruns: t.underruns, outRms: +rms.toFixed(4), ui: { frame: document.querySelector('[data-testid="t-frame"]').textContent, lag: document.querySelector('[data-testid="t-lag"]').textContent } };
    }),
  );
  if (i === 4) {
    const before = await page.evaluate(() => window.__tel.configured);
    await page.getByRole("searchbox", { name: "Search presets" }).fill("");
    await page.getByRole("option").nth(5).click();
    await page.waitForFunction((b) => window.__tel.configured > b, before, { timeout: 10000 });
    out.configuredAfterPresetSwitch = await page.getByTestId("configured").getAttribute("title");
  }
}
out.live = samples;
await page.screenshot({ path: SHOTS + "live-1440.png", fullPage: true });
await page.getByRole("button", { name: /Stop/ }).click();
await page.waitForFunction(() => document.querySelector('[data-testid="t-conn"]')?.textContent === "idle");

await tab("Jam to a track").click();
await page.locator('[data-slot="tabs-panel"][data-selected] input[type=file]').setInputFiles("/tmp/mrt_in.wav");
await sleep(500);
await page.screenshot({ path: SHOTS + "jam-1440.png", fullPage: true });

await page.getByRole("button", { name: "About" }).click();
await sleep(300);
await page.screenshot({ path: SHOTS + "about-1440.png" });
await page.keyboard.press("Escape");

await page.setViewportSize({ width: 390, height: 844 });
for (const [name, file] of [["Live", "live"], ["Jam to a track", "jam"], ["Render a file", "render"]]) {
  await tab(name).click();
  await sleep(400);
  await page.screenshot({ path: SHOTS + `${file}-390.png`, fullPage: true });
}

console.log(JSON.stringify(out, null, 1));
await browser.close();
