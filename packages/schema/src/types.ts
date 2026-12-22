export const API_VERSION = "oridag.dev/v1alpha1" as const;

export const STEP_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const MAX_RETRIES = 20;
export const MAX_VARIABLE_LENGTH = 10_000;

export type HarnessId = "claude-code" | "codex" | "kiro" | "fake";
export const HARNESS_IDS: readonly HarnessId[] = ["claude-code", "codex", "kiro", "fake"];

export type TrustMode = "trusted" | "ask";

export interface RetryPolicy {
  max: number;
  backoff?: { initial?: string; factor?: number; max?: string };
}

/** A new external wait can be checked without opting old workflows into failure retries. */
export const DEFAULT_RECHECK = { max: 10, backoff: { initial: "5m", factor: 2, max: "6h" } } as const;

export interface StepSettings {
  harness?: HarnessId;
  workingDirectory?: string;
  timeout?: string;
  idleTimeout?: string;
  retry?: RetryPolicy;
  concurrency?: number;
  trust?: TrustMode;
  interventionTimeout?: string;
  onInterventionTimeout?: "fail" | "cancel";
  model?: string;
}

export interface OutputDef {
  file: string;
  required?: boolean;
}

export interface InputBinding {
  from: string; // "<stepId>.<outputName>"
  required?: boolean;
}

export interface StepDef extends StepSettings {
  name?: string;
  prompt: string;
  dependsOn?: string[];
  outputs?: Record<string, OutputDef>;
  inputs?: Record<string, InputBinding>;
  idempotent?: boolean;
}

export interface ManualTrigger {
  id: string;
  type: "manual";
}

export interface ScheduleTrigger {
  id: string;
  type: "schedule";
  cron: string;
  timezone: string;
  misfire?: "skip" | "run_once";
  overlap?: "allow" | "skip_if_running" | "queue";
  enabled?: boolean;
}

export type TriggerDef = ManualTrigger | ScheduleTrigger;

export interface WorkflowDef {
  apiVersion: typeof API_VERSION;
  kind: "Workflow";
  metadata: {
    id?: string;
    name: string;
    description?: string;
    annotations?: Record<string, string>;
  };
  defaults?: StepSettings;
  variables?: Record<string, string | number | boolean>;
  taskTitle?: string;
  triggers?: TriggerDef[];
  steps: Record<string, StepDef>;
  "x-oridag-layout"?: Record<string, { x: number; y: number }>;
}

export interface ResolvedStep {
  id: string;
  name: string;
  prompt: string;
  dependsOn: string[];
  harness: HarnessId;
  workingDirectory: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  retry: { max: number; maxChecks: number; initialMs: number; factor: number; maxMs: number };
  concurrency: number;
  trust: TrustMode;
  interventionTimeoutMs: number;
  decisionTimeoutMs: number | null;
  onInterventionTimeout: "fail" | "cancel";
  model?: string;
  outputs: Record<string, OutputDef>;
  inputs: Record<string, InputBinding>;
  idempotent: boolean;
}

export interface GlobalDefaults {
  harness: HarnessId;
  workingDirectory?: string;
  timeout: string;
  idleTimeout: string;
  interventionTimeout: string;
}

export const BUILTIN_DEFAULTS: GlobalDefaults = {
  harness: "claude-code",
  timeout: "60m",
  idleTimeout: "30m",
  interventionTimeout: "24h",
};

export type Severity = "error" | "warning";

export interface Diagnostic {
  severity: Severity;
  code: string;
  message: string;
  path: (string | number)[];
  line?: number;
  col?: number;
}
