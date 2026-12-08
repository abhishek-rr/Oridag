import { useState } from "react";
import { useResource, type RunSummary } from "../api";
import { Link } from "../router";
import { Empty, Skeleton, StatusPill, fmtAgo, fmtDur, useTicker } from "../components/ui";

const FILTERS = [["all", "All"], ["active", "Active"], ["failed", "Failed"], ["succeeded", "Succeeded"]] as const;

export function RunsPage() {
  const [filter, setFilter] = useState<string>("all");
  const { data, loading, error } = useResource<RunSummary[]>(`/v1/runs?limit=200${filter !== "all" ? `&status=${filter}` : ""}`,
    (e) => e.type.startsWith("run.") || e.type === "step.updated" || e.type.startsWith("intervention."));
  useTicker(!!data?.some((r) => !r.endedAt));
  return (
    <div className="page">
      <div className="page-head">
        <h1>Runs</h1>
        <div className="spacer" />
        <div className="seg">{FILTERS.map(([k, l]) => <button key={k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{l}</button>)}</div>
      </div>
      {error && !data && <div className="banner red">{error.message}</div>}
      {loading && !data ? <Skeleton /> : !data?.length ? (
        <div className="card"><Empty icon="runs" title={filter === "all" ? "No runs yet" : "Nothing here"}>
          {filter === "all" ? <>Start one from <Link to="workflows" className="md"><u>Workflows</u></Link>, or with <code>oridag run &lt;workflow&gt;</code>.</> : "No runs match this filter."}
        </Empty></div>
      ) : (
        <div className="list">
          <div className="row run-row list-head"><span>Status</span><span>Workflow</span><span>Started</span><span>Duration</span><span>Trigger</span></div>
          {data.map((r) => (
            <Link key={r.id} to={`runs/${r.id}`} className="row run-row">
              <span className="h-stack"><StatusPill status={r.status} />{r.openInterventions > 0 && <span className="badge" title="Waiting for you">{r.openInterventions}</span>}</span>
              <span style={{ minWidth: 0 }}>
                <div className="title">{r.workflowName}</div>
                <div className="meta" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{r.error ?? summarize(r)}</div>
              </span>
              <span className="meta">{fmtAgo(r.createdAt)}</span>
              <span className="meta">{fmtDur((r.endedAt ?? Date.now()) - r.createdAt)}</span>
              <span className="meta">{r.triggerType === "schedule" ? "Schedule" : "Manual"}</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function summarize(r: RunSummary) {
  const c = r.stepCounts;
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  return `${c.succeeded ?? 0} of ${total} steps done${c.running ? ` · ${c.running} running` : ""}`;
}
