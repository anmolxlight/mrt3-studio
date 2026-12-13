"""Does MRT3 turn humming into piano? Synthesize a hum, send it with prompt 'piano', save output."""
import asyncio, json, struct, sys
import numpy as np, soundfile as sf, websockets

URL = "wss://anmolxlight--mrt3-studio-studio-web.us-east.modal.run/ws"
SR, F = 48000, 1920
mel = [60, 60, 67, 67, 69, 69, 67, None, 65, 65, 64, 64, 62, 62, 60, None] * 2
hz = lambda m: 440 * 2 ** ((m - 69) / 12)
parts = []
for m in mel:
    t = np.arange(int(0.5 * SR)) / SR
    if m is None:
        parts.append(np.zeros_like(t)); continue
    ph = 2 * np.pi * hz(m) * np.cumsum(1 + 0.006 * np.sin(2 * np.pi * 5.5 * t)) / SR
    env = np.minimum(1, t / 0.04) * np.minimum(1, (0.5 - t) / 0.06)
    parts.append(0.35 * env * (np.sin(ph) + 0.3 * np.sin(2 * ph) + 0.1 * np.sin(3 * ph)))
y = np.concatenate(parts) + 0.003 * np.random.randn(sum(map(len, parts)))
hum = np.stack([y, y], 1).astype(np.float32)
sf.write("/tmp/hum.wav", hum, SR)


async def run(tag, cfg):
    out = np.zeros((len(hum) + 8 * F, 2), np.float32)
    async with websockets.connect(URL, max_size=None, open_timeout=300) as ws:
        assert json.loads(await ws.recv())["type"] == "ready"
        await ws.send(json.dumps({"type": "config", **cfg}))
        pcm = (hum * 32767).astype("<i2")
        for i in range(0, len(pcm), 24000):
            await ws.send(pcm[i:i + 24000].tobytes())
        await ws.send(json.dumps({"type": "flush"}))
        while True:
            m = await ws.recv()
            if isinstance(m, bytes):
                s = struct.unpack("<I", m[:4])[0]
                a = np.frombuffer(m[4:], "<i2").reshape(-1, 2) / 32767
                out[s:s + len(a)] = a[: len(out) - s]
            elif json.loads(m)["type"] == "done":
                break
    out = out[: len(hum)]
    sf.write(f"/tmp/hum_{tag}.wav", out, SR)
    sf.write(f"/tmp/hum_{tag}_mix.wav", np.clip(0.5 * hum + out, -1, 1), SR)
    print(tag, "rms", round(float(np.sqrt((out ** 2).mean())), 4))


async def main():
    await run("piano", {"style": {"text": "solo grand piano"}, "role": "other", "cfg_audio": 0.6})
    await run("piano_follow", {"style": {"text": "solo grand piano"}, "role": "other", "cfg_audio": 2.0, "cfg_style": 3.0})

asyncio.run(main())
