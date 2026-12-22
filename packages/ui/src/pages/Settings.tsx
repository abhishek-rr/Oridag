import { useState } from "react";
import { APPEARANCES, getAppearance, setAppearance } from "../appearance";
import { BUILTIN_DEFAULTS, HARNESS_IDS } from "@oridag/schema/browser";
import { post, put, useResource, type SettingsView, type HealthView, type ScheduleView } from "../api";
import { Icon } from "../icons";
import { HARNESS_LABEL, Skeleton, toast, toastError } from "../components/ui";
import { SignInNotice, signedOut, useHarnesses, type Detection } from "../components/SignIn";

function SignInStatus({ h }: { h: Detection }) {
  if (!h.auth) return null;
  if (h.auth.state === "signed_in") return <> · <span style={{ color: "var(--green)" }}>Signed in</span>{h.auth.method ? ` (${h.auth.method})` : ""}</>;
  if (h.auth.state === "signed_out") return <> · <strong style={{ color: "var(--amber)" }}>Not signed in</strong></>;
  return <> · <span title={h.auth.detail}>Sign-in not checked</span></>;
}

function AppearanceSetting() {
  const [selected, setSelected] = useState(getAppearance);
  return <>
    <div className="section-title">Appearance</div>
    <div className="card appearance-card">
      <div><strong>Color theme</strong><p className="muted">Use your system appearance or choose a theme. Applies immediately.</p></div>
      <div className="seg appearance-control" role="group" aria-label="Color theme">
        {APPEARANCES.map(value => <button key={value} type="button" className={value === selected ? "on" : ""} aria-pressed={value === selected} onClick={() => { setAppearance(value); setSelected(value); }}>
          <Icon name={value === "system" ? "monitor" : value === "light" ? "sun" : "moon"} size={16} />{value[0].toUpperCase() + value.slice(1)}
        </button>)}
      </div>
    </div>
  </>;
}
export function SettingsPage() {
  const { data: s, setData } = useResource<SettingsView>("/v1/settings", (e) => e.type === "settings.updated");
  const { data: harnesses, reload: redetect, loading: detecting } = useHarnesses();
  const { data: health, reload: reHealth } = useResource<HealthView>("/v1/health", (e) => e.type === "daemon.updated");
  const { data: schedules } = useResource<ScheduleView[]>("/v1/schedules", (e) => e.type.startsWith("workflow."));
  const [draft, setDraft] = useState<SettingsView | null>(null);
  const form = draft ?? s;
  if (!form) return <div className="page narrow"><div className="page-head"><h1>Settings</h1></div><AppearanceSetting /><Skeleton /></div>;
  const setDefaults = (patch: SettingsView["defaults"]) =>
    setDraft({ ...form, defaults: { ...form.defaults, ...patch } });
  const save = async () => {
    try {
      const saved = await put<SettingsView>("/v1/settings", form);
      setData(saved);
      setDraft(null);
      toast("Settings saved");
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <div className="page narrow">
      <div className="page-head"><h1>Settings</h1><div className="spacer" /><button className="btn primary" onClick={save} data-testid="save-settings">Save</button></div>
      {health?.safeMode && (
        <div className="banner amber"><Icon name="alert" />
          <div className="grow"><strong>Safe mode.</strong> {health.restartRequired
            ? "Oridag could not save run state. Check the daemon log and available disk space, then restart the daemon."
            : "New steps and schedules are paused. Check the daemon log before resuming."}</div>
          {!health.restartRequired && <button className="btn sm" onClick={async () => {
            try { await post("/v1/safe-mode/exit"); void reHealth(); toast("Resumed normal operation"); }
            catch (error) { toastError(error); }
          }}>Resume</button>}
        </div>
      )}

      <AppearanceSetting />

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
          <input className="input mono" placeholder="None: each run gets a fresh folder" value={form.defaults?.workingDirectory ?? ""} onChange={(e) => setDefaults({ workingDirectory: e.target.value || undefined })} />
          <span className="hint">Optional. Used by workflows and steps that don't set their own folder; without one, each run gets a fresh folder of its own. Must be a project folder, not your home folder.</span>
        </div>
        <div className="grid-2">
          <div className="field"><label>Default harness</label>
            <select className="select" value={form.defaults.harness ?? BUILTIN_DEFAULTS.harness} onChange={(e) => setDefaults({ harness: HARNESS_IDS.find(id => id === e.target.value) })}>
              {HARNESS_IDS.filter(id => id !== "fake" || form.defaults.harness === id).map((h) => <option key={h} value={h}>{HARNESS_LABEL[h]}</option>)}
            </select></div>
          <div className="field"><label>Step timeout</label><input className="input" placeholder={BUILTIN_DEFAULTS.timeout} value={form.defaults?.timeout ?? ""} onChange={(e) => setDefaults({ timeout: e.target.value || undefined })} /></div>
          <div className="field"><label>Steps running at once</label><input className="input" type="number" min={1} max={64} value={form.maxConcurrent} onChange={(e) => setDraft({ ...form, maxConcurrent: Number(e.target.value) })} /></div>
          <div className="field"><label>Per harness</label><input className="input" type="number" min={1} max={64} value={form.perHarness} onChange={(e) => setDraft({ ...form, perHarness: Number(e.target.value) })} /></div>
          <div className="field"><label>Idle timeout</label><input className="input" placeholder={BUILTIN_DEFAULTS.idleTimeout} value={form.defaults?.idleTimeout ?? ""} onChange={(e) => setDefaults({ idleTimeout: e.target.value || undefined })} /></div>
          <div className="field"><label>Inbox response time limit</label><input className="input" placeholder={`No limit (live tools: ${BUILTIN_DEFAULTS.interventionTimeout})`} value={form.defaults?.interventionTimeout ?? ""} onChange={(e) => setDefaults({ interventionTimeout: e.target.value || undefined })} /></div>
        </div>
      </div>

      <div className="section-title">CLI locations <span style={{ textTransform: "none", fontWeight: 400 }}>— only if they're not on PATH</span></div>
      <div className="card" style={{ padding: "18px 18px 4px" }}>
        <div className="grid-2">
          {(["claude-code", "codex", "kiro", "codex-acp"] as const).map((h) => (
            <div className="field" key={h}><label>{h === "codex-acp" ? "codex-acp" : HARNESS_LABEL[h]}</label>
              <input className="input mono" placeholder={h === "claude-code" ? "claude" : h === "kiro" ? "kiro-cli" : h} value={form.harnessPaths?.[h] ?? ""} onChange={(e) => setDraft({ ...form, harnessPaths: { ...form.harnessPaths, [h]: e.target.value || undefined } })} /></div>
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
