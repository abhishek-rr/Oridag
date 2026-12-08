import { useState } from "react";
import { useResource, type WorkflowView } from "../api";
import { Link, navigate } from "../router";
import { Icon } from "../icons";
import { RunDialog } from "../components/RunDialog";
import { Empty, HARNESS_LABEL, Skeleton, StatusPill, fmtAgo } from "../components/ui";

export function WorkflowsPage() {
  const { data, loading, error } = useResource<WorkflowView[]>("/v1/workflows", (e) => e.type.startsWith("workflow.") || e.type === "run.updated" || e.type === "run.created");
  const [running, setRunning] = useState<WorkflowView | null>(null);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Workflows</h1>
        <div className="spacer" />
        <button className="btn primary" onClick={() => navigate("workflows/new")} data-testid="new-workflow"><Icon name="plus" /> New workflow</button>
      </div>
      {error && !data && <div className="banner red">{error.message}</div>}
      {loading && !data ? <Skeleton rows={3} /> : !data?.length ? (
        <div className="card"><Empty icon="workflows" title="Create your first workflow">
          A workflow is a graph of steps. Each step runs one prompt in Claude Code, Codex or Kiro, and they share a TASK.md.
          <div style={{ marginTop: 16 }}><button className="btn primary" onClick={() => navigate("workflows/new")}><Icon name="plus" /> New workflow</button></div>
        </Empty></div>
      ) : (
        <div className="list">
          {data.map((w) => {
            const steps = Object.values<any>(w.definition?.steps ?? {});
            const harnesses = [...new Set(steps.map((s) => s.harness ?? w.definition?.defaults?.harness ?? "claude-code"))];
            const sched = (w.definition?.triggers ?? []).filter((t: any) => t.type === "schedule");
            return (
              <div key={w.id} className="row wf-row">
                <Link to={`workflows/${w.id}`} className="" >
                  <div className="title">{w.name}</div>
                  <div className="meta">{steps.length} step{steps.length === 1 ? "" : "s"} · {harnesses.map((h) => HARNESS_LABEL[h] ?? h).join(", ")}{sched.length ? ` · ${sched.length} schedule${sched.length > 1 ? "s" : ""}${w.enabled ? "" : " (off)"}` : ""}</div>
                </Link>
                <span>{w.activeRuns > 0 ? <span className="pill blue"><span className="d" />{w.activeRuns} active</span> : null}</span>
                <span className="meta">{w.lastRun ? <Link to={`runs/${w.lastRun.id}`} className="h-stack"><StatusPill status={w.lastRun.status} /> {fmtAgo(w.lastRun.createdAt)}</Link> : "Never run"}</span>
                <span className="h-stack">
                  <Link to={`workflows/${w.id}`} className="btn sm ghost"><Icon name="edit" size={14} /> Edit</Link>
                  <button className="btn sm" onClick={() => setRunning(w)} data-testid={`run-${w.id}`}><Icon name="play" size={13} /> Run</button>
                </span>
              </div>
            );
          })}
        </div>
      )}
      {running && <RunDialog workflow={running} onClose={() => setRunning(null)} />}
    </div>
  );
}
