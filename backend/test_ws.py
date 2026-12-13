"""End-to-end check against the deployed server: real-time paced stream + file-speed stream.
Usage: python test_ws.py <base_url> <input.wav>"""
import asyncio, json, struct, sys, time

import numpy as np
import soundfile as sf
import websockets

URL, WAV = sys.argv[1].rstrip("/"), sys.argv[2]
F = 1920


async def run(paced, seconds=12):
    y, sr = sf.read(WAV, dtype="float32", always_2d=True)
    assert sr == 48000
    y = y[: seconds * sr, :2]
    pcm = (y * 32767).astype("<i2")
    out = np.zeros((len(y) + 10 * F, 2), np.float32)
    got, stats, t0 = 0, [], time.time()
    async with websockets.connect(URL.replace("https", "wss") + "/ws", max_size=None, open_timeout=300) as ws:
        hello = json.loads(await ws.recv())
        assert hello["type"] == "ready", hello
        await ws.send(json.dumps({"type": "config", "style": {"text": "funk bass and drums"}, "role": "bass+drums"}))

        sent_at = {}

        async def send():
            for i in range(0, len(pcm), F):
                await ws.send(pcm[i:i + F].tobytes())
                sent_at[i + F] = time.time()
                if paced:  # clock-anchored pacing, no drift
                    await asyncio.sleep(max(0, t0 + (i + F) / 48000 - time.time()))
            await ws.send(json.dumps({"type": "flush"}))

        st = asyncio.create_task(send())
        lat = []
        while True:
            m = await ws.recv()
            if isinstance(m, bytes):
                start = struct.unpack("<I", m[:4])[0]
                a = np.frombuffer(m[4:], "<i2").reshape(-1, 2).astype(np.float32) / 32767
                out[start:start + len(a)] = a[: len(out) - start]
                got = max(got, start + len(a))
                end = (start + len(a)) // F * F
                if paced and end in sent_at:  # time from sending input up to sample `end` to receiving its output
                    lat.append(time.time() - sent_at[end])
            else:
                j = json.loads(m)
                if j["type"] == "stats":
                    stats.append(j)
                elif j["type"] == "done":
                    break
                elif j["type"] in ("error", "busy"):
                    raise SystemExit(j)
        await st
    el = time.time() - t0
    rms = float(np.sqrt((out[:got] ** 2).mean()))
    res = dict(paced=paced, in_s=len(y) / 48000, out_s=round(got / 48000, 2), wall_s=round(el, 2), rms=round(rms, 4),
               frame_ms=[s["frame_ms"] for s in stats][-3:], backlog_max=max((s["backlog"] for s in stats), default=0))
    if lat:
        res["lag_ms_p50"] = round(1000 * float(np.percentile(lat, 50)))
        res["lag_ms_p95"] = round(1000 * float(np.percentile(lat, 95)))
    print(json.dumps(res))
    assert rms > 0.005, "silent output"
    assert got >= len(y) - 2 * F, "missing output"
    sf.write(f"/tmp/ws_{'live' if paced else 'file'}.wav", out[:got], 48000)


async def main():
    await run(paced=False)
    await run(paced=True)

asyncio.run(main())
