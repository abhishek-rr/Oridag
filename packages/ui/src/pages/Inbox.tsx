import { useState } from "react";
import { post, useResource, type Intervention } from "../api";
import { Link } from "../router";
import { Empty, Skeleton, fmtAgo, toast, toastError } from "../components/ui";

export function InboxPage() {
  const { data, reload } = useResource<Intervention[]>("/v1/interventions?status=open", (e) => e.type.startsWith("intervention."));
  return (
    <div className="page" style={{ maxWidth: 760 }}>
      <div className="page-head"><h1>Inbox</h1><span className="sub">Approvals and questions from running steps</span></div>
      {!data ? <Skeleton rows={2} /> : !data.length ? (
        <div className="card"><Empty icon="check" title="Nothing needs you">Steps run with approvals skipped. When a harness still asks for permission, the request lands here.</Empty></div>
      ) : data.map((i) => <InboxCard key={i.id} iv={i} onDone={reload} />)}
    </div>
  );
}

function InboxCard({ iv, onDone }: { iv: Intervention; onDone: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const respond = async (decision: string, optionId?: string) => {
    setBusy(true);
    try { await post(`/v1/interventions/${iv.id}/respond`, { decision, optionId, text: text || undefined }); toast(decision === "deny" ? "Denied" : decision === "allow" ? "Allowed" : "Answered"); onDone(); }
    catch (e) { toastError(e); onDone(); } finally { setBusy(false); }
  };
  const detail = iv.payload?.detail && Object.keys(iv.payload.detail).length ? JSON.stringify(iv.payload.detail.input ?? iv.payload.detail, null, 2) : null;
  return (
    <div className="card inbox-card" data-testid="inbox-card">
      <div className="muted" style={{ fontSize: 12.5 }}><Link to={`runs/${iv.runId}/${iv.stepId}`}><u>{iv.workflowName} › {iv.stepId}</u></Link> · {fmtAgo(iv.createdAt)}{iv.expiresAt ? ` · expires ${new Date(iv.expiresAt).toLocaleString()}` : ""}</div>
      <div className="q">{iv.title}</div>
      {detail && <pre className="detail-pre mono">{detail}</pre>}
      {iv.kind === "question" ? (
        <div className="h-stack"><input className="input" placeholder="Type your answer" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && text && respond("answer")} />
          <button className="btn primary" disabled={!text || busy} onClick={() => respond("answer")}>Send</button></div>
      ) : (
        <div className="h-stack" style={{ justifyContent: "flex-end" }}>
          <button className="btn" disabled={busy} onClick={() => respond("deny")}>Deny</button>
          <button className="btn primary" disabled={busy} onClick={() => respond("allow")}>Allow</button>
        </div>
      )}
    </div>
  );
}
