"use client";

import { useEffect, useRef } from "react";
import { Engine, telemetry, SESSION_CAP_MS } from "@/lib/engine";

const SECONDS = 8;
const db = (v: number) => (v > 0 ? 20 * Math.log10(v) : -Infinity);

function fmtDb(v: number) {
  const d = db(v);
  return d < -60 ? "-inf" : d.toFixed(1);
}

export function Scope({ engine, active }: { engine: Engine | null; active: boolean }) {
  const lanes = useRef<HTMLCanvasElement>(null);
  const meters = useRef<HTMLCanvasElement>(null);
  const readIn = useRef<HTMLSpanElement>(null);
  const readOut = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const cv = lanes.current!;
    const mv = meters.current!;
    const c = cv.getContext("2d")!;
    const m = mv.getContext("2d")!;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const buf = new Float32Array(2048);
    const peaks = [0, 0];
    const holds = [0, 0];
    const rmsS = [0, 0];
    let raf = 0;
    let last = performance.now();
    let carry = 0;
    let lastRead = 0;

    const size = () => {
      const dpr = window.devicePixelRatio || 1;
      for (const el of [cv, mv]) {
        el.width = Math.round(el.clientWidth * dpr);
        el.height = Math.round(el.clientHeight * dpr);
      }
      c.fillStyle = "#0a0a0b";
      c.fillRect(0, 0, cv.width, cv.height);
    };
    size();
    const ro = new ResizeObserver(size);
    ro.observe(cv);

    const level = (a: AnalyserNode | undefined) => {
      if (!a) return [0, 0];
      a.getFloatTimeDomainData(buf);
      let pk = 0;
      let s = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = Math.abs(buf[i]);
        if (v > pk) pk = v;
        s += v * v;
      }
      return [pk, Math.sqrt(s / buf.length)];
    };

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const W = cv.width;
      const H = cv.height;
      const lh = H / 2;
      const ins = level(engine?.inAnalyser);
      const outs = level(engine?.outAnalyser);

      carry += ((now - last) / 1000) * (W / SECONDS);
      last = now;
      const dx = Math.floor(carry);
      if (dx > 0 && (!reduce || now - lastRead > 100)) {
        carry -= dx;
        c.drawImage(cv, -dx, 0);
        c.fillStyle = "#0a0a0b";
        c.fillRect(W - dx, 0, dx, H);
        const draw = (pk: number, y0: number, color: string) => {
          const h = Math.min(1, pk) * (lh / 2 - 4);
          c.fillStyle = color;
          c.fillRect(W - dx, y0 + lh / 2 - h, dx, Math.max(1, h * 2));
        };
        draw(ins[0], 0, "#a1a1aa");
        draw(outs[0], lh, "#ff7a1a");
        c.fillStyle = "#27272a";
        c.fillRect(W - dx, lh, dx, 1);
      }

      const MW = mv.width;
      const MH = mv.height;
      m.clearRect(0, 0, MW, MH);
      [ins, outs].forEach(([pk, rms], i) => {
        holds[i] = pk > holds[i] ? pk : holds[i] * 0.97;
        rmsS[i] = Math.max(rms, rmsS[i] * 0.97);
        peaks[i] = pk;
        const y0 = i * (MH / 2);
        const bh = MH / 2 - 8;
        const yOf = (v: number) => y0 + 4 + bh * (1 - Math.max(0, (db(v) + 60) / 60));
        const bw = MW * 0.5;
        const x = (MW - bw) / 2;
        m.fillStyle = "#18181b";
        m.fillRect(x, y0 + 4, bw, bh);
        m.fillStyle = i ? "#ff7a1a" : "#a1a1aa";
        m.fillRect(x, yOf(rms), bw, y0 + 4 + bh - yOf(rms));
        m.fillStyle = "#f4f4f5";
        m.fillRect(x, yOf(holds[i]), bw, 2);
      });

      if (now - lastRead > 100) {
        lastRead = now;
        if (readIn.current) readIn.current.textContent = `${fmtDb(holds[0])} pk  ${fmtDb(rmsS[0])} rms`;
        if (readOut.current) readOut.current.textContent = `${fmtDb(holds[1])} pk  ${fmtDb(rmsS[1])} rms`;
      }
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [engine]);

  return (
    <section aria-label="Waveforms and levels" className="rounded-lg border border-line bg-panel">
      <div className="flex">
        <div className="relative min-w-0 flex-1">
          <canvas ref={lanes} className="block h-48 w-full md:h-56" aria-hidden="true" />
          <span className="pointer-events-none absolute left-2 top-1.5 z-10 rounded bg-bg px-1 text-[11px] text-muted">Input</span>
          <span className="pointer-events-none absolute left-2 top-[calc(50%+6px)] z-10 rounded bg-bg px-1 text-[11px] text-accent">Model output</span>
          {!active && (
            <span className="pointer-events-none absolute right-3 top-2 text-[11px] text-muted">Idle</span>
          )}
        </div>
        <canvas ref={meters} className="block h-48 w-8 border-l border-line md:h-56" aria-hidden="true" />
      </div>
      <div className="num flex flex-wrap justify-between gap-x-4 border-t border-line px-3 py-1.5 text-[11px] text-muted">
        <span>
          In dBFS <span ref={readIn} data-testid="level-in" />
        </span>
        <span>
          Out dBFS <span ref={readOut} data-testid="level-out" />
        </span>
        <span>{SECONDS} s window</span>
      </div>
    </section>
  );
}

export function Telemetry({ state }: { state: string }) {
  const refs = useRef<Record<string, HTMLElement | null>>({});
  useEffect(() => {
    const id = setInterval(() => {
      const t = telemetry;
      const live = state === "streaming";
      const set = (k: string, v: string, warn?: boolean) => {
        const el = refs.current[k];
        if (!el) return;
        el.textContent = v;
        if (warn !== undefined) el.style.color = warn ? "var(--color-accent)" : "var(--color-ok)";
      };
      set("gpu", t.gpu ? t.gpu.replace("NVIDIA ", "") : "-");
      set("frame", t.frameMs ? `${t.frameMs.toFixed(1)} ms` : "-", t.frameMs ? t.frameMs >= 40 : undefined);
      set("backlog", String(t.backlog));
      set("lag", live && t.lagMs ? `${Math.round(t.lagMs)} ms` : "-");
      set("fill", live ? `${Math.round(t.fillMs)} ms` : "-");
      set("under", String(t.underruns));
      const left = live && t.startedAt ? Math.max(0, SESSION_CAP_MS - (performance.now() - t.startedAt)) / 1000 : 0;
      set("left", live ? `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}` : "15:00");
    }, 200);
    return () => clearInterval(id);
  }, [state]);

  const cell = (k: string, label: string) => (
    <div key={k} className="flex flex-col gap-0.5 px-3 py-2">
      <span className="text-[11px] text-muted">{label}</span>
      <span className="num text-[13px]" data-testid={`t-${k}`} ref={(el) => void (refs.current[k] = el)}>
        -
      </span>
    </div>
  );
  return (
    <section aria-label="Telemetry" className="grid grid-cols-2 divide-line rounded-lg border border-line bg-panel sm:grid-cols-4 lg:grid-cols-8 [&>*]:border-line [&>*]:border-b lg:[&>*]:border-b-0 lg:[&>*:not(:last-child)]:border-r">
      {cell("gpu", "GPU")}
      {cell("frame", "Per 40 ms frame")}
      {cell("backlog", "Backlog frames")}
      {cell("lag", "End to end lag")}
      {cell("fill", "Jitter buffer")}
      {cell("under", "Underruns")}
      {cell("left", "Time left")}
      <div className="flex flex-col gap-0.5 px-3 py-2">
        <span className="text-[11px] text-muted">Connection</span>
        <span className="num text-[13px]" data-testid="t-conn">{state}</span>
      </div>
    </section>
  );
}
