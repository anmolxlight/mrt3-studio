"""Send a WAV through MRT3 and get one accompaniment part back. Usage: python mrt_part.py in.wav out.wav '<json config>'"""
import asyncio, json, struct, sys
import numpy as np, soundfile as sf, websockets, librosa

URL = "wss://anmolxlight--mrt3-studio-studio-web.us-east.modal.run/ws"
SR, F = 48000, 1920


async def main(src, dst, cfg):
    y, _ = librosa.load(src, sr=SR, mono=False)
    y = np.atleast_2d(y).T.astype(np.float32)
    y = np.repeat(y, 2, 1) if y.shape[1] == 1 else y[:, :2]
    out = np.zeros((len(y) + 8 * F, 2), np.float32)
    async with websockets.connect(URL, max_size=None, open_timeout=300) as ws:
        hello = json.loads(await ws.recv())
        assert hello["type"] == "ready", hello
        await ws.send(json.dumps({"type": "config", **cfg}))
        pcm = (np.clip(y, -1, 1) * 32767).astype("<i2")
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
    out = out[: len(y)]
    rms = float(np.sqrt((out ** 2).mean()))
    assert rms > 0.005, f"silent output (rms {rms})"
    sf.write(dst, out, SR)
    print("ok rms", round(rms, 4), "seconds", round(len(out) / SR, 2))

asyncio.run(main(sys.argv[1], sys.argv[2], json.loads(sys.argv[3])))
