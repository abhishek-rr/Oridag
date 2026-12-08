import { useEffect, useMemo, useRef, useState } from "react";
import { del, get, post, put, useResource, type WorkflowView } from "../api";
import { Link, navigate } from "../router";
import { Icon } from "../icons";
import { Graph, type GraphStep } from "../components/Graph";
import { RunDialog } from "../components/RunDialog";
import { toast, toastError } from "../components/ui";

interface Diag { severity: "error" | "warning"; code: string; message: string; path: (string | number)[]; line?: number; col?: number }

export function template(workingDirectory = "/path/to/your/project") {
  return `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: Design and build a feature
defaults:
  harness: claude-code
  workingDirectory: ${workingDirectory}
triggers:
  - id: manual
    type: manual
    inputs:
      feature:
        description: What should be built?
        required: true
steps:
  design:
    prompt: |
      Write a short design for: \${inputs.feature}
      Save it to artifacts/design.md.
    outputs:
      design: { file: artifacts/design.md }
  implement:
    dependsOn: [design]
    harness: codex
    inputs:
      design: { from: design.design }
    prompt: |
      Implement the design. Keep the change small and add tests.
  review:
    dependsOn: [implement]
    prompt: |
      Review the change for bugs and missing tests. Summarize findings in TASK.md.
`;
}

/** Replace (or append) the top-level x-oridag-layout block without touching the rest of the YAML. */
export function withLayout(yaml: string, layout: Record<string, { x: number; y: number }>): string {
  const lines = yaml.replace(/\s+$/, "").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^x-oridag-layout:/.test(lines[i])) {
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === "")) i++;
      continue;
    }
    out.push(lines[i]);
  }
  const body = Object.entries(layout).map(([k, p]) => `  ${/^[A-Za-z][A-Za-z0-9_-]*$/.test(k) ? k : JSON.stringify(k)}: { x: ${p.x}, y: ${p.y} }`);
  return [...out, "x-oridag-layout:", ...body].join("\n") + "\n";
}

export function EditorPage({ id }: { id: string }) {
  const isNew = id === "new";
  const { data: wf, reload } = useResource<WorkflowView>(isNew ? null : `/v1/workflows/${id}`);
  const [yaml, setYaml] = useState<string | null>(null);
  const [base, setBase] = useState<{ yaml: string; revision?: string } | null>(null);
  const [diags, setDiags] = useState<Diag[]>([]);
  const [def, setDef] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (isNew) {
      get("/v1/settings").then((s) => { const t = template(s.defaults?.workingDirectory); setYaml(t); setBase({ yaml: "" }); }).catch(() => { setYaml(template()); setBase({ yaml: "" }); });
    } else if (wf && yaml === null) { setYaml(wf.yaml ?? ""); setBase({ yaml: wf.yaml ?? "", revision: wf.revision?.id }); }
  }, [wf, isNew]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (yaml === null) return;
    const t = setTimeout(async () => {
      try {
        const r = await post<{ valid: boolean; diagnostics: Diag[]; definition?: any }>("/v1/workflows/validate", { yaml });
        setDiags(r.diagnostics);
        if (r.definition) setDef(r.definition);
      } catch (e) { setDiags([{ severity: "error", code: "unavailable", message: (e as Error).message, path: [] }]); }
    }, 250);
    return () => clearTimeout(t);
  }, [yaml]);

  const steps: GraphStep[] = useMemo(() => Object.entries<any>(def?.steps ?? {}).map(([k, s]) => ({
    id: k, name: s.name ?? k, dependsOn: s.dependsOn ?? [], harness: s.harness ?? def?.defaults?.harness ?? "claude-code",
  })), [def]);
  const errors = diags.filter((d) => d.severity === "error");
  const dirty = yaml !== null && base !== null && yaml !== base.yaml;
  const lineCount = (yaml ?? "").split("\n").length;
  const lineSev = new Map<number, string>();
  for (const d of diags) if (d.line && lineSev.get(d.line) !== "err") lineSev.set(d.line, d.severity === "error" ? "err" : "warn");

  useEffect(() => {
    const f = (e: BeforeUnloadEvent) => { if (dirty) { e.preventDefault(); } };
    window.addEventListener("beforeunload", f);
    return () => window.removeEventListener("beforeunload", f);
  }, [dirty]);

  const goToLine = (line?: number) => {
    const el = area.current;
    if (!el || !line || yaml === null) return;
    const idx = yaml.split("\n").slice(0, line - 1).join("\n").length + (line > 1 ? 1 : 0);
    el.focus();
    el.setSelectionRange(idx, idx);
    el.scrollTop = Math.max(0, (line - 5) * 20);
  };
  const jumpToStep = (stepId: string | null) => {
    setSelected(stepId);
    if (!stepId || yaml === null) return;
    const lines = yaml.split("\n");
    const start = lines.findIndex((l) => /^steps:/.test(l));
    const i = lines.findIndex((l, n) => n > start && new RegExp(`^\\s{2}["']?${stepId.replace(/[-]/g, "\\-")}["']?:`).test(l));
    if (i >= 0) goToLine(i + 1);
  };

  const save = async (): Promise<string | null> => {
    if (yaml === null) return null;
    setSaving(true);
    try {
      if (isNew) {
        const r = await post("/v1/workflows", { yaml });
        toast((r.workflow.definition?.triggers ?? []).some((t: any) => t.type === "schedule") ? "Workflow created. Its schedules are off until you turn them on." : "Workflow created");
        setBase({ yaml, revision: r.workflow.revision.id });
        navigate(`workflows/${r.workflow.id}`);
        return r.workflow.id;
      }
      const r = await put(`/v1/workflows/${id}`, { yaml }, base?.revision ? { "if-match": base.revision } : {});
      setBase({ yaml, revision: r.workflow.revision.id });
      toast(r.workflow.revision.id === base?.revision ? "Saved (layout only)" : `Saved revision ${r.workflow.revision.seq}`);
      void reload();
      return id;
    } catch (e: any) {
      if (e.status === 422 && Array.isArray(e.details)) { setDiags(e.details); toast("Fix the errors before saving", true); }
      else if (e.status === 409) toast("This workflow was changed elsewhere. Copy your edits, then reload.", true);
      else toastError(e);
      return null;
    } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!confirm(`Delete “${wf?.name}”? Past runs stay in history.`)) return;
    try { await del(`/v1/workflows/${id}`); toast("Deleted"); navigate("workflows"); } catch (e) { toastError(e); }
  };

  useEffect(() => {
    const f = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); if (!errors.length) void save(); } };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  });

  if (yaml === null) return <div className="page"><div className="skeleton" style={{ width: 200 }} /></div>;
  return (
    <div className="page-wide">
      <div className="run-head">
        <Link to="workflows" className="btn ghost icon" title="Workflows"><Icon name="back" /></Link>
        <div>
          <div className="crumbs">{isNew ? "New workflow" : `Revision ${wf?.revision?.seq ?? "—"}`}{dirty && <span className="tag">Unsaved</span>}</div>
          <h1 style={{ marginTop: 3 }}>{def?.metadata?.name ?? wf?.name ?? "Untitled"}</h1>
        </div>
        <div className="spacer" />
        {!isNew && wf && (def?.triggers ?? []).some((t: any) => t.type === "schedule") && (
          <label className="h-stack muted" style={{ fontSize: 12.5, cursor: "pointer" }} title="Turn this workflow's schedules on or off" data-testid="schedule-toggle">
            <input type="checkbox" checked={wf.enabled} onChange={async (e) => {
              try { await post(`/v1/workflows/${id}/${e.target.checked ? "enable" : "disable"}`); toast(e.target.checked ? "Schedules on" : "Schedules off"); void reload(); } catch (err) { toastError(err); }
            }} /> Schedules {wf.enabled ? "on" : "off"}
          </label>
        )}
        <span className={errors.length ? "pill red" : "pill green"} data-testid="validity"><span className="d" />{errors.length ? `${errors.length} error${errors.length > 1 ? "s" : ""}` : "Valid"}</span>
        {!isNew && <button className="btn ghost danger icon" title="Delete workflow" onClick={remove}><Icon name="trash" /></button>}
        {!isNew && <button className="btn" disabled={dirty || !wf} onClick={() => setRunning(true)} title={dirty ? "Save first" : ""}><Icon name="play" size={13} /> Run</button>}
        <button className="btn primary" disabled={saving || !!errors.length || (!dirty && !isNew)} onClick={() => void save()} data-testid="save">{saving ? "Saving…" : isNew ? "Create" : "Save"}</button>
      </div>
      <div className="editor">
        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          <div className="code-wrap" style={{ flex: 1 }}>
            <div className="gutter" ref={gutter}>{Array.from({ length: lineCount }, (_, i) => <div key={i} className={lineSev.get(i + 1) ?? ""}>{i + 1}</div>)}</div>
            <textarea ref={area} className="code" value={yaml} spellCheck={false} aria-label="Workflow YAML" data-testid="yaml"
              onChange={(e) => setYaml(e.target.value)}
              onScroll={(e) => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }}
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  e.preventDefault();
                  const el = e.currentTarget; const s = el.selectionStart;
                  const v = el.value.slice(0, s) + "  " + el.value.slice(el.selectionEnd);
                  setYaml(v); requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
                }
              }} />
          </div>
          {diags.length > 0 && (
            <div className="diag" data-testid="diagnostics">
              {diags.map((d, i) => (
                <div key={i} onClick={() => goToLine(d.line)}>
                  <span className="loc">{d.line ? `${d.line}:${d.col}` : "—"}</span>
                  <span style={{ color: d.severity === "error" ? "var(--red)" : "var(--amber)" }}>{d.severity === "error" ? "Error" : "Warning"}</span>
                  <span>{d.path.length ? <span className="mono muted">{d.path.join(".")} </span> : null}{d.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="canvas">
          {steps.length ? (
            <Graph steps={steps} selected={selected} onSelect={jumpToStep} editable layout={def?.["x-oridag-layout"]}
              onLayout={(l) => setYaml((y) => (y === null ? y : withLayout(y, l)))} />
          ) : <div className="empty">Add steps to see the graph.</div>}
          <div style={{ position: "absolute", right: 14, bottom: 14 }} className="muted"><span style={{ fontSize: 12 }}>Drag to arrange · click a step to find it</span></div>
        </div>
      </div>
      {running && wf && <RunDialog workflow={{ id: wf.id, name: wf.name, definition: def ?? wf.definition }} onClose={() => setRunning(false)} />}
    </div>
  );
}
