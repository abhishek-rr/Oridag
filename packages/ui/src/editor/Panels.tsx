import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_RECHECK, MAX_RETRIES, formatDuration, resolveStep, settingSource, type StepSettings, type RetryPolicy, type GlobalDefaults as Globals, type HarnessId, type ScheduleTrigger } from "@oridag/schema/browser";
import { Icon } from "../icons";
import { HARNESS_LABEL } from "../components/ui";
import {
  CRON_PRESETS, ID_RE, describeCron, diagsAt, localTimezone, renameStep, renameVariable, setDependency, schedules, upstreamOf, wouldCycle,
  type Def, type Diag, type Step,
} from "./model";

export type Update = (fn: (d: Def) => Def, key?: string) => void;
export interface HarnessOption { harness: HarnessId; available: boolean }

export const canPickFolder = () => typeof window !== "undefined" && !!window.oridagDesktop?.chooseFolder;

// ───────── form building blocks ─────────
export function Field({ label, detail, hint, errors, children, inline }: { label: ReactNode; detail?: ReactNode; hint?: ReactNode; errors?: Diag[]; children: ReactNode; inline?: boolean }) {
  const errs = errors?.filter((d) => d.severity === "error") ?? [];
  const warns = errors?.filter((d) => d.severity === "warning") ?? [];
  return (
    <div className={`field ${inline ? "inline" : ""} ${errs.length ? "invalid" : ""}`}>
      {detail ? <div className="field-heading"><label>{label}</label>{detail}</div> : <label>{label}</label>}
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
        <span>{title}{!open && summary && <span className="summary">{summary}</span>}</span>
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

function HarnessSelect({ value, onChange, inherit, options, testid }: { value?: HarnessId; onChange: (v: HarnessId | undefined) => void; inherit: string; options: HarnessOption[]; testid?: string }) {
  const ids = [...new Set([...options.map((o) => o.harness), ...(value ? [value] : [])])];
  return (
    <select className="select" value={value ?? ""} onChange={(e) => onChange(ids.find(id => id === e.target.value))} data-testid={testid}>
      <option value="">{inherit}</option>
      <optgroup label="Override">
        {ids.map((h) => {
          const o = options.find((x) => x.harness === h);
          return <option key={h} value={h}>{HARNESS_LABEL[h] ?? h}{o && !o.available ? " (not installed)" : ""}</option>;
        })}
      </optgroup>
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
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { e.stopPropagation(); setV(value); } }} />
      {problem && <div className="field-err">{problem}</div>}
    </>
  );
}

const toolPermissionsHint = "This controls tool use. Steps can still ask for approval or clarification in the Inbox.";

// ───────── step ─────────
export function StepPanel({ id, def, update, diags, globals, decisionTimeout, harnesses, onDelete, onRenamed, onNameCommit }: {
  id: string; def: Def; update: Update; diags: Diag[]; globals: Globals; decisionTimeout?: string; harnesses: HarnessOption[];
  onDelete: () => void; onRenamed: (to: string) => void; onNameCommit?: (name: string) => void;
}) {
  const s = def.steps[id];
  const prompt = useRef<HTMLTextAreaElement>(null);
  if (!s) return null;
  const set = (patch: Partial<Step>, key: string) => update((d) => ({ ...d, steps: { ...d.steps, [id]: { ...d.steps[id], ...patch } } }), `${id}.${key}`);
  const at = (...p: (string | number)[]) => diagsAt(diags, ["steps", id, ...p]);
  const others = Object.keys(def.steps).filter((k) => k !== id);
  const deps = s.dependsOn ?? [];
  const references = Object.keys(def.variables ?? {}).map(name => `variables.${name}`);
  const upstream = upstreamOf(def.steps, id);
  const available = [...upstream].flatMap((u) => Object.entries(def.steps[u]?.outputs ?? {}).map(([o, spec]) => ({ ref: `${u}.${o}`, label: `${def.steps[u].name || u} › ${spec.file || o}`, name: o })));
  const bound = new Set(Object.values(s.inputs ?? {}).map((b) => b.from));

  const inheritedHarness = def.defaults?.harness ?? globals.harness;
  const inheritedFolder = def.defaults?.workingDirectory ?? globals.workingDirectory;
  function sourceLabel(key: keyof StepSettings) {
    switch (settingSource(def, id, key)) {
      case "step": return "Overridden";
      case "workflow": return "From workflow";
      case "global":
        if (key === "interventionTimeout" && !decisionTimeout) return "Default";
        return key in globals ? "From Settings" : "Default";
    }
  }
  function setting(key: keyof StepSettings, label: string, resetLabel = label) {
    const source = sourceLabel(key);
    return {
      label, errors: at(key),
      detail: s[key] === undefined ? <span className="muted">{source}</span> : (
        <button className="link-btn" title="Use inherited value" aria-label={`Reset ${resetLabel} to inherited value`}
          onClick={() => set({ [key]: undefined }, `reset.${key}`)}>
          {source} <Icon name="undo" size={12} />
        </button>
      ),
    };
  }
  const effective = resolveStep(def, id, globals);
  const { trust } = effective;
  const retry = s.retry ?? def.defaults?.retry;
  const setBackoff = (change: RetryPolicy["backoff"]) => {
    if (retry) set({ retry: { ...retry, backoff: { ...retry.backoff, ...change } } }, "backoff");
  };
  const execSummary = [
    HARNESS_LABEL[effective.harness], sourceLabel("harness"),
    trust === "ask" ? "Ask first" : s.trust && "Skip approvals",
    s.timeout && `${s.timeout} limit`,
  ].filter(Boolean).join(" · ");

  const insert = (text: string) => {
    const el = prompt.current;
    const cur = s.prompt ?? "";
    const at = el ? el.selectionStart : cur.length;
    const end = el ? el.selectionEnd : cur.length;
    set({ prompt: cur.slice(0, at) + text + cur.slice(end) }, "prompt");
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + text.length, at + text.length); });
  };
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
          {references.length > 0 && (
            <div className="chips">
              <span className="muted" style={{ fontSize: 12 }}>Insert:</span>
              {references.map(ref => <button key={ref} className="chip" type="button" onClick={() => insert(`\${${ref}}`)}>{ref}</button>)}
            </div>
          )}
        </Field>
      </Section>

      <Section title="Runs after" summary={deps.length ? deps.map((d) => def.steps[d]?.name || d).join(", ") : "No dependencies"} testid="deps">
        {!others.length ? <p className="muted pane-note">This is the only step. Add more steps, then connect them here or by dragging between steps on the canvas.</p> : (
          <div className="checks">
            {others.map((o) => {
              const on = deps.includes(o);
              const cyc = !on && wouldCycle(def.steps, o, id);
              return (
                <label key={o} className={cyc ? "disabled" : ""} title={cyc ? `${def.steps[o].name || o} already runs after this step` : ""}>
                  <input type="checkbox" checked={on} disabled={cyc} onChange={(e) => update(d => setDependency(d, o, id, e.target.checked))} />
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

      <Section title="Agent and limits" summary={execSummary} defaultOpen={false} testid="exec">
        <div className="grid-2">
          <Field {...setting("harness", "Agent")}>
            <HarnessSelect value={s.harness} onChange={(v) => set({ harness: v }, "harness")} inherit={HARNESS_LABEL[inheritedHarness]} options={harnesses} testid="step-harness" />
          </Field>
          <Field {...setting("model", "Model")}>
            <input className="input" value={s.model ?? ""} placeholder={def.defaults?.model ?? "Agent default"} onChange={(e) => set({ model: e.target.value || undefined }, "model")} />
          </Field>
        </div>
        <Field {...setting("workingDirectory", "Project folder")}>
          <FolderField value={s.workingDirectory ?? ""} onChange={(v) => set({ workingDirectory: v || undefined }, "wd")} placeholder={inheritedFolder ?? "A fresh folder for each run"} />
        </Field>
        <Field {...setting("trust", "Tool permissions")} hint={toolPermissionsHint}>
          <div className="seg">
            <button className={trust !== "ask" ? "on" : ""} onClick={() => set({ trust: def.defaults?.trust === "ask" ? "trusted" : undefined }, "trust")}>Skip approvals</button>
            <button className={trust === "ask" ? "on" : ""} onClick={() => set({ trust: def.defaults?.trust === "ask" ? undefined : "ask" }, "trust")}>Ask first</button>
          </div>
        </Field>
        <div className="grid-2">
          <Field {...setting("timeout", "Time limit")}><DurationInput value={s.timeout} onChange={(v) => set({ timeout: v }, "timeout")} placeholder={def.defaults?.timeout ?? globals.timeout} /></Field>
          <Field {...setting("idleTimeout", "Stop if silent for")}><DurationInput value={s.idleTimeout} onChange={(v) => set({ idleTimeout: v }, "idle")} placeholder={def.defaults?.idleTimeout ?? globals.idleTimeout} /></Field>
          <Field {...setting("interventionTimeout", "Approval wait limit")}
            hint={s.interventionTimeout || def.defaults?.interventionTimeout || decisionTimeout
              ? "Applies to live tool requests, approvals and clarifications."
              : `Approvals and clarifications wait indefinitely. Live tool requests expire after ${globals.interventionTimeout}.`}>
            <DurationInput value={s.interventionTimeout} onChange={(v) => set({ interventionTimeout: v }, "itimeout")}
              placeholder={def.defaults?.interventionTimeout ?? decisionTimeout ?? "No limit"} />
          </Field>
          <Field {...setting("onInterventionTimeout", "If nobody answers")}>
            <select className="select" value={s.onInterventionTimeout ?? ""} onChange={(e) => set({ onInterventionTimeout: (e.target.value || undefined) as Step["onInterventionTimeout"] }, "onit")}>
              <option value="">{def.defaults?.onInterventionTimeout === "cancel" ? "Cancel attempt" : "Fail the step"}</option>
              <optgroup label="Override">
                <option value="fail">Fail the step</option><option value="cancel">Cancel attempt</option>
              </optgroup>
            </select>
          </Field>
          <Field {...setting("concurrency", "Parallel runs of this step")}>
            <input className="input" type="number" min={1} value={s.concurrency ?? ""} placeholder={String(effective.concurrency)}
              onChange={(e) => set({ concurrency: e.target.value === "" ? undefined : Math.max(1, Math.floor(+e.target.value)) }, "conc")} />
          </Field>
        </div>
        <label className="check-line">
          <input type="checkbox" checked={!!s.idempotent} onChange={(e) => set({ idempotent: e.target.checked || undefined }, "idem")} />
          <span>Safe to restart after a crash<span className="hint-inline">Otherwise the step waits for you to resume it.</span></span>
        </label>
      </Section>

      <Section title="Advanced" summary="Retries and step ID" defaultOpen={false}>
        <div className="sub-label">Retries and checks</div>
        <p className="muted pane-note">{retry
          ? "The same limit and timing apply to transient failures and checks while waiting."
          : `By default, transient failures get no retries. Waiting steps check up to ${DEFAULT_RECHECK.max} times, starting after ${DEFAULT_RECHECK.backoff.initial}. The delay doubles up to ${DEFAULT_RECHECK.backoff.max}. Set a limit to override both.`}</p>
        <div className="grid-2">
          <Field {...setting("retry", "Maximum retries", "retry policy")} errors={at("retry", "max")}>
            <input className="input" type="number" min={0} max={MAX_RETRIES} value={s.retry?.max ?? ""} placeholder={String(def.defaults?.retry?.max ?? "Default")}
              onChange={(e) => set({ retry: e.target.value === "" ? undefined : { ...retry, max: Number(e.target.value) } }, "retry")} />
          </Field>
          {retry && <>
            <Field label="First delay" errors={at("retry", "backoff", "initial")}>
              <DurationInput value={s.retry?.backoff?.initial} placeholder={formatDuration(effective.retry.initialMs)}
                onChange={(initial) => setBackoff({ initial })} />
            </Field>
            <Field label="Delay multiplier" errors={at("retry", "backoff", "factor")}>
              <input className="input" type="number" min={1} max={10} step="any" value={s.retry?.backoff?.factor ?? ""} placeholder={String(effective.retry.factor)}
                onChange={e => setBackoff({ factor: e.target.value === "" ? undefined : Number(e.target.value) })} />
            </Field>
            <Field label="Maximum delay" errors={at("retry", "backoff", "max")}>
              <DurationInput value={s.retry?.backoff?.max} placeholder={formatDuration(effective.retry.maxMs)}
                onChange={(max) => setBackoff({ max })} />
            </Field>
          </>}
        </div>
        <Field label="Step ID" hint="Used in exported YAML and file bindings. References update when you change it." errors={diagsAt(diags, ["steps", id], true)}>
          <CommitInput value={id} testid="step-id" validate={(v) => !ID_RE.test(v) ? "Start with a letter; use letters, digits, - or _" : def.steps[v] ? "Another step has this ID" : null}
            onCommit={(v) => { update((d) => renameStep(d, id, v)); onRenamed(v); }} />
        </Field>
        <button className="btn danger" onClick={onDelete} data-testid="delete-step"><Icon name="trash" size={14} /> Delete step</button>
      </Section>
    </>
  );
}

function WorkflowVariables({ def, update, diags }: { def: Def; update: Update; diags: Diag[] }) {
  const variables = def.variables ?? {};
  const setValue = (name: string, value: string) => update(d => ({
    ...d, variables: { ...d.variables, [name]: value },
  }), `variables.${name}`);

  return (
    <Section title="Variables" defaultOpen={false} summary={Object.keys(variables).join(", ") || "None"}>
      <p className="muted pane-note">Fixed for every run. Use <code>{"${variables.name}"}</code> in any step prompt.</p>
      {Object.entries(variables).map(([name, value]) => (
        <div className="input-card" key={name}>
          <Field label="Name">
            <CommitInput value={name} testid={`variable-name-${name}`}
              validate={v => !ID_RE.test(v) ? "Start with a letter and use up to 64 letters, digits, - or _" : Object.hasOwn(variables, v) ? "Already used" : null}
              onCommit={next => update(d => renameVariable(d, name, next))} />
          </Field>
          <Field label="Value" errors={diagsAt(diags, ["variables", name])}>
            <textarea className="input" rows={2} value={String(value)} data-testid={`variable-value-${name}`}
              onChange={e => setValue(name, e.target.value)} />
          </Field>
          <button className="btn sm ghost danger" onClick={() => update(d => {
            const remaining = { ...d.variables };
            delete remaining[name];
            return { ...d, variables: remaining };
          })}><Icon name="trash" size={13} /> Remove variable</button>
        </div>
      ))}
      <button className="btn sm ghost add-btn" data-testid="add-variable" onClick={() => {
        let name = "variable";
        for (let i = 2; Object.hasOwn(variables, name); i++) name = `variable-${i}`;
        setValue(name, "");
      }}><Icon name="plus" size={13} /> Add a variable</button>
    </Section>
  );
}

function ScheduleSettings({ def, update, diags, scheduleToggle, schedulesEnabled }: { def: Def; update: Update; diags: Diag[]; scheduleToggle: ReactNode; schedulesEnabled: boolean }) {
  const sched = schedules(def);
  const tzs = useMemo(() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return []; } }, []);

  const setSchedule = (tid: string, patch: Partial<Omit<ScheduleTrigger, "id" | "type">>, key: string) => update((d) => ({ ...d, triggers: (d.triggers ?? []).map((t) => (t.type === "schedule" && t.id === tid ? { ...t, ...patch } : t)) }), `${tid}.${key}`);
  const tIndex = (tid: string) => (def.triggers ?? []).findIndex((t) => t.id === tid);

  return (
    <Section title="Schedules" summary={sched.length ? `${schedulesEnabled ? "On" : "Off"} · ${sched.map(t => describeCron(t.cron)).join(", ")}` : "Manual"} defaultOpen={false} testid="schedules">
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
                <select className="select" value={t.overlap ?? "skip_if_running"} onChange={(e) => setSchedule(t.id, { overlap: e.target.value as ScheduleTrigger["overlap"] }, "overlap")}>
                  <option value="skip_if_running">Skip</option><option value="queue">Wait, then run</option><option value="allow">Run anyway</option>
                </select>
              </Field>
            </div>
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
  );
}

function uniqueTriggerId(d: Def, base: string): string {
  const ids = new Set((d.triggers ?? []).map((t) => t.id));
  if (!ids.has(base)) return base;
  for (let i = 2; ; i++) if (!ids.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ───────── workflow ─────────
export function WorkflowPanel({ def, update, diags, globals, harnesses, scheduleToggle, schedulesEnabled }: { def: Def; update: Update; diags: Diag[]; globals: Globals; harnesses: HarnessOption[]; scheduleToggle: ReactNode; schedulesEnabled: boolean }) {
  const setDefaults = (patch: Partial<NonNullable<Def["defaults"]>>, key: string) => update((d) => ({ ...d, defaults: { ...d.defaults, ...patch } }), `defaults.${key}`);
  const at = (...p: (string | number)[]) => diagsAt(diags, p);
  const trust = def.defaults?.trust ?? "trusted";
  return (
    <>
      <Section title="General">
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
      <Section title="Step defaults" defaultOpen={false}
        summary={[HARNESS_LABEL[def.defaults?.harness ?? globals.harness], trust === "ask" ? "Ask first" : "Skip approvals", def.defaults?.timeout ?? globals.timeout].join(" · ")}>
        <Field label="Agent" errors={at("defaults", "harness")}>
          <HarnessSelect value={def.defaults?.harness} onChange={(v) => setDefaults({ harness: v }, "harness")} inherit={`${HARNESS_LABEL[globals.harness] ?? globals.harness} (from Settings)`} options={harnesses} testid="wf-harness" />
        </Field>
        <Field label="Tool permissions" errors={at("defaults", "trust")} hint={toolPermissionsHint}>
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
      <WorkflowVariables def={def} update={update} diags={diags} />
      <ScheduleSettings def={def} update={update} diags={diags} scheduleToggle={scheduleToggle} schedulesEnabled={schedulesEnabled} />
    </>
  );
}
