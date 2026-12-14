# Hum to Music: how it works and how to run it

This guide explains how a hummed voice note becomes a piano, guitar, bass, flute or trumpet track, and how an AI model can add a band part on top. Every step is a normal Python script. No chat model (Claude, GPT or any other) is needed to run it, and no AI API key changes the result.

Code: `backend/` in https://github.com/anmolxlight/mrt3-studio

---

## 1. Does this depend on Claude Opus or an API key?

No.

The chat assistant (Claude Opus here) only did two things: wrote the scripts and chose the settings. The music itself comes from these scripts and tools:

| Step | What does the work | Needs an AI API key? | Same input gives the same output? |
|---|---|---|---|
| Read the pitch of your hum | `librosa` (pYIN pitch tracker), runs on CPU | No | Yes |
| Make notes, fix tuning, pick octave | Plain Python math | No | Yes |
| Piano, guitar, bass sound | Free recorded samples downloaded from GitHub | No | Yes |
| Flute, trumpet sound | Math (stacked sine waves), fixed random seed | No | Yes |
| Add a band part (bass, drums) | Magenta RealTime 3 (MRT3) model on a Modal GPU, fixed seed 0 | No AI key. Only a Modal account to host the GPU | Yes, apart from tiny GPU rounding you cannot hear |

**Tested:**
- The CPU steps (trumpet, piano, guitar, bass guitar) were byte for byte identical on every run.
- MRT3 on the GPU gave byte-identical files on most runs, including a run done by a different assistant (Groq gpt-oss-120b). Once, right after the GPU started up, the file differed by at most 10 out of 32767 per sample. That is 78 dB quieter than the music, so nobody can hear it. It comes from tiny rounding differences in GPU math, not from the assistant or the API key.

If you give these steps to a different chat assistant, it should get the same audio, as long as it runs these scripts with the same settings. A different assistant that writes its own new code will get different results, so point it at these scripts.

What can change the output:
- Different settings (octave, min note length, prompt, temperature).
- Different library versions (librosa, numpy). Pin them, see section 9.
- MRT3 with a different seed or a different GPU type can give a slightly different take.

---

## 2. The big picture

```
your voice note (.mp3 / .wav)
        |
        v
[1] convert to 48 kHz WAV (ffmpeg)
        |
        v
[2] pitch tracker (pYIN): your pitch every 10 ms  -->  a pitch curve
        |
        v
[3] fix tuning: shift the whole curve so it sits on real notes
        |
        +----------------------------+-----------------------------+
        v                            v                             |
   PATH A: "notes"              PATH B: "follow"                   |
   real recorded samples        math-made sound                    |
   piano, guitar, bass          flute, trumpet                     |
   (hum_notes.py)               (hum_follow.py)                    |
        |                            |                             |
        +-------------+--------------+                             |
                      v                                            |
              your melody track (.wav)                             |
                      |                                            |
                      v                                            |
[optional] MRT3 listens to it and writes a bass or drum part (mrt_part.py)
                      |
                      v
              mix with ffmpeg  -->  final .mp3
```

Which path to use:

| Path | Good for | How it sounds | Weak point |
|---|---|---|---|
| **A: notes** | Piano, guitar, bass, any instrument with clear separate notes | Real instrument, very natural | Each note is fixed. Slides in your voice are lost. |
| **B: follow** | Flute, trumpet, violin-like lines | Keeps every slide and wobble of your voice | A bit synthetic, because the sound is made from math |

---

## 3. Setup (once)

You need Linux or a Mac, Python 3.11+, `ffmpeg`, and `uv`.

```bash
git clone https://github.com/anmolxlight/mrt3-studio
cd mrt3-studio/backend
uv venv .venv
uv pip install --python .venv/bin/python librosa numpy scipy soundfile websockets
```

Only for the optional MRT3 band step, deploy the GPU server once (needs a Modal account):

```bash
pip install modal && modal setup     # log in to Modal
modal deploy app.py                  # prints your server URL
```

Then put your URL in `mrt_part.py` (the `URL = "wss://.../ws"` line).

---

## 4. Step by step: read the hum

These steps happen inside both `hum_notes.py` and `hum_follow.py`.

### Step 1. Convert the voice note

```bash
ffmpeg -y -i my_hum.mp3 -ar 48000 -ac 2 hum.wav
```

48 kHz is the rate everything else uses.

### Step 2. Track the pitch

`librosa.pyin` finds the pitch of your voice every 10 ms (5 ms in `hum_follow.py`). The result is a curve of numbers in MIDI note units: 60 = middle C, 61 = C sharp, and so on. A value like 60.4 means "a bit above C".

Settings used: `fmin=60 Hz`, `fmax=900 Hz` (600 in follow mode), `frame_length=4096`.

### Step 3. Fix the tuning

Most people hum a little sharp or flat for the whole clip. In one test hum, every note sat 0.43 of a semitone sharp, halfway between two keys. A note reader then flips between two neighbour notes and the result sounds choppy.

Fix: measure the average offset from the nearest note (a circular average, so +0.49 and -0.49 count as close), then shift the whole curve by that amount.

```python
offset = angle(mean(exp(2j * pi * midi))) / (2 * pi)
midi = midi - offset
```

The script prints the offset, for example `tuning +0.43 st`.

---

## 5. Path A: notes with real samples (`hum_notes.py`)

Use this for piano, guitar and bass.

### Step 4A. Turn the curve into notes

1. Round the smoothed curve to whole notes.
2. A **note** is a run of the same rounded pitch that lasts at least 0.12 s.
3. If the same note returns within 0.06 s, join it back into one note.
4. Drop squeaks: a note more than 10 semitones away from both neighbours.
5. Optional `MIN_NOTE` (use 0.15 for bass and guitar): drop notes shorter than that and join split notes again. When your voice slides between notes, the slide is read as tiny extra notes. On a plucked instrument each one becomes an extra pluck, so they must go.

### Step 5A. Pick the octave

| Instrument | Octave setting for a normal hum (around D4) |
|---|---|
| Piano, guitar | `0` (no change) |
| Bass guitar | `-1` (clear on phone speakers) or `-2` (deep, for good speakers) |
| Xylophone | `+1`, plus `ROLL=10` (see below) |
| Low hum (around E2) on piano or flute | `+2` |

### Step 6A. Play each note with a real recording

- **Piano:** Splendid Grand Piano, medium loudness samples, free (CC0), from `https://smpldsnds.github.io/sfzinstruments-splendid-grand-piano/samples/`. Not every note has a recording, so the nearest one is shifted up or down to the right pitch.
- **Everything else:** FluidR3 General MIDI sounds from `https://gleitz.github.io/midi-js-soundfonts/FluidR3_GM/<instrument>-mp3/<note>.mp3`. Every note has its own recording. Useful names: `acoustic_guitar_nylon`, `acoustic_guitar_steel`, `electric_guitar_clean`, `electric_bass_finger`, `acoustic_bass`, `violin`, `cello`, `flute`, `trumpet`, `alto_sax`, `marimba`.
- The script cuts the 10 to 30 ms of silence at the start of each recording. Without this, notes land late.
- Each note plays for as long as you hummed it, plus a 0.35 s fade at the end.
- Loudness follows how loud you hummed that note.
- Downloaded samples are kept in `~/.cache/splendid-piano/`.
- `ROLL=10` (optional): for instruments that die out fast, like xylophone (0.17 s) and marimba. Notes longer than 0.5 s are struck again 10 times a second, like a real player does. Without it, long held notes become silence.

### Commands

```bash
# piano
.venv/bin/python hum_notes.py hum.wav piano.wav 0

# nylon guitar
.venv/bin/python hum_notes.py hum.wav guitar.wav 0 acoustic_guitar_nylon

# bass guitar, one octave down, no fumbles
MIN_NOTE=0.15 .venv/bin/python hum_notes.py hum.wav bass.wav -1 electric_bass_finger
```

The script prints the notes it found, for example:
`14 notes: B2(0.2s) C#3(0.2s) B2(0.2s) D3(2.2s) ...`

---

## 6. Path B: follow the voice (`hum_follow.py`)

Use this for flute and trumpet, or when your hum slides a lot.

### Step 4B. Clean the curve

- Fill short gaps where you took a breath.
- Smooth wobble with a 75 ms median filter.
- Move the octave (`+2` for a low hum).

### Step 5B. Soft snap

Move each pitch 80% of the way to the nearest real note. It sounds in tune, but your slides stay in.

### Step 6B. Follow your loudness

Measure how loud you hum over time and use it as the volume, so your phrasing stays.

### Step 7B. Make the sound

- **Flute:** a main tone plus 3 soft higher tones, a little breath noise, and vibrato (5.2 per second).
- **Trumpet:** 12 stacked tones. The louder you hum, the more the high tones come up, which is what makes brass sound "brassy". Plus a short buzz on each attack and light vibrato.
- A small room echo (`WET=0.07`). Keep it low: a strong echo blurs the pitch. In a test, `0.25` dropped the pitch match from 98% to 58%.
- The random noise uses a fixed seed (0), so the same input always gives the same file.

### Commands

```bash
.venv/bin/python hum_follow.py hum.wav flute.wav 2 flute
.venv/bin/python hum_follow.py hum.wav trumpet.wav 2 trumpet
```

---

## 7. Optional: add a band part with MRT3 (`mrt_part.py`)

MRT3 (Magenta RealTime 3, by Google DeepMind) listens to your track 40 ms at a time and plays along. It does not copy your notes. It writes a new part that fits them.

```bash
.venv/bin/python mrt_part.py trumpet.wav mrt_bass.wav \
  '{"style":{"text":"warm funky electric bass"},"role":"bass","cfg_audio":1.0,"cfg_role":4.0}'
```

Settings:

| Setting | Meaning | Used here |
|---|---|---|
| `style.text` | What it should sound like | "warm funky electric bass" |
| `style.preset` | Or one of 44 built-in presets, for example "70s Funk" | - |
| `role` | Which part: `bass`, `drums`, `other`, or mixes like `bass+drums` | `bass` |
| `cfg_audio` | How closely it follows your track (0 to 2) | 1.0 |
| `cfg_role` | How strictly it sticks to the role (-1 to 4) | 4.0 |
| `cfg_style` | How strictly it follows the style (-1 to 4) | 1.4 (default) |
| `temperature`, `top_k` | How adventurous it is | 1.0, 30 (defaults) |

The server uses seed 0, so the same input and settings give the same output.

The script stops with an error if the output is silent.

Cost: the GPU (A100) costs about $2.50 an hour while running and turns off after 5 minutes idle. One 18 s clip takes about 20 s of GPU time, plus about 30 s to wake up if it was idle.

---

## 8. Mix and share

```bash
# melody alone, as mp3
ffmpeg -y -i trumpet.wav -b:a 192k trumpet.mp3

# melody + MRT3 bass, with a small low-end boost
ffmpeg -y -i trumpet.wav -i mrt_bass.wav -filter_complex \
  "[0]volume=0.7[a];[1]volume=1.4,bass=g=4:f=110[b];[a][b]amix=2:normalize=0,alimiter=limit=0.95" \
  -b:a 192k trumpet_bass.mp3

# check against your hum: play both together
ffmpeg -y -i hum.wav -i bass.wav -filter_complex \
  "[0]volume=0.55[a];[1]volume=1.0[b];[a][b]amix=2:normalize=0:duration=first" \
  -b:a 192k bass_plus_hum.mp3
```

---

## 9. Checks (do these every time)

Do not trust your ears alone. Run these checks before sharing a file.

1. **Pitch match.** Track the pitch of the output with pYIN and compare it with your hum. Shift by the octave you chose. Aim for **90% or more** of the time within 1 semitone. Results so far: trumpet 93%, piano 93%, guitar 94%, bass 92%.
2. **Note count.** For plucked instruments, count plucks with `librosa.onset.onset_detect`. It should equal the note count the script printed (bass test: 14 and 14).
3. **Not silent, not clipped.** Peak below 0.99, and RMS above 0.01.
4. **Same key** (MRT3 parts only). Estimate the key of the melody and the MRT3 part. They should match (test: both A-flat major).
5. **Same output twice.** Run twice and compare with `md5sum`. Both files should be identical.

Pin library versions so results stay the same over time:

```bash
.venv/bin/python -m pip freeze > requirements.lock   # or: uv pip freeze
```

---

## 10. Common problems

| Problem | Cause | Fix |
|---|---|---|
| Sounds choppy, notes flip back and forth | Hum sits between two notes | Tuning fix (step 3). Already in both scripts. |
| Muddy, rumbling piano or flute | Hum is very low | Octave `+2` |
| Extra short notes on guitar or bass | Voice slides read as notes | `MIN_NOTE=0.15` |
| High squeaks | Pitch tracker jumped an octave | Squeak filter (step 4A). Already in `hum_notes.py`. |
| Notes land slightly late | Silence at the start of each sample | Trim (step 6A). Already in `hum_notes.py`. |
| Melody unclear in follow mode | Too much echo | Keep `WET` at 0.07 or lower |
| MRT3 plays the wrong tune | That is by design: it plays along, it does not copy | Use path A or B for your melody, and MRT3 only for added parts |
| Long held note on guitar or bass fades out | Plucked strings fade | Re-pluck in a rhythm (not built yet) |

---

## 11. Giving this to another AI assistant

Paste this file and say:

> Use the scripts in `backend/` of https://github.com/anmolxlight/mrt3-studio. Do not write new audio code. Convert my voice note with ffmpeg, run `hum_notes.py` or `hum_follow.py` with the settings in this guide, run the checks in section 9, and send me the mp3.

Any assistant that can run Python and ffmpeg can do this. The model brand does not matter, because the scripts make the audio, not the model.
