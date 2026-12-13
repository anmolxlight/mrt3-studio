"""Modal app: Magenta RT 3 streaming server.

WS  /ws            live + file streaming (protocol in ../PROTOCOL.md)
POST /style-audio  audio clip -> style tokens
GET  /presets      preset list
GET  /health       wakes the GPU; {"ok": true, "gpu": ...} once the model is loaded
"""
import modal

app = modal.App("mrt3-studio")
image = (modal.Image.debian_slim(python_version="3.11").apt_install("ffmpeg", "libsndfile1")
         .pip_install("torch==2.6.0", "numpy<2.3", "safetensors", "ai-edge-litert", "sentencepiece", "resampy",
                      "soundfile", "librosa", "huggingface_hub", "fastapi[standard]", "python-multipart")
         .add_local_python_source("magenta_rt", "mrt3_torch", "engine")
         .add_local_file("presets.json", "/root/presets.json"))
vol = modal.Volume.from_name("mrt3-cache", create_if_missing=True)

MAX_SESSION_S = 15 * 60
MIN_STEP = 2       # ponytail: hard cap per connection, public endpoint on a paid GPU


@app.cls(gpu="A100-40GB", image=image, timeout=3600, scaledown_window=300, min_containers=0, max_containers=3,
         volumes={"/root/.cache/huggingface": vol})
@modal.concurrent(max_inputs=4)     # health/presets calls can share; only one live session per GPU (lock below)
class Studio:
    @modal.enter()
    def load(self):
        import asyncio
        import engine
        self.eng = engine.Engine()
        vol.commit()
        self.lock = asyncio.Lock()

    @modal.asgi_app()
    def web(self):
        import asyncio
        import io
        import json
        import struct
        import time

        import numpy as np
        from fastapi import FastAPI, File, UploadFile, WebSocket, WebSocketDisconnect
        from fastapi.middleware.cors import CORSMiddleware

        import engine

        api = FastAPI()
        api.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
        eng = self.eng

        @api.get("/health")
        def health():
            return {"ok": True, "gpu": eng.gpu, "busy": self.lock.locked()}

        @api.get("/presets")
        def presets():
            return [{"title": t, "roles": p.get("roles") or []} for t, p in engine.PRESETS.items()]

        @api.post("/style-audio")
        async def style_audio(file: UploadFile = File(...)):
            import librosa
            data = await file.read()
            if len(data) > 20 * 1024 * 1024:
                return {"error": "file too large (20 MB max)"}
            y, sr = librosa.load(io.BytesIO(data), sr=None, mono=False, duration=30)
            y = np.atleast_2d(y).T
            return {"tokens": await asyncio.to_thread(eng.style_audio, y, sr)}

        @api.websocket("/ws")
        async def ws(sock: WebSocket):
            await sock.accept()
            if self.lock.locked():
                await sock.send_json({"type": "busy"})
                await sock.close()
                return
            async with self.lock:
                await run_session(sock)

        async def run_session(sock):
            sess = engine.Session(eng)
            inbox, wake = [], asyncio.Event()
            state = {"flush": False, "closed": False, "pending_cfg": []}
            t_start = time.time()
            await sock.send_json({"type": "ready", "gpu": eng.gpu, "sample_rate": engine.SR, "frame": engine.F})

            async def reader():
                try:
                    while True:
                        m = await sock.receive()
                        if m["type"] == "websocket.disconnect":
                            break
                        if m.get("bytes") is not None:
                            pcm = np.frombuffer(m["bytes"], dtype="<i2").reshape(-1, 2).astype(np.float32) / 32768
                            inbox.append(pcm)
                        elif m.get("text"):
                            j = json.loads(m["text"])
                            if j.get("type") == "config":
                                state["pending_cfg"].append(j)
                            elif j.get("type") == "flush":
                                state["flush"] = True
                            elif j.get("type") == "stop":
                                break
                        wake.set()
                except (WebSocketDisconnect, RuntimeError):
                    pass
                state["closed"] = True
                wake.set()

            async def writer():
                last_stats = time.time()
                flushed = False
                while not state["closed"]:
                    if time.time() - t_start > MAX_SESSION_S:
                        await sock.send_json({"type": "error", "message": "session time limit reached"})
                        break
                    while state["pending_cfg"]:
                        j = state["pending_cfg"].pop(0)
                        await asyncio.to_thread(sess.configure, j)
                        await sock.send_json({"type": "configured", "params": sess.p})
                    if inbox:
                        batch = inbox[:]
                        del inbox[:len(batch)]
                        for b in batch:
                            sess.push(b)
                    if state["flush"] and not flushed:
                        sess.push(np.zeros((3 * engine.F, 2), np.float32))
                        flushed = True
                    # ponytail: 2-frame steps amortize the fixed encode/decode cost (~18 ms) so live keeps up; +40 ms lag
                    if sess.ready(1 if flushed else MIN_STEP):
                        start = sess.n_out
                        audio = await asyncio.to_thread(sess.process)
                        if len(audio):
                            pcm = (np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes()
                            await sock.send_bytes(struct.pack("<I", start) + pcm)
                    else:
                        if flushed:
                            await sock.send_json({"type": "done", "stats": sess.stats(reset=False)})
                            flushed, state["flush"] = False, False
                        wake.clear()
                        try:
                            await asyncio.wait_for(wake.wait(), 0.5)
                        except asyncio.TimeoutError:
                            pass
                    if time.time() - last_stats > 0.5 and sess.t["frames"]:
                        last_stats = time.time()
                        await sock.send_json({"type": "stats", **sess.stats(), "gpu": eng.gpu})

            r = asyncio.create_task(reader())
            try:
                await writer()
            except (WebSocketDisconnect, RuntimeError):
                pass
            finally:
                r.cancel()
                try:
                    await sock.close()
                except RuntimeError:
                    pass

        return api
