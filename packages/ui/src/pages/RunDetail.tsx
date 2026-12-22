import { appendOutput, mergeTranscript, type TranscriptLine } from "../transcript";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, get, onEvent, post, put, useResource, type Intervention, type RunView, type StepView } from "../api";
import { Link, navigate } from "../router";
import { Icon } from "../icons";
import { Graph } from "../components/Graph";
import { SignInNotice } from "../components/SignIn";
import { CopyCommand, HARNESS_LABEL, Markdown, StatusPill, fmtAgo, fmtDur, toast, toastError, useTicker, Empty } from "../components/ui";

const ACTIVE = ["running", "paused", "canceling"];

export function RunDetailPage({ runId, stepParam }: { runId: string; stepParam?: string }) {
  const { data: run, error, reload } = useResource<RunView>(`/v1/runs/${runId}`, (e) => e.runId === runId && e.type !== "attempt.output");
  const selected = stepParam ?? null;
  const select = (id: string | null) => navigate(`runs/${runId}${id ? `/${id}` : ""}`);
  useTicker(!!run && ACTIVE.includes(run.status));

  const steps = useMemo(() => (run?.steps ?? []).map((s) => ({
    id: s.stepId, name: s.name, dependsOn: s.dependsOn, harness: s.harness, status: s.status, held: s.held,
    detail: s.startedAt ? fmtDur((s.endedAt ?? Date.now()) - s.startedAt) : s.status === "retry_wait" && s.nextRetryAt ? `retry in ${fmtDur(s.nextRetryAt - Date.now())}` : undefined,
  })), [run]);

  if (error && !run) return <div className="page"><div className="banner red">{error.message}</div><Link to="runs" className="btn"><Icon name="back" /> Runs</Link></div>;
  if (!run) return <div className="page"><div className="skeleton" style={{ width: 240, height: 20 }} /></div>;
  const step = run.steps.find((s) => s.stepId === selected);
  const open = run.interventions.filter((i) => i.status === "open");
  // A step that failed because its harness isn't signed in: say so, and offer to sign in and retry.
  const authStep = run.steps.find((s) => s.errorCode === "auth_required" && s.status === "failed");

  const act = async (path: string, msg: string) => { try { await post(path); toast(msg); void reload(); } catch (e) { toastError(e); } };
  return (
    <div className="page-wide">
      <div className="run-head">
        <Link to="runs" className="btn ghost icon" title="All runs"><Icon name="back" /></Link>
        <div style={{ minWidth: 0 }}>
          <div className="crumbs"><Link to={`workflows/${run.workflowId}`}>{run.workflowName}</Link><span>·</span><span className="mono">{run.id}</span></div>
          <div className="h-stack" style={{ marginTop: 3 }}>
            <h1>{run.workflowName}</h1><StatusPill status={open.length && run.status === "running" ? "awaiting_intervention" : run.status} />
            <span className="muted">{fmtAgo(run.createdAt)} · {fmtDur((run.endedAt ?? Date.now()) - run.createdAt)}</span>
          </div>
        </div>
        <div className="spacer" />
        {run.status === "running" && <button className="btn" onClick={() => act(`/v1/runs/${run.id}/pause`, "Paused: running steps finish, nothing new starts")}><Icon name="pause" /> Pause</button>}
        {(run.status === "paused" || run.status === "interrupted") && <button className="btn" onClick={() => act(`/v1/runs/${run.id}/resume`, "Resumed")}><Icon name="play" /> Resume</button>}
        {["running", "paused", "interrupted"].includes(run.status) && <button className="btn danger" onClick={() => confirm("Cancel this run? Running steps are stopped.") && act(`/v1/runs/${run.id}/cancel`, "Canceling")}><Icon name="stop" /> Cancel</button>}
      </div>
      <div className="run-body">
        <div className="canvas">
          {(open.length > 0 || run.error || run.status === "interrupted" || authStep) && (
            <div style={{ position: "absolute", top: 14, left: 14, right: 14, zIndex: 5 }}>
              {open.map((i) => <InterventionBanner key={i.id} iv={i} onDone={reload} onOpen={() => select(i.stepId)} />)}
              {run.status === "interrupted" && <div className="banner amber"><Icon name="alert" /><div className="grow">Oridag stopped while steps were running. <strong>Resume</strong> re-runs them.</div></div>}
              {authStep && !open.length ? <SignInAgain run={run} step={authStep} onRetried={reload} testId="run-signin" />
                : run.error && run.status === "failed" && !open.length && <div className="banner red"><Icon name="alert" /><div className="grow">{run.error}</div></div>}
            </div>
          )}
          <Graph steps={steps} selected={selected} onSelect={select} layout={run.definition?.["x-oridag-layout"]} />
        </div>
        <aside className="inspector">
          {step ? <StepInspector run={run} step={step} onChanged={reload} onClose={() => select(null)} /> : <RunInspector run={run} />}
        </aside>
      </div>
    </div>
  );
}

function SignInAgain({ run, step, onRetried, testId }: { run: RunView; step: StepView; onRetried: () => void; testId?: string }) {
  const label = HARNESS_LABEL[step.harness] ?? step.harness;
  const retry = async () => {
    try { await post(`/v1/runs/${run.id}/steps/${step.stepId}/retry`); toast(`Retrying “${step.name}”`); onRetried(); } catch (e) { toastError(e); }
  };
  return (
    <SignInNotice harness={step.harness} onDone={retry} doneLabel={`Retry “${step.name}”`} testId={testId}>
      <strong>{label} isn't signed in</strong>, so “{step.name}” couldn't run. Its saved login on this computer expired or was removed.
      Sign in, then retry the step.
    </SignInNotice>
  );
}

function InterventionBanner({ iv, onDone, onOpen }: { iv: Intervention; onDone: () => void; onOpen: () => void }) {
  const [text, setText] = useState("");
  const respond = async (decision: string, optionId?: string) => {
    try { await post(`/v1/interventions/${iv.id}/respond`, { decision, optionId, text: text || undefined }); toast(decision === "deny" ? "Denied" : "Sent"); onDone(); } catch (e) { toastError(e); }
  };
  return (
    <div className="banner amber" data-testid="intervention">
      <Icon name="hand" />
      <div className="grow">
        <div><strong>{iv.stepId}</strong> {iv.kind === "question" ? "asks:" : "needs permission:"} <span>{iv.title}</span></div>
        {iv.kind === "question" && <input className="input" style={{ marginTop: 8 }} placeholder="Your answer" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && text && respond("answer")} />}
      </div>
      <button className="btn sm ghost" onClick={onOpen}>Details</button>
      {iv.kind === "question"
        ? <button className="btn sm primary" disabled={!text} onClick={() => respond("answer")}>Send</button>
        : <><button className="btn sm" onClick={() => respond("deny")}>Deny</button><button className="btn sm primary" onClick={() => respond("allow")}>Allow</button></>}
    </div>
  );
}

function RunInspector({ run }: { run: RunView }) {
  const [tab, setTab] = useState<"task" | "overview" | "artifacts">("task");
  return (
    <>
      <div className="tabs">
        {(["task", "overview", "artifacts"] as const).map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t === "task" ? "Task" : t === "overview" ? "Overview" : "Artifacts"}</button>)}
      </div>
      <div className="tab-body">
        {tab === "task" && <TaskTab runId={run.id} />}
        {tab === "artifacts" && <ArtifactsTab runId={run.id} />}
        {tab === "overview" && (
          <>
            <dl className="kv">
              <dt>Status</dt><dd><StatusPill status={run.status} /></dd>
              <dt>Trigger</dt><dd>{run.triggerType === "schedule" ? `Schedule (${run.triggerId})` : "Manual"}</dd>
              <dt>Started</dt><dd>{new Date(run.createdAt).toLocaleString()}</dd>
              {run.endedAt && <><dt>Ended</dt><dd>{new Date(run.endedAt).toLocaleString()}</dd></>}
            </dl>
            {Object.keys(run.inputs).length > 0 && <>
              <div className="section-title">Inputs</div>
              <dl className="kv">{Object.entries(run.inputs).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{String(v)}</dd></Fragment>)}</dl>
            </>}
            <div className="section-title">Steps</div>
            <div className="list">
              {run.steps.map((s) => (
                <Link key={s.id} to={`runs/${run.id}/${s.stepId}`} className="row" ><div className="h-stack" style={{ justifyContent: "space-between" }}>
                  <span className="title">{s.name}</span><StatusPill status={s.status} held={s.held} /></div></Link>
              ))}
            </div>
            <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>Select a step on the canvas to see its transcript.</p>
          </>
        )}
      </div>
    </>
  );
}

function StepInspector({ run, step, onChanged, onClose }: { run: RunView; step: StepView; onChanged: () => void; onClose: () => void }) {
  const [tab, setTab] = useState<"transcript" | "overview" | "task">("transcript");
  const [attemptId, setAttemptId] = useState<string | null>(null);
  useEffect(() => { setAttemptId(null); }, [step.stepId]);
  const attempt = step.attempts.find((a) => a.id === attemptId) ?? step.attempts[step.attempts.length - 1];
  const canRetry = ["failed", "failed_inputs", "canceled", "interrupted", "blocked"].includes(step.status) && run.status !== "canceling";
  const canHold = ["waiting_deps", "ready", "retry_wait"].includes(step.status);
  const act = async (verb: string) => { try { await post(`/v1/runs/${run.id}/steps/${step.stepId}/${verb}`); onChanged(); } catch (e) { toastError(e); } };
  return (
    <>
      <div style={{ padding: "14px 18px 0", display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 15 }}>{step.name}</div>
          <div className="muted" style={{ fontSize: 12.5 }}>{HARNESS_LABEL[step.harness] ?? step.harness} · {step.attemptCount} attempt{step.attemptCount === 1 ? "" : "s"}</div>
        </div>
        {canRetry && <button className="btn sm" onClick={() => act("retry")}><Icon name="retry" size={14} /> Retry</button>}
        {canHold && <button className="btn sm" onClick={() => act(step.held ? "release" : "hold")}>{step.held ? "Release" : "Hold"}</button>}
        <button className="btn ghost icon" onClick={onClose} title="Close"><Icon name="x" /></button>
      </div>
      <div className="tabs">
        {(["transcript", "overview", "task"] as const).map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>)}
      </div>
      <div className="tab-body">
        {tab === "transcript" && (
          <>
            {step.attempts.length > 1 && <div className="seg" style={{ marginBottom: 12 }}>{step.attempts.map((a) => <button key={a.id} className={a.id === attempt?.id ? "on" : ""} onClick={() => setAttemptId(a.id)}>#{a.n}</button>)}</div>}
            {attempt ? <Transcript key={attempt.id} attemptId={attempt.id} live={["launching", "running", "waiting"].includes(attempt.status)} waiting={step.status === "awaiting_intervention"} runId={run.id} /> : <Empty icon="clock" title="Not started">{step.status === "blocked" ? step.error : "This step will start when the steps it depends on succeed."}</Empty>}
          </>
        )}
        {tab === "overview" && (
          <>
            <dl className="kv">
              <dt>Status</dt><dd><StatusPill status={step.status} held={step.held} /></dd>
              <dt>Harness</dt><dd>{HARNESS_LABEL[step.harness] ?? step.harness}</dd>
              {step.workingDirectory && <><dt>Folder</dt><dd className="mono" style={{ wordBreak: "break-all" }} title={step.workingDirectory}>{step.inWorkspace ? <>This run's workspace<br /><span className="muted">{step.workingDirectory}</span></> : step.workingDirectory}</dd></>}
              {step.dependsOn.length > 0 && <><dt>Depends on</dt><dd>{step.dependsOn.join(", ")}</dd></>}
              {step.startedAt && <><dt>Duration</dt><dd>{fmtDur((step.endedAt ?? Date.now()) - step.startedAt)}</dd></>}
              {step.nextRetryAt && step.status === "retry_wait" && <><dt>Next retry</dt><dd>in {fmtDur(step.nextRetryAt - Date.now())}</dd></>}
            </dl>
            {step.errorCode === "auth_required" && step.status === "failed" ? <SignInAgain run={run} step={step} onRetried={onChanged} />
              : step.error && <div className="error-box">{step.error}{step.errorCode ? <span style={{ opacity: .7 }}> · {step.errorCode}</span> : null}</div>}
            {step.nativeCommand && <><div className="section-title">Open in terminal</div><CopyCommand cmd={step.nativeCommand} /><p className="muted" style={{ fontSize: 12 }}>Continues this session in the harness itself.</p></>}
            {step.outputs && Object.keys(step.outputs).length > 0 && <>
              <div className="section-title">Outputs</div>
              <dl className="kv">{Object.entries(step.outputs).map(([k, o]) => <Fragment key={k}><dt>{k}</dt><dd className="mono">{o.file}{o.digest ? "" : " (missing)"}</dd></Fragment>)}</dl>
            </>}
            <div className="section-title">Prompt</div>
            <pre className="detail-pre">{run.definition?.steps?.[step.stepId]?.prompt}</pre>
            {step.attempts.length > 0 && <>
              <div className="section-title">Attempts</div>
              <div className="list">{step.attempts.map((a) => <div key={a.id} className="row" style={{ gridTemplateColumns: "40px 1fr auto" }}>
                <span className="muted">#{a.n}</span><span className="meta" style={{ whiteSpace: "normal" }}>{a.error ?? fmtDur((a.endedAt ?? Date.now()) - a.startedAt)}</span><StatusPill status={a.status} /></div>)}</div>
            </>}
          </>
        )}
        {tab === "task" && <TaskTab runId={run.id} />}
      </div>
    </>
  );
}

function Transcript({ attemptId, live, waiting, runId }: { attemptId: string; live: boolean; waiting?: boolean; runId: string }) {
  const [events, setEvents] = useState<TranscriptLine[] | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const history = await get<TranscriptLine[]>(`/v1/attempts/${attemptId}/events`);
        if (request === generation) setEvents(current => mergeTranscript(history, current ?? []));
      } catch {
        if (request === generation) setEvents(current => current ?? []);
      }
    };
    const off = onEvent(e => {
      if (e.type === "reconnected") void refresh();
      if (e.runId !== runId || e.data.attemptId !== attemptId) return;
      if (e.type === "attempt.output") setEvents(current => appendOutput(current ?? [], e.data.event));
    });
    void refresh();
    return () => { generation++; off(); };
  }, [attemptId, runId, live]);
  useEffect(() => { if (stick.current) bottom.current?.scrollIntoView({ block: "end" }); }, [events]);
  if (!events) return <div className="skeleton" />;
  if (!events.length) return <p className="muted">{live ? "Waiting for output…" : "No output was recorded."}</p>;
  const icon: Record<string, string> = { tool: "terminal", status: "dot", stderr: "alert", message: "sparkle" };
  return (
    <div className="transcript" onScroll={(e) => { const el = e.currentTarget.parentElement!; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
      {events.map((e, i) => <div key={e.position ?? i} className={`ev ${e.kind}`}><span className="ico"><Icon name={icon[e.kind] ?? "dot"} size={13} /></span><span className="txt">{e.text}</span></div>)}
      {live && <div className="ev status"><span className="ico"><span className="pill blue" style={{ padding: 0, background: "none" }}><span className="d" /></span></span><span className="txt">{waiting ? "Waiting for you — see the banner above" : "Working…"}</span></div>}
      <div ref={bottom} />
    </div>
  );
}

function TaskTab({ runId }: { runId: string }) {
  const { data, reload } = useResource<{ content: string; version: number }>(`/v1/runs/${runId}/task`, (e) => e.type === "task.updated" && e.runId === runId);
  const { data: versions } = useResource<{ seq: number; author: string; note: string; createdAt: number }[]>(`/v1/runs/${runId}/task/versions`, (e) => e.type === "task.updated" && e.runId === runId);
  const [draft, setDraft] = useState<{ content: string; baseVersion: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState<{ seq: number; content: string } | null>(null);
  if (!data) return <div className="skeleton" />;
  const conflict = draft && draft.baseVersion !== data.version;
  const save = async () => {
    if (!draft || saving || conflict) return;
    setSaving(true);
    try {
      await put(`/v1/runs/${runId}/task`, { content: draft.content, version: draft.baseVersion });
      setDraft(null);
      toast("Saved");
      void reload();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        toast("TASK.md changed. Your draft is kept. Review the latest version before saving.", true);
        void reload();
      } else toastError(error);
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <div className="h-stack" style={{ marginBottom: 12 }}>
        <span className="tag mono">TASK.md</span>
        <span className="muted" style={{ fontSize: 12 }}>v{viewing?.seq ?? data.version}</span>
        <div className="spacer" />
        {!draft && !viewing && <button className="btn sm ghost" onClick={() => setDraft({ content: data.content, baseVersion: data.version })}><Icon name="edit" size={14} /> Edit</button>}
        {versions && versions.length > 1 && !draft && (
          <select className="select" style={{ width: "auto", maxWidth: 170, height: 26, fontSize: 12 }} value={viewing?.seq ?? ""} onChange={async (e) => {
            const seq = Number(e.target.value);
            if (!seq) return setViewing(null);
            const v = await get<{ content: string }>(`/v1/runs/${runId}/task/versions/${seq}`);
            setViewing({ seq, content: v.content });
          }}>
            <option value="">Latest</option>
            {[...versions].reverse().map((v) => <option key={v.seq} value={v.seq}>v{v.seq} · {v.author} · {v.note}</option>)}
          </select>
        )}
      </div>
      {draft ? (
        <>
          {conflict && (
            <div className="card" data-testid="task-conflict">
              <strong>TASK.md changed since you started editing v{draft.baseVersion}.</strong>
              <p>Review v{data.version} below and copy any changes you want to keep into your draft. Saving will replace the latest text.</p>
              <pre className="detail-pre">{data.content}</pre>
              <button className="btn sm" onClick={() => setDraft({ ...draft, baseVersion: data.version })}>I reviewed the latest version</button>
            </div>
          )}
          <textarea aria-label="Task draft" disabled={saving} className="input mono" style={{ minHeight: 360, fontSize: 12 }} value={draft.content}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })} />
          <div className="h-stack" style={{ marginTop: 10, justifyContent: "flex-end" }}>
            <button className="btn" disabled={saving} onClick={() => setDraft(null)}>Cancel</button>
            <button className="btn primary" disabled={saving || !!conflict} onClick={save}>Save</button>
          </div>
          <p className="muted" style={{ fontSize: 12 }}>Steps that start after you save will read your edits.</p>
        </>
      ) : <Markdown text={viewing?.content ?? data.content} />}
    </>
  );
}

function ArtifactsTab({ runId }: { runId: string }) {
  const { data } = useResource<{ path: string; size: number; modifiedAt: number }[]>(`/v1/runs/${runId}/artifacts`, (e) => e.type === "task.updated" && e.runId === runId);
  const [open, setOpen] = useState<{ path: string; text: string } | null>(null);
  if (!data) return <div className="skeleton" />;
  if (!data.length) return <Empty icon="file" title="No artifacts yet">Files steps write to <code>artifacts/</code> appear here.</Empty>;
  if (open) return (
    <>
      <button className="btn sm ghost" onClick={() => setOpen(null)} style={{ marginBottom: 10 }}><Icon name="back" size={14} /> {open.path}</button>
      {open.path.endsWith(".md") ? <Markdown text={open.text} /> : <pre className="detail-pre" style={{ maxHeight: "none" }}>{open.text}</pre>}
    </>
  );
  return (
    <div className="list">{data.map((a) => (
      <div key={a.path} className="row clickable" style={{ gridTemplateColumns: "18px 1fr auto" }} onClick={async () => {
        const res = await fetch(`/v1/runs/${runId}/artifacts/${a.path.split("/").map(encodeURIComponent).join("/")}`);
        const text = a.size > 2_000_000 ? "(file too large to preview)" : await res.text();
        setOpen({ path: a.path, text });
      }}>
        <Icon name="file" size={14} /><span className="title mono">{a.path}</span><span className="meta">{a.size < 1024 ? `${a.size} B` : `${(a.size / 1024).toFixed(1)} KB`}</span>
      </div>
    ))}</div>
  );
}
