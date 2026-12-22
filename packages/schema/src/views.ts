import type { WorkflowDef, GlobalDefaults, HarnessId } from "./types.js";

export type RunStatus = "running" | "paused" | "canceling" | "succeeded" | "failed" | "canceled" | "interrupted";
export type StepStatus =
  | "waiting_deps" | "ready" | "running" | "awaiting_intervention" | "suspended" | "retry_wait"
  | "succeeded" | "failed" | "blocked" | "failed_inputs" | "interrupted" | "canceled";

/** Public labels group execution details while the API preserves diagnostic state. */
export function stepDisplayStatus(status: StepStatus) {
  switch (status) {
    case "waiting_deps": case "ready": case "retry_wait": return "pending";
    case "awaiting_intervention": case "suspended": case "interrupted": return "blocked";
    case "blocked": return "skipped"; // An upstream step failed.
    case "failed_inputs": return "failed";
    case "running": case "failed": case "succeeded": case "canceled": return status;
  }
}

export interface SettingsView {
  defaults: Partial<GlobalDefaults>;
  maxConcurrent: number;
  perHarness: number;
  harnessPaths: Partial<Record<HarnessId | "codex-acp", string>>;
}

export interface HealthView {
  version: string;
  pid: number;
  platform: string;
  safeMode: boolean;
  restartRequired?: boolean;
  capabilities?: string[];
}

export interface ScheduleView {
  workflowId: string;
  triggerId: string;
  workflowName: string;
  cron: string;
  timezone: string;
  nextRunAt: number | null;
}

export interface AttemptView {
  id: string; n: number; status: string; exitCode: number | null; error: string | null; errorCode: string | null;
  sessionRef: string | null; startedAt: number; endedAt: number | null;
}
export interface StepView {
  id: string; stepId: string; name: string; status: StepStatus; held: boolean; harness: HarnessId; attemptCount: number;
  nextRetryAt: number | null; error: string | null; errorCode: string | null; sessionRef: string | null; nativeCommand: string | null;
  workingDirectory: string | null; inWorkspace: boolean;
  outputs: Record<string, { file: string; digest: string | null }> | null; startedAt: number | null; endedAt: number | null;
  dependsOn: string[]; attempts: AttemptView[];
}
export interface Intervention {
  id: string; runId: string; stepId: string; kind: "approval" | "question" | "waiting"; status: string; title: string; workflowName: string;
  nextCheckAt?: number | null;
  resolvedAt?: number | null;
  response?: { decision: string; text?: string } | null;
  payload: { durable?: boolean; url?: string; artifact?: string; detail?: Record<string, unknown>; options?: { id: string; label: string; kind?: string }[] }; createdAt: number; expiresAt: number | null;
}
export interface RunSummary {
  id: string; workflowId: string; workflowName: string; revisionId: string; requestId: string | null; status: RunStatus; triggerType: string; triggerId: string;
  error: string | null; createdAt: number; startedAt: number | null; endedAt: number | null; stepCounts: Record<string, number>; openInterventions: number; paused: boolean;
}
export interface RunView extends RunSummary { definition: WorkflowDef; steps: StepView[]; interventions: Intervention[] }
export interface WorkflowView {
  id: string; name: string; enabled: boolean; createdAt: number; updatedAt: number; revision: { id: string; seq: number; hash: string; createdAt: number } | null;
  yaml?: string; definition: WorkflowDef; lastRun: Omit<RunSummary, "workflowName"> | null; activeRuns: number;
}
