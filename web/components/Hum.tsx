"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui-sdk/react/select";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { CaretDown, DownloadSimple, Microphone, Play, Stop, UsersThree } from "@phosphor-icons/react";
import { encodeWav, type Engine } from "@/lib/engine";
import { INSTRUMENTS, estimateKey, keyName, makeInstrument, midiFile, noteName, renderPart, snap, toNotes, transcribe, type Note, type Raw } from "@/lib/hum";
import { FilePick, Knob, dl } from "./Controls";

const REC_CAP_S = 30;
type Listen = "orig" | "inst" | "both";
const gainsFor = (l: Listen) => [l === "inst" ? 0 : 1, l === "orig" ? 0 : 1];
const BLACK_KEYS = [1, 3, 6, 8, 10];

export default function Hum({ engine, deviceId, onBand }: { engine: Engine | null; deviceId: string; onBand: (name: string, buf: AudioBuffer) => void }) {
  const [file, setFile] = useState<{ name: string; buf: AudioBuffer } | null>(null);
  const [raw, setRaw] = useState<Raw | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [msg, setMsg] = useState("");
  const [inst, setInst] = useState("piano");
  const [octave, setOctave] = useState(0);
  const [transpose, setTranspose] = useState(0);
  const [sens, setSens] = useState(0.5);
  const [minLen, setMinLen] = useState(80);
  const [snapOn, setSnapOn] = useState(false);
  const [part, setPart] = useState<{ buf: AudioBuffer; key: string } | null>(null);
  const [listen, setListen] = useState<Listen>("both");
  const [playing, setPlaying] = useState(false);
  const [rec, setRec] = useState<{ stop: () => void } | null>(null);
  const playRef = useRef<{ srcs: AudioBufferSourceNode[]; g: GainNode[]; t0: number } | null>(null);
  const liveRef = useRef<{ id: string; inst: ReturnType<typeof makeInstrument> } | null>(null);
  const meterRef = useRef<HTMLDivElement>(null);
  const recSRef = useRef<HTMLSpanElement>(null);

  const base = useMemo(() => (raw ? toNotes(raw, 1 - sens, minLen / 1000) : []), [raw, sens, minLen]);
  const key = useMemo(() => estimateKey(base), [base]);
  const notes = useMemo(() => base.map((n) => ({ ...n, midi: (snapOn ? snap(n.midi, key) : n.midi) + 12 * octave + transpose })), [base, key, snapOn, octave, transpose]);
  const renderKey = useMemo(() => JSON.stringify([inst, notes]), [inst, notes]);
  const partBuf = part?.key === renderKey ? part.buf : null;
  const ready = !!partBuf;
  const instLabel = INSTRUMENTS.find((i) => i.id === inst)!.label;

  // Re-render the instrument part offline whenever notes or instrument change.
  useEffect(() => {
    if (!file || !notes.length) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const buf = await renderPart(inst, notes, file.buf.duration);
        if (live) setPart({ buf, key: renderKey });
      } catch (e) {
        if (live) setMsg(`Could not load ${instLabel} samples: ${(e as Error).message}`);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [file, inst, notes, renderKey, instLabel]);

  const stopPlay = useCallback(() => {
    const p = playRef.current;
    p?.srcs.forEach((s) => {
      s.onended = null;
      try {
        s.stop();
      } catch {}
      s.disconnect();
    });
    p?.g.forEach((g) => g.disconnect());
    playRef.current = null;
    setPlaying(false);
  }, []);

  useEffect(() => {
    const p = playRef.current;
    if (!p) return;
    const [gi, go] = gainsFor(listen);
    p.g[0].gain.value = gi;
    p.g[1].gain.value = go;
  }, [listen]);

  const play = async () => {
    if (!engine || !file) return;
    const ctx = await engine.ensureCtx();
    stopPlay();
    const [gi, go] = gainsFor(listen);
    const gIn = new GainNode(ctx, { gain: gi });
    const gOut = new GainNode(ctx, { gain: go });
    gIn.connect(engine.inAnalyser);
    gIn.connect(ctx.destination);
    gOut.connect(engine.outGain);
    const srcs = [new AudioBufferSourceNode(ctx, { buffer: file.buf })];
    srcs[0].connect(gIn);
    if (partBuf) srcs.push(new AudioBufferSourceNode(ctx, { buffer: partBuf }));
    srcs[1]?.connect(gOut);
    const t0 = ctx.currentTime + 0.05;
    srcs.forEach((s) => s.start(t0));
    srcs[0].onended = stopPlay;
    playRef.current = { srcs, g: [gIn, gOut], t0 };
    setPlaying(true);
  };

  const playNote = async (n: Note) => {
    if (!engine) return;
    const ctx = await engine.ensureCtx();
    if (liveRef.current?.id !== inst) {
      liveRef.current?.inst.dispose();
      liveRef.current = { id: inst, inst: makeInstrument(ctx, inst, engine.outGain) };
    }
    const i = liveRef.current.inst;
    await i.ready;
    i.start({ note: n.midi, duration: Math.min(1.5, n.dur) });
  };

  const load = async (name: string, blob: Blob) => {
    if (!engine) return;
    stopPlay();
    setMsg("");
    setRaw(null);
    setPart(null);
    setBusy(true);
    setProgress(0);
    try {
      const buf = await engine.decode(blob);
      setFile({ name, buf });
      setRaw(await transcribe(buf, setProgress));
    } catch (e) {
      setMsg(`Could not read that audio: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const record = async () => {
    if (!engine) return;
    try {
      const ctx = await engine.ensureCtx();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: deviceId === "default" ? undefined : { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const src = new MediaStreamAudioSourceNode(ctx, { mediaStream: stream });
      const an = new AnalyserNode(ctx, { fftSize: 1024 });
      src.connect(an);
      const mr = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      mr.ondataavailable = (e) => chunks.push(e.data);
      const buf = new Float32Array(an.fftSize);
      const t0 = performance.now();
      let raf = 0;
      const tick = () => {
        an.getFloatTimeDomainData(buf);
        let pk = 0;
        for (const v of buf) pk = Math.max(pk, Math.abs(v));
        if (meterRef.current) meterRef.current.style.width = `${Math.max(0, Math.min(100, ((20 * Math.log10(pk || 1e-9) + 60) / 60) * 100))}%`;
        if (recSRef.current) recSRef.current.textContent = `${((performance.now() - t0) / 1000).toFixed(1)} / ${REC_CAP_S} s`;
        raf = requestAnimationFrame(tick);
      };
      const cap = setTimeout(() => mr.stop(), REC_CAP_S * 1000);
      mr.onstop = () => {
        cancelAnimationFrame(raf);
        clearTimeout(cap);
        src.disconnect();
        stream.getTracks().forEach((t) => t.stop());
        setRec(null);
        load("Recording", new Blob(chunks, { type: mr.mimeType }));
      };
      mr.start();
      tick();
      setRec({ stop: () => mr.stop() });
    } catch (e) {
      setMsg(`Could not use the mic: ${(e as Error).message}`);
    }
  };

  const baseName = (file?.name ?? "hum").replace(/\.[^.]+$/, "");
  const outName = `${baseName}-${inst.replace(/_/g, "-")}`;
  const status = busy
    ? `Transcribing ${Math.round(progress * 100)}%`
    : !raw
      ? ""
      : !notes.length
        ? "No notes found. Raise sensitivity or lower the min note length."
        : !ready
          ? `Loading ${instLabel} samples`
          : `${notes.length} notes, ${file!.buf.duration.toFixed(1)} s`;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[12px] text-muted">Hum, sing or whistle a tune, then pick an instrument to hear the same melody on it. Runs in your browser, no GPU needed.</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary" disabled={busy || !engine} onClick={rec ? rec.stop : record}>
          {rec ? <Stop size={14} weight="fill" aria-hidden="true" /> : <Microphone size={14} aria-hidden="true" />}
          {rec ? "Stop" : "Record"}
        </button>
        {rec ? (
          <div className="flex items-center gap-3" role="status">
            <div className="h-1.5 w-32 overflow-hidden rounded-sm bg-line" aria-hidden="true">
              <div ref={meterRef} className="h-full w-0 bg-accent" />
            </div>
            <span ref={recSRef} className="num text-[12px] text-muted" />
          </div>
        ) : (
          <FilePick label="Choose file" name={file?.name} onFile={(f) => !busy && load(f.name, f)} />
        )}
      </div>

      {busy && (
        <Progress value={Math.round(progress * 100)} aria-label="Transcription progress">
          <ProgressTrack>
            <ProgressIndicator />
          </ProgressTrack>
        </Progress>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field>
          <FieldLabel>Instrument</FieldLabel>
          <Select items={INSTRUMENTS.map((i) => ({ value: i.id, label: i.label }))} value={inst} onValueChange={(v) => v && setInst(v as string)}>
            <SelectTrigger aria-label="Instrument">
              <SelectValue />
              <CaretDown size={12} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent>
              {INSTRUMENTS.map((i) => (
                <SelectItem key={i.id} value={i.id}>
                  {i.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Knob label="Octave shift" value={octave} min={-2} max={2} step={1} digits={0} onChange={setOctave} />
        <Knob label="Transpose (semitones)" value={transpose} min={-12} max={12} step={1} digits={0} onChange={setTranspose} />
        <Knob label="Sensitivity" hint="Onset threshold. Higher finds more notes" value={sens} min={0.1} max={0.9} step={0.05} onChange={setSens} />
        <Knob label="Min note length (ms)" value={minLen} min={30} max={300} step={10} digits={0} onChange={setMinLen} />
        <label className="flex items-center gap-3 self-end text-[13px]">
          <Switch checked={snapOn} onCheckedChange={setSnapOn}>
            <SwitchThumb />
          </Switch>
          Snap to scale
          <span className="num text-[12px] text-muted">{base.length ? keyName(key) : "key auto"}</span>
        </label>
      </div>

      {(status || msg) && (
        <p className="num flex items-center gap-2 text-[12px] text-muted" role="status" data-testid="hum-status" data-ready={ready ? "1" : "0"}>
          {(busy || (raw && notes.length > 0 && !ready)) && <span className="size-1.5 animate-pulse rounded-full bg-accent motion-reduce:animate-none" aria-hidden="true" />}
          {msg ? <span className="text-accent">{msg}</span> : status}
        </p>
      )}

      {file && <Roll notes={notes} buf={file.buf} playing={playing} clock={() => (playRef.current && engine?.ctx ? engine.ctx.currentTime - playRef.current.t0 : -1)} onNote={playNote} />}

      {notes.length > 0 && (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Detected notes" data-testid="hum-notes" data-midi={notes.map((n) => n.midi).join(" ")}>
          {notes.map((n, i) => (
            <button key={i} type="button" className="num rounded border border-line px-1.5 text-[11px] leading-5 text-muted hover:border-line-strong hover:text-fg" title={`${n.start.toFixed(2)} s`} onClick={() => playNote(n)}>
              {noteName(n.midi)}
            </button>
          ))}
        </div>
      )}

      {file && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn" disabled={busy} onClick={playing ? stopPlay : play}>
            {playing ? <Stop size={14} weight="fill" aria-hidden="true" /> : <Play size={14} weight="fill" aria-hidden="true" />}
            {playing ? "Stop" : "Play"}
          </button>
          <SegmentedControl aria-label="Listen to" value={listen} onValueChange={(v) => v && setListen(v as Listen)} className="w-72">
            <SegmentedControlIndicator />
            <SegmentedControlItem value="orig">Original</SegmentedControlItem>
            <SegmentedControlItem value="inst">Instrument</SegmentedControlItem>
            <SegmentedControlItem value="both">Both</SegmentedControlItem>
          </SegmentedControl>
        </div>
      )}

      {notes.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn" disabled={!ready} onClick={() => partBuf && dl(encodeWav(partBuf), `${outName}.wav`)}>
            <DownloadSimple size={14} aria-hidden="true" /> Instrument WAV
          </button>
          <button type="button" className="btn" onClick={() => dl(midiFile(notes, INSTRUMENTS.find((i) => i.id === inst)!.program, instLabel), `${outName}.mid`)}>
            <DownloadSimple size={14} aria-hidden="true" /> MIDI
          </button>
          <button type="button" className="btn" disabled={!ready} onClick={() => partBuf && onBand(`${outName}.wav`, partBuf)}>
            <UsersThree size={14} aria-hidden="true" /> Add a band with MRT3
          </button>
        </div>
      )}
    </div>
  );
}

function Roll({ notes, buf, playing, clock, onNote }: { notes: Note[]; buf: AudioBuffer; playing: boolean; clock: () => number; onNote: (n: Note) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const lo = notes.length ? Math.min(...notes.map((n) => n.midi)) - 2 : 58;
  const hi = notes.length ? Math.max(...notes.map((n) => n.midi)) + 2 : 74;
  const WAVE = 0.22;

  const peaks = useMemo(() => {
    const d = buf.getChannelData(0);
    const p = new Float32Array(1024);
    const step = d.length / p.length;
    for (let x = 0; x < p.length; x++) for (let i = Math.floor(x * step); i < Math.floor((x + 1) * step); i++) p[x] = Math.max(p[x], Math.abs(d[i]));
    const max = Math.max(...p) || 1;
    return p.map((v) => v / max);
  }, [buf]);

  const clockRef = useRef(clock);
  clockRef.current = clock;

  useEffect(() => {
    const cv = ref.current!;
    const c = cv.getContext("2d")!;
    let raf = 0;
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(cv.clientWidth * dpr);
      const H = Math.round(cv.clientHeight * dpr);
      if (cv.width !== W || cv.height !== H) {
        cv.width = W;
        cv.height = H;
      }
      const rh = Math.round(H * (1 - WAVE));
      const wh = H - rh;
      const row = rh / (hi - lo + 1);
      const xOf = (t: number) => (t / buf.duration) * W;
      c.fillStyle = "#0a0a0b";
      c.fillRect(0, 0, W, H);
      for (let m = lo; m <= hi; m++) {
        const y = rh - (m - lo + 1) * row;
        if (BLACK_KEYS.includes(((m % 12) + 12) % 12)) {
          c.fillStyle = "#111113";
          c.fillRect(0, y, W, row);
        }
        if (m % 12 === 0) {
          c.fillStyle = "#27272a";
          c.fillRect(0, y + row - dpr, W, dpr);
        }
      }
      // 2 px gap so repeated notes read as separate blocks
      c.fillStyle = "#ff7a1a";
      for (const n of notes) c.fillRect(xOf(n.start), rh - (n.midi - lo + 1) * row + 1, Math.max(2, xOf(n.dur) - 2 * dpr), Math.max(2, row - 2));
      c.font = `${10 * dpr}px ui-monospace, monospace`;
      for (let m = lo; m <= hi; m++) {
        if (m % 12) continue;
        const y = rh - (m - lo) * row;
        c.fillStyle = "#d4d4d8";
        c.fillText(noteName(m), 4 * dpr, y - Math.max(2 * dpr, (row - 8 * dpr) / 2));
      }
      c.fillStyle = "#27272a";
      c.fillRect(0, rh, W, dpr);
      c.fillStyle = "#52525b";
      for (let x = 0; x < W; x++) {
        const h = peaks[Math.floor((x / W) * peaks.length)] * (wh / 2 - 3 * dpr);
        c.fillRect(x, rh + wh / 2 - h, 1, Math.max(1, 2 * h));
      }
      const t = clockRef.current();
      if (playing && t >= 0) {
        c.fillStyle = "#f4f4f5";
        c.fillRect(xOf(t), 0, Math.max(1, dpr), H);
      }
      if (playing) raf = requestAnimationFrame(draw);
    };
    draw();
    const ro = new ResizeObserver(() => draw());
    ro.observe(cv);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [notes, buf, peaks, lo, hi, playing]);

  const click = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * buf.duration;
    const rh = r.height * (1 - WAVE);
    const m = lo + Math.floor((rh - (e.clientY - r.top)) / (rh / (hi - lo + 1)));
    const pad = (4 / r.width) * buf.duration;
    const hit = notes.find((n) => n.midi === m && t >= n.start - pad && t <= n.start + n.dur + pad);
    if (hit) onNote(hit);
  };

  return (
    <canvas
      ref={ref}
      onClick={click}
      className="block h-56 w-full cursor-pointer rounded-md border border-line md:h-64"
      role="img"
      aria-label={`Piano roll of ${notes.length} detected notes over the input waveform. Use the note buttons below to play notes.`}
    />
  );
}
