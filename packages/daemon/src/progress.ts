import type { RunStatus, StepStatus } from "@oridag/schema";
import type { RunRow, StepRow } from "./run-queries.js";

export type RunChange = Partial<Pick<RunRow, "status" | "paused" | "ended_at" | "error">>;
export type StepChange = Partial<Omit<StepRow, "id" | "run_id" | "step_id" | "harness">>;

export const ACTIVE_STEP: StepStatus[] = ["running", "awaiting_intervention"];
export const TERMINAL_STEP: StepStatus[] = ["succeeded", "failed", "blocked", "failed_inputs", "canceled"];
const BAD_STEP: StepStatus[] = ["failed", "blocked", "failed_inputs", "canceled"];
export const TERMINAL_RUN: RunStatus[] = ["succeeded", "failed", "canceled"];

export function dependencyChange(step: StepRow, parents: StepRow[], now: number): StepChange | undefined {
  if (step.status === "retry_wait" && (step.next_retry_at ?? 0) <= now) {
    return { status: "ready", ready_at: now, next_retry_at: null };
  }
  if (step.status !== "waiting_deps") return;
  const failed = parents.find(parent => BAD_STEP.includes(parent.status));
  if (failed) {
    const reason = failed.status === "blocked" ? "was blocked" : failed.status.replace("_", " ");
    return { status: "blocked", error: `upstream step '${failed.step_id}' ${reason}`, ended_at: now };
  }
  if (parents.every(parent => parent.status === "succeeded")) return { status: "ready", ready_at: now };
}

/** Called after the live attempts have drained. A held step still needs a decision. */
export function runOutcome(run: RunRow, steps: StepRow[], now: number): RunChange | undefined {
  if (steps.some(step => ACTIVE_STEP.includes(step.status))) return;
  if (run.status === "canceling") return { status: "canceled", ended_at: now };
  if (!run.paused && steps.some(step => !step.held && (step.status === "ready" || step.status === "retry_wait"))) return;
  // Waiting descendants cannot advance until their interrupted parent is retried.
  if (steps.some(step => step.status === "interrupted")) return { status: "interrupted" };
  if (steps.some(step => !TERMINAL_STEP.includes(step.status))) return;
  const failed = steps.filter(step => step.status !== "succeeded");
  if (!failed.length) return { status: "succeeded", ended_at: now, paused: 0 };
  const first = failed.find(step => step.status !== "blocked") ?? failed[0];
  const error = `step '${first.step_id}' ${first.status.replace("_", " ")}${first.error ? `: ${first.error}` : ""}`;
  return { status: "failed", ended_at: now, paused: 0, error };
}
