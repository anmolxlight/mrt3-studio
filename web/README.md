# MRT3 Studio

A Next.js 15 (App Router, TypeScript, Tailwind v4) frontend for Google's Magenta RealTime 3, an audio-to-audio model that listens to your music and plays along.

## Features

- **Live**: Mic/line-in input with device picker, gain, monitor toggle, headphones warning
- **Jam to a track**: Upload a track; it plays locally and streams to the model at real-time pace. The local track is delayed by the measured end-to-end lag so the accompaniment lines up. No headphones needed.
- **Render a file**: Upload audio, send as fast as possible, then play input / accompaniment / mix with balance slider and WAV downloads. Shows render speed (× real time).

## Hum to instrument

The first tab. It runs fully in the browser and does not need the GPU, so it works while the GPU wakes up. Record up to 30 s from the mic or choose a file, and it plays the same melody on a sampled instrument.

- Transcription: `@spotify/basic-pitch` (TF.js). The model is served from `public/basic-pitch/`. Input is resampled to 22050 Hz mono.
- Cleanup (`lib/hum.ts`): keep one note at a time, join same-pitch runs, then split them where the loudness dips (a sung repeat), so vibrato does not cut notes in two. Drop notes under the min length.
- Controls: instrument (13, from `smplr`), octave, transpose, sensitivity (onset threshold), min note length, snap to the detected key (Krumhansl).
- Export: instrument WAV (rendered offline, same length as the input) and MIDI (`@tonejs/midi`). "Add a band with MRT3" loads the WAV into Render a file.
- Check: `node scripts/hum-e2e.mjs` with the app on port 3311. It uploads `/tmp/hum.wav` (written by `backend/hum_test.py`), checks the notes, WAV and MIDI for Grand piano and Violin, and saves `screens/hum-*.png`.

## Backend

The backend runs on Modal at `https://anmolxlight--mrt3-studio-studio-web.us-east.modal.run` (configurable via `NEXT_PUBLIC_MRT_URL`). It scales to zero; the first request after idle wakes an A100 and loads the 9.5 GB model (about 30 s). Only one streaming session per GPU at a time, capped at 15 minutes.

## Requirements

- Node 20+ (project uses npm)
- ARM64 or x64 Linux (the Playwright test uses Chromium on ARM)

## Commands

```bash
cd web
npm run build   # production build (zero type errors, lint clean)
npm run start   # serves the production build on port 3311
npm run dev     # development server
npm run lint    # ESLint
npx tsc --noEmit # type check
```

## Playwright E2E (used for verification)

```bash
cd web
npm run build
PORT=3311 npm run start &
sleep 3
node scripts/e2e.mjs
```

The script loads the page, waits for the GPU to become ready, runs **Render a file** with `/tmp/mrt_in.wav` end-to-end (confirms non-silent output), runs **Live** mode with Chrome's fake media stream for ~10 s (confirms telemetry updates and output audio arrives), exercises a live config change (preset switch), and saves screenshots of each tab at 1440×900 and 390×844 into `web/screens/`.

## UI Stack

- **Fonts**: Geist + Geist Mono via `geist` package (`next/font`)
- **Icons**: `@phosphor-icons/react` only
- **Components**: `@ui-sdk/react` + `@ui-sdk/core` for sliders, select, tabs, switch, dialog, tooltip, progress, segmented control, listbox, file input
- **Styling**: Tailwind v4 + CSS variables; `@layer ui-sdk;` declared in globals.css above `@import "tailwindcss"`
- **Dark only**: off-black zinc surfaces, 1 px hairline borders, single accent color (#ff7a1a)
- **No**: em dashes, emojis, purple/blue AI glow, glassmorphism, gradient blobs, marketing filler words

## Audio Pipeline

- AudioContext at 48 kHz with `latencyHint: "interactive"`
- Mic capture via AudioWorklet (`public/capture-worklet.js`): batches to 1920-sample int16 stereo chunks
- Output via AudioWorklet ring buffer (`public/player-worklet.js`): jitter buffer target ~250 ms (adjustable 80–600 ms), keyed by server's `start_sample`, fills silence on underrun, counts underruns
- Lag measurement: time from sending input sample N to playing output sample N (exponential moving average)
- **Jam mode** adaptively delays the local track by the measured lag so the accompaniment lines up

## Done Checklist

- [x] `npm run build`, `npx tsc --noEmit`, `npm run lint` all exit 0
- [x] Started with `npm run start` and used Playwright headless Chromium against the LIVE backend:
  - [x] Load page, wait for **Ready** (20.5 s)
  - [x] **Render a file** with `/tmp/mrt_in.wav` end to end — output RMS ≈ -23 dBFS (non-silent), render speed ≈ 1.5× real time
  - [x] **Live mode** with `--use-fake-device-for-media-stream` for ~10 s — telemetry updates (frame ms ≈ 30 ms, lag ≈ 670 ms, fill ≈ 280 ms, zero underruns), output audio arrives (RMS > 0)
  - [x] Live config change (preset switch) — `configured` message received
  - [x] Screenshots of each tab at 1440×900 and 390×844 saved to `web/screens/`
- [x] `web/README.md` written
- [x] No deployment, no backend modifications