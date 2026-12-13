// Records a walkthrough video of Render-a-file on the live site, with on-screen captions.
// Video has no audio in Playwright, so it logs timestamps; demo_mux.py adds the real audio after.
import { chromium } from "playwright";
import fs from "node:fs";

const APP = process.env.APP || "https://mrt3-studio.vercel.app";
const OUT = "/tmp/mrt3-demo";
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: OUT, size: { width: 1440, height: 900 } },
  acceptDownloads: true,
});
const T0 = Date.now();
const marks = {};
const mark = (k) => (marks[k] = (Date.now() - T0) / 1000);
const page = await ctx.newPage();

const caption = (text) =>
  page.evaluate((t) => {
    let el = document.getElementById("__cap");
    if (!el) {
      el = document.createElement("div");
      el.id = "__cap";
      el.style.cssText =
        "position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:9999;background:#ff7a1a;color:#0a0a0b;" +
        "font:600 22px/1.3 system-ui,sans-serif;padding:12px 22px;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:80vw;text-align:center";
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
const ring = (loc) =>
  loc.evaluate((n) => {
    n.style.outline = "3px solid #ff7a1a";
    n.style.outlineOffset = "3px";
    setTimeout(() => (n.style.outline = ""), 1800);
  });
const tab = (name) => page.getByRole("tab", { name });

await page.goto(APP);
await caption("1. Open mrt3-studio.vercel.app and wait for Ready (GPU wakes up)");
await page.getByTestId("ready").waitFor({ timeout: 200000 });
await page.getByRole("option").first().waitFor();
await sleep(2500);

await caption("2. Open the Render a file tab");
await ring(tab("Render a file"));
await sleep(1200);
await tab("Render a file").click();
await sleep(1500);

await caption("3. Choose your song (here: a plain piano loop, no drums or bass)");
const file = page.locator('[data-slot="tabs-panel"][data-selected] input[type=file]');
await file.setInputFiles(process.env.IN || "/tmp/mrt_in.wav");
await sleep(2500);

await caption("4. Pick a style preset on the right");
await page.getByRole("searchbox", { name: "Search presets" }).fill("funk");
await sleep(1200);
const preset = page.getByRole("option", { name: /70s Funk/ });
await ring(preset);
await sleep(800);
await preset.click();
await sleep(2000);

await caption("5. Pick which part the model should play: Bass + Drums");
const roleTrigger = page.locator("aside").getByRole("combobox").first();
await ring(roleTrigger);
await roleTrigger.click();
await sleep(1000);
await page.getByRole("option", { name: "Bass + Drums", exact: true }).click();
await sleep(1800);

await caption("6. Press Render. The GPU writes the new part");
const renderBtn = page.getByRole("button", { name: "Render", exact: true });
await ring(renderBtn);
await sleep(1000);
await renderBtn.click();
await page.getByTestId("render-result").waitFor({ timeout: 240000 });
await sleep(1500);

// Grab the rendered audio for the soundtrack.
const dl = async (name) => {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: new RegExp(name) }).click()]);
  await d.saveAs(`${OUT}/${name.split(" ")[0].toLowerCase()}.wav`);
};
await dl("Accompaniment WAV");
await dl("Mix WAV");

const listen = (name) => page.locator("[aria-label=\"Listen to\"]").getByText(name, { exact: true }).click();
await caption("7. Play. First, your original song (Input)");
await listen("Input");
await page.getByRole("button", { name: "Play", exact: true }).click();
mark("play");
mark("input");
await sleep(7000);

await caption("8. Accompaniment: only what the model played");
await listen("Accompaniment");
mark("acc");
await sleep(8000);

await caption("9. Mix: your song + the model, together");
await listen("Mix");
mark("mix");
await sleep(10000);

await caption("10. Download the Mix WAV. Done");
mark("end");
await ring(page.getByRole("button", { name: /Mix WAV/ }));
await sleep(3000);

const vid = await page.video().path();
await ctx.close();
await browser.close();
fs.writeFileSync(`${OUT}/marks.json`, JSON.stringify({ ...marks, video: vid }, null, 1));
console.log(JSON.stringify({ ...marks, video: vid }));
