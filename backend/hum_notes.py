"""Hum -> real grand piano (Splendid Grand Piano MF samples, CC0) following the hum's notes and timing.
Notes come from the pYIN pitch curve (stable runs), not a note-guessing model.
Usage: [MIN_NOTE=0.15] python hum_notes.py in.wav out.wav [octave_shift] [piano|<FluidR3_GM name>]"""
import sys
import urllib.parse
import urllib.request
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
from scipy.ndimage import median_filter

src, dst = sys.argv[1], sys.argv[2]
OCT = int(sys.argv[3]) if len(sys.argv) > 3 else 0
INST = sys.argv[4] if len(sys.argv) > 4 else "piano"   # piano | acoustic_guitar_nylon | acoustic_guitar_steel | any FluidR3_GM name
GM = "https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/"
FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
SR, HOP = 48000, 480                       # 10 ms frames
BASE = "https://smpldsnds.github.io/sfzinstruments-splendid-grand-piano/samples/"
MF = {37: "C#1", 38: "D1", 40: "E1", 41: "F1", 43: "G1", 45: "A1", 47: "B1", 48: "C2", 50: "D2", 52: "E2",
      53: "F2", 55: "G2", 56: "G#2", 57: "A2", 58: "A#2", 59: "B2", 60: "C3", 62: "D3", 64: "E3", 65: "F3",
      67: "G3", 69: "A3", 71: "B3", 72: "C4"}
CACHE = Path.home() / ".cache/splendid-piano"
CACHE.mkdir(parents=True, exist_ok=True)


def sample(midi):
    """Piano: nearest MF sample, pitch-shifted. Other instruments: FluidR3_GM has every note, no shifting."""
    if INST != "piano":
        name = f"{FLAT[midi % 12]}{midi // 12 - 1}"
        f = CACHE / f"{INST}-{name}.mp3"
        if not f.exists():
            urllib.request.urlretrieve(f"{GM}{INST}-mp3/{name}.mp3", f)
        y, _ = librosa.load(f, sr=SR, mono=False)
        y = np.atleast_2d(y).T
        y = np.repeat(y, 2, 1) if y.shape[1] == 1 else y
        # mp3 files start with 10-30 ms of silence; cut it so every note lands on time
        a = np.abs(y).max(1)
        start = max(0, int(np.argmax(a > 0.05 * a.max())) - int(0.002 * SR))
        y = y[start:].copy()
        y[: int(0.002 * SR)] *= np.linspace(0, 1, int(0.002 * SR))[:, None]
        return y
    base = min(MF, key=lambda k: abs(k - midi))
    f = CACHE / f"MF {MF[base]}.ogg"
    if not f.exists():
        urllib.request.urlretrieve(BASE + urllib.parse.quote(f"MF {MF[base]}.ogg"), f)
    y, sr = sf.read(f, dtype="float32", always_2d=True)
    y = librosa.resample(y.T, orig_sr=sr, target_sr=SR).T
    ratio = 2 ** ((midi - base) / 12)
    idx = np.arange(0, len(y) - 1, ratio)
    return np.stack([np.interp(idx, np.arange(len(y)), y[:, c]) for c in range(y.shape[1])], 1)


# 1) pitch curve
y, _ = librosa.load(src, sr=SR, mono=True)
f0, voiced, _ = librosa.pyin(y, fmin=60, fmax=900, sr=SR, frame_length=4096, hop_length=HOP)
m = librosa.hz_to_midi(f0)
ok = voiced & ~np.isnan(m)
tune = float(np.angle(np.mean(np.exp(2j * np.pi * m[ok]))) / (2 * np.pi))
m = m - tune
q = np.where(ok, np.round(median_filter(np.nan_to_num(m), size=9)), -1).astype(int)

# 2) stable runs -> notes (>= 120 ms), bridge blips <= 60 ms inside a held note
notes, i = [], 0
while i < len(q):
    j = i
    while j < len(q) and q[j] == q[i]:
        j += 1
    if q[i] > 0 and (j - i) * HOP / SR >= 0.12:
        if notes and notes[-1][0] == q[i] and i * HOP / SR - notes[-1][2] <= 0.06:
            notes[-1][2] = j * HOP / SR
        else:
            notes.append([int(q[i]), i * HOP / SR, j * HOP / SR])
    i = j
# drop outliers > 10 semitones from both neighbours (squeaks)
notes = [n for k, n in enumerate(notes)
         if not (0 < k < len(notes) - 1 and abs(n[0] - notes[k - 1][0]) > 10 and abs(n[0] - notes[k + 1][0]) > 10)]
# plucked instruments: glide/wobble blips become audible fumbles, so drop them and re-join split notes
MIN = float(__import__("os").environ.get("MIN_NOTE", "0"))          # e.g. 0.15 for bass
ROLL = float(__import__("os").environ.get("ROLL", "0"))             # e.g. 10 for xylophone
if MIN:
    notes = [n for n in notes if n[2] - n[1] >= MIN]
    merged = []
    for n in notes:
        if merged and merged[-1][0] == n[0] and n[1] - merged[-1][2] <= 0.25:
            merged[-1][2] = n[2]
        else:
            merged.append(n)
    notes = merged

# 3) render with real piano samples, velocity from hum loudness
rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=HOP)[0]
out = np.zeros((len(y) + 3 * SR, 2), np.float32)
for p, t0, t1 in notes:
    s = sample(p + 12 * OCT)
    a, b = int(t0 * SR), int(t1 * SR)
    hold = min(len(s), (b - a) + int(0.35 * SR))           # release tail
    env = np.ones(hold, np.float32)
    rel = min(int(0.3 * SR), hold)
    env[-rel:] = np.linspace(1, 0, rel)
    vel = 0.55 + 0.45 * float(np.clip(rms[int(t0 * SR / HOP):int(t1 * SR / HOP)].mean() / (rms.max() + 1e-9) * 1.6, 0, 1))
    out[a:a + hold] += vel * s[:hold] * env[:, None]
    # ROLL=<hits/s>: short-decay instruments (xylophone, marimba) re-strike notes longer than 0.5 s, like a real player
    if ROLL and t1 - t0 > 0.5:
        for k, t in enumerate(np.arange(t0 + 1 / ROLL, t1 - 0.05, 1 / ROLL)):
            r = int(t * SR)
            n = min(len(s), int(0.35 * SR), len(out) - r)
            accent = 0.8 if k % 2 else 0.7                       # alternate mallets, slightly softer than the first hit
            out[r:r + n] += accent * vel * s[:n] * np.linspace(1, 0, n)[:, None] ** 0.5
out = out[: len(y) + SR]
out = out / (np.abs(out).max() + 1e-9) * 0.85
sf.write(dst, out, SR)
names = [librosa.midi_to_note(n[0] + 12 * OCT) for n in notes]
print(f"tuning {tune:+.2f} st, {len(notes)} notes:", " ".join(f"{nm}({t1 - t0:.1f}s)" for nm, (_, t0, t1) in zip(names, notes)))
