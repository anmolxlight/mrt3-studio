// Playwright check for Hum to instrument. No GPU needed. Run with the app on PORT (default 3311): node scripts/hum-e2e.mjs
// Input: /tmp/hum.wav, a synthetic hummed "Twinkle Twinkle" (backend/hum_test.py writes it).
import { chromium } from "playwright";
import fs from "node:fs";
import tonejs from "@tonejs/midi";

const APP = process.env.APP || `http://localhost:${process.env.PORT || 3311}`;
const SHOTS = new URL("../screens/", import.meta.url).pathname;
const MELODY = [60, 60, 67, 67, 69, 69, 67, 65, 65, 64, 64, 62, 62, 60];
const WANT = [...MELODY, ...MELODY].map((m) => m % 12);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// longest common subsequence: notes that are right AND in order
const lcs = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = a[i - 1] === b[j - 1] ? d[i - 1][j - 1] + 1 : Math.max(d[i - 1][j], d[i][j - 1]);
  return d[a.length][b.length];
};

const wavStats = (buf) => {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV");
  const ch = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  const len = buf.readUInt32LE(40);
  const n = len / 2;
  const rmsOf = (a, b) => {
    let s = 0;
    for (let i = a; i < b; i++) s += (buf.readInt16LE(44 + i * 2) / 32768) ** 2;
    return Math.sqrt(s / Math.max(1, b - a));
  };
  // every 0.5 s note slot of the melody must sound, not just the file as a whole
  const slot = 0.5 * sr * ch;
  const voiced = [...Array(32).keys()].filter((k) => k % 8 !== 7).filter((k) => rmsOf(k * slot, (k + 1) * slot) > 0.01).length;
  return { channels: ch, sampleRate: sr, bits, seconds: n / ch / sr, rms: rmsOf(0, n), voicedSlots: `${voiced}/28` };
};

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("pageerror", (e) => errors.push(e.message));

await page.goto(APP);
const panel = page.locator('[data-slot="tabs-panel"][data-selected]');
await page.getByRole("tab", { name: "Hum to instrument" }).click();
const t0 = Date.now();
await panel.locator("input[type=file]").setInputFiles("/tmp/hum.wav");

const status = page.getByTestId("hum-status");
const waitReady = async () => {
  await sleep(400);
  await page.waitForFunction(() => document.querySelector('[data-testid="hum-status"]')?.getAttribute("data-ready") === "1", null, { timeout: 180000 });
};
const pick = async (label) => {
  await page.getByRole("combobox", { name: "Instrument" }).click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await waitReady();
};
const save = async (name, path) => {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
  await d.saveAs(path);
  return fs.readFileSync(path);
};

const out = { runs: [] };
let failed = false;
for (const [label, tag] of [["Grand piano", "piano"], ["Violin", "violin"]]) {
  await pick(label);
  const midi = (await page.getByTestId("hum-notes").getAttribute("data-midi")).split(" ").map(Number);
  const got = midi.map((m) => m % 12);
  const inOrder = lcs(got, WANT);
  const wav = wavStats(await save(/Instrument WAV/, `/tmp/hum_${tag}_out.wav`));
  const mid = new tonejs.Midi(await save(/^MIDI$/, `/tmp/hum_${tag}_out.mid`));
  const midNotes = mid.tracks.flatMap((t) => t.notes.map((n) => n.midi));
  const run = {
    instrument: label,
    detected: midi.map((m) => NAMES[m % 12] + (Math.floor(m / 12) - 1)).join(" "),
    detectedCount: midi.length,
    correctInOrder: `${inOrder}/28`,
    wav: { ...wav, seconds: +wav.seconds.toFixed(3), rms: +wav.rms.toFixed(4) },
    midi: { notes: midNotes.length, program: mid.tracks[0].instrument.number, sameAsDetected: midNotes.join(" ") === midi.join(" ") },
    status: await status.textContent(),
  };
  const ok = inOrder >= 26 && Math.abs(wav.seconds - 16) < 0.25 && wav.rms > 0.01 && parseInt(wav.voicedSlots) >= 26 && run.midi.sameAsDetected && midNotes.length > 0;
  run.pass = ok;
  failed ||= !ok;
  out.runs.push(run);
  if (tag === "piano") {
    out.firstReadyS = (Date.now() - t0) / 1000;
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await sleep(2500);
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: SHOTS + "hum-1440.png", fullPage: true });
    await page.getByRole("button", { name: "Stop", exact: true }).click();
  }
}

await page.setViewportSize({ width: 390, height: 844 });
await sleep(400);
await page.screenshot({ path: SHOTS + "hum-390.png", fullPage: true });

// Add a band: the instrument WAV lands in Render a file
await page.setViewportSize({ width: 1440, height: 900 });
await page.getByRole("button", { name: "Add a band with MRT3" }).click();
await sleep(300);
const sel = await page.getByRole("tab", { selected: true }).textContent();
const renderPanel = (await panel.textContent()) ?? "";
out.addBand = { selectedTab: sel?.trim(), fileShown: /hum-violin\.wav/.test(renderPanel), inputSeconds: renderPanel.match(/([\d.]+) s input/)?.[1] };
failed ||= out.addBand.selectedTab !== "Render a file" || !out.addBand.fileShown || out.addBand.inputSeconds !== "16.0";

out.consoleErrors = errors;
failed ||= errors.length > 0;
console.log(JSON.stringify(out, null, 1));
await browser.close();
process.exit(failed ? 1 : 0);
