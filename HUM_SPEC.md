# Build: "Hum to instrument" tab for MRT3 Studio

Project: `/home/ubuntu/mrt3-studio/web` (Next.js 15, TS, Tailwind v4, @ui-sdk/react, @phosphor-icons/react, Geist).
Read `components/Studio.tsx`, `components/Controls.tsx`, `lib/engine.ts`, `app/globals.css` first and REUSE their patterns,
tokens, button classes, tabs, file pickers and WAV encoder. Match the existing look exactly (dark, one orange accent #ff7a1a,
hairlines, Geist Mono for numbers). No em/en dashes, no emojis, plain short copy.

## What it does
User hums, sings or whistles a tune (record from mic or upload a file), picks an instrument, and gets the SAME melody back
played on that instrument. Optional: send the result to MRT3 to add a band.

## How (all in the browser, no new backend, no GPU)
1. Transcribe: `@spotify/basic-pitch` (TF.js, runs client-side; model files must be served from `public/` or its CDN path,
   make sure it works in the production build). Resample input to 22050 Hz mono as Basic Pitch expects.
   Use `outputToNotesPoly` + `addPitchBendsToNoteEvents` + `noteFramesToTime` (or current equivalent API).
   Humming is MONOPHONIC: after transcription, keep one note at a time (drop overlaps, keep the loudest/longest), merge
   tiny gaps, drop notes shorter than the min-length setting. This step decides quality, do it carefully.
2. Play back with real instrument samples: `smplr` (SplendidGrandPiano for piano; `Soundfont` for others).
   Instruments: Grand piano, Electric piano, Strings, Violin, Cello, Flute, Clarinet, Trumpet, Saxophone,
   Acoustic guitar, Nylon guitar, Marimba, Synth lead. Show a loading state while samples download.
3. Controls: instrument, octave shift (-2..+2), transpose semitones (-12..+12), sensitivity (onset threshold), min note length,
   "Snap to scale" toggle with auto-detected key (simple Krumhansl key estimate over note durations) that moves off-key notes
   to the nearest in-key pitch, tempo-free (keep the user's timing).
4. Show a piano roll (canvas) of the detected notes over time with the original audio waveform underneath, playhead during play.
   Clicking a note plays it.
5. Playback: Play / Stop, listen to Original / Instrument / Both.
6. Export: WAV of the instrument part (render via OfflineAudioContext if smplr supports it; otherwise record the live
   output with MediaRecorder or an AudioWorklet tap, but WAV must be correct length and non-silent) and a MIDI file
   (`@tonejs/midi`).
7. "Add a band with MRT3": button that takes the rendered instrument WAV as the input of the existing Render-a-file flow
   (switch to that tab with the file preloaded). Reuse existing code, don't duplicate the render logic.
8. Record from mic: reuse existing mic code if possible, simple Record / Stop with a level meter and a 30 s cap.

Tab label: "Hum to instrument". Put it as the FIRST tab (it needs no GPU, so it works even while the GPU is waking up).
It must not depend on the GPU being Ready.

## Done means (all required, report each with evidence)
- `npm run build`, `npx tsc --noEmit`, `npm run lint` exit 0.
- Playwright (already installed, chromium works on this ARM box) against `npm run start` on port 3311:
  upload `/tmp/hum.wav` (a synthetic hummed "Twinkle Twinkle": MIDI notes
  60,60,67,67,69,69,67,_,65,65,64,64,62,62,60,_ repeated twice, 0.5 s per slot, `_` = silence),
  pick Grand piano, assert the detected note sequence matches that melody (pitch classes, allow octave errors, require
  >= 26 of 28 notes correct and in order), export WAV and MIDI, assert the WAV is ~16 s and non-silent
  (RMS > 0.01) and the MIDI has the notes. Save the WAV to `/tmp/hum_piano_out.wav`.
  Repeat with Violin. Print the detected sequence.
- Screenshots of the new tab at 1440x900 and 390x844 into `web/screens/` (hum-1440.png, hum-390.png). Look at them
  and fix layout or contrast issues.
- Existing e2e `scripts/e2e.mjs` still passes (it uses tabs by name; update it only if the new first tab breaks it).
- Update `web/README.md` with one short section.
- Do NOT deploy. Do NOT touch `backend/`. Do NOT ask questions. Commit nothing.
