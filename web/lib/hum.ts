// Hum to instrument: Basic Pitch transcription, monophonic cleanup, key snap, sample playback, export.
import { BasicPitch, addPitchBendsToNoteEvents, noteFramesToTime, outputToNotesPoly } from "@spotify/basic-pitch";
import { Scheduler, Soundfont, SplendidGrandPiano, renderOffline } from "smplr";
import { Midi } from "@tonejs/midi";

export type Note = { start: number; dur: number; midi: number; amp: number };
// env: RMS of the input per model frame (256 samples at 22050 Hz)
export type Raw = { frames: number[][]; onsets: number[][]; contours: number[][]; env: Float32Array };
export type Key = { tonic: number; minor: boolean };

export const INSTRUMENTS = [
  { id: "piano", label: "Grand piano", program: 0 },
  { id: "electric_piano_1", label: "Electric piano", program: 4 },
  { id: "string_ensemble_1", label: "Strings", program: 48 },
  { id: "violin", label: "Violin", program: 40 },
  { id: "cello", label: "Cello", program: 42 },
  { id: "flute", label: "Flute", program: 73 },
  { id: "clarinet", label: "Clarinet", program: 71 },
  { id: "trumpet", label: "Trumpet", program: 56 },
  { id: "alto_sax", label: "Saxophone", program: 65 },
  { id: "acoustic_guitar_steel", label: "Acoustic guitar", program: 25 },
  { id: "acoustic_guitar_nylon", label: "Nylon guitar", program: 24 },
  { id: "marimba", label: "Marimba", program: 12 },
  { id: "lead_2_sawtooth", label: "Synth lead", program: 81 },
];

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const pc = (m: number) => ((m % 12) + 12) % 12;
export const noteName = (m: number) => `${NAMES[pc(m)]}${Math.floor(m / 12) - 1}`;
export const keyName = (k: Key) => `${NAMES[k.tonic]} ${k.minor ? "minor" : "major"}`;
const velocity = (amp: number) => Math.round(60 + 50 * Math.min(1, amp));

let model: BasicPitch | null = null;

// Basic Pitch wants 22050 Hz mono; an OfflineAudioContext resamples and downmixes in one pass.
export async function transcribe(buf: AudioBuffer, onProgress: (p: number) => void): Promise<Raw> {
  const off = new OfflineAudioContext(1, Math.ceil(buf.duration * 22050), 22050);
  const src = new AudioBufferSourceNode(off, { buffer: buf });
  src.connect(off.destination);
  src.start();
  const mono = (await off.startRendering()).getChannelData(0);
  const env = new Float32Array(Math.ceil(mono.length / HOP));
  for (let k = 0; k < env.length; k++) {
    let s = 0;
    const a = Math.max(0, (k - 1) * HOP);
    const b = Math.min(mono.length, (k + 1) * HOP);
    for (let i = a; i < b; i++) s += mono[i] * mono[i];
    env[k] = Math.sqrt(s / Math.max(1, b - a));
  }
  model ??= new BasicPitch("/basic-pitch/model.json");
  const raw: Raw = { frames: [], onsets: [], contours: [], env };
  await model.evaluateModel(
    mono,
    (f, o, c) => {
      raw.frames.push(...f);
      raw.onsets.push(...o);
      raw.contours.push(...c);
    },
    onProgress,
  );
  return raw;
}

const HOP = 256;
const FRAME_S = HOP / 22050;
const LEGATO_GAP = 0.03;
const SAME_PITCH_GAP = 0.1;
const DIP = 0.4;

// Humming is one note at a time. Basic Pitch is polyphonic, so it also reports harmonics and ghost notes,
// and it splits held notes on vibrato wobbles. Same-pitch runs are joined, then re-split where the
// loudness really dips (a re-sung note), which vibrato never does.
export function toNotes(raw: Raw, onsetThresh: number, minLen: number): Note[] {
  const events = noteFramesToTime(addPitchBendsToNoteEvents(raw.contours, outputToNotesPoly(raw.frames, raw.onsets, onsetThresh, 0.3, 5)));
  const notes = events.map((e) => {
    // bends are in 1/3 semitone bins; a median 2+ bins off means the contour sits on the next semitone
    const b = [...(e.pitchBends ?? [0])].sort((x, y) => x - y);
    const med = b[b.length >> 1] ?? 0;
    return { start: e.startTimeSeconds, dur: e.durationSeconds, midi: e.pitchMidi + Math.round(med / 3), amp: e.amplitude };
  });

  // strongest first: a note survives unless it mostly overlaps a stronger kept one
  const kept: Note[] = [];
  for (const n of [...notes].sort((a, b) => b.amp * b.dur - a.amp * a.dur)) {
    const clash = kept.some((k) => Math.min(k.start + k.dur, n.start + n.dur) - Math.max(k.start, n.start) > 0.3 * Math.min(k.dur, n.dur));
    if (!clash) kept.push(n);
  }
  kept.sort((a, b) => a.start - b.start);

  const runs: Note[] = [];
  for (const n of kept) {
    const p = runs[runs.length - 1];
    if (p) {
      const gap = n.start - (p.start + p.dur);
      if (p.midi === n.midi && gap < SAME_PITCH_GAP) {
        p.dur = n.start + n.dur - p.start;
        p.amp = Math.max(p.amp, n.amp);
        continue;
      }
      if (gap < LEGATO_GAP) p.dur = n.start - p.start;
    }
    runs.push({ ...n });
  }

  const out: Note[] = [];
  const minF = Math.max(1, Math.round(minLen / FRAME_S));
  const split = (n: Note) => {
    const s = Math.round(n.start / FRAME_S);
    const e = Math.min(raw.env.length - 1, Math.round((n.start + n.dur) / FRAME_S));
    let best = -1;
    let depth = DIP;
    // ponytail: O(frames^2) per note, fine for 30 s takes
    for (let i = s + minF; i <= e - minF; i++) {
      let lp = 0;
      let rp = 0;
      for (let j = s; j <= i; j++) lp = Math.max(lp, raw.env[j]);
      for (let j = i; j <= e; j++) rp = Math.max(rp, raw.env[j]);
      const r = raw.env[i] / (Math.min(lp, rp) || 1);
      if (r < depth) [depth, best] = [r, i];
    }
    if (best < 0) return void out.push(n);
    const t = best * FRAME_S;
    split({ ...n, dur: t - n.start });
    split({ ...n, start: t, dur: n.start + n.dur - t });
  };
  runs.forEach(split);
  return out.filter((n) => n.dur >= minLen);
}

// Krumhansl-Kessler profiles, correlated against time spent on each pitch class.
const MAJOR_P = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_P = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MAJOR = [0, 2, 4, 5, 7, 9, 11];
const MINOR = [0, 2, 3, 5, 7, 8, 10];

function corr(a: number[], b: number[]) {
  const ma = a.reduce((s, v) => s + v, 0) / 12;
  const mb = b.reduce((s, v) => s + v, 0) / 12;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < 12; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return num / Math.sqrt(da * db || 1);
}

export function estimateKey(notes: Note[]): Key {
  const w = Array(12).fill(0);
  notes.forEach((n) => (w[pc(n.midi)] += n.dur));
  let best = { tonic: 0, minor: false, r: -Infinity };
  for (const minor of [false, true])
    for (let t = 0; t < 12; t++) {
      const prof = minor ? MINOR_P : MAJOR_P;
      const r = corr(w, w.map((_, i) => prof[pc(i - t)]));
      if (r > best.r) best = { tonic: t, minor, r };
    }
  return { tonic: best.tonic, minor: best.minor };
}

// Off-key notes always sit a semitone from an in-key one; ties go down.
export function snap(midi: number, k: Key) {
  const inKey = (m: number) => (k.minor ? MINOR : MAJOR).includes(pc(m - k.tonic));
  return inKey(midi) ? midi : inKey(midi - 1) ? midi - 1 : midi + 1;
}

export function makeInstrument(ctx: BaseAudioContext, id: string, destination?: AudioNode, scheduler?: Scheduler) {
  return id === "piano" ? new SplendidGrandPiano(ctx, { destination, scheduler }) : new Soundfont(ctx, { instrument: id, destination, scheduler });
}

export async function renderPart(id: string, notes: Note[], duration: number) {
  const r = await renderOffline(
    async (ctx) => {
      // the default 200 ms lookahead relies on setInterval, which an offline render outruns: dispatch every note now
      const inst = makeInstrument(ctx, id, undefined, new Scheduler(ctx, { lookaheadMs: (duration + 1) * 1000 }));
      await inst.ready;
      for (const n of notes) inst.start({ note: n.midi, time: n.start, duration: n.dur, velocity: velocity(n.amp) });
    },
    { duration, sampleRate: 48000, channels: 2 },
  );
  // soundfonts differ a lot in level; bring every instrument to the same peak
  const b = r.audioBuffer;
  let pk = 0;
  for (let c = 0; c < b.numberOfChannels; c++) for (const v of b.getChannelData(c)) pk = Math.max(pk, Math.abs(v));
  if (pk > 0) for (let c = 0; c < b.numberOfChannels; c++) b.getChannelData(c).forEach((v, i, a) => (a[i] = (v * 0.8) / pk));
  return b;
}

export function midiFile(notes: Note[], program: number, name: string) {
  const midi = new Midi();
  const t = midi.addTrack();
  t.name = name;
  t.instrument.number = program;
  notes.forEach((n) => t.addNote({ midi: n.midi, time: n.start, duration: n.dur, velocity: velocity(n.amp) / 127 }));
  return new Blob([midi.toArray() as Uint8Array<ArrayBuffer>], { type: "audio/midi" });
}
