import { useEffect, useState } from "react";
import { post, put, useResource } from "../api";
import { Icon } from "../icons";
import { HARNESS_LABEL, Skeleton, toast, toastError } from "../components/ui";
import { SignInNotice, signedOut, useHarnesses, type Detection } from "../components/SignIn";

function SignInStatus({ h }: { h: Detection }) {
  if (!h.auth) return null;
  if (h.auth.state === "signed_in") return <> · <span style={{ color: "var(--green)" }}>Signed in</span>{h.auth.method ? ` (${h.auth.method})` : ""}</>;
  if (h.auth.state === "signed_out") return <> · <strong style={{ color: "var(--amber)" }}>Not signed in</strong></>;
  return <> · <span title={h.auth.detail}>Sign-in not checked</span></>;
}

export function SettingsPage() {
  const { data: s, reload } = useResource<any>("/v1/settings", (e) => e.type === "settings.updated");
  const { data: harnesses, reload: redetect, loading: detecting } = useHarnesses();
  const { data: health, reload: reHealth } = useResource<any>("/v1/health", (e) => e.type === "daemon.updated");
  const { data: schedules } = useResource<any[]>("/v1/schedules", (e) => e.type.startsWith("workflow."));
  const [form, setForm] = useState<any>(null);
  useEffect(() => { if (s && !form) setForm(structuredClone(s)); }, [s, form]);
  if (!form) return <div className="page"><Skeleton /></div>;
  const set = (path: string[], v: unknown) => setForm((f: any) => { const n = structuredClone(f); let o = n; for (const k of path.slice(0, -1)) o = o[k] ??= {}; if (v === "" || v === undefined) delete o[path[path.length - 1]]; else o[path[path.length - 1]] = v; return n; });
  const save = async () => { try { const r = await put("/v1/settings", form); setForm(r); toast("Settings saved"); void reload(); void redetect(); } catch (e) { toastError(e); } };
  return (
    <div className="page" style={{ maxWidth: 760 }}>
      <div className="page-head"><h1>Settings</h1><div className="spacer" /><button className="btn primary" onClick={save} data-testid="save-settings">Save</button></div>
      {health?.safeMode && (
        <div className="banner amber"><Icon name="alert" /><div className="grow"><strong>Safe mode.</strong> Oridag restarted several times in a row, so it is not starting steps or schedules. Check the daemon log, then resume.</div>
          <button className="btn sm" onClick={async () => { await post("/v1/safe-mode/exit"); void reHealth(); toast("Resumed normal operation"); }}>Resume</button></div>
      )}

      <div className="section-title">Harnesses</div>
      {signedOut(harnesses).map((h) => (
        <SignInNotice key={h.harness} harness={h.harness} onDone={() => void redetect()} testId={`signin-notice-${h.harness}`}>
          <strong>{HARNESS_LABEL[h.harness] ?? h.harness} isn't signed in.</strong> Steps that use it will fail until you sign in.
          {h.login && !h.login.inApp && <> Run <span className="mono">{h.login.command}</span> in a terminal.</>}
        </SignInNotice>
      ))}
      <div className="list" style={{ marginBottom: 6 }}>
        {!harnesses ? <div className="row"><div className="skeleton" /></div> : harnesses.map((h) => {
          const warn = h.available && h.auth?.state === "signed_out";
          return (
            <div key={h.harness} className="row" style={{ gridTemplateColumns: "20px 140px 1fr" }} data-testid={`harness-${h.harness}`}>
              <span style={{ color: !h.available ? "var(--red)" : warn ? "var(--amber)" : "var(--green)" }}><Icon name={!h.available ? "x" : warn ? "alert" : "check"} /></span>
              <span className="title">{HARNESS_LABEL[h.harness] ?? h.harness}</span>
              <span className="meta" style={{ whiteSpace: "normal" }}>{h.available ? <>{h.version}<SignInStatus h={h} /> <span className="mono">{h.path}</span></> : <>{h.problem}{h.hint && <><br />{h.hint}</>}</>}</span>
            </div>
          );
        })}
      </div>
      <div className="h-stack" style={{ justifyContent: "flex-end", marginBottom: 8 }}><button className="btn sm ghost" disabled={detecting} onClick={() => redetect()}><Icon name="retry" size={13} /> Check again</button></div>

      <div className="card" style={{ padding: "18px 18px 4px" }}>
        <div className="field">
          <label>Default project folder</label>
          <input className="input mono" placeholder="None: each run gets a fresh folder" value={form.defaults?.workingDirectory ?? ""} onChange={(e) => set(["defaults", "workingDirectory"], e.target.value)} />
          <span className="hint">Optional. Used by workflows and steps that don't set their own folder; without one, each run gets a fresh folder of its own. Must be a project folder, not your home folder.</span>
        </div>
        <div className="grid-2">
          <div className="field"><label>Default harness</label>
            <select className="select" value={form.defaults?.harness ?? "claude-code"} onChange={(e) => set(["defaults", "harness"], e.target.value)}>
              {["claude-code", "codex", "kiro"].map((h) => <option key={h} value={h}>{HARNESS_LABEL[h]}</option>)}
            </select></div>
          <div className="field"><label>Step timeout</label><input className="input" placeholder="60m" value={form.defaults?.timeout ?? ""} onChange={(e) => set(["defaults", "timeout"], e.target.value)} /></div>
          <div className="field"><label>Steps running at once</label><input className="input" type="number" min={1} max={64} value={form.maxConcurrent} onChange={(e) => set(["maxConcurrent"], Number(e.target.value))} /></div>
          <div className="field"><label>Per harness</label><input className="input" type="number" min={1} max={64} value={form.perHarness} onChange={(e) => set(["perHarness"], Number(e.target.value))} /></div>
          <div className="field"><label>Idle timeout</label><input className="input" placeholder="30m" value={form.defaults?.idleTimeout ?? ""} onChange={(e) => set(["defaults", "idleTimeout"], e.target.value)} /></div>
          <div className="field"><label>Approval wait limit</label><input className="input" placeholder="24h" value={form.defaults?.interventionTimeout ?? ""} onChange={(e) => set(["defaults", "interventionTimeout"], e.target.value)} /></div>
        </div>
      </div>

      <div className="section-title">CLI locations <span style={{ textTransform: "none", fontWeight: 400 }}>— only if they're not on PATH</span></div>
      <div className="card" style={{ padding: "18px 18px 4px" }}>
        <div className="grid-2">
          {(["claude-code", "codex", "kiro", "codex-acp"] as const).map((h) => (
            <div className="field" key={h}><label>{h === "codex-acp" ? "codex-acp" : HARNESS_LABEL[h]}</label>
              <input className="input mono" placeholder={h === "claude-code" ? "claude" : h === "kiro" ? "kiro-cli" : h} value={form.harnessPaths?.[h] ?? ""} onChange={(e) => set(["harnessPaths", h], e.target.value)} /></div>
          ))}
        </div>
      </div>

      {schedules && schedules.length > 0 && <>
        <div className="section-title">Schedules</div>
        <div className="list">{schedules.map((x) => (
          <div key={x.workflowId + x.triggerId} className="row" style={{ gridTemplateColumns: "1fr 140px 180px" }}>
            <span className="title">{x.workflowName} <span className="muted">· {x.triggerId}</span></span>
            <span className="mono meta">{x.cron}</span>
            <span className="meta">{x.nextRunAt ? `Next ${new Date(x.nextRunAt).toLocaleString()}` : "Off"}</span>
          </div>
        ))}</div>
      </>}

      {health && <p className="muted" style={{ fontSize: 12, marginTop: 24 }}>Oridag {health.version} · daemon pid {health.pid} · {health.platform}</p>}
    </div>
  );
}
