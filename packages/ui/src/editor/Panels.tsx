import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons";
import { HARNESS_LABEL } from "../components/ui";
import {
  CRON_PRESETS, ID_RE, describeCron, diagsAt, localTimezone, manualTrigger, renameStep, schedules, upstreamOf, wouldCycle,
  type Def, type Diag, type InputSpec, type Step, type Trigger,
} from "./model";

export type Update = (fn: (d: Def) => Def, key?: string) => void;
export interface Globals { harness: string; workingDirectory?: string; timeout: string; idleTimeout: string; interventionTimeout: string }
export interface HarnessOption { harness: string; available: boolean }

declare global {
  interface Window { oridagDesktop?: { chooseFolder: (current?: string) => Promise<string | null>; platform?: string; onFullScreen?: (cb: (on: boolean) => void) => void } }
}
export const canPickFolder = () => typeof window !== "undefined" && !!window.oridagDesktop?.chooseFolder;

// ───────── form building blocks ─────────
export function Field({ label, hint, errors, children, inline }: { label: ReactNode; hint?: ReactNode; errors?: Diag[]; children: ReactNode; inline?: boolean }) {
  const errs = errors?.filter((d) => d.severity === "error") ?? [];
  const warns = errors?.filter((d) => d.severity === "warning") ?? [];
  return (
    <div className={`field ${inline ? "inline" : ""} ${errs.length ? "invalid" : ""}`}>
      <label>{label}</label>
      {children}
      {errs.map((d, i) => <div key={i} className="field-err">{d.message}</div>)}
      {warns.map((d, i) => <div key={`w${i}`} className="field-warn">{d.message}</div>)}
      {hint && !errs.length && <div className="hint">{hint}</div>}
    </div>
  );
}

function Section({ title, summary, children, defaultOpen = true, testid }: { title: string; summary?: string; children: ReactNode; defaultOpen?: boolean; testid?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={`pane-section ${open ? "open" : ""}`} data-testid={testid}>
      <button className="pane-section-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>{title}</span>{!open && summary && <span className="summary">{summary}</span>}
        <span className="spacer" /><Icon name="back" size={14} className="chev" />
      </button>
      {open && <div className="pane-section-body">{children}</div>}
    </section>
  );
}

export function FolderField({ value, onChange, placeholder, inputId }: { value: string; onChange: (v: string) => void; placeholder?: string; inputId?: string }) {
  return (
    <div className="h-stack" style={{ gap: 6 }}>
      <input id={inputId} className="input mono-input" value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} data-testid={inputId} />
      {canPickFolder() && (
        <button className="btn" type="button" onClick={async () => { const p = await window.oridagDesktop!.chooseFolder(value || undefined); if (p) onChange(p); }}>Choose…</button>
      )}
    </div>
  );
}

function HarnessSelect({ value, onChange, inherit, options, testid }: { value?: string; onChange: (v: string | undefined) => void; inherit: string; options: HarnessOption[]; testid?: string }) {
  const ids = [...new Set([...options.map((o) => o.harness), ...(value ? [value] : [])])];
  return (
    <select className="select" value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)} data-testid={testid}>
      <option value="">{inherit}</option>
      {ids.map((h) => {
        const o = options.find((x) => x.harness === h);
        return <option key={h} value={h}>{HARNESS_LABEL[h] ?? h}{o && !o.available ? " (not installed)" : ""}</option>;
      })}
    </select>
  );
}

function DurationInput({ value, onChange, placeholder, testid }: { value?: string; onChange: (v: string | undefined) => void; placeholder: string; testid?: string }) {
  return <input className="input" value={value ?? ""} placeholder={placeholder} onChange={(e) => onChange(e.target.value.trim() || undefined)} data-testid={testid} />;
}

/** A text input that only commits on blur/Enter: used for ids and names that other things refer to. */
function CommitInput({ value, onCommit, className = "input", testid, validate }: { value: string; onCommit: (v: string) => void; className?: string; testid?: string; validate?: (v: string) => string | null }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const problem = v !== value ? validate?.(v) ?? null : null;
  const commit = () => { if (v !== value) { if (problem) setV(value); else onCommit(v); } };
  return (
    <>
      <input className={className} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} data-testid={testid}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { setV(value); } }} />
      {problem && <div className="field-err">{problem}</div>}
    </>
  );
}

function from(source: "step" | "workflow" | "settings" | "built-in") {
  return source === "workflow" ? "from workflow settings" : source === "settings" ? "from Settings" : "default";
}

// ───────── step ─────────
export function StepPanel({ id, def, update, diags, globals, harnesses, onDelete, onRenamed, onNameCommit }: {
  id: string; def: Def; update: Update; diags: Diag[]; globals: Globals; harnesses: HarnessOption[];
  onDelete: () => void; onRenamed: (to: string) => void; onNameCommit?: (name: string) => void;
}) {
  const s = def.steps[id];
  const prompt = useRef<HTMLTextAreaElement>(null);
  if (!s) return null;
  const set = (patch: Partial<Step>, key: string) => update((d) => ({ ...d, steps: { ...d.steps, [id]: { ...d.steps[id], ...patch } } }), `${id}.${key}`);
  const at = (...p: (string | number)[]) => diagsAt(diags, ["steps", id, ...p]);
  const others = Object.keys(def.steps).filter((k) => k !== id);
  const deps = s.dependsOn ?? [];
  const inputs = Object.keys(manualTrigger(def)?.inputs ?? {});
  const upstream = upstreamOf(def.steps, id);
  const available = [...upstream].flatMap((u) => Object.entries(def.steps[u]?.outputs ?? {}).map(([o, spec]) => ({ ref: `${u}.${o}`, label: `${def.steps[u].name || u} › ${spec.file || o}`, name: o })));
  const bound = new Set(Object.values(s.inputs ?? {}).map((b) => b.from));

  const wfHarness = def.defaults?.harness;
  const harnessInherit = `${HARNESS_LABEL[wfHarness ?? globals.harness] ?? wfHarness ?? globals.harness} (${from(wfHarness ? "workflow" : "settings")})`;
  const wd = def.defaults?.workingDirectory ? { v: def.defaults.workingDirectory, src: "workflow" as const } : globals.workingDirectory ? { v: globals.workingDirectory, src: "settings" as const } : null;
  const inh = (k: "timeout" | "idleTimeout" | "interventionTimeout") => def.defaults?.[k] ? `${def.defaults[k]} · ${from("workflow")}` : `${globals[k]} · ${from("settings")}`;
  const trust = s.trust ?? def.defaults?.trust ?? "trusted";
  const execSummary = [s.harness ? HARNESS_LABEL[s.harness] : null, s.timeout && `timeout ${s.timeout}`, s.retry?.max ? `${s.retry.max} retr${s.retry.max > 1 ? "ies" : "y"}` : null, trust === "ask" ? "asks first" : null].filter(Boolean).join(" · ");

  const insert = (text: string) => {
    const el = prompt.current;
    const cur = s.prompt ?? "";
    const at = el ? el.selectionStart : cur.length;
    const end = el ? el.selectionEnd : cur.length;
    set({ prompt: cur.slice(0, at) + text + cur.slice(end) }, "prompt");
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + text.length, at + text.length); });
  };
  const toggleDep = (d: string, on: boolean) => update((df) => {
    const st = df.steps[id];
    const next = on ? [...(st.dependsOn ?? []), d] : (st.dependsOn ?? []).filter((x) => x !== d);
    // Dropping a dependency can make bound files no longer upstream; drop those bindings too.
    const tmp = { ...df.steps, [id]: { ...st, dependsOn: next } };
    const up = upstreamOf(tmp, id);
    const ins = Object.fromEntries(Object.entries(st.inputs ?? {}).filter(([, b]) => up.has(b.from.split(".")[0])));
    return { ...df, steps: { ...tmp, [id]: { ...tmp[id], inputs: ins } } };
  });
  const outputs = Object.entries(s.outputs ?? {});
  const renameOutput = (oldName: string, newName: string) => update((df) => {
    const st = df.steps[id];
    const outs = Object.fromEntries(Object.entries(st.outputs ?? {}).map(([k, v]) => [k === oldName ? newName : k, v]));
    const steps: Record<string, Step> = { ...df.steps, [id]: { ...st, outputs: outs } };
    for (const [k, other] of Object.entries(steps)) {
      if (!other.inputs) continue;
      steps[k] = { ...other, inputs: Object.fromEntries(Object.entries(other.inputs).map(([n, b]) => [n, b.from === `${id}.${oldName}` ? { ...b, from: `${id}.${newName}` } : b])) };
    }
    return { ...df, steps };
  });

  return (
    <>
      <Section title="Step">
        <Field label="Name" errors={at("name")}>
          <input className="input" value={s.name ?? ""} placeholder={id} onChange={(e) => set({ name: e.target.value }, "name")} onBlur={(e) => onNameCommit?.(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") onNameCommit?.((e.target as HTMLInputElement).value); }} data-testid="step-name" autoFocus={!s.name && !s.prompt} />
        </Field>
        <Field label="Prompt" errors={at("prompt")} hint="The agent also gets TASK.md, the shared notes for the run, and can save files to artifacts/.">
          <textarea ref={prompt} className="input prompt-input" rows={9} value={s.prompt ?? ""} placeholder="What should the agent do in this step?"
            onChange={(e) => set({ prompt: e.target.value }, "prompt")} data-testid="step-prompt" />
          {inputs.length > 0 && (
            <div className="chips">
              <span className="muted" style={{ fontSize: 12 }}>Insert:</span>
              {inputs.map((n) => <button key={n} className="chip" type="button" onClick={() => insert(`\${inputs.${n}}`)}>{n}</button>)}
            </div>
          )}
        </Field>
      </Section>

      <Section title="Runs after" summary={deps.length ? deps.map((d) => def.steps[d]?.name || d).join(", ") : "Start"} testid="deps">
        {!others.length ? <p className="muted pane-note">This is the only step. Add more steps, then connect them here or by dragging between steps on the canvas.</p> : (
          <div className="checks">
            {others.map((o) => {
              const on = deps.includes(o);
              const cyc = !on && wouldCycle(def.steps, o, id);
              return (
                <label key={o} className={cyc ? "disabled" : ""} title={cyc ? `${def.steps[o].name || o} already runs after this step` : ""}>
                  <input type="checkbox" checked={on} disabled={cyc} onChange={(e) => toggleDep(o, e.target.checked)} />
                  {def.steps[o].name || o}
                </label>
              );
            })}
          </div>
        )}
        {at("dependsOn").map((d, i) => <div key={i} className="field-err">{d.message}</div>)}
        <p className="muted pane-note">{deps.length ? "Starts when all of these succeed." : "Starts as soon as the run starts."}</p>
      </Section>

      <Section title="Files" summary={[outputs.length && `${outputs.length} produced`, bound.size && `${bound.size} used`].filter(Boolean).join(" · ") || "None"} defaultOpen={outputs.length > 0 || bound.size > 0}>
        <div className="sub-label">Produces</div>
        {outputs.map(([name, o]) => (
          <div key={name} className="file-row">
            <CommitInput value={name} className="input sm" validate={(v) => !ID_RE.test(v) ? "Letters, digits, - or _" : v !== name && s.outputs?.[v] ? "Already used" : null} onCommit={(v) => renameOutput(name, v)} />
            <input className="input sm mono-input" value={o.file} placeholder="artifacts/out.md" onChange={(e) => set({ outputs: { ...s.outputs, [name]: { ...o, file: e.target.value } } }, `out.${name}`)} />
            <label className="mini-check" title="Fail the step if the file is missing"><input type="checkbox" checked={o.required !== false} onChange={(e) => set({ outputs: { ...s.outputs, [name]: { ...o, required: e.target.checked ? undefined : false } } }, `outreq.${name}`)} />Required</label>
            <button className="btn ghost icon sm" title="Remove" onClick={() => { const n = { ...s.outputs }; delete n[name]; set({ outputs: n }, `outdel`); }}><Icon name="x" size={14} /></button>
            {at("outputs", name).map((d, i) => <div key={i} className="field-err" style={{ gridColumn: "1 / -1" }}>{d.message}</div>)}
          </div>
        ))}
        <button className="btn sm ghost add-btn" onClick={() => {
          let n = "result"; for (let i = 2; s.outputs?.[n]; i++) n = `result-${i}`;
          set({ outputs: { ...s.outputs, [n]: { file: `artifacts/${id}-${n}.md` } } }, "outadd");
        }}><Icon name="plus" size={13} /> Add a file this step writes</button>

        <div className="sub-label" style={{ marginTop: 14 }}>Uses</div>
        {Object.entries(s.inputs ?? {}).map(([name, b]) => {
          const label = available.find((a) => a.ref === b.from)?.label ?? b.from;
          return (
            <div key={name} className="file-row uses">
              <span className="mono-input file-ref">{label}</span>
              <button className="btn ghost icon sm" title="Remove" onClick={() => { const n = { ...s.inputs }; delete n[name]; set({ inputs: n }, "indel"); }}><Icon name="x" size={14} /></button>
              {at("inputs", name).map((d, i) => <div key={i} className="field-err" style={{ gridColumn: "1 / -1" }}>{d.message}</div>)}
            </div>
          );
        })}
        {available.filter((a) => !bound.has(a.ref)).length > 0 ? (
          <select className="select sm" value="" onChange={(e) => {
            const a = available.find((x) => x.ref === e.target.value); if (!a) return;
            let n = a.name; for (let i = 2; s.inputs?.[n]; i++) n = `${a.name}-${i}`;
            set({ inputs: { ...s.inputs, [n]: { from: a.ref } } }, "inadd");
          }}>
            <option value="">Add a file from an earlier step…</option>
            {available.filter((a) => !bound.has(a.ref)).map((a) => <option key={a.ref} value={a.ref}>{a.label}</option>)}
          </select>
        ) : !Object.keys(s.inputs ?? {}).length && <p className="muted pane-note">Files that earlier steps produce can be passed in here. Oridag checks they haven't changed since.</p>}
      </Section>

      <Section title="Agent and limits" summary={execSummary || "Inherited"} defaultOpen={false} testid="exec">
        <div className="grid-2">
          <Field label="Agent" errors={at("harness")}>
            <HarnessSelect value={s.harness} onChange={(v) => set({ harness: v as Step["harness"] }, "harness")} inherit={harnessInherit} options={harnesses} testid="step-harness" />
          </Field>
          <Field label="Model" errors={at("model")}>
            <input className="input" value={s.model ?? ""} placeholder="Agent default" onChange={(e) => set({ model: e.target.value || undefined }, "model")} />
          </Field>
        </div>
        <Field label="Project folder" errors={at("workingDirectory")} hint={wd ? `Leave empty to use ${wd.v} (${from(wd.src)}).` : "Optional. Leave empty and the step works in a fresh folder for each run."}>
          <FolderField value={s.workingDirectory ?? ""} onChange={(v) => set({ workingDirectory: v || undefined }, "wd")} placeholder={wd?.v ?? "A fresh folder for each run"} />
        </Field>
        <Field label="Permissions" errors={at("trust")} hint={trust === "ask" ? "The agent asks before running tools. Requests wait in the Inbox." : "The agent runs tools without asking. If the agent still needs permission, the step waits in the Inbox."}>
          <div className="seg">
            <button className={trust !== "ask" ? "on" : ""} onClick={() => set({ trust: def.defaults?.trust === "ask" ? "trusted" : undefined }, "trust")}>Skip approvals</button>
            <button className={trust === "ask" ? "on" : ""} onClick={() => set({ trust: "ask" }, "trust")}>Ask first</button>
          </div>
        </Field>
        <div className="grid-2">
          <Field label="Time limit" errors={at("timeout")}><DurationInput value={s.timeout} onChange={(v) => set({ timeout: v }, "timeout")} placeholder={inh("timeout")} /></Field>
          <Field label="Stop if silent for" errors={at("idleTimeout")}><DurationInput value={s.idleTimeout} onChange={(v) => set({ idleTimeout: v }, "idle")} placeholder={inh("idleTimeout")} /></Field>
          <Field label="Retries" errors={at("retry")}>
            <input className="input" type="number" min={0} max={10} value={s.retry?.max ?? ""} placeholder="0"
              onChange={(e) => { const n = e.target.value === "" ? undefined : Math.max(0, Math.min(10, Math.floor(+e.target.value))); set({ retry: n ? { ...s.retry, max: n } : undefined }, "retry"); }} />
          </Field>
          <Field label="First retry after" errors={at("retry", "backoff")}>
            <DurationInput value={s.retry?.backoff?.initial} placeholder="30s" onChange={(v) => s.retry?.max && set({ retry: { ...s.retry, backoff: { ...s.retry.backoff, initial: v } } }, "backoff")} />
          </Field>
          <Field label="Approval wait limit" errors={at("interventionTimeout")}><DurationInput value={s.interventionTimeout} onChange={(v) => set({ interventionTimeout: v }, "itimeout")} placeholder={inh("interventionTimeout")} /></Field>
          <Field label="If nobody answers">
            <select className="select" value={s.onInterventionTimeout ?? ""} onChange={(e) => set({ onInterventionTimeout: (e.target.value || undefined) as Step["onInterventionTimeout"] }, "onit")}>
              <option value="">Fail the step</option><option value="cancel">Cancel the run</option>
            </select>
          </Field>
          <Field label="Parallel runs of this step" errors={at("concurrency")}>
            <input className="input" type="number" min={1} value={s.concurrency ?? ""} placeholder="No limit"
              onChange={(e) => set({ concurrency: e.target.value === "" ? undefined : Math.max(1, Math.floor(+e.target.value)) }, "conc")} />
          </Field>
        </div>
        <label className="check-line">
          <input type="checkbox" checked={!!s.idempotent} onChange={(e) => set({ idempotent: e.target.checked || undefined }, "idem")} />
          <span>Safe to restart after a crash<span className="hint-inline">Otherwise the step waits for you to resume it.</span></span>
        </label>
      </Section>

      <Section title="Advanced" defaultOpen={false}>
        <Field label="Step ID" hint="Used in exported YAML and file bindings. References update when you change it." errors={diagsAt(diags, ["steps", id], true)}>
          <CommitInput value={id} testid="step-id" validate={(v) => !ID_RE.test(v) ? "Start with a letter; use letters, digits, - or _" : def.steps[v] ? "Another step has this ID" : null}
            onCommit={(v) => { update((d) => renameStep(d, id, v)); onRenamed(v); }} />
        </Field>
        <button className="btn danger" onClick={onDelete} data-testid="delete-step"><Icon name="trash" size={14} /> Delete step</button>
      </Section>
    </>
  );
}

// ───────── start / triggers ─────────
export function TriggerPanel({ def, update, diags, scheduleToggle }: { def: Def; update: Update; diags: Diag[]; scheduleToggle?: ReactNode }) {
  const manual = manualTrigger(def);
  const mIndex = (def.triggers ?? []).findIndex((t) => t.type === "manual");
  const specs = Object.entries(manual?.inputs ?? {}) as [string, InputSpec][];
  const sched = schedules(def);
  const tzs = useMemo(() => { try { return (Intl as any).supportedValuesOf("timeZone") as string[]; } catch { return []; } }, []);

  const setInputs = (inputs: Record<string, InputSpec>, key?: string) => update((d) => {
    const triggers = [...(d.triggers ?? [])];
    const i = triggers.findIndex((t) => t.type === "manual");
    if (i >= 0) triggers[i] = { ...triggers[i], inputs };
    else triggers.unshift({ id: uniqueTriggerId(d, "manual"), type: "manual", inputs });
    return { ...d, triggers };
  }, key);
  const renameInput = (from: string, to: string) => update((d) => {
    const triggers = (d.triggers ?? []).map((t) => {
      if (t.type === "manual") return { ...t, inputs: Object.fromEntries(Object.entries(t.inputs ?? {}).map(([k, v]) => [k === from ? to : k, v])) };
      if (t.inputs && from in t.inputs) return { ...t, inputs: Object.fromEntries(Object.entries(t.inputs).map(([k, v]) => [k === from ? to : k, v])) };
      return t;
    });
    const re = new RegExp(`\\$\\{\\s*inputs\\.${from.replace(/[-]/g, "\\-")}\\s*\\}`, "g");
    const steps = Object.fromEntries(Object.entries(d.steps).map(([k, s]) => [k, { ...s, prompt: (s.prompt ?? "").replace(re, `\${inputs.${to}}`) }]));
    return { ...d, triggers, steps };
  });
  const setSchedule = (tid: string, patch: Partial<Trigger>, key: string) => update((d) => ({ ...d, triggers: (d.triggers ?? []).map((t) => (t.id === tid ? { ...t, ...patch } : t)) }), `${tid}.${key}`);
  const tIndex = (tid: string) => (def.triggers ?? []).findIndex((t) => t.id === tid);

  return (
    <>
      <Section title="Run inputs" summary={specs.length ? specs.map(([k]) => k).join(", ") : "None"} testid="run-inputs">
        <p className="muted pane-note" style={{ marginTop: 0 }}>Asked for when you start a run. Use them in prompts as <code>{"${inputs.name}"}</code>.</p>
        {specs.map(([name, spec]) => (
          <div key={name} className="input-card">
            <div className="grid-2">
              <Field label="Name"><CommitInput value={name} testid={`input-name-${name}`} validate={(v) => !ID_RE.test(v) ? "Letters, digits, - or _" : specs.some(([k]) => k === v) ? "Already used" : null} onCommit={(v) => renameInput(name, v)} /></Field>
              <Field label="Type">
                <select className="select" value={spec.type ?? "string"} onChange={(e) => setInputs({ ...manual!.inputs, [name]: { ...spec, type: e.target.value === "string" ? undefined : e.target.value as InputSpec["type"], default: undefined } }, `in.${name}.type`)}>
                  <option value="string">Text</option><option value="number">Number</option><option value="boolean">Yes / no</option>
                </select>
              </Field>
            </div>
            <Field label="Question shown when starting a run">
              <input className="input" value={spec.description ?? ""} placeholder={`e.g. Which ${name}?`} onChange={(e) => setInputs({ ...manual!.inputs, [name]: { ...spec, description: e.target.value || undefined } }, `in.${name}.desc`)} />
            </Field>
            <div className="h-stack" style={{ justifyContent: "space-between" }}>
              <label className="check-line" style={{ margin: 0 }}><input type="checkbox" checked={!!spec.required} onChange={(e) => setInputs({ ...manual!.inputs, [name]: { ...spec, required: e.target.checked || undefined } }, `in.${name}.req`)} /> Required</label>
              <button className="btn sm ghost danger" onClick={() => { const n = { ...manual!.inputs }; delete n[name]; setInputs(n); }}><Icon name="trash" size={13} /> Remove</button>
            </div>
            {diagsAt(diags, ["triggers", mIndex, "inputs", name]).map((d, i) => <div key={i} className="field-err">{d.message}</div>)}
          </div>
        ))}
        <button className="btn sm ghost add-btn" data-testid="add-input" onClick={() => {
          let n = "input"; for (let i = 2; manual?.inputs?.[n]; i++) n = `input-${i}`;
          setInputs({ ...(manual?.inputs ?? {}), [n]: { required: true } });
        }}><Icon name="plus" size={13} /> Add an input</button>
      </Section>

      <Section title="Schedules" summary={sched.length ? sched.map((t) => describeCron(t.cron)).join(", ") : "None"} defaultOpen testid="schedules">
        {scheduleToggle}
        {sched.map((t) => {
          const i = tIndex(t.id);
          const preset = CRON_PRESETS.find((p) => p.cron === t.cron)?.cron ?? "custom";
          return (
            <div key={t.id} className="input-card">
              <Field label="When" errors={diagsAt(diags, ["triggers", i, "cron"])} hint={preset === "custom" ? <>Cron: minute hour day month weekday. {describeCron(t.cron) !== t.cron && describeCron(t.cron)}</> : undefined}>
                <select className="select" value={preset} onChange={(e) => e.target.value !== "custom" && setSchedule(t.id, { cron: e.target.value }, "cron")}>
                  {CRON_PRESETS.map((p) => <option key={p.cron} value={p.cron}>{p.label}</option>)}
                  <option value="custom">Custom…</option>
                </select>
                {preset === "custom" && <input className="input mono-input" value={t.cron ?? ""} placeholder="0 9 * * 1-5" onChange={(e) => setSchedule(t.id, { cron: e.target.value }, "cron")} style={{ marginTop: 6 }} />}
              </Field>
              <Field label="Time zone" errors={diagsAt(diags, ["triggers", i, "timezone"])}>
                <input className="input" list="oridag-tz" value={t.timezone ?? ""} onChange={(e) => setSchedule(t.id, { timezone: e.target.value }, "tz")} />
              </Field>
              <div className="grid-2">
                <Field label="If the computer was off">
                  <select className="select" value={t.misfire ?? "skip"} onChange={(e) => setSchedule(t.id, { misfire: e.target.value === "skip" ? undefined : "run_once" }, "misfire")}>
                    <option value="skip">Skip that run</option><option value="run_once">Run it once later</option>
                  </select>
                </Field>
                <Field label="If the last run is still going">
                  <select className="select" value={t.overlap ?? "skip_if_running"} onChange={(e) => setSchedule(t.id, { overlap: e.target.value as Trigger["overlap"] }, "overlap")}>
                    <option value="skip_if_running">Skip</option><option value="queue">Wait, then run</option><option value="allow">Run anyway</option>
                  </select>
                </Field>
              </div>
              {specs.length > 0 && (
                <>
                  <div className="sub-label">Inputs for scheduled runs</div>
                  {specs.map(([n, spec]) => (
                    <Field key={n} label={n} inline>
                      <input className="input" value={String(t.inputs?.[n] ?? "")} placeholder={spec.required ? "Required" : "Optional"}
                        onChange={(e) => { const v = e.target.value; const ins = { ...(t.inputs ?? {}) }; if (v === "") delete ins[n]; else ins[n] = spec.type === "number" && v.trim() !== "" && !isNaN(+v) ? +v : spec.type === "boolean" ? v === "true" : v; setSchedule(t.id, { inputs: ins }, `inputs.${n}`); }} />
                    </Field>
                  ))}
                </>
              )}
              <div style={{ textAlign: "right" }}>
                <button className="btn sm ghost danger" onClick={() => update((d) => ({ ...d, triggers: (d.triggers ?? []).filter((x) => x.id !== t.id) }))}><Icon name="trash" size={13} /> Remove schedule</button>
              </div>
            </div>
          );
        })}
        <button className="btn sm ghost add-btn" data-testid="add-schedule" onClick={() => update((d) => ({ ...d, triggers: [...(d.triggers ?? []), { id: uniqueTriggerId(d, "schedule"), type: "schedule", cron: "0 9 * * 1-5", timezone: localTimezone() }] }))}>
          <Icon name="plus" size={13} /> Add a schedule
        </button>
        <datalist id="oridag-tz">{tzs.map((z) => <option key={z} value={z} />)}</datalist>
      </Section>
    </>
  );
}

function uniqueTriggerId(d: Def, base: string): string {
  const ids = new Set((d.triggers ?? []).map((t) => t.id));
  if (!ids.has(base)) return base;
  for (let i = 2; ; i++) if (!ids.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ───────── workflow ─────────
export function WorkflowPanel({ def, update, diags, globals, harnesses }: { def: Def; update: Update; diags: Diag[]; globals: Globals; harnesses: HarnessOption[] }) {
  const setDefaults = (patch: Partial<NonNullable<Def["defaults"]>>, key: string) => update((d) => ({ ...d, defaults: { ...d.defaults, ...patch } }), `defaults.${key}`);
  const at = (...p: (string | number)[]) => diagsAt(diags, p);
  const trust = def.defaults?.trust ?? "trusted";
  return (
    <>
      <Section title="Workflow">
        <Field label="Name" errors={at("metadata", "name")}>
          <input className="input" value={def.metadata.name} onChange={(e) => update((d) => ({ ...d, metadata: { ...d.metadata, name: e.target.value } }), "name")} data-testid="wf-name" />
        </Field>
        <Field label="Description" errors={at("metadata", "description")}>
          <textarea className="input" rows={2} value={def.metadata.description ?? ""} placeholder="Optional" onChange={(e) => update((d) => ({ ...d, metadata: { ...d.metadata, description: e.target.value || undefined } }), "desc")} />
        </Field>
        <Field label="Project folder" errors={at("defaults", "workingDirectory")}
          hint={globals.workingDirectory ? `Leave empty to use ${globals.workingDirectory} (from Settings).` : "The project the agents work on, if any. Leave empty and each run gets a fresh folder of its own. Steps can override it."}>
          <FolderField inputId="wf-folder" value={def.defaults?.workingDirectory ?? ""} onChange={(v) => setDefaults({ workingDirectory: v || undefined }, "wd")} placeholder={globals.workingDirectory ?? "A fresh folder for each run"} />
        </Field>
      </Section>
      <Section title="Defaults for every step" summary={[def.defaults?.harness && HARNESS_LABEL[def.defaults.harness], def.defaults?.timeout].filter(Boolean).join(" · ") || "From Settings"}>
        <Field label="Agent" errors={at("defaults", "harness")}>
          <HarnessSelect value={def.defaults?.harness} onChange={(v) => setDefaults({ harness: v as any }, "harness")} inherit={`${HARNESS_LABEL[globals.harness] ?? globals.harness} (from Settings)`} options={harnesses} testid="wf-harness" />
        </Field>
        <Field label="Permissions" errors={at("defaults", "trust")}>
          <div className="seg">
            <button className={trust !== "ask" ? "on" : ""} onClick={() => setDefaults({ trust: undefined }, "trust")}>Skip approvals</button>
            <button className={trust === "ask" ? "on" : ""} onClick={() => setDefaults({ trust: "ask" }, "trust")}>Ask first</button>
          </div>
        </Field>
        <div className="grid-2">
          <Field label="Time limit" errors={at("defaults", "timeout")}><DurationInput value={def.defaults?.timeout} onChange={(v) => setDefaults({ timeout: v }, "timeout")} placeholder={`${globals.timeout} · from Settings`} /></Field>
          <Field label="Stop if silent for" errors={at("defaults", "idleTimeout")}><DurationInput value={def.defaults?.idleTimeout} onChange={(v) => setDefaults({ idleTimeout: v }, "idle")} placeholder={`${globals.idleTimeout} · from Settings`} /></Field>
        </div>
      </Section>
    </>
  );
}
