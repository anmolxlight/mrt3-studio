# MRT3 Studio protocol (backend on Modal)

Base URL: `$NEXT_PUBLIC_MRT_URL` (https, e.g. `https://anmolxlight--mrt3-studio-studio-web.us-east.modal.run`).
Backend scales to zero. First request after idle cold-starts an A100 and loads a 9.5 GB model: **60-150 s**.
Only ONE streaming session per GPU at a time (up to 3 GPUs). Sessions hard-capped at 15 min.

## HTTP
- `GET /health` -> `{"ok": true, "gpu": "NVIDIA A100-SXM4-40GB", "busy": false}`. Hangs until container is up (wake-up call). Use fetch with a long timeout (180 s) and show a warm-up state.
- `GET /presets` -> `[{"title": "70s Funk", "roles": ["bass","drums"]}, ...]` (44 presets). `roles` = the roles that preset was designed for (may be empty).
- `POST /style-audio` multipart field `file` (any audio, <=20 MB, first 30 s used) -> `{"tokens": [12 ints]}`. Use as style `{"tokens": [...]}`.

## WebSocket `wss://.../ws`
Audio format both directions: **48 kHz, stereo, int16 little-endian, interleaved**. Frame = 1920 samples = 40 ms.

Server -> client, first message: `{"type":"ready","gpu":"...","sample_rate":48000,"frame":1920}`
or `{"type":"busy"}` then close (GPU taken; tell the user and offer retry).

Client -> server:
- binary: raw PCM chunk (any length, multiple of 4 bytes). For live, send every ~40 ms (1920 frames).
- `{"type":"config", ...any subset...}` at any time, applies to the next generated frame (live steering):
  - `style`: `{"preset": "70s Funk"}` | `{"text": "flute"}` | `{"tokens": [..12 ints..]}` | `null` (unconditioned)
  - `role`: one of `"bass","drums","other","bass+drums","bass+other","drums+other","bass+drums+other"` or `null` (auto)
  - `temperature` (0.05-3, default 1.0), `top_k` (1-1024, default 30)
  - `cfg_style` (-1..4, default 1.4, "follow prompt"), `cfg_audio` (0..2, default 0.6, "follow input"), `cfg_role` (-1..4, default 3.6, "stick to role")
- `{"type":"flush"}`: end of input. Server pads and finishes, then sends `done`.
- `{"type":"stop"}`: end session immediately.

Server -> client:
- binary: `[uint32 LE start_sample][int16 stereo PCM...]`. `start_sample` = index in the OUTPUT timeline (output sample i corresponds to input sample i: the model's output for input frame k is frame k). Output is 1 frame behind input inherently; play it as it arrives.
- `{"type":"configured","params":{...}}` after each config.
- `{"type":"stats","frames":N,"enc_ms":..,"lm_ms":..,"dec_ms":..,"frame_ms":..,"backlog":frames_waiting,"gpu":"..."}` ~2x/s. `frame_ms < 40` = keeping up with real time. `backlog` > 0 = falling behind.
- `{"type":"done","stats":{...}}` after flush completes.
- `{"type":"error","message":"..."}`.

## Real-time notes for the frontend
- Mic capture: AudioWorklet at 48 kHz (`new AudioContext({sampleRate:48000, latencyHint:"interactive"})`), `getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}})`. Mono mic -> duplicate to stereo. Batch to 1920-frame chunks.
- Playback: schedule received chunks on a jitter buffer (~150-250 ms target, user adjustable) via an AudioWorklet ring buffer or scheduled AudioBufferSourceNodes. Network RTT (India -> US Modal) ~250-300 ms adds on top, so total live lag ~0.4-0.6 s. Be honest in UI: show measured round-trip lag.
- Headphones required in live mic mode, else the model hears itself.
- File mode: decode the file with `decodeAudioData` at 48 kHz, send as fast as the socket allows (chunks of ~0.5 s), collect output by start_sample into a buffer, show progress (output samples / input samples), then allow playback of input / output / mix with an offset slider and WAV download.
- "Jam to a track" mode: play an uploaded track locally through the speakers AND stream it to the model at real-time pace, playing the accompaniment back in sync (delay the local track playback by the measured lag so they line up). This is the most impressive demo and needs no headphones.
