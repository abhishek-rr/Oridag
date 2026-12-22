import { useState } from "react";
import { ApiError, get, post, type HealthView, type WorkflowView } from "../api";
import { navigate } from "../router";
import { Modal, toast } from "./ui";

/** Start a run, collecting manual-trigger inputs when the workflow declares any. */
export function RunDialog({ workflow, onClose }: { workflow: WorkflowView; onClose: () => void }) {
  const trigger = workflow.definition.triggers?.find(t => t.type === "manual");
  const specs = Object.entries(trigger?.inputs ?? {});
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() =>
    Object.fromEntries(specs.map(([key, spec]) => [key, spec.default ?? (spec.type === "boolean" ? false : "")])));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // One ID per dialog. An uncertain submission must retry with exactly the same inputs.
  const [requestId] = useState(() => crypto.randomUUID());
  const [uncertain, setUncertain] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setErrors({});
    setProblem("");
    let submitted = false;
    try {
      const health = await get<HealthView>("/v1/health");
      if (health.restartRequired) {
        setProblem("Restart the daemon to recover from a storage failure before starting a run.");
        return;
      }
      if (!health.capabilities?.includes("runRevision") || !workflow.revision) {
        setProblem("This daemon cannot check the workflow revision. Update and restart Oridag before starting a run.");
        return;
      }
      submitted = true;
      const { run } = await post<{ run: { id: string } }>(`/v1/workflows/${workflow.id}/runs`, {
        inputs: values, expectedRevisionId: workflow.revision.id, requestId,
      });
      toast("Run started");
      onClose();
      navigate(`runs/${run.id}`);
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_inputs" && Array.isArray(error.details)) {
        setErrors(Object.fromEntries(error.details.map(({ name, message }) => [name, message])));
      } else if (error instanceof ApiError && error.status === 409 && error.details?.currentRevision) {
        setProblem("The workflow changed. Close this dialog and review the latest revision before starting a run.");
      } else if (submitted && (!(error instanceof ApiError) || !error.status || error.status >= 500)) {
        setUncertain(true);
        setProblem("The run may have started. Retry this request to open the run or start it once.");
      } else {
        setProblem((error as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };
  const close = () => { if (!busy) onClose(); };
  return (
    <Modal title={`Run ${workflow.name}`} onClose={close} footer={<>
      <button className="btn" disabled={busy} onClick={close}>Cancel</button>
      <button className="btn primary" onClick={submit} disabled={busy} data-testid="start-run">{busy ? "Starting…" : uncertain ? "Retry" : "Start run"}</button>
    </>}>
      {problem && <div className="banner amber" role="alert">{problem}</div>}
      {!specs.length && <p className="muted" style={{ margin: 0 }}>This workflow takes no inputs. Check the workflow’s permissions before starting it.</p>}
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {specs.map(([k, s]) => (
          <div className="field" key={k}>
            <label htmlFor={`in-${k}`}>{k}{s.required ? " *" : ""}</label>
            {s.type === "boolean" ? (
              <label className="h-stack"><input disabled={busy || uncertain} id={`in-${k}`} type="checkbox" checked={!!values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.checked })} /> <span className="muted">Enabled</span></label>
            ) : (s.maxLength ?? 1000) > 200 && s.type !== "number" ? (
              <textarea disabled={busy || uncertain} id={`in-${k}`} className="input" rows={3} value={String(values[k])} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
            ) : (
              <input disabled={busy || uncertain} id={`in-${k}`} className="input" type={s.type === "number" ? "number" : "text"} value={String(values[k])} onChange={(e) => setValues({ ...values, [k]: e.target.value })} autoFocus={k === specs[0][0]} />
            )}
            {errors[k] ? <span className="hint" style={{ color: "var(--red)" }}>{errors[k]}</span> : s.description && <span className="hint">{s.description}</span>}
          </div>
        ))}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
