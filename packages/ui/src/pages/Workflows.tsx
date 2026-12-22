import { resolveStep, type Diagnostic } from "@oridag/schema/browser";
import { useRef, useState } from "react";
import { post, useResource, type WorkflowView, type SettingsView } from "../api";
import { Link, navigate } from "../router";
import { Icon } from "../icons";
import { RunDialog } from "../components/RunDialog";
import { MonoLogo } from "../components/Logo";
import { Empty, HARNESS_LABEL, Modal, Skeleton, StatusPill, fmtAgo, toast, toastError } from "../components/ui";

export function WorkflowsPage() {
  const { data, loading, error } = useResource<WorkflowView[]>("/v1/workflows", (e) => e.type.startsWith("workflow.") || e.type === "run.updated" || e.type === "run.created");
  const { data: settings } = useResource<SettingsView>("/v1/settings", event => event.type === "settings.updated");
  const [running, setRunning] = useState<WorkflowView | null>(null);
  const [importErrors, setImportErrors] = useState<{ file: string; list: Diagnostic[] } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const importFile = async (f: File) => {
    try {
      const r = await post<{ workflow: WorkflowView }>("/v1/workflows", { yaml: await f.text() });
      const sched = (r.workflow.definition?.triggers ?? []).some(t => t.type === "schedule");
      toast(sched ? "Imported. Its schedules are off until you turn them on." : "Imported");
      navigate(`workflows/${r.workflow.id}`);
    } catch (e: any) {
      if (e.status === 422 && Array.isArray(e.details)) setImportErrors({ file: f.name, list: e.details.filter((d: any) => d.severity === "error") });
      else toastError(e);
    }
  };
  return (
    <div className="page">
      <div className="page-head">
        <h1>Workflows</h1>
        <div className="spacer" />
        <button className="btn ghost" onClick={() => file.current?.click()} data-testid="import"><Icon name="upload" size={14} /> Import</button>
        <input ref={file} type="file" accept=".yaml,.yml,text/yaml" hidden data-testid="import-file" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void importFile(f); }} />
        <button className="btn primary" onClick={() => navigate("workflows/new")} data-testid="new-workflow"><Icon name="plus" /> New workflow</button>
      </div>
      {error && !data && <div className="banner red">{error.message}</div>}
      {loading && !data ? <Skeleton rows={3} /> : !data?.length ? (
        <div className="card"><Empty art={<MonoLogo size={48} />} title="Create your first workflow">
          A workflow is a graph of steps. Each step runs one prompt in Claude Code, Codex or Kiro, and they share a TASK.md.
          <div style={{ marginTop: 16 }}><button className="btn primary" onClick={() => navigate("workflows/new")}><Icon name="plus" /> New workflow</button></div>
        </Empty></div>
      ) : (
        <div className="list table wf-table">
          {data.map((w) => {
            const steps = Object.keys(w.definition.steps);
            const harnesses = [...new Set(steps.map(id => resolveStep(w.definition, id, settings?.defaults).harness))];
            const sched = (w.definition?.triggers ?? []).filter(t => t.type === "schedule");
            return (
              <div key={w.id} className="row">
                <Link to={`workflows/${w.id}`} className="" >
                  <div className="title">{w.name}</div>
                  <div className="meta">{steps.length} step{steps.length === 1 ? "" : "s"} · {harnesses.map((h) => HARNESS_LABEL[h] ?? h).join(", ")}{sched.length ? ` · ${sched.length} schedule${sched.length > 1 ? "s" : ""}${w.enabled ? "" : " (off)"}` : ""}</div>
                </Link>
                <span>{w.activeRuns > 0 ? <span className="pill blue"><span className="d" />{w.activeRuns} active</span> : null}</span>
                <span>{w.lastRun ? <Link to={`runs/${w.lastRun.id}`}><StatusPill status={w.lastRun.status} /></Link> : <span className="meta">Never run</span>}</span>
                <span className="meta">{w.lastRun && fmtAgo(w.lastRun.createdAt)}</span>
                <span className="h-stack">
                  <Link to={`workflows/${w.id}`} className="btn sm ghost"><Icon name="edit" size={14} /> Edit</Link>
                  <button className="btn sm" onClick={() => setRunning(w)} data-testid={`run-${w.id}`}><Icon name="play" size={13} /> Run</button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      {importErrors && (
        <Modal title={`Can't import ${importErrors.file}`} onClose={() => setImportErrors(null)} footer={<button className="btn" onClick={() => setImportErrors(null)}>Close</button>}>
          <div className="import-errors">
            {importErrors.list.map((d, i) => <div key={i}><span className="mono muted">{d.line ? `line ${d.line}` : d.path?.join(".")}</span> {d.message}</div>)}
          </div>
        </Modal>
      )}
      {running && <RunDialog workflow={running} onClose={() => setRunning(null)} />}
    </div>
  );
}
