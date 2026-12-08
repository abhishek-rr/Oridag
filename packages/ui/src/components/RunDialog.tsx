import { useState } from "react";
import { post } from "../api";
import { navigate } from "../router";
import { Modal, toast, toastError } from "./ui";

/** Start a run, collecting manual-trigger inputs when the workflow declares any. */
export function RunDialog({ workflow, onClose }: { workflow: { id: string; name: string; definition: any }; onClose: () => void }) {
  const trigger = (workflow.definition?.triggers ?? []).find((t: any) => t.type === "manual");
  const specs: [string, any][] = Object.entries(trigger?.inputs ?? {});
  const [values, setValues] = useState<Record<string, any>>(() => Object.fromEntries(specs.map(([k, s]) => [k, s.default ?? (s.type === "boolean" ? false : "")])));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await post(`/v1/workflows/${workflow.id}/runs`, { inputs: values, requestId: crypto.randomUUID?.() });
      toast("Run started");
      onClose();
      navigate(`runs/${r.run.id}`);
    } catch (e: any) {
      if (e.code === "invalid_inputs" && Array.isArray(e.details)) setErrors(Object.fromEntries(e.details.map((d: any) => [d.name, d.message])));
      else toastError(e);
    } finally { setBusy(false); }
  };
  return (
    <Modal title={`Run ${workflow.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={submit} disabled={busy} data-testid="start-run">{busy ? "Starting…" : "Start run"}</button>
    </>}>
      {!specs.length && <p className="muted" style={{ margin: 0 }}>This workflow takes no inputs. Each step runs in its harness with approvals skipped; you'll be asked only if a harness still needs permission.</p>}
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {specs.map(([k, s]) => (
          <div className="field" key={k}>
            <label htmlFor={`in-${k}`}>{s.label ?? k}{s.required ? " *" : ""}</label>
            {s.type === "boolean" ? (
              <label className="h-stack"><input id={`in-${k}`} type="checkbox" checked={!!values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.checked })} /> <span className="muted">Enabled</span></label>
            ) : (s.maxLength ?? 1000) > 200 && s.type !== "number" ? (
              <textarea id={`in-${k}`} className="input" rows={3} value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })} />
            ) : (
              <input id={`in-${k}`} className="input" type={s.type === "number" ? "number" : "text"} value={values[k]} onChange={(e) => setValues({ ...values, [k]: e.target.value })} autoFocus={k === specs[0][0]} />
            )}
            {errors[k] ? <span className="hint" style={{ color: "var(--red)" }}>{errors[k]}</span> : s.description && <span className="hint">{s.description}</span>}
          </div>
        ))}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
