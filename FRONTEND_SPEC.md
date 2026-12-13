# Build: MRT3 Studio frontend

Read `PROTOCOL.md` in this folder first. It is the exact backend contract. The backend is LIVE at
`https://anmolxlight--mrt3-studio-studio-web.us-east.modal.run` (test against it for real; it scales to zero, first call takes ~30 s).
`backend/test_ws.py` is a working Python client you can read for the exact byte format.

Build a Next.js 15 (App Router, TypeScript, Tailwind v4) app in `./web` that is a polished, real-time instrument UI for
Google's Magenta RealTime 3 (an audio-to-audio model that listens to your music and plays along: bass, drums or other).
Backend URL via `NEXT_PUBLIC_MRT_URL` with the URL above as fallback default.

## Design read
Pro audio tool for musicians and curious devs. Linear/Stripe-grade dark UI, calm and precise, like a high-end DAW plugin.
Dials: VARIANCE 4, MOTION 4 (motion only for state/feedback, meters and waveforms), DENSITY 6.
- Dark only, off-black zinc base (#0a0a0b-ish surfaces, 1px hairline borders), ONE accent (a single saturated hue, e.g. electric
  lime or signal orange, pick one and lock it). No purple/blue AI glow, no glassmorphism, no gradients blobs, no emojis, no em dashes anywhere.
- Font: Geist + Geist Mono via `next/font` (package `geist`). Mono + tabular-nums for every number/meter.
- Icons: `@phosphor-icons/react` only.
- Components: use `@ui-sdk/react` (+ `@ui-sdk/core`) for sliders, select, tabs, toggle/switch, dialog, tooltip where it fits.
  Docs ship inside the package: read `node_modules/@ui-sdk/react/docs/llms.txt` first, then only the pages you need.
  Put `@layer ui-sdk;` at the top of globals.css above `@import "tailwindcss"`. Style from `data-*` state attributes.
  If a ui-sdk component blocks you for > 15 min, fall back to a native element with correct ARIA, but try first.
- Respect `prefers-reduced-motion`. WCAG AA contrast. Keyboard: Space = start/stop, every control reachable and labeled.
- Mobile works (single column) but desktop is the main target.

## Must-have features (all model functionality, easy to reach)
1. **Connection/warm-up state**: on load call `/health` (180 s timeout). Show a clear "Waking GPU (about 30 s)" state with elapsed
   timer, then "Ready, A100". Handle `busy` (another user is jamming: show it and a Retry). Never a blank screen.
2. **Three modes** (tabs):
   - **Live (mic/line-in)**: pick input device (enumerateDevices), input gain, monitor toggle, headphones warning. Start/Stop.
   - **Jam to a track**: upload audio file, it plays locally AND streams to the model at real-time pace; accompaniment plays
     in sync (delay the local track by the measured lag so they line up). No headphones needed.
   - **Render a file**: upload, send as fast as possible, progress bar, then player with Input / Accompaniment / Mix toggles,
     a mix balance slider, and WAV download of accompaniment and mix. Show render speed (x real time).
3. **Controls panel (live-steerable, every change sends a `config` message immediately, debounced ~80 ms for sliders)**:
   - Style source: Preset grid/list (44 from `/presets`, searchable, show their roles as small tags), Text prompt input,
     or Audio clip (upload to `/style-audio`, then use returned tokens), or None.
   - Role: Auto, Bass, Drums, Other, and the combos (bass+drums etc). Picking a preset may suggest its roles but must not force them.
   - Guidance sliders with plain-language labels: "Follow style" (cfg_style -1..4, 1.4), "Follow input" (cfg_audio 0..2, 0.6),
     "Stick to role" (cfg_role -1..4, 3.6). Sampling: Temperature (0.05..3, 1.0), Top-k (1..1024, 30). Reset to defaults.
   - Output volume, input volume.
4. **Real-time visuals** (the heart of it, must be smooth 60 fps via requestAnimationFrame + canvas, never React state per frame):
   - Two scrolling waveform lanes (Input, Model output) on a shared time axis, plus level meters (peak + RMS, dBFS).
   - Live telemetry strip: GPU name, ms per 40 ms frame (green if < 40 = real-time, accent warning if not), backlog frames,
     measured end-to-end lag (ms), jitter buffer fill, session time left (15 min cap), connection state.
5. **Playback engine**: AudioContext at 48 kHz, `latencyHint: "interactive"`. Mic capture via AudioWorklet (worklet file in
   `public/`), send 1920-sample int16 stereo chunks. Output via an AudioWorklet ring buffer (jitter buffer, target ~200 ms,
   user-adjustable 80-600 ms) keyed by the server's `start_sample`, fill silence on underrun, count underruns in telemetry.
   Measure lag: time from sending input sample N to playing output sample N.
6. Session timer and a clean Stop. On socket close/error: clear message + reconnect button. Release mic on stop.
7. Small "About" dialog: what the model is (Magenta RealTime 3 by Google DeepMind, 2.3B params, 48 kHz stereo, 40 ms frames,
   CC-BY 4.0 weights), links to the HF model card and GitHub, and that it runs on a cloud A100 that sleeps when idle.

## Copy rules
Plain words, short. No marketing fluff, no em dashes, no "unleash/elevate/seamless". Product name: "MRT3 Studio".

## Done means
- `npm run build` passes with zero type errors, `npx tsc --noEmit` clean, `npm run lint` clean.
- You actually ran it (`npm run start`) and used Playwright (install `playwright` + chromium if missing, chromium works on this
  ARM Linux box) to: load the page, wait for Ready against the LIVE backend, run **Render a file** with `/tmp/mrt_in.wav`
  end to end (output must be non-silent), and take screenshots of each tab at 1440x900 and 390x844 into `./web/screens/`.
  For live mic you cannot test real audio here: use Chromium's `--use-fake-device-for-media-stream
  --use-fake-ui-for-media-stream` to at least verify Live mode connects, streams, and shows telemetry for ~10 s.
- Write `web/README.md` (short: what it is, env var, run commands).
- Do NOT deploy. Do NOT ask questions. Do not touch `backend/`.
