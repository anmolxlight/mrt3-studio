"""Magenta RealTime 3 engine: streaming audio-to-audio accompaniment (torch port).

One Engine per GPU. A Session streams input 40 ms frames in and accompaniment out.
Live and file render share the same Session code path.
"""
import json
import time
from pathlib import Path

import numpy as np
import torch
from huggingface_hub import snapshot_download

from magenta_rt.musiccoca import MusicCoCa
from mrt3_torch.mrt3 import ROLE_NAMES, MRT3Depthformer, build_conditioning, load_jax_checkpoint
from mrt3_torch.spectrostream import codes_to_embeddings, load_spectrostream_decoder
from mrt3_torch.spectrostream_encoder import load_spectrostream_encoder, rvq_encode

REPO = "google/magenta-realtime-3"
FILES = ["checkpoints/mrt3_base.safetensors", "resources/spectrostream/encoder.safetensors", "resources/musiccoca/*"]
SR, F = 48000, 1920            # 40 ms frames, 25 Hz
AUDIO_RVQ, STYLE_LEVELS = 8, 6
ENC_WINDOW = 48                # frames of left context for the streaming encoder
MAX_BATCH = 8                  # frames per processing step when catching up
OUTPUT_GAIN = 0.5
PRESETS = {p["title"]: p for g in json.loads((Path(__file__).parent / "presets.json").read_text()) for p in g["presets"]}

DEFAULTS = dict(style=None, role=None, temperature=1.0, top_k=30, cfg_style=1.4, cfg_audio=0.6, cfg_role=3.6)


class Engine:
    def __init__(self):
        dev, self.dtype = "cuda", torch.bfloat16
        src = snapshot_download(REPO, allow_patterns=FILES)
        ckpt = f"{src}/checkpoints/mrt3_base.safetensors"
        self.model = MRT3Depthformer().eval()
        load_jax_checkpoint(self.model, ckpt, dtype=self.dtype)
        self.model.to(dev, self.dtype)
        self.cfg = self.model.cfg
        self.enc = load_spectrostream_encoder(f"{src}/resources/spectrostream/encoder.safetensors").eval().to(dev)
        dec, quant = load_spectrostream_decoder(ckpt)
        self.dec, self.quant = dec.eval().to(dev), quant.to(dev)
        self.coca = MusicCoCa(resource_dir=f"{src}/resources/musiccoca", lazy=False)
        self.gpu = torch.cuda.get_device_name(0)
        self._text_cache = {}
        self._capture()

    def _capture(self):
        cfg, dev, q = self.cfg, "cuda", self.cfg.num_codebooks
        self.buf = buf = dict(
            cond=torch.zeros(1, 1, cfg.cond_channels, dtype=torch.long, device=dev),
            temp=torch.ones(1, device=dev),
            topk=torch.full((1,), 30, dtype=torch.long, device=dev),
            alpha=torch.full((1,), cfg.temporal_dropout_alpha, device=dev),
            forced=torch.full((1, q), -1, dtype=torch.long, device=dev),
            frame=torch.zeros(1, 1, q, dtype=torch.long, device=dev),
            state=self.model.init_state(1, dev, self.dtype),
        )

        def body():
            frame, new = self.model.step(buf["cond"], buf["state"], buf["temp"], buf["topk"], buf["alpha"],
                                         forced=buf["forced"])
            for k in ("enc_kv", "self_kv", "cross_kv", "prev", "step"):
                buf["state"][k].copy_(new[k])
            buf["frame"].copy_(frame)

        with torch.inference_mode():
            s = torch.cuda.Stream()
            s.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(s):
                for _ in range(2):
                    body()
            torch.cuda.current_stream().wait_stream(s)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph):
                body()

    # ---- style -----------------------------------------------------------
    def _mask(self, toks):
        toks = (list(toks) + [-1] * self.cfg.musiccoca_levels)[: self.cfg.musiccoca_levels]
        toks[STYLE_LEVELS:] = [-1] * (self.cfg.musiccoca_levels - STYLE_LEVELS)
        return [int(t) for t in toks]

    def style_text(self, text):
        text = text.strip()[:200]
        if text not in self._text_cache:
            self._text_cache[text] = self._mask(self.coca.tokenize(self.coca.embed(text, use_mapper=True)))
        return self._text_cache[text]

    def style_audio(self, wav, sr):
        from magenta_rt import audio as mrt_audio
        return self._mask(self.coca.tokenize(self.coca.embed(mrt_audio.Waveform(wav.astype(np.float32), sr))))

    def resolve_style(self, s):
        """s: None | {"preset": title} | {"text": str} | {"tokens": [..]}"""
        if not s:
            return None
        if s.get("preset") in PRESETS:
            return self._mask(PRESETS[s["preset"]]["tokens"])
        if s.get("text", "").strip():
            return self.style_text(s["text"])
        if isinstance(s.get("tokens"), list) and s["tokens"]:
            return self._mask(s["tokens"])
        return None


class Session:
    """Streaming state for one input stream. Not thread-safe; one at a time per Engine."""

    def __init__(self, eng: Engine, seed=0):
        self.e = eng
        self.p = dict(DEFAULTS)
        self.style = None
        self.buf = np.zeros((0, 2), np.float32)   # input samples, starting at frame self.buf_f0
        self.buf_f0 = 0
        self.n_in = 0                              # total input samples received
        self.n_tok = 0                             # frames generated so far
        self.n_out = 0                             # output samples emitted so far
        self.dstate = {}
        self.t = dict(enc=0.0, lm=0.0, dec=0.0, frames=0)
        with torch.inference_mode():
            for v in eng.buf["state"].values():
                v.zero_()
        torch.manual_seed(int(seed))
        self.configure({})

    def configure(self, j):
        for k in DEFAULTS:
            if k in j:
                self.p[k] = j[k]
        p = self.p
        if "style" in j:
            self.style = self.e.resolve_style(p["style"])
        role = p["role"] if p["role"] in ROLE_NAMES else None
        self.role = role
        p["temperature"] = float(min(max(float(p["temperature"]), 0.05), 3.0))
        p["top_k"] = int(min(max(int(p["top_k"]), 1), 1024))
        self.e.buf["temp"].fill_(p["temperature"])
        self.e.buf["topk"].fill_(p["top_k"])

    def push(self, pcm):
        self.buf = np.concatenate([self.buf, pcm.astype(np.float32)])
        self.n_in += len(pcm)

    def ready(self, min_frames=1):
        # token for frame k needs input through frame k+1 (encoder looks 1 frame ahead)
        return self.n_in // F - 1 - self.n_tok >= min_frames

    @torch.inference_mode()
    def process(self):
        """Generate as many frames as input allows (max MAX_BATCH). Returns float32 (n, 2) audio."""
        e, cfg = self.e, self.e.cfg
        n_frames = self.n_in // F
        k0, k1 = self.n_tok, min(n_frames - 1, self.n_tok + MAX_BATCH)
        if k1 <= k0:
            return np.zeros((0, 2), np.float32)
        end = k1 + 1                                  # window end frame (exclusive)
        start = max(self.buf_f0, end - ENC_WINDOW)
        x = self.buf[(start - self.buf_f0) * F:(end - self.buf_f0) * F]

        torch.cuda.synchronize(); t0 = time.perf_counter()
        toks = rvq_encode(e.enc.forward_features(torch.from_numpy(x).cuda()[None]), e.quant, AUDIO_RVQ)[0]
        toks = toks[k0 - start:k1 - start].tolist()
        torch.cuda.synchronize(); t1 = time.perf_counter()

        p = self.p
        conds = torch.tensor([build_conditioning(cfg, self.style, t, self.role, p["cfg_style"], p["cfg_audio"],
                                                 p["cfg_role"]) for t in toks], dtype=torch.long, device="cuda")
        out = torch.empty(len(toks), cfg.num_codebooks, dtype=torch.long, device="cuda")
        for i in range(len(toks)):
            e.buf["cond"].copy_(conds[i].view(1, 1, -1))
            e.graph.replay()
            out[i].copy_(e.buf["frame"][0, 0])
        torch.cuda.synchronize(); t2 = time.perf_counter()

        raw = (out - cfg.num_reserved_tokens) % cfg.codebook_size
        audio = e.dec.decode_streaming(codes_to_embeddings(raw[None], e.quant), self.dstate)[0]
        audio = (audio.float() * OUTPUT_GAIN).clamp(-1, 1).cpu().numpy()
        t3 = time.perf_counter()

        self.n_tok = k1
        self.n_out += len(audio)
        keep_from = max(0, self.n_tok - ENC_WINDOW)   # trim input we no longer need
        if keep_from > self.buf_f0:
            self.buf = self.buf[(keep_from - self.buf_f0) * F:]
            self.buf_f0 = keep_from
        n = len(toks)
        self.t["enc"] += t1 - t0; self.t["lm"] += t2 - t1; self.t["dec"] += t3 - t2; self.t["frames"] += n
        return audio

    def stats(self, reset=True):
        n = max(self.t["frames"], 1)
        s = dict(frames=self.t["frames"], enc_ms=1000 * self.t["enc"] / n, lm_ms=1000 * self.t["lm"] / n,
                 dec_ms=1000 * self.t["dec"] / n, backlog=max(0, self.n_in // F - 1 - self.n_tok))
        s["frame_ms"] = s["enc_ms"] + s["lm_ms"] + s["dec_ms"]
        if reset:
            self.t = dict(enc=0.0, lm=0.0, dec=0.0, frames=0)
        return {k: round(v, 2) if isinstance(v, float) else v for k, v in s.items()}


def render(eng: Engine, wav: np.ndarray, params: dict, seed=0):
    """Offline accompaniment for a whole (n, 2) 48 kHz track. Returns (n, 2) aligned to output frame 0."""
    s = Session(eng, seed)
    s.configure(params)
    n = (len(wav) // F) * F
    s.push(np.concatenate([wav[:n], np.zeros((3 * F, 2), np.float32)]))   # flush encoder + decoder lag
    chunks = []
    while s.ready():
        chunks.append(s.process())
    out = np.concatenate(chunks) if chunks else np.zeros((0, 2), np.float32)
    return out[:n], s.stats(reset=False)
