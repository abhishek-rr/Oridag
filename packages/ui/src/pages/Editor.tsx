import { BUILTIN_DEFAULTS, type GlobalDefaults } from "@oridag/schema/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { del, post, put, useResource, type WorkflowView, type SettingsView } from "../api";
import { Link, navigateNow, setLeaveGuard } from "../router";
import { Icon } from "../icons";
import { RunButton } from "../components/RunButton";
import { Inspector, InspectorToggle } from "../components/Inspector";
import { Modal, toast, toastError } from "../components/ui";
import { FlowCanvas, positions, STEP_WIDTH, type CanvasContext, type Selection } from "../editor/FlowCanvas";
import { CanvasMenu } from "../editor/CanvasMenu";
import { StepPanel, WorkflowPanel, type HarnessOption } from "../editor/Panels";
import {
  ID_RE, blankWorkflow, cleanDef, diagTarget, nextStepId, removeStep, renameStep, schedules, setDependency, slug, wouldCycle, type Def, type Diag, type Pos, type Step,
} from "../editor/model";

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
  const { data: settings } = useResource<SettingsView>("/v1/settings", (e) => e.type === "settings.updated");
  const { data: detected } = useResource<HarnessOption[]>("/v1/harnesses");
  const globals: GlobalDefaults = { ...BUILTIN_DEFAULTS, ...settings?.defaults };
  const harnesses: HarnessOption[] = detected ?? [{ harness: "claude-code", available: true }, { harness: "codex", available: true }, { harness: "kiro", available: true }];

  const [def, setDefState] = useState<Def | null>(isNew ? blankWorkflow() : null);
  const defRef = useRef<Def | null>(def);
  // A new workflow counts as unsaved only once something was changed.
  const [saved, setSaved] = useState<{ json: string; revision?: string } | null>(isNew ? { json: JSON.stringify(cleanDef(blankWorkflow())) } : null);
  const [selection, setSelectionState] = useState<Selection>(null);
  const [collapsed, setCollapsed] = useState(false);
  const selRef = useRef<Selection>(null);
  const [paneKey, setPaneKey] = useState(0);
  /** `rename` keeps the side pane mounted, so focus and typing carry on across a step ID change. */
  const setSelection = (sel: Selection, rename = false) => {
    const prev = selRef.current;
    selRef.current = sel;
    setSelectionState(sel);
    if (!rename) setCollapsed(false);
    if (!rename && JSON.stringify(prev) !== JSON.stringify(sel)) setPaneKey((k) => k + 1);
  };
  // Steps added in this session take their ID from their name until the workflow is saved.
  const autoIds = useRef(new Set<string>());
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [validation, setValidation] = useState<{ draft: string; diagnostics: Diag[]; yaml?: string }>();
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [menu, setMenu] = useState<"more" | "problems" | "keys" | CanvasContext | null>(null);
  const dismissPopover = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null);
  };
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
      const d = wf.definition;
      setDef(d);
      setSaved({ json: savedJson(d), revision: wf.revision?.id });
      if (!def) setFitSignal((n) => n + 1);
    }
  }, [wf]); // eslint-disable-line react-hooks/exhaustive-deps

  // A slower response for an old draft must never replace this draft's diagnostics or YAML.
  useEffect(() => {
    if (!current) return;
    let canceled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await post<{ diagnostics: Diag[]; yaml?: string }>("/v1/workflows/validate", { definition: JSON.parse(current) });
        if (!canceled) setValidation({ ...result, draft: current });
      } catch (error) {
        if (!canceled) setValidation({ draft: current, diagnostics: [
          { severity: "error", code: "unavailable", message: (error as Error).message, path: [] },
        ] });
      }
    }, 200);
    return () => { canceled = true; window.clearTimeout(timer); };
  }, [current]);

  const checked = validation?.draft === current ? validation : undefined;
  const problems: Diag[] = useMemo(() => {
    const friendly: Record<string, string> = {
      prompt: "Write a prompt for this step", steps: "Add at least one step", metadata_name: "Give the workflow a name",
    };
    return (checked?.diagnostics ?? []).map((d) => (friendly[d.code] && !/at most/.test(d.message) ? { ...d, message: friendly[d.code] } : d));
  }, [checked]);
  const errors = problems.filter((d) => d.severity === "error");
  const upToDate = !!checked;
  const problemSteps = useMemo(() => new Set(problems.filter((d) => d.path[0] === "steps").map((d) => String(d.path[1]))), [problems]);

  useEffect(() => setLeaveGuard(() => dirty), [dirty]);
  useEffect(() => {
    const f = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener("beforeunload", f);
    return () => window.removeEventListener("beforeunload", f);
  }, [dirty]);
  // Drop a selection whose step no longer exists (after undo or delete).
  useEffect(() => { if (selection?.kind === "step" && def && !def.steps[selection.id]) setSelection(null); }, [def, selection]);

  const addStep = (placement?: { after: string } | { copy: string } | { at: Pos }) => {
    const d = defRef.current;
    if (!d) return;
    const after = placement && "after" in placement ? placement.after : undefined;
    const copy = placement && "copy" in placement ? placement.copy : undefined;
    const at = placement && "at" in placement ? placement.at : undefined;
    const layout = positions(d);
    const existing = Object.values(layout);
    const sid = nextStepId(d.steps, copy ? `${copy}-copy` : "step");
    let step: Step;
    let position: Pos;
    if (copy) {
      if (!d.steps[copy]) return;
      const { dependsOn, inputs, ...settings } = d.steps[copy];
      step = { ...settings, name: `${settings.name || copy} (copy)` };
      position = { x: layout[copy].x, y: layout[copy].y + 110 };
    } else {
      if (after && !d.steps[after]) return;
      step = { name: `Step ${existing.length + 1}`, prompt: "", ...(after ? { dependsOn: [after] } : {}) };
      const anchor = after ? layout[after] : existing.reduce<Pos | undefined>(
        (rightmost, pos) => !rightmost || pos.x > rightmost.x ? pos : rightmost, undefined,
      );
      position = at ?? (anchor ? { x: anchor.x + 270, y: anchor.y } : { x: 0, y: 0 });
    }
    while (!at && existing.some(q => Math.abs(q.x - position.x) < STEP_WIDTH && Math.abs(q.y - position.y) < 100)) {
      position = { ...position, y: position.y + 110 };
    }
    layout[sid] = position;
    autoIds.current.add(sid);
    update(x => ({ ...x, steps: { ...x.steps, [sid]: step }, "x-oridag-layout": layout }));
    setSelection({ kind: "step", id: sid });
    setSelectedEdge(null);
    if (!at) setTimeout(() => setFitSignal(k => k + 1), 60);
  };
  const addFromSelection = () => addStep(selRef.current?.kind === "step" ? { after: selRef.current.id } : undefined);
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
    if (selRef.current?.kind === "step" && selRef.current.id === sid) setSelection(null);
    setSelectedEdge(null);
    toast(`Deleted ${d.steps[sid].name || sid}. ${MOD}+Z to undo.`);
  };
  const deleteEdge = (eid: string) => {
    const [src, dst] = eid.split("->");
    update(d => setDependency(d, src, dst, false));
    setSelectedEdge(null);
  };
  const connect = (src: string, dst: string) => {
    const d = defRef.current;
    if (!d) return;
    if ((d.steps[dst].dependsOn ?? []).includes(src)) return;
    if (wouldCycle(d.steps, src, dst)) { toast(`That would make a loop: ${d.steps[src].name || src} already runs after ${d.steps[dst].name || dst}.`, true); return; }
    update(d => setDependency(d, src, dst, true));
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
      if (e.status === 422 && Array.isArray(e.details)) { setValidation({ draft: savedJson(d), diagnostics: e.details }); toast("Fix the problems before saving", true); }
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
    const text = checked?.yaml;
    if (!text) { toast("Fix the problems first, then export", true); return; }
    download(`${slug(def?.metadata.name ?? "workflow") || "workflow"}.yaml`, text);
  };

  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (document.querySelector('[role="dialog"]')) {
        if (menu === "keys" && e.key === "?" && !e.repeat) setMenu(null);
        return;
      }
      if (e.key === "Escape") {
        if (menu) setMenu(null);
        else { setSelection(null); setSelectedEdge(null); }
        return;
      }
      if (menu || e.altKey) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === "s") {
        e.preventDefault();
        if (!saving && upToDate && !errors.length && (dirty || isNew)) void save();
        return;
      }
      if (typing()) return;
      if (mod && key === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
      if (e.ctrlKey && key === "y") { e.preventDefault(); redo(); return; }
      if (mod || e.repeat) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedEdge) { e.preventDefault(); deleteEdge(selectedEdge); }
        else if (selRef.current?.kind === "step") { e.preventDefault(); deleteStep(selRef.current.id); }
      } else if (key === "n") { e.preventDefault(); addFromSelection(); }
      else if (e.key === "?") setMenu("keys");
      else if (key === "f") setFitSignal(n => n + 1);
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  });

  if (!def) return <div className="page"><div className="skeleton" style={{ width: 200 }} /></div>;
  const hasSchedules = schedules(def).length > 0;
  const savedHasSchedules = !!(wf?.definition?.triggers ?? []).some(t => t.type === "schedule");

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

  const context = typeof menu === "object" ? menu : null;
  const target = context?.target;
  const paneTitle = selection?.kind === "step" ? (def.steps[selection.id]?.name || selection.id) : "Workflow settings";
  const settingsOpen = selection?.kind === "workflow" && !collapsed;
  const describe = (d: Diag) => {
    const t = diagTarget(d, def);
    return t.kind === "step" ? (def.steps[t.id].name || t.id) : "Workflow";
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
        <div className="pop-anchor" onBlur={dismissPopover}>
          <button className={`pill btnlike ${!upToDate ? "" : errors.length ? "red" : problems.length ? "amber" : "green"}`} data-testid="validity" data-uptodate={upToDate ? "1" : "0"} onClick={() => setMenu(menu === "problems" ? null : "problems")} disabled={!upToDate || !problems.length}>
            <span className="d" />{!upToDate ? "Checking…" : errors.length ? `${errors.length} to fix` : problems.length ? `${problems.length} warning${problems.length > 1 ? "s" : ""}` : "Ready"}
          </button>
          {menu === "problems" && problems.length > 0 && (
            <div className="popover problems" data-testid="problems">
              {problems.map((d, i) => (
                <button key={i} className="problem" onClick={() => { setSelection(diagTarget(d, def)); setMenu(null); }}>
                  <Icon name="alert" size={14} className={d.severity === "error" ? "c-red" : "c-amber"} />
                  <span><span className="where">{describe(d)}</span>{d.message}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <button className={`btn ghost ${settingsOpen ? "on" : ""}`} onClick={() => setSelection(settingsOpen ? null : { kind: "workflow" })} data-testid="workflow-settings"><Icon name="settings" size={15} /> Settings</button>
        <InspectorToggle open={!!selection && !collapsed} onClick={() => selection ? setCollapsed(!collapsed) : setSelection({ kind: "workflow" })} />
        <div className="pop-anchor" onBlur={dismissPopover}>
          <button className="btn ghost icon" title="More" onClick={() => setMenu(menu === "more" ? null : "more")} data-testid="more"><Icon name="more" /></button>
          {menu === "more" && (
            <div className="popover menu" onClick={() => setMenu(current => current === "more" ? null : current)}>
              <button onClick={exportYaml} disabled={!checked?.yaml || !!errors.length} data-testid="export"><Icon name="download" size={14} /> Export as YAML</button>
              {!isNew && <button onClick={duplicate}><Icon name="copy" size={14} /> Duplicate</button>}
              <button onClick={() => setMenu("keys")}><Icon name="keyboard" size={14} /> Keyboard shortcuts</button>
              {!isNew && <><div className="sep" /><button className="danger" onClick={remove}><Icon name="trash" size={14} /> Delete workflow</button></>}
            </div>
          )}
        </div>
        {!isNew && wf && <RunButton workflow={wf} disabled={dirty || saved?.revision !== wf.revision?.id} />}
        <button className="btn primary" disabled={saving || !upToDate || !!errors.length || (!dirty && !isNew)} onClick={() => void save()} data-testid="save"
          title={errors.length ? "Fix the problems first" : ""}>{saving ? "Saving…" : isNew ? "Create" : "Save"}</button>
      </div>

      <div className="wf-editor">
        <div className="canvas">
          <FlowCanvas def={def} selection={selection} selectedEdge={selectedEdge} problemSteps={problemSteps}
            defaultHarness={def.defaults?.harness ?? globals.harness} fitSignal={fitSignal}
            onSelect={(s) => { setSelection(s); setSelectedEdge(null); setMenu(null); }} onSelectEdge={(e) => { setSelectedEdge(e); if (e) setSelection(null); }}
            onConnect={connect} onContextMenu={setMenu} onAddFirst={() => addStep()}
            onLayout={(l) => update((x) => ({ ...x, "x-oridag-layout": l }))} />
          <div className="canvas-tools">
            <button className="btn" onClick={addFromSelection} data-testid="add-step" title="Add a step (N or Shift+N)"><Icon name="plus" size={14} /> Step</button>
            <div className="tool-group">
              <button className="btn ghost icon" onClick={undo} disabled={!hist.current.past.length} title={`Undo (${MOD}+Z)`}><Icon name="undo" size={15} /></button>
              <button className="btn ghost icon" onClick={redo} disabled={!hist.current.future.length} title={`Redo (${MOD}+Shift+Z)`}><Icon name="redo" size={15} /></button>
            </div>
          </div>
          {selectedEdge && (
            <div className="canvas-hint edge-hint">
              Connection selected · <button className="link-btn" onClick={() => deleteEdge(selectedEdge)}>Remove</button> or press Delete
            </div>
          )}
          {!selectedEdge && <div className="canvas-hint">Drag from a step's right edge to connect · <button className="link-btn" onClick={() => setMenu("keys")}>Shortcuts</button></div>}
        </div>

        {selection && (
          <Inspector view="editor" collapsed={collapsed} onCollapse={setCollapsed}>
            <div className="side-pane-head">
              <div style={{ minWidth: 0 }}>
                {selection.kind === "step" && <div className="crumbs">Step</div>}
                <h2 title={paneTitle}>{paneTitle}</h2>
              </div>
              <div className="spacer" />
              <button className="btn ghost icon" onClick={() => setSelection(null)} aria-label="Close"><Icon name="x" /></button>
            </div>
            <div className="side-pane-body">
              {selection.kind === "step" && def.steps[selection.id] && (
                <StepPanel decisionTimeout={settings?.defaults?.interventionTimeout} key={paneKey} id={selection.id} def={def} update={update} diags={problems} globals={globals} harnesses={harnesses}
                  onDelete={() => deleteStep(selection.id)} onRenamed={(to) => { autoIds.current.delete(selection.id); setSelection({ kind: "step", id: to }, true); }}
                  onNameCommit={(name) => nameCommitted(selection.id, name)} />
              )}
              {selection.kind === "workflow" && <WorkflowPanel def={def} update={update} diags={problems} globals={globals} harnesses={harnesses} scheduleToggle={scheduleToggle} />}
            </div>
          </Inspector>
        )}
      </div>

      {context && target && (
        <CanvasMenu point={context.point} onClose={() => setMenu(null)}>
          {target.kind === "canvas" && <>
            <button role="menuitem" onClick={() => addStep({ at: target.position })}><Icon name="plus" size={14} /> Add step here</button>
            <button role="menuitem" onClick={() => { setSelectedEdge(null); setSelection({ kind: "workflow" }); }}><Icon name="settings" size={14} /> Workflow settings</button>
          </>}
          {target.kind === "step" && <>
            <button role="menuitem" onClick={() => { setSelectedEdge(null); setSelection({ kind: "step", id: target.id }); }}><Icon name="edit" size={14} /> Edit step</button>
            <button role="menuitem" aria-keyshortcuts="N Shift+N" onClick={() => addStep({ after: target.id })}><Icon name="plus" size={14} /> Add step after <kbd aria-hidden>N</kbd></button>
            <button role="menuitem" onClick={() => addStep({ copy: target.id })}><Icon name="copy" size={14} /> Duplicate step</button>
            <div className="sep" role="separator" />
            <button role="menuitem" aria-keyshortcuts="Delete Backspace" className="danger" onClick={() => deleteStep(target.id)}><Icon name="trash" size={14} /> Delete step <kbd aria-hidden>Delete</kbd></button>
          </>}
          {target.kind === "edge" && (
            <button role="menuitem" aria-keyshortcuts="Delete Backspace" className="danger" onClick={() => deleteEdge(target.id)}><Icon name="trash" size={14} /> Remove connection <kbd aria-hidden>Delete</kbd></button>
          )}
        </CanvasMenu>
      )}
      {menu === "keys" && (
        <Modal title="Keyboard shortcuts" onClose={() => setMenu(null)} width={480}>
          <div className="keys">
            {[["N / Shift+N", "Add a step after the selected step, if any"], ["Delete / Backspace", "Delete the selected step or connection"], [`${MOD} Z`, "Undo"], [`${MOD} Shift Z`, "Redo"],
              [`${MOD} S`, "Save"], ["F", "Show all steps in the window"], ["Esc", "Close a menu or panel, or clear selection"], ["?", "Show this list"]].map(([k, v]) => (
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
    </div>
  );
}
