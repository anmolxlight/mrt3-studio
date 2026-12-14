// Run any audio file through Hum to instrument on the live site; save WAV + MIDI for each instrument.
// Usage: IN=/path/to/hum.wav APP=https://mrt3-studio.vercel.app node scripts/hum-file.mjs "Grand piano" "Violin"
import { chromium } from "playwright";

const APP = process.env.APP || "https://mrt3-studio.vercel.app";
const IN = process.env.IN;
const insts = process.argv.slice(2).length ? process.argv.slice(2) : ["Grand piano"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(APP);
await page.getByRole("tab", { name: "Hum to instrument" }).click();
await page.locator('[data-slot="tabs-panel"][data-selected] input[type=file]').setInputFiles(IN);
const ready = async () => {
  await sleep(400);
  await page.waitForFunction(() => document.querySelector('[data-testid="hum-status"]')?.getAttribute("data-ready") === "1", null, { timeout: 300000 });
};
const out = [];
for (const label of insts) {
  await page.getByRole("combobox", { name: "Instrument" }).click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await ready();
  const tag = label.toLowerCase().replace(/\s+/g, "_");
  for (const [name, ext] of [[/Instrument WAV/, "wav"], [/MIDI/, "mid"]]) {
    const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
    await d.saveAs(`/tmp/user_hum_${tag}.${ext}`);
  }
  const midi = await page.getByTestId("hum-notes").getAttribute("data-midi");
  out.push({ label, notes: midi.split(" ").length, midi, status: await page.getByTestId("hum-status").textContent() });
}
await page.screenshot({ path: "/tmp/user_hum_roll.png" });
console.log(JSON.stringify({ out, errors }, null, 1));
await browser.close();
