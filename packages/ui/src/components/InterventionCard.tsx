import { useState } from "react";
import { artifactText, post, type Intervention } from "../api";
import { Link } from "../router";
import { Modal, fmtAgo, statusLabel, toast, toastError } from "./ui";

export function openRequests(items: Intervention[]) {
  return items.filter(iv => iv.status === "open")
    .sort((a, b) => Number(a.kind === "waiting") - Number(b.kind === "waiting"));
}

function OutcomeLink({ url }: { url: string }) {
  let target: URL;
  try { target = new URL(url); } catch { return null; }
  if (target.username || target.password || (target.protocol !== "https:" && target.protocol !== "http:")) return null;
  if (window.oridagDesktop && target.protocol === "http:") return <span>{target.href}</span>;
  return <a href={target.href} target="_blank" rel="noopener noreferrer" title={target.href}>Open link ↗ {target.host}</a>;
}

function ArtifactLink({ interventionId, path }: { interventionId: string; path: string }) {
  const [text, setText] = useState<string | null>(null);
  const preview = async () => {
    try { setText(await artifactText({ interventionId })); }
    catch (e) { toastError(e); }
  };
  return <>
    <button className="mono" onClick={preview}>{path}</button>
    {text !== null && <Modal title={path} onClose={() => setText(null)}><pre className="detail-pre" style={{ maxHeight: "none" }}>{text}</pre></Modal>}
  </>;
}

function kindLabel(iv: Intervention) {
  if (iv.kind === "waiting") return "Waiting";
  if (iv.kind === "question") return iv.payload.durable ? "Clarification" : "Question";
  return iv.payload.durable ? "Approval" : "Permission";
}

function decisionLabel(iv: Intervention, decision?: string) {
  switch (decision) {
    case "allow": return iv.payload.durable ? "Approved" : "Allowed";
    case "deny": return iv.payload.durable ? "Changes requested" : "Denied";
    case "answer": return "Answered";
    case "check": return "Check requested";
    default: return statusLabel(iv.status);
  }
}

type RequestProps = { iv: Intervention; onDone: () => Promise<void> };

function Actions({ iv, onDone }: RequestProps) {
  const [text, setText] = useState("");
  const [feedback, setFeedback] = useState(false);
  const [busy, setBusy] = useState(false);
  const respond = async (decision: "allow" | "deny" | "answer" | "check") => {
    if (busy) return;
    setBusy(true);
    try {
      await post(`/v1/interventions/${iv.id}/respond`, { decision, text: text.trim() || undefined });
      toast(decisionLabel(iv, decision));
    } catch (e) { toastError(e); }
    finally { await onDone(); setBusy(false); }
  };
  if (iv.kind === "waiting") return <button className="btn" disabled={busy} onClick={() => respond("check")}>Check now</button>;
  if (iv.kind === "question" || feedback) {
    const prompt = feedback ? "What should change?" : "Your answer";
    return (
      <form className="h-stack" onSubmit={e => {
        e.preventDefault();
        if (text.trim()) void respond(feedback ? "deny" : "answer");
      }}>
        <input className="input" aria-label={prompt} placeholder={prompt} value={text} onChange={e => setText(e.target.value)} autoFocus={feedback} disabled={busy} />
        {feedback && <button type="button" className="btn" disabled={busy} onClick={() => { setFeedback(false); setText(""); }}>Back</button>}
        <button className="btn primary" disabled={!text.trim() || busy}>{iv.payload.durable ? "Submit" : "Send"}</button>
      </form>
    );
  }
  return (
    <div className="h-stack">
      <button className="btn" disabled={busy} onClick={() => iv.payload.durable ? setFeedback(true) : respond("deny")}>{iv.payload.durable ? "Request changes" : "Deny"}</button>
      <button className="btn primary" disabled={busy} onClick={() => respond("allow")}>{iv.payload.durable ? "Approve" : "Allow"}</button>
    </div>
  );
}

export function InterventionCard({ iv, onDone, inbox }: RequestProps & { inbox?: boolean }) {
  const { detail, artifact, url } = iv.payload;
  return (
    <div className="card inbox-card" data-testid={inbox ? "inbox-card" : "intervention"}>
      <div className="request-body">
        <div className="request-meta">
          <span className="tag">{kindLabel(iv)}</span>{" "}
          <Link to={`runs/${iv.runId}/${iv.stepId}`}><u>{inbox && `${iv.workflowName} › `}{iv.stepId}</u></Link>
          {" · "}<span title={new Date(iv.createdAt).toLocaleString()}>{fmtAgo(iv.createdAt)}</span>
          {iv.expiresAt && ` · Expires ${new Date(iv.expiresAt).toLocaleString()}`}
          {iv.nextCheckAt && ` · Next check ${new Date(iv.nextCheckAt).toLocaleString()}`}
        </div>
        <div className="q">{iv.title}</div>
        {detail && Object.keys(detail).length > 0 && <pre className="detail-pre mono">{JSON.stringify(detail.input ?? detail, null, 2)}</pre>}
        {(artifact || url) && <div className="request-links">
          {artifact && iv.payload.durable && <ArtifactLink interventionId={iv.id} path={artifact} />}
          {url && <OutcomeLink url={url} />}
        </div>}
      </div>
      <Actions iv={iv} onDone={onDone} />
    </div>
  );
}

export function InterventionHistory({ items }: { items: Intervention[] }) {
  const closed = items.filter(iv => iv.status !== "open")
    .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
  if (!closed.length) return null;
  return <>
    <div className="section-title">Inbox history</div>
    <div className="list">
      {closed.map(iv => (
        <div key={iv.id} className="row request-history">
          <span className="request-meta">{iv.stepId} · {kindLabel(iv)} · {new Date(iv.resolvedAt ?? iv.createdAt).toLocaleString()}</span>
          <span>{iv.title}</span>
          <span><strong>{decisionLabel(iv, iv.status === "resolved" ? iv.response?.decision : undefined)}</strong>{iv.response?.text && ` · ${iv.response.text}`}</span>
        </div>
      ))}
    </div>
  </>;
}
