"use client";

import { useEffect, useMemo, useState } from "react";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Listbox, ListboxItem } from "@ui-sdk/react/listbox";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui-sdk/react/select";
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack, SliderValue } from "@ui-sdk/react/slider";
import { ArrowCounterClockwise, CaretDown, FileAudio, UploadSimple } from "@phosphor-icons/react";
import { MRT_URL, type Config } from "@/lib/engine";

export const DEFAULTS = { temperature: 1.0, top_k: 30, cfg_style: 1.4, cfg_audio: 0.6, cfg_role: 3.6 };
const ROLES = ["auto", "bass", "drums", "other", "bass+drums", "bass+other", "drums+other", "bass+drums+other"];
const roleLabel = (r: string) => (r === "auto" ? "Auto" : r.split("+").map((s) => s[0].toUpperCase() + s.slice(1)).join(" + "));

export type Preset = { title: string; roles: string[] };
type Source = "preset" | "text" | "audio" | "none";

export function Knob(p: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  digits?: number;
  hint?: string;
}) {
  return (
    <Field>
      <Slider
        value={p.value}
        min={p.min}
        max={p.max}
        step={p.step}
        onValueChange={(v) => p.onChange(v as number)}
        format={{ maximumFractionDigits: p.digits ?? 2, minimumFractionDigits: p.digits ?? 2 }}
      >
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel title={p.hint}>{p.label}</FieldLabel>
          <SliderValue />
        </div>
        <SliderControl>
          <SliderTrack>
            <SliderIndicator />
            <SliderThumb />
          </SliderTrack>
        </SliderControl>
      </Slider>
    </Field>
  );
}

export function FilePick({ label, onFile, name }: { label: string; onFile: (f: File) => void; name?: string }) {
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

export const dl = (blob: Blob, name: string) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

export function Controls({ cfg, setCfg, presets }: { cfg: Config; setCfg: (c: Partial<Config>) => void; presets: Preset[] }) {
  const [source, setSource] = useState<Source>("preset");
  const [query, setQuery] = useState("");
  const [preset, setPreset] = useState<string | null>(cfg.style && "preset" in cfg.style ? cfg.style.preset : null);
  const [text, setText] = useState("");
  const [tokens, setTokens] = useState<number[] | null>(null);
  const [audioMsg, setAudioMsg] = useState("");

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return presets.filter((p) => !q || p.title.toLowerCase().includes(q) || p.roles.some((r) => r.includes(q)));
  }, [presets, query]);

  // text prompt applies after a short pause in typing
  useEffect(() => {
    if (source !== "text") return;
    const t = setTimeout(() => setCfg({ style: text.trim() ? { text: text.trim() } : null }), 400);
    return () => clearTimeout(t);
  }, [text, source, setCfg]);

  const pickSource = (s: Source) => {
    setSource(s);
    if (s === "none") setCfg({ style: null });
    if (s === "preset") setCfg({ style: preset ? { preset } : null });
    if (s === "audio") setCfg({ style: tokens ? { tokens } : null });
  };

  const uploadStyle = async (f: File) => {
    setAudioMsg(`Analyzing ${f.name}`);
    try {
      const fd = new FormData();
      fd.append("file", f);
      const r = await fetch(`${MRT_URL}/style-audio`, { method: "POST", body: fd });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      setTokens(j.tokens);
      setCfg({ style: { tokens: j.tokens } });
      setAudioMsg(`Using style from ${f.name}`);
    } catch (e) {
      setAudioMsg(`Could not analyze the clip: ${(e as Error).message}`);
    }
  };

  const suggested = preset ? presets.find((p) => p.title === preset)?.roles ?? [] : [];
  const suggestedRole = suggested.length ? ROLES.find((r) => r === [...suggested].sort().join("+")) : undefined;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <h2 className="text-[13px] font-medium">Style</h2>
        <SegmentedControl aria-label="Style source" value={source} onValueChange={(v) => v && pickSource(v as Source)}>
          <SegmentedControlIndicator />
          <SegmentedControlItem value="preset">Preset</SegmentedControlItem>
          <SegmentedControlItem value="text">Text</SegmentedControlItem>
          <SegmentedControlItem value="audio">Audio clip</SegmentedControlItem>
          <SegmentedControlItem value="none">None</SegmentedControlItem>
        </SegmentedControl>

        {source === "preset" && (
          <>
            <Input type="search" aria-label="Search presets" placeholder={`Search ${presets.length} presets`} value={query} onChange={(e) => setQuery(e.target.value)} />
            {presets.length === 0 ? (
              <p className="text-[12px] text-muted">Presets load when the GPU is ready.</p>
            ) : (
              <Listbox
                aria-label="Presets"
                value={preset}
                onValueChange={(v) => {
                  const t = v as string | null;
                  setPreset(t);
                  setCfg({ style: t ? { preset: t } : null });
                }}
              >
                {shown.map((p) => (
                  <ListboxItem key={p.title} value={p.title}>
                    <span className="truncate">{p.title}</span>
                    <span className="flex flex-wrap gap-1">
                      {p.roles.length ? (
                        p.roles.map((r) => (
                          <span key={r} className="rounded border border-line px-1 text-[10px] leading-4 text-muted">
                            {r}
                          </span>
                        ))
                      ) : (
                        <span className="text-[10px] leading-4 text-muted">any role</span>
                      )}
                    </span>
                  </ListboxItem>
                ))}
              </Listbox>
            )}
          </>
        )}
        {source === "text" && (
          <Field>
            <FieldLabel>Describe the sound</FieldLabel>
            <Input placeholder="warm upright bass, brushed drums" value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        )}
        {source === "audio" && (
          <div className="flex flex-col gap-2">
            <label className="btn w-fit cursor-pointer focus-within:outline-2 focus-within:outline-accent">
              <UploadSimple size={14} aria-hidden="true" />
              Choose a style clip
              <input type="file" accept="audio/*" className="sr-only" onChange={(e) => e.target.files?.[0] && uploadStyle(e.target.files[0])} />
            </label>
            <p className="text-[12px] text-muted" aria-live="polite">
              {audioMsg || "Up to 20 MB. The first 30 s set the style."}
            </p>
          </div>
        )}
        {source === "none" && <p className="text-[12px] text-muted">No style. The model only follows your input.</p>}
      </div>

      <Field>
        <FieldLabel>Role</FieldLabel>
        <Select items={ROLES.map((r) => ({ value: r, label: roleLabel(r) }))} value={cfg.role ?? "auto"} onValueChange={(v) => setCfg({ role: !v || v === "auto" ? null : (v as string) })}>
          <SelectTrigger>
            <SelectValue />
            <CaretDown size={12} aria-hidden="true" />
          </SelectTrigger>
          <SelectContent>
            {ROLES.map((r) => (
              <SelectItem key={r} value={r}>
                {roleLabel(r)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {suggestedRole && suggestedRole !== (cfg.role ?? "auto") && (
          <button type="button" className="mt-1 w-fit text-left text-[12px] text-muted underline decoration-line-strong underline-offset-2 hover:text-fg" onClick={() => setCfg({ role: suggestedRole })}>
            {preset} suits {roleLabel(suggestedRole)}. Use it
          </button>
        )}
      </Field>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-[13px] font-medium">Guidance</h2>
          <button type="button" className="btn h-7 px-2 text-[12px]" onClick={() => setCfg(DEFAULTS)}>
            <ArrowCounterClockwise size={12} aria-hidden="true" />
            Reset
          </button>
        </div>
        <Knob label="Follow style" hint="cfg_style" value={cfg.cfg_style} min={-1} max={4} step={0.05} onChange={(v) => setCfg({ cfg_style: v })} />
        <Knob label="Follow input" hint="cfg_audio" value={cfg.cfg_audio} min={0} max={2} step={0.05} onChange={(v) => setCfg({ cfg_audio: v })} />
        <Knob label="Stick to role" hint="cfg_role" value={cfg.cfg_role} min={-1} max={4} step={0.05} onChange={(v) => setCfg({ cfg_role: v })} />
        <Knob label="Temperature" value={cfg.temperature} min={0.05} max={3} step={0.05} onChange={(v) => setCfg({ temperature: v })} />
        <Knob label="Top-k" value={cfg.top_k} min={1} max={1024} step={1} digits={0} onChange={(v) => setCfg({ top_k: v })} />
      </div>
    </div>
  );
}
