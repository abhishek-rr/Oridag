import { useState } from "react";
import { ApiError, get, post, type HealthView, type WorkflowView } from "../api";
import { navigate } from "../router";
import { Modal, toast } from "./ui";
import { Icon } from "../icons";

interface Submission {
  requestId: string;
  expectedRevisionId: string;
}

export function RunButton({ workflow, disabled, small }: { workflow: WorkflowView; disabled?: boolean; small?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; retry?: Submission }>();

  const revision = workflow.revision;
  const retry = problem?.retry;

  const submit = async (request: Submission) => {
    if (busy) return;
    setBusy(true);
    let submitted = false;
    try {
      const health = await get<HealthView>("/v1/health");
      if (health.restartRequired) {
        setProblem({ message: "Restart the daemon to recover from a storage failure before starting a run." });
        return;
      }
      if (!health.capabilities?.includes("runRevision")) {
        setProblem({ message: "Update and restart Oridag to check the workflow revision before starting a run." });
        return;
      }
      submitted = true;
      const { run } = await post<{ run: { id: string } }>(`/v1/workflows/${workflow.id}/runs`, request);
      toast("Run started");
      setProblem(undefined);
      navigate(`runs/${run.id}`);
    } catch (error) {
      if ((submitted || retry) && (!(error instanceof ApiError) || !error.status || error.status >= 500)) {
        // A lost response must retry the same request, even after a workflow edit.
        setProblem({ message: "The run may have started. Retry to open it or start it once.", retry: request });
      } else {
        setProblem({ message: (error as Error).message });
      }
    } finally {
      setBusy(false);
    }
  };
  const close = () => { if (!busy) setProblem(undefined); };
  return (
    <>
      <button className={small ? "btn sm" : "btn"} disabled={disabled || busy || !revision}
        title={disabled ? "Save first" : ""} data-testid={`run-${workflow.id}`}
        onClick={() => revision && submit({ requestId: crypto.randomUUID(), expectedRevisionId: revision.id })}>
        <Icon name="play" size={13} /> {busy ? "Starting…" : "Run"}
      </button>
      {problem && (
        <Modal title={`Run ${workflow.name}`} onClose={close} footer={<>
          <button className="btn" disabled={busy} onClick={close}>Close</button>
          {retry && <button className="btn primary" disabled={busy} onClick={() => submit(retry)}>Retry</button>}
        </>}>
          <div role="alert">{problem.message}</div>
        </Modal>
      )}
    </>
  );
}
