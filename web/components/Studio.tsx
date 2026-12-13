"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@ui-sdk/react/dialog";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui-sdk/react/select";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import {
  ArrowClockwise,
  CaretDown,
  DownloadSimple,
  FileAudio,
  Headphones,
  Info,
  Microphone,
  MusicNotes,
  Play,
  Stop,
  Waveform,
  X,
} from "@phosphor-icons/react";
import { Engine, MRT_URL, encodeWav, telemetry, type Config, type ConnState } from "@/lib/engine";
import { Controls, DEFAULTS, Knob, type Preset } from "./Controls";
import { Scope, Telemetry } from "./Visuals";

type Health = { phase: "waking" | "ready" | "error"; gpu?: string; busy?: boolean; msg?: string };
type Tab = "live" | "jam" | "render";
type RenderResult = { input: AudioBuffer; output: AudioBuffer; speed: number; wall: number; rms: number; name: string };

function useHealth() {
  const [h, setH] = useState<Health>({ phase: "waking" });
  const [elapsed, setElapsed] = useState(0);
  const [presets, setPresets] = useState<Preset[]>([]);
  const check = useCallback(async () => {
    setH({ phase: "waking" });
    const t0 = Date.now();
    setElapsed(0);
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    try {
      const r = await fetch(`${MRT_URL}/health`, { signal: AbortSignal.timeout(180000), cache: "no-store" });
      const j = await r.json();
      setH({ phase: "ready", gpu: j.gpu, busy: j.busy });
      const p = await fetch(`${MRT_URL}/presets`).then((x) => x.json());
      setPresets(p);
    } catch (e) {
      setH({ phase: "error", msg: (e as Error).name === "TimeoutError" ? "The GPU did not wake within 180 s." : "Could not reach the server." });
    } finally {
      clearInterval(id);
    }
  }, []);
  useEffect(() => {
    check();
  }, [check]);
  return { h, elapsed, presets, check, setH };
}

function FilePick({ label, onFile, name }: { label: string; onFile: (f: File) => void; name?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <label className="btn shrink-0 cursor-pointer focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent">
        <FileAudio size={14} aria-hidden="true" />
        {label}
        <input type="file" accept="audio/*" className="sr-only" onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])} />
      </label>
      <span className="num truncate text-[12px] text-muted">{name ?? "No file chosen"}</span>
    </div>
  );
}

const dl = (blob: Blob, name: string) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export default function Studio() {
  const { h, elapsed, presets, check } = useHealth();
  const [engine, setEngine] = useState<Engine | null>(null);
  const [conn, setConn] = useState<ConnState>("idle");
  const [connMsg, setConnMsg] = useState("");
  const [tab, setTab] = useState<Tab>("live");
  const [cfg, setCfgState] = useState<Config>({ style: { preset: "70s Funk" }, role: null, ...DEFAULTS });
  const [lastConfigured, setLastConfigured] = useState("");
  const [outVol, setOutVol] = useState(1);
  const [inVol, setInVol] = useState(1);
  const [jitter, setJitter] = useState(250);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>("default");
  const [monitor, setMonitor] = useState(false);
  const [jamFile, setJamFile] = useState<{ name: string; buf: AudioBuffer } | null>(null);
  const [renderFile, setRenderFile] = useState<{ name: string; buf: AudioBuffer } | null>(null);
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<RenderResult | null>(null);
  const [listen, setListen] = useState<"input" | "output" | "mix">("mix");
  const [balance, setBalance] = useState(0.5);
  const [playing, setPlaying] = useState(false);
  const playRef = useRef<{ srcs: AudioBufferSourceNode[]; gIn: GainNode; gOut: GainNode } | null>(null);
  const engineRef = useRef<Engine | null>(null);
  const cfgRef = useRef(cfg);

  useEffect(() => {
    const e = new Engine({
      onState: (s, m) => {
        setConn(s);
        setConnMsg(m ?? "");
      },
      onStats: () => {},
      onConfigured: (p) => setLastConfigured(JSON.stringify(p)),
    });
    engineRef.current = e;
    setEngine(e);
    (window as unknown as { __mrt: Engine }).__mrt = e;
    (window as unknown as { __tel: typeof telemetry }).__tel = telemetry;
    return () => e.stop();
  }, []);

  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setCfg = useCallback((p: Partial<Config>) => {
    const next = { ...cfgRef.current, ...p };
    cfgRef.current = next;
    setCfgState(next);
    clearTimeout(pending.current);
    pending.current = setTimeout(() => engineRef.current?.sendConfig(next), 80);
  }, []);

  useEffect(() => {
    if (engine?.ctx) engine.outGain.gain.value = outVol;
  }, [engine, outVol, conn]);
  useEffect(() => {
    if (engine?.ctx) engine.inGain.gain.value = inVol;
  }, [engine, inVol, conn]);
  useEffect(() => engine?.setJitter(jitter), [engine, jitter]);
  useEffect(() => engine?.setMonitor(monitor ? 1 : 0), [engine, monitor, conn]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const d = (await navigator.mediaDevices.enumerateDevices()).filter((x) => x.kind === "audioinput");
    setDevices(d);
  }, []);
  useEffect(() => {
    refreshDevices();
    navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", refreshDevices);
  }, [refreshDevices]);

  const active = conn === "streaming" || conn === "connecting" || conn === "rendering";
  const ready = h.phase === "ready";

  const fail = (e: unknown) => {
    const m = (e as Error).message;
    if (m === "busy") return;
    setConn("error");
    setConnMsg(m);
  };

  const startLive = async () => {
    try {
      await engine!.ensureCtx();
      engine!.inGain.gain.value = inVol;
      engine!.outGain.gain.value = outVol;
      await engine!.startLive(deviceId === "default" ? null : deviceId, cfgRef.current);
      refreshDevices();
    } catch (e) {
      fail(e);
    }
  };
  const startJam = async () => {
    if (!jamFile) return;
    try {
      await engine!.startJam(jamFile.buf, cfgRef.current, () => {});
    } catch (e) {
      fail(e);
    }
  };
  const toggle = () => {
    if (!engine || !ready) return;
    if (conn === "streaming" || conn === "connecting") engine.stop();
    else if (tab === "live") startLive();
    else if (tab === "jam") startJam();
  };
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, button, select, [role], [contenteditable], a")) return;
      e.preventDefault();
      toggleRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const stopPlayback = () => {
    playRef.current?.srcs.forEach((s) => {
      s.onended = null;
      try {
        s.stop();
      } catch {}
      s.disconnect();
    });
    playRef.current = null;
    setPlaying(false);
  };

  const gains = useMemo(() => {
    const gi = listen === "output" ? 0 : listen === "input" ? 1 : 1 - balance;
    const go = listen === "input" ? 0 : listen === "output" ? 1 : balance;
    return { gi, go };
  }, [listen, balance]);
  useEffect(() => {
    if (playRef.current) {
      playRef.current.gIn.gain.value = gains.gi;
      playRef.current.gOut.gain.value = gains.go;
    }
  }, [gains]);

  const play = async () => {
    if (!result || !engine) return;
    const ctx = await engine.ensureCtx();
    stopPlayback();
    const gIn = new GainNode(ctx, { gain: gains.gi });
    const gOut = new GainNode(ctx, { gain: gains.go });
    const si = new AudioBufferSourceNode(ctx, { buffer: result.input });
    const so = new AudioBufferSourceNode(ctx, { buffer: result.output });
    si.connect(gIn).connect(engine.inAnalyser);
    gIn.connect(ctx.destination);
    so.connect(gOut).connect(engine.outGain);
    so.onended = () => stopPlayback();
    const t = ctx.currentTime + 0.05;
    si.start(t);
    so.start(t);
    playRef.current = { srcs: [si, so], gIn, gOut };
    setPlaying(true);
  };

  const runRender = async () => {
    if (!renderFile || !engine) return;
    stopPlayback();
    setResult(null);
    setProgress(0);
    try {
      const r = await engine.render(renderFile.buf, cfgRef.current, setProgress);
      setResult({ input: renderFile.buf, name: renderFile.name, ...r });
      (window as unknown as { __render: unknown }).__render = { speed: r.speed, rms: r.rms, wall: r.wall, seconds: renderFile.buf.duration };
    } catch (e) {
      fail(e);
    }
  };

  const mixBuffer = () => {
    const r = result!;
    const out = engine!.ctx!.createBuffer(2, r.output.length, 48000);
    for (let c = 0; c < 2; c++) {
      const a = r.input.getChannelData(Math.min(c, r.input.numberOfChannels - 1));
      const b = r.output.getChannelData(c);
      const o = out.getChannelData(c);
      for (let i = 0; i < o.length; i++) o[i] = a[i] * (1 - balance) + b[i] * balance;
    }
    return out;
  };

  const base = (result?.name ?? "render").replace(/\.[^.]+$/, "");

  const transport = (
    <button type="button" className="btn btn-primary" disabled={!ready || (tab === "jam" && !jamFile && !active) || conn === "rendering"} onClick={toggle} aria-keyshortcuts="Space">
      {conn === "streaming" || conn === "connecting" ? <Stop size={14} weight="fill" aria-hidden="true" /> : <Play size={14} weight="fill" aria-hidden="true" />}
      {conn === "connecting" ? "Connecting" : conn === "streaming" ? "Stop" : "Start"}
      <kbd className="num rounded border border-black/30 px-1 text-[10px]">Space</kbd>
    </button>
  );

  return (
    <div className="mx-auto flex min-h-dvh max-w-[1400px] flex-col gap-4 p-4 md:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Waveform size={20} className="text-accent" aria-hidden="true" />
          <h1 className="text-[15px] font-semibold tracking-tight">MRT3 Studio</h1>
        </div>
        <div className="flex items-center gap-3">
          <StatusPill h={h} elapsed={elapsed} onRetry={check} />
          <About />
        </div>
      </header>

      {h.phase === "ready" && h.busy && conn !== "streaming" && (
        <Banner tone="warn" onRetry={check}>
          Another person is jamming on the GPU right now. You can still try, or retry in a minute.
        </Banner>
      )}
      {conn === "busy" && (
        <Banner tone="warn" onRetry={() => (tab === "render" ? runRender() : toggle())}>
          The GPU is busy with another session. Try again in a moment.
        </Banner>
      )}
      {(conn === "closed" || conn === "error") && (
        <Banner tone="warn" onRetry={() => (tab === "render" ? runRender() : toggle())} retryLabel="Reconnect">
          {connMsg || "The connection closed."}
        </Banner>
      )}

      <Telemetry state={conn} />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <main className="flex min-w-0 flex-col gap-4">
          <Tabs value={tab} onValueChange={(v) => v && !active && setTab(v as Tab)} className="rounded-lg border border-line bg-panel">
            <TabsList aria-label="Mode" className="px-2">
              <TabsTab value="live" disabled={active && tab !== "live"}>
                <Microphone size={14} aria-hidden="true" /> Live
              </TabsTab>
              <TabsTab value="jam" disabled={active && tab !== "jam"}>
                <MusicNotes size={14} aria-hidden="true" /> Jam to a track
              </TabsTab>
              <TabsTab value="render" disabled={active && tab !== "render"}>
                <FileAudio size={14} aria-hidden="true" /> Render a file
              </TabsTab>
            </TabsList>

            <TabsPanel value="live" className="flex flex-col gap-4 p-4">
              <p className="flex items-start gap-2 rounded-md border border-line px-3 py-2 text-[12px] text-muted">
                <Headphones size={16} className="mt-px shrink-0 text-accent" aria-hidden="true" />
                Use headphones. If the model hears its own output through your speakers, it will play along with itself.
              </p>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel>Input device</FieldLabel>
                  <Select
                    items={[{ value: "default", label: "System default" }, ...devices.filter((d) => d.deviceId && d.deviceId !== "default").map((d, i) => ({ value: d.deviceId, label: d.label || `Input ${i + 1}` }))]}
                    value={deviceId}
                    onValueChange={(v) => setDeviceId((v as string) ?? "default")}
                    disabled={active}
                  >
                    <SelectTrigger>
                      <SelectValue />
                      <CaretDown size={12} aria-hidden="true" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">System default</SelectItem>
                      {devices
                        .filter((d) => d.deviceId && d.deviceId !== "default")
                        .map((d, i) => (
                          <SelectItem key={d.deviceId} value={d.deviceId}>
                            {d.label || `Input ${i + 1}`}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </Field>
                <label className="flex items-center gap-3 self-end text-[13px]">
                  <Switch checked={monitor} onCheckedChange={setMonitor}>
                    <SwitchThumb />
                  </Switch>
                  Monitor input
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {transport}
                <span className="text-[12px] text-muted">Mic access is requested on start and released on stop.</span>
              </div>
            </TabsPanel>

            <TabsPanel value="jam" className="flex flex-col gap-4 p-4">
              <p className="text-[12px] text-muted">
                Your track plays here and streams to the model at normal speed. The track is delayed by the measured lag so the accompaniment lines up. No headphones needed.
              </p>
              <FilePick
                label="Choose track"
                name={jamFile?.name}
                onFile={async (f) => {
                  try {
                    setJamFile({ name: f.name, buf: await engine!.decode(f) });
                  } catch {
                    setConnMsg("Could not decode that file.");
                    setConn("error");
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-3">
                {transport}
                {jamFile && <span className="num text-[12px] text-muted">{jamFile.buf.duration.toFixed(1)} s</span>}
              </div>
            </TabsPanel>

            <TabsPanel value="render" className="flex flex-col gap-4 p-4">
              <p className="text-[12px] text-muted">Sends the whole file as fast as the GPU can take it, then lets you listen and download.</p>
              <FilePick
                label="Choose file"
                name={renderFile?.name}
                onFile={async (f) => {
                  try {
                    setRenderFile({ name: f.name, buf: await engine!.decode(f) });
                    setResult(null);
                    setProgress(0);
                  } catch {
                    setConnMsg("Could not decode that file.");
                    setConn("error");
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className="btn btn-primary" disabled={!ready || !renderFile || active} onClick={runRender}>
                  <Waveform size={14} aria-hidden="true" />
                  {conn === "rendering" ? "Rendering" : conn === "connecting" ? "Connecting" : "Render"}
                </button>
                {renderFile && <span className="num text-[12px] text-muted">{renderFile.buf.duration.toFixed(1)} s input</span>}
              </div>
              {(conn === "rendering" || progress > 0) && (
                <Progress value={Math.round(progress * 100)} aria-label="Render progress">
                  <div className="num mb-1 flex justify-between text-[12px] text-muted">
                    <span>Progress</span>
                    <span data-testid="render-progress">{Math.round(progress * 100)}%</span>
                  </div>
                  <ProgressTrack>
                    <ProgressIndicator />
                  </ProgressTrack>
                </Progress>
              )}
              {result && (
                <div className="flex flex-col gap-4 rounded-md border border-line p-3" data-testid="render-result">
                  <div className="num flex flex-wrap gap-x-6 gap-y-1 text-[12px] text-muted">
                    <span>
                      Speed <span className="text-fg">{result.speed.toFixed(2)}x</span> real time
                    </span>
                    <span>
                      Took <span className="text-fg">{result.wall.toFixed(1)} s</span>
                    </span>
                    <span>
                      Output RMS <span className="text-fg">{(20 * Math.log10(result.rms || 1e-9)).toFixed(1)} dBFS</span>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <button type="button" className="btn" onClick={playing ? stopPlayback : play}>
                      {playing ? <Stop size={14} weight="fill" aria-hidden="true" /> : <Play size={14} weight="fill" aria-hidden="true" />}
                      {playing ? "Stop" : "Play"}
                    </button>
                    <SegmentedControl aria-label="Listen to" value={listen} onValueChange={(v) => v && setListen(v as typeof listen)} className="w-72">
                      <SegmentedControlIndicator />
                      <SegmentedControlItem value="input">Input</SegmentedControlItem>
                      <SegmentedControlItem value="output">Accompaniment</SegmentedControlItem>
                      <SegmentedControlItem value="mix">Mix</SegmentedControlItem>
                    </SegmentedControl>
                  </div>
                  <div className="max-w-sm">
                    <Knob label="Mix balance (input to model)" value={balance} min={0} max={1} step={0.01} onChange={setBalance} />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="btn" onClick={() => dl(encodeWav(result.output), `${base}-accompaniment.wav`)}>
                      <DownloadSimple size={14} aria-hidden="true" /> Accompaniment WAV
                    </button>
                    <button type="button" className="btn" onClick={() => dl(encodeWav(mixBuffer()), `${base}-mix.wav`)}>
                      <DownloadSimple size={14} aria-hidden="true" /> Mix WAV
                    </button>
                  </div>
                </div>
              )}
            </TabsPanel>
          </Tabs>

          <Scope engine={engine} active={active || playing} />
        </main>

        <aside aria-label="Controls" className="flex flex-col gap-5 rounded-lg border border-line bg-panel p-4">
          <Controls cfg={cfg} setCfg={setCfg} presets={presets} />
          <div className="flex flex-col gap-3 border-t border-line pt-4">
            <h2 className="text-[13px] font-medium">Audio</h2>
            <Knob label="Input gain" value={inVol} min={0} max={2} step={0.01} onChange={setInVol} />
            <Knob label="Output volume" value={outVol} min={0} max={2} step={0.01} onChange={setOutVol} />
            <Knob label="Jitter buffer (ms)" value={jitter} min={80} max={600} step={10} digits={0} onChange={setJitter} hint="More buffer means fewer dropouts and more lag" />
          </div>
          <p className="num truncate text-[11px] text-muted" data-testid="configured" title={lastConfigured}>
            {lastConfigured ? "Applied on GPU" : "Changes apply live while connected"}
          </p>
        </aside>
      </div>
    </div>
  );
}

function StatusPill({ h, elapsed, onRetry }: { h: Health; elapsed: number; onRetry: () => void }) {
  if (h.phase === "waking")
    return (
      <span role="status" className="num flex items-center gap-2 rounded-full border border-line px-3 py-1 text-[12px] text-muted">
        <span className="size-1.5 animate-pulse rounded-full bg-accent motion-reduce:animate-none" aria-hidden="true" />
        Waking GPU (about 30 s) {elapsed} s
      </span>
    );
  if (h.phase === "error")
    return (
      <span role="status" className="flex items-center gap-2 text-[12px]">
        <span className="text-accent">{h.msg}</span>
        <button type="button" className="btn h-7" onClick={onRetry}>
          <ArrowClockwise size={12} aria-hidden="true" /> Retry
        </button>
      </span>
    );
  return (
    <span role="status" data-testid="ready" className="num flex items-center gap-2 rounded-full border border-line px-3 py-1 text-[12px]">
      <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
      Ready, {h.gpu?.replace("NVIDIA ", "").split("-")[0]}
    </span>
  );
}

function Banner({ children, onRetry, retryLabel = "Retry" }: { children: React.ReactNode; tone: "warn"; onRetry: () => void; retryLabel?: string }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent/50 bg-panel px-4 py-2 text-[13px]">
      <span>{children}</span>
      <button type="button" className="btn h-7" onClick={onRetry}>
        <ArrowClockwise size={12} aria-hidden="true" /> {retryLabel}
      </button>
    </div>
  );
}

function About() {
  return (
    <Dialog>
      <DialogTrigger className="btn h-7 px-2" aria-label="About">
        <Info size={14} aria-hidden="true" /> About
      </DialogTrigger>
      <DialogBackdrop />
      <DialogContent>
        <div className="flex items-start justify-between gap-4">
          <DialogTitle className="text-[15px] font-semibold">About MRT3 Studio</DialogTitle>
          <DialogClose className="btn h-7 px-2" aria-label="Close">
            <X size={14} aria-hidden="true" />
          </DialogClose>
        </div>
        <DialogDescription className="mt-3 flex flex-col gap-3 text-[13px] leading-relaxed text-muted">
          <span>
            Magenta RealTime 3 is an audio model by Google DeepMind. It listens to what you play and plays along as bass, drums or other parts.
          </span>
          <span className="num text-[12px]">2.3B params. 48 kHz stereo. 40 ms frames. CC-BY 4.0 weights.</span>
          <span>It runs on a cloud A100 that sleeps when idle, so the first connection can take a while.</span>
        </DialogDescription>
        <div className="mt-4 flex gap-4 text-[13px]">
          <a className="text-accent underline underline-offset-2" href="https://huggingface.co/google/magenta-realtime" target="_blank" rel="noreferrer">
            Model card
          </a>
          <a className="text-accent underline underline-offset-2" href="https://github.com/magenta/magenta-realtime" target="_blank" rel="noreferrer">
            GitHub
          </a>
        </div>
      </DialogContent>
    </Dialog>
  );
}
