import { parseDuration } from "./duration.js";
import {
  BUILTIN_DEFAULTS, DEFAULT_RECHECK, type GlobalDefaults, type ResolvedStep, type WorkflowDef,
  type StepSettings,
} from "./types.js";

export function resolveStep(def: WorkflowDef, stepId: string, globals: Partial<GlobalDefaults> = {}): ResolvedStep {
  const step = def.steps[stepId];
  if (!step || !Object.hasOwn(def.steps, stepId)) throw new Error(`unknown step ${stepId}`);
  const defaults = def.defaults ?? {};
  const setting = <K extends keyof StepSettings>(key: K): StepSettings[K] => step[key] ?? defaults[key];
  const interventionTimeout = setting("interventionTimeout") ?? globals.interventionTimeout;
  const retry = setting("retry");
  const backoff = retry ? retry.backoff : DEFAULT_RECHECK.backoff;
  return {
    id: stepId,
    name: step.name ?? stepId,
    prompt: step.prompt,
    dependsOn: step.dependsOn ?? [],
    harness: setting("harness") ?? globals.harness ?? BUILTIN_DEFAULTS.harness,
    model: setting("model"),
    workingDirectory: setting("workingDirectory") ?? globals.workingDirectory ?? "",
    timeoutMs: parseDuration(setting("timeout") ?? globals.timeout ?? BUILTIN_DEFAULTS.timeout)!,
    idleTimeoutMs: parseDuration(setting("idleTimeout") ?? globals.idleTimeout ?? BUILTIN_DEFAULTS.idleTimeout)!,
    retry: {
      max: retry?.max ?? 0,
      maxChecks: retry?.max ?? DEFAULT_RECHECK.max,
      initialMs: parseDuration(backoff?.initial ?? "30s")!,
      factor: backoff?.factor ?? 2,
      maxMs: parseDuration(backoff?.max ?? "10m")!,
    },
    concurrency: setting("concurrency") ?? 1,
    trust: setting("trust") ?? "trusted",
    interventionTimeoutMs: parseDuration(interventionTimeout ?? BUILTIN_DEFAULTS.interventionTimeout)!,
    decisionTimeoutMs: interventionTimeout ? parseDuration(interventionTimeout) : null,
    onInterventionTimeout: setting("onInterventionTimeout") ?? "fail",
    outputs: step.outputs ?? {},
    inputs: step.inputs ?? {},
    idempotent: step.idempotent ?? false,
  };
}

/** Where each effective setting came from, for "inherited" display in the UI. */
export function settingSource(def: WorkflowDef, stepId: string, key: string): "step" | "workflow" | "global" {
  const s = def.steps[stepId] as unknown as Record<string, unknown>;
  if (s && s[key] !== undefined) return "step";
  if (def.defaults && (def.defaults as Record<string, unknown>)[key] !== undefined) return "workflow";
  return "global";
}

interface TemplateContext {
  variables?: WorkflowDef["variables"];
  run?: { id: string };
}

/** Expand once so values containing template syntax stay literal. */
export function renderTemplate(tpl: string, ctx: TemplateContext): string {
  return tpl.replace(/\$\{\s*(variables|run)\.([A-Za-z0-9_-]+)\s*\}/g, (match, namespace: keyof TemplateContext, key: string) => {
    const source: Record<string, unknown> | undefined = ctx[namespace];
    const value = source && Object.hasOwn(source, key) ? source[key] : undefined;
    return value == null ? match : String(value);
  });
}
