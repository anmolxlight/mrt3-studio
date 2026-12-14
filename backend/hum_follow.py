"""Hum -> flute that follows the exact melody contour (tuning-corrected), not note-chopped.
Usage: python hum_follow.py in.wav out.wav [octaves] [flute|trumpet]"""
import sys

import librosa
import numpy as np
import soundfile as sf
from scipy.ndimage import median_filter
from scipy.signal import butter, sosfilt

src, dst = sys.argv[1], sys.argv[2]
OCT = int(sys.argv[3]) if len(sys.argv) > 3 else 2
INST = sys.argv[4] if len(sys.argv) > 4 else "flute"   # flute | trumpet
SR, HOP = 48000, 240                                   # 5 ms control rate
RNG = np.random.default_rng(0)                         # fixed seed: same input -> same output file

y, _ = librosa.load(src, sr=SR, mono=True)
f0, voiced, prob = librosa.pyin(y, fmin=60, fmax=600, sr=SR, frame_length=4096, hop_length=HOP)
midi = librosa.hz_to_midi(f0)

# 1) global tuning: the hum sits ~0.5 st between keys, which made note-based transcription flip-flop
ok = voiced & ~np.isnan(midi)
tune = float(np.angle(np.mean(np.exp(2j * np.pi * midi[ok]))) / (2 * np.pi))   # circular mean of cents offset
midi = midi - tune

# 2) clean contour: fill short unvoiced gaps, median-smooth wobble
m = midi.copy()
idx = np.arange(len(m))
m[~ok] = np.interp(idx[~ok], idx[ok], m[ok])
m = median_filter(m, size=15)                          # 75 ms

# 3) soft pitch correction: pull 80% toward nearest semitone (keeps glides, kills sour notes)
m = m + 0.8 * (np.round(m) - m) + 12 * OCT

# 4) loudness envelope from the hum (gates silence, keeps phrasing)
rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=HOP)[0][: len(m)]
env = np.clip((librosa.amplitude_to_db(rms, ref=np.max) + 38) / 32, 0, 1)
env *= median_filter(ok.astype(float), size=9)
env = np.convolve(env, np.ones(8) / 8, mode="same")    # 40 ms attack/release

# 5) flute synth at audio rate: breathy fundamental + soft odd/even harmonics + vibrato + breath noise
n = len(y)
t_ctl = np.arange(len(m)) * HOP
pitch = np.interp(np.arange(n), t_ctl, m)
amp = np.interp(np.arange(n), t_ctl, env)
tt = np.arange(n) / SR
pitch += (0.06 if INST == "trumpet" else 0.12) * np.sin(2 * np.pi * 5.2 * tt) * np.clip(amp * 1.5, 0, 1)   # vibrato on sustained notes
hz = 440 * 2 ** ((pitch - 69) / 12)
ph = 2 * np.pi * np.cumsum(hz) / SR
if INST == "trumpet":
    # brass: rich harmonics whose brightness rises with loudness, short "blat" on attacks
    bright = np.clip(amp, 0, 1)
    tone = sum((1 / k) * (bright ** (0.35 * (k - 1))) * np.sin(k * ph) for k in range(1, 13))
    attack = np.clip(np.diff(amp, prepend=0) * 400, 0, 1)
    tone = np.tanh(1.6 * tone) + 0.15 * attack * np.sin(3.01 * ph)
    noise = sosfilt(butter(2, [2000, 6000], btype="band", fs=SR, output="sos"), RNG.standard_normal(n))
    out = amp * (0.9 * tone + 0.02 * noise)
else:
    tone = np.sin(ph) + 0.28 * np.sin(2 * ph) + 0.12 * np.sin(3 * ph) + 0.04 * np.sin(4 * ph)
    noise = sosfilt(butter(2, [1500, 7000], btype="band", fs=SR, output="sos"), RNG.standard_normal(n))
    out = amp * (0.9 * tone + 0.06 * noise)
# room: short early reflections + tail
ir = np.zeros(int(1.2 * SR)); ir[0] = 1
for d, g in [(0.023, .35), (0.041, .28), (0.067, .2), (0.089, .15)]:
    ir[int(d * SR)] += g
ir[int(.1 * SR):] += 0.12 * RNG.standard_normal(len(ir) - int(.1 * SR)) * np.exp(-np.arange(len(ir) - int(.1 * SR)) / (0.35 * SR))
wet = np.convolve(out, ir)[:n] * float(__import__("os").environ.get("WET", "0.07"))
out = out + wet
out = out / (np.abs(out).max() + 1e-9) * 0.8
sf.write(dst, np.stack([out, out], 1), SR)

notes = np.round(m[env > 0.3]).astype(int)
print(f"tuning offset {tune:+.2f} st, octave +{OCT}, range {librosa.midi_to_note(notes.min())}-{librosa.midi_to_note(notes.max())}")
