import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderTemplate, type WorkflowDef, type ResolvedStep } from "@oridag/schema";
import type { AttemptResult } from "./adapters/types.js";
import { PREAMBLE_INLINE_LIMIT } from "./task.js";

export function buildPrompt(
  workspace: string, runId: string, def: WorkflowDef, step: ResolvedStep,
  taskDir: string, continuation?: string,
): string {
  const body = renderTemplate(step.prompt, { variables: def.variables, run: { id: runId } });
  const taskFile = join(taskDir, "TASK.md");
  const content = existsSync(taskFile) ? readFileSync(taskFile, "utf8") : "";
  const lines = [
    `You are running step "${step.name}" of the Oridag workflow "${def.metadata.name}" (run ${runId}).`,
    ...(step.workingDirectory === workspace
      ? [`No project folder is set for this step, so you are working in a folder created for this run (${step.workingDirectory}). Other steps of this run share it.`] : []),
    `The shared task folder for this run is: ${taskDir}`,
    `- TASK.md holds the run's shared context: what earlier steps did and decided. Read it first.`,
    `- When you finish, append a section to TASK.md titled "### ${step.name}" with what you did, key decisions, and any files you produced. Do not rewrite other sections.`,
    `- Put files meant for later steps in ${join(taskDir, "artifacts")}/.`,
    "",
    "Work autonomously. Make safe assumptions. Skip completed work and answered questions. Never sleep or poll.",
    "Save progress in TASK.md. Write oridag-result.json beside it, then exit successfully (missing file implies success).",
    '{"status":"succeeded"}',
    '{"status":"failed","error":"Build failed"}',
    '{"status":"blocked","kind":"approval","title":"Approve plan?"}',
    "Block for requested sign-off (approval), essential clarification (question) or pending external conditions (waiting). Optional fields are url (HTTP/S) and artifact (artifacts/plan.md).",
  ];
  const outs = Object.entries(step.outputs);
  if (outs.length) {
    lines.push("Required outputs (write these files, relative to the task folder):");
    for (const [k, o] of outs) lines.push(`- ${k}: ${o.file}${o.required === false ? " (optional)" : ""}`);
  }
  const ins = Object.entries(step.inputs);
  if (ins.length) {
    lines.push("Inputs from earlier steps:");
    for (const [k, b] of ins) {
      const [from, out] = b.from.split(".");
      const file = def.steps[from]?.outputs?.[out]?.file;
      lines.push(`- ${k}: ${file ? join(taskDir, file) : b.from}`);
    }
  }
  if (content && Buffer.byteLength(content) <= PREAMBLE_INLINE_LIMIT) {
    lines.push("", "Current TASK.md:", "<task-md>", content.trimEnd(), "</task-md>");
  }
  if (continuation) {
    lines.push("", "Resume from saved progress. Recheck pending conditions. If changes were requested, revise and seek approval again.", continuation);
  }
  lines.push("", "Your instructions for this step:", "", body);
  return lines.join("\n");
}

function fmtMs(ms: number) {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

export type StopReason = "canceled" | "intervention_canceled" | "intervention_timeout" | "daemon_stopped" | "timeout" | "idle_timeout";

/** A provider can return success after cancellation or denial. The daemon's decision wins. */
export function applyStopReason(result: AttemptResult, reason: StopReason | undefined, step: ResolvedStep): AttemptResult {
  if (!reason) return result;
  const messages: Record<StopReason, string> = {
    canceled: "canceled",
    intervention_canceled: "canceled from an intervention",
    intervention_timeout: "intervention expired without a response",
    daemon_stopped: "Oridag stopped while the step was running",
    timeout: `step exceeded its ${fmtMs(step.timeoutMs)} timeout`,
    idle_timeout: `no output for ${fmtMs(step.idleTimeoutMs)}`,
  };
  const errorCode = reason === "intervention_canceled" ? "canceled" : reason === "daemon_stopped" ? "interrupted" : reason;
  return { ...result, ok: false, errorCode, error: messages[reason] };
}

const NO_RETRY = new Set([
  "permission_denied", "harness_missing", "auth_required", "out_of_credit",
  "publication_failed", "output_conflict", "intervention_timeout", "invalid_outcome", "checks_exhausted",
]);

/** The first attempt after a manual retry starts a fresh budget. */
export function retryDelay(policy: ResolvedStep["retry"], attemptNumber: number, errorCode?: string) {
  if (attemptNumber > policy.max || NO_RETRY.has(errorCode ?? "")) return null;
  return Math.min(policy.maxMs, policy.initialMs * policy.factor ** (attemptNumber - 1));
}
