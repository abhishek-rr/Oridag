import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { del, post, put, useResource, type WorkflowView } from "../api";
import { Link, navigateNow, setLeaveGuard } from "../router";
import { Icon } from "../icons";
import { RunDialog } from "../components/RunDialog";
import { Modal, toast, toastError } from "../components/ui";
import { FlowCanvas, positions, START, type Selection } from "../editor/FlowCanvas";
import { StepPanel, TriggerPanel, WorkflowPanel, canPickFolder, type Globals, type HarnessOption } from "../editor/Panels";
import {
  ID_RE, blankWorkflow, cleanDef, diagTarget, nextStepId, removeStep, renameStep, schedules, slug, wouldCycle, type Def, type Diag, type Pos,
} from "../editor/model";

const BUILTIN: Globals = { harness: "claude-code", timeout: "60m", idleTimeout: "30m", interventionTimeout: "24h" };
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl";

function typing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** Download text as a file from the browser or the desktop app. */
function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/yaml" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function EditorPage({ id }: { id: string }) {
  const isNew = id === "new";
  const { data: wf, reload } = useResource<WorkflowView>(isNew ? null : `/v1/workflows/${id}`, (e) => e.type === "workflow.updated" && e.data.workflowId === id);
  const { data: settings } = useResource<any>("/v1/settings", (e) => e.type === "settings.updated");
  const { data: detected } = useResource<HarnessOption[]>("/v1/harnesses");
  const globals: Globals = { ...BUILTIN, ...Object.fromEntries(Object.entries(settings?.defaults ?? {}).filter(([, v]) => v)) } as Globals;
  const harnesses = detected ?? [{ harness: "claude-code", available: true }, { harness: "codex", available: true }, { harness: "kiro", available: true }];

  const [def, setDefState] = useState<Def | null>(isNew ? blankWorkflow() : null);
  const defRef = useRef<Def | null>(def);
  // A new workflow counts as unsaved only once something was changed.
  const [saved, setSaved] = useState<{ json: string; revision?: string } | null>(isNew ? { json: JSON.stringify(cleanDef(blankWorkflow())) } : null);
  const [selection, setSelectionState] = useState<Selection>(null);
  const selRef = useRef<Selection>(null);
  const [paneKey, setPaneKey] = useState(0);
  /** `rename` keeps the side pane mounted, so focus and typing carry on across a step ID change. */
  const setSelection = (sel: Selection, rename = false) => {
    const prev = selRef.current;
    selRef.current = sel;
    setSelectionState(sel);
    if (!rename && JSON.stringify(prev) !== JSON.stringify(sel)) setPaneKey((k) => k + 1);
  };
  // Steps added in this session take their ID from their name until the workflow is saved.
  const autoIds = useRef(new Set<string>());
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [diags, setDiags] = useState<Diag[]>([]);
  const [yaml, setYaml] = useState<string | undefined>();
  const [checked, setChecked] = useState<string | null>(null); // the state the diagnostics belong to
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [menu, setMenu] = useState<"more" | "problems" | "keys" | null>(null);
  const [fitSignal, setFitSignal] = useState(0);
  const hist = useRef({ past: [] as Def[], future: [] as Def[], lastKey: "", lastAt: 0 });
  const [, bump] = useState(0);

  const setDef = (d: Def) => { defRef.current = d; setDefState(d); };
  const update = useCallback((fn: (d: Def) => Def, key?: string) => {
    const cur = defRef.current;
    if (!cur) return;
    const next = fn(cur);
    if (next === cur) return;
    const h = hist.current;
    const now = Date.now();
    // Keystrokes in the same field within a second form one undo step.
    if (!(key && key === h.lastKey && now - h.lastAt < 1000)) { h.past.push(cur); if (h.past.length > 200) h.past.shift(); }
    h.future = [];
    h.lastKey = key ?? "";
    h.lastAt = now;
    setDef(next);
    bump((n) => n + 1);
  }, []);
  const undo = () => { const h = hist.current; const cur = defRef.current; if (!h.past.length || !cur) return; h.future.push(cur); setDef(h.past.pop()!); h.lastKey = ""; bump((n) => n + 1); };
  const redo = () => { const h = hist.current; const cur = defRef.current; if (!h.future.length || !cur) return; h.past.push(cur); setDef(h.future.pop()!); h.lastKey = ""; bump((n) => n + 1); };

  // Load, and follow changes made elsewhere while there are no local edits.
  const savedJson = (d: Def) => JSON.stringify(cleanDef(d));
  const current = def ? savedJson(def) : "";
  const dirty = !!saved && !!def && current !== saved.json;
  useEffect(() => {
    if (!wf?.definition) return;
    if (!def || (!dirty && wf.revision?.id !== saved?.revision)) {
      const d = wf.definition as Def;
      setDef(d);
      setSaved({ json: savedJson(d), revision: wf.revision?.id });
      if (!def) setFitSignal((n) => n + 1);
    }
  }, [wf]); // eslint-disable-line react-hooks/exhaustive-deps

  // Validate as you edit.
  useEffect(() => {
    if (!def) return;
    const t = setTimeout(async () => {
      try {
        const r = await post<{ diagnostics: Diag[]; yaml?: string }>("/v1/workflows/validate", { definition: cleanDef(def) });
        setDiags(r.diagnostics);
        setYaml(r.yaml);
        setChecked(current);
      } catch (e) { setDiags([{ severity: "error", code: "unavailable", message: (e as Error).message, path: [] }]); setChecked(null); }
    }, 200);
    return () => clearTimeout(t);
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  // A missing project folder is one problem for the workflow, not one warning per step.
  const hasFolder = !!(def?.defaults?.workingDirectory || globals.workingDirectory);
  const stepsWithoutFolder = def ? Object.entries(def.steps).filter(([, s]) => !s.workingDirectory).length : 0;
  const problems: Diag[] = useMemo(() => {
    const friendly: Record<string, string> = {
      prompt: "Write a prompt for this step", steps: "Add at least one step", metadata_name: "Give the workflow a name",
    };
    const out = diags.filter((d) => d.code !== "working_dir_missing" || d.path[0] !== "steps" || d.path.length > 2)
      .map((d) => (friendly[d.code] && !/at most/.test(d.message) ? { ...d, message: friendly[d.code] } : d));
    if (def && !hasFolder && stepsWithoutFolder > 0)
      out.unshift({ severity: "error", code: "no_project_folder", message: "Choose a project folder for the agents to work in", path: ["defaults", "workingDirectory"] });
    return out;
  }, [diags, hasFolder, stepsWithoutFolder, def]);
  const errors = problems.filter((d) => d.severity === "error");
  const upToDate = checked === current;
  const problemSteps = useMemo(() => new Set(problems.filter((d) => d.path[0] === "steps").map((d) => String(d.path[1]))), [problems]);
  const triggerProblem = problems.some((d) => d.path[0] === "triggers");

  useEffect(() => setLeaveGuard(() => dirty), [dirty]);
  useEffect(() => {
    const f = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener("beforeunload", f);
    return () => window.removeEventListener("beforeunload", f);
  }, [dirty]);
  // Drop a selection whose step no longer exists (after undo or delete).
  useEffect(() => { if (selection?.kind === "step" && def && !def.steps[selection.id]) setSelection(null); }, [def, selection]);

  const addStep = (after?: string) => {
    const d = defRef.current;
    if (!d) return;
    const sid = nextStepId(d.steps);
    const pos = positions(d);
    const layout: Record<string, Pos> = {};
    for (const k of Object.keys(d.steps)) layout[k] = pos[k];
    let p: Pos;
    if (after && pos[after]) p = { x: pos[after].x + 270, y: pos[after].y };
    else if (Object.keys(d.steps).length) p = { x: Math.max(...Object.values(layout).map((q) => q.x)) + 270, y: pos[START].y };
    else p = { x: 250, y: 0 };
    while (Object.values(layout).some((q) => Math.abs(q.x - p.x) < 200 && Math.abs(q.y - p.y) < 90)) p = { x: p.x, y: p.y + 110 };
    layout[sid] = p;
    autoIds.current.add(sid);
    const n = Object.keys(d.steps).length + 1;
    update((x) => ({ ...x, steps: { ...x.steps, [sid]: { name: `Step ${n}`, prompt: "", ...(after ? { dependsOn: [after] } : {}) } }, "x-oridag-layout": layout }));
    setSelection({ kind: "step", id: sid });
    setSelectedEdge(null);
    setTimeout(() => setFitSignal((k) => k + 1), 60);
  };
  const nameCommitted = (sid: string, name: string) => {
    const d = defRef.current;
    if (!d?.steps[sid] || !autoIds.current.has(sid)) return;
    const base = slug(name);
    if (!base || !ID_RE.test(base) || base === sid) return;
    const target = nextStepId(Object.fromEntries(Object.entries(d.steps).filter(([k]) => k !== sid)), base);
    if (target === sid) return;
    update((x) => renameStep(x, sid, target));
    autoIds.current.delete(sid);
    autoIds.current.add(target);
    if (selRef.current?.kind === "step" && selRef.current.id === sid) setSelection({ kind: "step", id: target }, true);
  };
  const deleteStep = (sid: string) => {
    const d = defRef.current;
    if (!d?.steps[sid]) return;
    update((x) => removeStep(x, sid));
    setSelection(null);
    toast(`Deleted ${d.steps[sid].name || sid}. ${MOD}+Z to undo.`);
  };
  const deleteEdge = (eid: string) => {
    const [src, dst] = eid.split("->");
    update((x) => x.steps[dst] ? { ...x, steps: { ...x.steps, [dst]: { ...x.steps[dst], dependsOn: (x.steps[dst].dependsOn ?? []).filter((q) => q !== src) } } } : x);
    setSelectedEdge(null);
  };
  const connect = (src: string, dst: string) => {
    const d = defRef.current;
    if (!d) return;
    if ((d.steps[dst].dependsOn ?? []).includes(src)) return;
    if (wouldCycle(d.steps, src, dst)) { toast(`That would make a loop: ${d.steps[src].name || src} already runs after ${d.steps[dst].name || dst}.`, true); return; }
    update((x) => ({ ...x, steps: { ...x.steps, [dst]: { ...x.steps[dst], dependsOn: [...(x.steps[dst].dependsOn ?? []), src] } } }));
  };

  const save = async (force = false) => {
    const d = defRef.current;
    if (!d || saving) return;
    setSaving(true);
    try {
      const body = { definition: cleanDef(d) };
      if (isNew) {
        const r = await post("/v1/workflows", body);
        toast(schedules(d).length ? "Workflow created. Its schedules are off until you turn them on." : "Workflow created");
        setSaved({ json: savedJson(d) });
        autoIds.current.clear();
        navigateNow(`workflows/${r.workflow.id}`);
        return;
      }
      const r = await put(`/v1/workflows/${id}`, body, !force && saved?.revision ? { "if-match": saved.revision } : {});
      toast(r.workflow.revision.id === saved?.revision ? "Saved" : `Saved · revision ${r.workflow.revision.seq}`);
      setSaved({ json: savedJson(d), revision: r.workflow.revision.id });
      autoIds.current.clear();
      setConflict(false);
      void reload();
    } catch (e: any) {
      if (e.status === 422 && Array.isArray(e.details)) { setDiags(e.details); toast("Fix the problems before saving", true); }
      else if (e.status === 409) setConflict(true);
      else toastError(e);
    } finally { setSaving(false); }
  };

  const duplicate = async () => {
    const d = defRef.current;
    if (!d) return;
    try {
      const copy = cleanDef({ ...d, metadata: { ...d.metadata, id: undefined, name: `${d.metadata.name} (copy)` } });
      const r = await post("/v1/workflows", { definition: copy });
      toast("Duplicated");
      navigateNow(`workflows/${r.workflow.id}`);
    } catch (e) { toastError(e); }
  };
  const remove = async () => {
    if (!confirm(`Delete “${wf?.name}”? Past runs stay in history.`)) return;
    try { await del(`/v1/workflows/${id}`); toast("Deleted"); navigateNow("workflows"); } catch (e) { toastError(e); }
  };
  const exportYaml = () => {
    const text = yaml ?? wf?.yaml;
    if (!text) { toast("Fix the problems first, then export", true); return; }
    download(`${slug(def?.metadata.name ?? "workflow") || "workflow"}.yaml`, text);
  };
  const chooseFolder = async () => {
    if (canPickFolder()) {
      const p = await window.oridagDesktop!.chooseFolder();
      if (p) update((x) => ({ ...x, defaults: { ...x.defaults, workingDirectory: p } }));
    } else {
      setSelection({ kind: "workflow" });
      setTimeout(() => document.getElementById("wf-folder")?.focus(), 50);
    }
  };

  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); if (upToDate && !errors.length && (dirty || isNew)) void save(); return; }
      if (typing()) return;
      if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
      if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
      if (mod) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedEdge) { e.preventDefault(); deleteEdge(selectedEdge); }
        else if (selRef.current?.kind === "step") { e.preventDefault(); deleteStep(selRef.current.id); }
      } else if (e.key === "n" || e.key === "a") { e.preventDefault(); addStep(selRef.current?.kind === "step" ? selRef.current.id : undefined); }
      else if (e.key === "Escape") { setSelection(null); setSelectedEdge(null); setMenu(null); }
      else if (e.key === "?") setMenu((m) => (m === "keys" ? null : "keys"));
      else if (e.key === "f") setFitSignal((n) => n + 1);
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  });

  if (!def) return <div className="page"><div className="skeleton" style={{ width: 200 }} /></div>;
  const hasSchedules = schedules(def).length > 0;
  const savedHasSchedules = !!(wf?.definition?.triggers ?? []).some((t: any) => t.type === "schedule");

  const scheduleToggle = !hasSchedules ? null : isNew || !wf ? (
    <p className="muted pane-note" style={{ marginTop: 0 }}>Schedules start off. Turn them on after you create the workflow.</p>
  ) : !savedHasSchedules ? (
    <p className="muted pane-note" style={{ marginTop: 0 }}>Save to turn this schedule on.</p>
  ) : (
    <label className="toggle-line" data-testid="schedule-toggle">
      <input type="checkbox" checked={wf.enabled} onChange={async (e) => {
        try { await post(`/v1/workflows/${id}/${e.target.checked ? "enable" : "disable"}`); toast(e.target.checked ? "Schedules on" : "Schedules off"); void reload(); } catch (err) { toastError(err); }
      }} />
      <span className="switch" /><span>Schedules are {wf.enabled ? "on" : "off"}</span>
    </label>
  );

  const paneTitle = selection?.kind === "step" ? (def.steps[selection.id]?.name || selection.id) : selection?.kind === "trigger" ? "Start" : "Workflow settings";
  const paneSub = selection?.kind === "step" ? "Step" : selection?.kind === "trigger" ? "Inputs and schedules" : "Applies to every step";
  const describe = (d: Diag) => {
    const t = diagTarget(d, def);
    return t.kind === "step" ? (def.steps[t.id].name || t.id) : t.kind === "trigger" ? "Start" : "Workflow";
  };

  return (
    <div className="page-wide">
      <div className="run-head editor-head">
        <Link to="workflows" className="btn ghost icon" title="Workflows"><Icon name="back" /></Link>
        <div style={{ minWidth: 0 }}>
          <div className="crumbs">{isNew ? "New workflow" : `Workflows · revision ${wf?.revision?.seq ?? "—"}`}{dirty && !isNew && <span className="tag">Unsaved</span>}</div>
          <input className="title-input" value={def.metadata.name} aria-label="Workflow name" data-testid="title-input" size={Math.max(8, def.metadata.name.length + 1)}
            onChange={(e) => update((x) => ({ ...x, metadata: { ...x.metadata, name: e.target.value } }), "name")} />
        </div>
        <div className="spacer" />
        <div className="pop-anchor">
          <button className={`pill btnlike ${checked === null ? "" : errors.length ? "red" : problems.length ? "amber" : "green"}`} data-testid="validity" data-uptodate={upToDate ? "1" : "0"} onClick={() => setMenu(menu === "problems" ? null : "problems")} disabled={checked === null || !problems.length}>
            <span className="d" />{checked === null ? "Checking…" : errors.length ? `${errors.length} to fix` : problems.length ? `${problems.length} warning${problems.length > 1 ? "s" : ""}` : "Ready"}
          </button>
          {menu === "problems" && problems.length > 0 && (
            <div className="popover problems" data-testid="problems">
              {problems.map((d, i) => (
                <button key={i} className="problem" onClick={() => { const t = diagTarget(d, def); setSelection(t.kind === "step" ? { kind: "step", id: t.id } : t); setMenu(null); }}>
                  <Icon name="alert" size={14} className={d.severity === "error" ? "c-red" : "c-amber"} />
                  <span><span className="where">{describe(d)}</span>{d.message}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button className={`btn ghost ${selection?.kind === "workflow" ? "on" : ""}`} onClick={() => setSelection(selection?.kind === "workflow" ? null : { kind: "workflow" })} data-testid="workflow-settings"><Icon name="settings" size={15} /> Settings</button>
        <div className="pop-anchor">
          <button className="btn ghost icon" title="More" onClick={() => setMenu(menu === "more" ? null : "more")} data-testid="more"><Icon name="more" /></button>
          {menu === "more" && (
            <div className="popover menu" onClick={() => setMenu(null)}>
              <button onClick={exportYaml} data-testid="export"><Icon name="download" size={14} /> Export as YAML</button>
              {!isNew && <button onClick={duplicate}><Icon name="copy" size={14} /> Duplicate</button>}
              <button onClick={() => setMenu("keys")}><Icon name="keyboard" size={14} /> Keyboard shortcuts</button>
              {!isNew && <><div className="sep" /><button className="danger" onClick={remove}><Icon name="trash" size={14} /> Delete workflow</button></>}
            </div>
          )}
        </div>
        {!isNew && <button className="btn" disabled={dirty || !wf} onClick={() => setRunning(true)} title={dirty ? "Save first" : ""}><Icon name="play" size={13} /> Run</button>}
        <button className="btn primary" disabled={saving || !upToDate || !!errors.length || (!dirty && !isNew)} onClick={() => void save()} data-testid="save"
          title={errors.length ? "Fix the problems first" : ""}>{saving ? "Saving…" : isNew ? "Create" : "Save"}</button>
      </div>

      <div className="wf-editor">
        <div className="canvas">
          <FlowCanvas def={def} selection={selection} selectedEdge={selectedEdge} problemSteps={problemSteps} triggerProblem={triggerProblem}
            defaultHarness={def.defaults?.harness ?? globals.harness} fitSignal={fitSignal}
            onSelect={(s) => { setSelection(s); setSelectedEdge(null); setMenu(null); }} onSelectEdge={(e) => { setSelectedEdge(e); if (e) setSelection(null); }}
            onConnect={connect} onAddFirst={() => addStep()}
            onLayout={(l) => update((x) => ({ ...x, "x-oridag-layout": l }))} />
          <div className="canvas-tools">
            <button className="btn" onClick={() => addStep(selRef.current?.kind === "step" ? selRef.current.id : undefined)} data-testid="add-step" title="Add a step (N)"><Icon name="plus" size={14} /> Step</button>
            <div className="tool-group">
              <button className="btn ghost icon" onClick={undo} disabled={!hist.current.past.length} title={`Undo (${MOD}+Z)`}><Icon name="undo" size={15} /></button>
              <button className="btn ghost icon" onClick={redo} disabled={!hist.current.future.length} title={`Redo (${MOD}+Shift+Z)`}><Icon name="redo" size={15} /></button>
            </div>
          </div>
          {!hasFolder && (
            <div className="canvas-banner" data-testid="folder-banner">
              <Icon name="folder" size={15} />
              <span>Where should the agents work?</span>
              <button className="btn sm primary" onClick={chooseFolder}>Choose project folder</button>
            </div>
          )}
          {selectedEdge && (
            <div className="canvas-hint edge-hint">
              Connection selected · <button className="link-btn" onClick={() => deleteEdge(selectedEdge)}>Remove</button> or press Delete
            </div>
          )}
          {!selectedEdge && <div className="canvas-hint">Drag from a step's right edge to connect · <button className="link-btn" onClick={() => setMenu("keys")}>Shortcuts</button></div>}
        </div>

        {selection && (
          <aside className="side-pane" data-testid="side-pane">
            <div className="side-pane-head">
              <div style={{ minWidth: 0 }}>
                <div className="crumbs">{paneSub}</div>
                <h2 title={paneTitle}>{paneTitle}</h2>
              </div>
              <div className="spacer" />
              <button className="btn ghost icon" onClick={() => setSelection(null)} aria-label="Close"><Icon name="x" /></button>
            </div>
            <div className="side-pane-body">
              {selection.kind === "step" && def.steps[selection.id] && (
                <StepPanel key={paneKey} id={selection.id} def={def} update={update} diags={problems} globals={globals} harnesses={harnesses}
                  onDelete={() => deleteStep(selection.id)} onRenamed={(to) => { autoIds.current.delete(selection.id); setSelection({ kind: "step", id: to }, true); }}
                  onNameCommit={(name) => nameCommitted(selection.id, name)} />
              )}
              {selection.kind === "trigger" && <TriggerPanel def={def} update={update} diags={problems} scheduleToggle={scheduleToggle} />}
              {selection.kind === "workflow" && <WorkflowPanel def={def} update={update} diags={problems} globals={globals} harnesses={harnesses} />}
            </div>
          </aside>
        )}
      </div>

      {menu === "keys" && (
        <Modal title="Keyboard shortcuts" onClose={() => setMenu(null)} width={420}>
          <div className="keys">
            {[["N", "Add a step (after the selected one)"], ["Delete", "Delete the selected step or connection"], [`${MOD} Z`, "Undo"], [`${MOD} Shift Z`, "Redo"],
              [`${MOD} S`, "Save"], ["F", "Fit the graph to the window"], ["Esc", "Close the side panel"], ["?", "Show this list"]].map(([k, v]) => (
              <div key={k}><kbd>{k}</kbd><span>{v}</span></div>
            ))}
          </div>
        </Modal>
      )}
      {conflict && (
        <Modal title="Changed somewhere else" onClose={() => setConflict(false)} footer={<>
          <button className="btn" onClick={() => { setConflict(false); setSaved(null); defRef.current = null; setDefState(null); hist.current = { past: [], future: [], lastKey: "", lastAt: 0 }; void reload(); }}>Discard mine and reload</button>
          <button className="btn primary" onClick={() => void save(true)}>Keep mine</button>
        </>}>
          <p style={{ margin: 0 }}>Someone saved this workflow after you opened it, from the CLI or another window. Keep your version, or discard your edits and load theirs.</p>
        </Modal>
      )}
      {running && wf && <RunDialog workflow={{ id: wf.id, name: wf.name, definition: wf.definition }} onClose={() => setRunning(false)} />}
    </div>
  );
}
