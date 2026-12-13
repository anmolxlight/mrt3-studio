export const MRT_URL = (process.env.NEXT_PUBLIC_MRT_URL || "https://anmolxlight--mrt3-studio-studio-web.us-east.modal.run").replace(/\/$/, "");
export const SR = 48000;
export const FRAME = 1920;
export const SESSION_CAP_MS = 15 * 60 * 1000;

export type Style = { preset: string } | { text: string } | { tokens: number[] } | null;
export type Config = {
  style: Style;
  role: string | null;
  temperature: number;
  top_k: number;
  cfg_style: number;
  cfg_audio: number;
  cfg_role: number;
};
export type Stats = { frames: number; frame_ms: number; backlog: number; gpu: string; enc_ms?: number; lm_ms?: number; dec_ms?: number };
export type ConnState = "idle" | "connecting" | "streaming" | "rendering" | "busy" | "closed" | "error";

type Handlers = {
  onState: (s: ConnState, msg?: string) => void;
  onStats: (s: Stats) => void;
  onConfigured: (params: Record<string, unknown>) => void;
};

export const telemetry = {
  gpu: "",
  frameMs: 0,
  backlog: 0,
  lagMs: 0,
  fillMs: 0,
  underruns: 0,
  startedAt: 0,
  configured: 0,
};

export class Engine {
  ctx: AudioContext | null = null;
  player: AudioWorkletNode | null = null;
  inAnalyser!: AnalyserNode;
  outAnalyser!: AnalyserNode;
  outGain!: GainNode;
  inGain!: GainNode;
  monitorGain!: GainNode;
  delay!: DelayNode;
  ws: WebSocket | null = null;
  h: Handlers;
  private capture: AudioWorkletNode | null = null;
  private source: AudioNode | null = null;
  private stream: MediaStream | null = null;
  private sentAt: number[] = [];
  private capTimer = 0;
  private mode: "live" | "jam" | null = null;
  private jitterMs = 250;
  private lagEma = 0;

  constructor(h: Handlers) {
    this.h = h;
  }

  async ensureCtx() {
    if (!this.ctx) {
      const ctx = new AudioContext({ sampleRate: SR, latencyHint: "interactive" });
      await ctx.audioWorklet.addModule("/player-worklet.js");
      await ctx.audioWorklet.addModule("/capture-worklet.js");
      this.inAnalyser = new AnalyserNode(ctx, { fftSize: 2048 });
      this.outAnalyser = new AnalyserNode(ctx, { fftSize: 2048 });
      this.outGain = new GainNode(ctx);
      this.inGain = new GainNode(ctx);
      this.monitorGain = new GainNode(ctx, { gain: 0 });
      this.delay = new DelayNode(ctx, { maxDelayTime: 5 });
      this.player = new AudioWorkletNode(ctx, "player", { numberOfInputs: 0, outputChannelCount: [2] });
      this.player.port.onmessage = (e) => this.onPlayer(e.data);
      this.player.connect(this.outGain).connect(this.outAnalyser).connect(ctx.destination);
      this.inGain.connect(this.inAnalyser);
      this.inGain.connect(this.delay).connect(this.monitorGain).connect(ctx.destination);
      this.ctx = ctx;
      this.setJitter(this.jitterMs);
    }
    if (this.ctx.state !== "running") await this.ctx.resume();
    return this.ctx;
  }

  setJitter(ms: number) {
    this.jitterMs = ms;
    this.player?.port.postMessage({ type: "target", samples: Math.round((ms / 1000) * SR) });
  }

  private onPlayer(d: { head: number; fill: number; underruns: number }) {
    telemetry.fillMs = (d.fill / SR) * 1000;
    telemetry.underruns = d.underruns;
    if (d.head < 0 || !this.mode) return;
    const k = Math.floor(d.head / FRAME);
    const sent = this.sentAt[k];
    if (sent === undefined) return;
    // input sample `head` was captured (FRAME - offset) samples before its chunk was sent
    const captured = sent - (((k + 1) * FRAME - d.head) / SR) * 1000;
    const lag = performance.now() - captured;
    this.lagEma = this.lagEma ? this.lagEma * 0.95 + lag * 0.05 : lag;
    telemetry.lagMs = this.lagEma;
    if (this.mode === "jam" && this.ctx) {
      const target = this.lagEma / 1000;
      // ponytail: re-target only on >25 ms drift so the track does not wobble in pitch
      if (Math.abs(this.delay.delayTime.value - target) > 0.025) this.delay.delayTime.setTargetAtTime(Math.min(target, 4.9), this.ctx.currentTime, 0.3);
    }
  }

  private connect(): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      this.h.onState("connecting");
      const ws = new WebSocket(MRT_URL.replace(/^http/, "ws") + "/ws");
      ws.binaryType = "arraybuffer";
      const t = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out waiting for the GPU"));
      }, 180000);
      let opened = false;
      ws.onmessage = (e) => {
        if (!opened) {
          clearTimeout(t);
          const j = JSON.parse(e.data as string);
          if (j.type === "ready") {
            opened = true;
            telemetry.gpu = j.gpu;
            this.ws = ws;
            resolve(ws);
          } else {
            this.h.onState("busy");
            ws.close();
            reject(new Error("busy"));
          }
          return;
        }
        this.onMessage(e.data);
      };
      ws.onerror = () => {
        if (!opened) {
          clearTimeout(t);
          reject(new Error("Could not reach the server"));
        }
      };
      ws.onclose = (e) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const wasActive = this.mode !== null;
        this.teardown();
        if (wasActive) this.h.onState("closed", e.reason || `Connection closed (code ${e.code})`);
      };
    });
  }

  onBinary: ((start: number, pcm: Int16Array) => void) | null = null;
  onDone: (() => void) | null = null;

  private onMessage(data: ArrayBuffer | string) {
    if (typeof data !== "string") {
      const start = new DataView(data).getUint32(0, true);
      if (this.onBinary) this.onBinary(start, new Int16Array(data, 4));
      else this.player?.port.postMessage({ type: "chunk", start, pcm: data.slice(4) }, );
      return;
    }
    const j = JSON.parse(data);
    if (j.type === "stats") {
      telemetry.frameMs = j.frame_ms;
      telemetry.backlog = j.backlog;
      if (j.gpu) telemetry.gpu = j.gpu;
      this.h.onStats(j);
    } else if (j.type === "configured") {
      telemetry.configured++;
      this.h.onConfigured(j.params);
    } else if (j.type === "done") {
      this.onDone?.();
    } else if (j.type === "error") {
      this.h.onState("error", j.message);
    }
  }

  sendConfig(c: Config) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "config", ...c }));
  }

  private async startStream(mode: "live" | "jam", src: AudioNode, cfg: Config) {
    const ctx = this.ctx!;
    const ws = await this.connect();
    this.sendConfig(cfg);
    this.mode = mode;
    this.sentAt = [];
    this.lagEma = 0;
    Object.assign(telemetry, { lagMs: 0, frameMs: 0, backlog: 0, fillMs: 0, startedAt: performance.now() });
    this.player!.port.postMessage({ type: "reset" });
    this.delay.delayTime.value = mode === "jam" ? 0.7 : 0;
    const cap = new AudioWorkletNode(ctx, "capture", { numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
    cap.port.onmessage = (e) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(e.data as ArrayBuffer);
      this.sentAt.push(performance.now());
    };
    const sink = new GainNode(ctx, { gain: 0 });
    this.inGain.connect(cap).connect(sink).connect(ctx.destination);
    src.connect(this.inGain);
    this.capture = cap;
    this.source = src;
    this.capTimer = window.setTimeout(() => this.stop("Session reached the 15 minute limit"), SESSION_CAP_MS);
    this.h.onState("streaming");
  }

  async startLive(deviceId: string | null, cfg: Config) {
    const ctx = await this.ensureCtx();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
    });
    this.stream = stream;
    try {
      await this.startStream("live", new MediaStreamAudioSourceNode(ctx, { mediaStream: stream }), cfg);
    } catch (e) {
      this.releaseMic();
      throw e;
    }
  }

  async startJam(buf: AudioBuffer, cfg: Config, onEnd: () => void) {
    const ctx = await this.ensureCtx();
    const src = new AudioBufferSourceNode(ctx, { buffer: buf });
    await this.startStream("jam", src, cfg);
    src.onended = () => {
      if (this.source === src) {
        this.ws?.send(JSON.stringify({ type: "flush" }));
        setTimeout(() => this.source === src && this.stop(), 2500);
        onEnd();
      }
    };
    src.start();
  }

  setMonitor(level: number) {
    if (this.ctx) this.monitorGain.gain.setTargetAtTime(level, this.ctx.currentTime, 0.02);
  }

  private releaseMic() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  private teardown() {
    clearTimeout(this.capTimer);
    if (this.source instanceof AudioBufferSourceNode) {
      this.source.onended = null;
      try {
        this.source.stop();
      } catch {}
    }
    this.source?.disconnect();
    this.capture?.port.close();
    this.capture?.disconnect();
    this.inGain?.disconnect();
    if (this.ctx) {
      this.inGain.connect(this.inAnalyser);
      this.inGain.connect(this.delay);
    }
    this.source = null;
    this.capture = null;
    this.releaseMic();
    this.mode = null;
    this.onBinary = null;
    this.onDone = null;
  }

  stop(reason?: string) {
    const ws = this.ws;
    this.ws = null;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "stop" }));
      ws.close(1000);
    }
    this.teardown();
    this.player?.port.postMessage({ type: "reset" });
    this.h.onState(reason ? "closed" : "idle", reason);
  }

  async decode(file: Blob) {
    const ctx = await this.ensureCtx();
    return ctx.decodeAudioData(await file.arrayBuffer());
  }

  async render(buf: AudioBuffer, cfg: Config, onProgress: (p: number) => void) {
    const ws = await this.connect();
    this.h.onState("rendering");
    this.sendConfig(cfg);
    const n = buf.length;
    const L = buf.getChannelData(0);
    const R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
    const out = [new Float32Array(n), new Float32Array(n)];
    let got = 0;
    const t0 = performance.now();
    const done = new Promise<void>((res, rej) => {
      this.onDone = res;
      const prev = ws.onclose;
      ws.onclose = (e) => {
        prev?.call(ws, e);
        rej(new Error("Connection closed before the render finished"));
      };
    });
    this.onBinary = (start, pcm) => {
      for (let i = 0; i < pcm.length >> 1 && start + i < n; i++) {
        out[0][start + i] = pcm[i * 2] / 32768;
        out[1][start + i] = pcm[i * 2 + 1] / 32768;
      }
      got = Math.max(got, start + (pcm.length >> 1));
      onProgress(Math.min(1, got / n));
    };
    const CH = SR / 2;
    for (let s = 0; s < n; s += CH) {
      const e = Math.min(n, s + CH);
      const pcm = new Int16Array((e - s) * 2);
      for (let i = s; i < e; i++) {
        pcm[(i - s) * 2] = Math.max(-1, Math.min(1, L[i])) * 32767;
        pcm[(i - s) * 2 + 1] = Math.max(-1, Math.min(1, R[i])) * 32767;
      }
      while (ws.bufferedAmount > 1 << 21) await new Promise((r) => setTimeout(r, 20));
      if (ws.readyState !== WebSocket.OPEN) break;
      ws.send(pcm.buffer);
    }
    ws.send(JSON.stringify({ type: "flush" }));
    await done;
    const wall = (performance.now() - t0) / 1000;
    this.onBinary = null;
    this.ws = null;
    ws.close(1000);
    this.h.onState("idle");
    const ctx = this.ctx!;
    const outBuf = ctx.createBuffer(2, n, SR);
    outBuf.copyToChannel(out[0], 0);
    outBuf.copyToChannel(out[1], 1);
    let sum = 0;
    for (const ch of out) for (let i = 0; i < n; i++) sum += ch[i] * ch[i];
    return { output: outBuf, wall, speed: n / SR / wall, rms: Math.sqrt(sum / (2 * n)) };
  }
}

export function encodeWav(buf: AudioBuffer) {
  const n = buf.length;
  const ch = buf.numberOfChannels;
  const dv = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o: number, s: string) => [...s].forEach((c, i) => dv.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF");
  dv.setUint32(4, 36 + n * ch * 2, true);
  str(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, ch, true);
  dv.setUint32(24, buf.sampleRate, true);
  dv.setUint32(28, buf.sampleRate * ch * 2, true);
  dv.setUint16(32, ch * 2, true);
  dv.setUint16(34, 16, true);
  str(36, "data");
  dv.setUint32(40, n * ch * 2, true);
  const data = Array.from({ length: ch }, (_, c) => buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++)
    for (let c = 0; c < ch; c++) {
      dv.setInt16(o, Math.max(-1, Math.min(1, data[c][i])) * 32767, true);
      o += 2;
    }
  return new Blob([dv.buffer], { type: "audio/wav" });
}
