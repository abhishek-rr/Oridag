import { parseDuration } from "./duration.js";
import {
  BUILTIN_DEFAULTS, MAX_INPUT_LENGTH, type GlobalDefaults, type ResolvedStep, type WorkflowDef,
  type ManualTrigger, type StepSettings, type InputSpec,
} from "./types.js";

export function resolveStep(def: WorkflowDef, stepId: string, globals: Partial<GlobalDefaults> = {}): ResolvedStep {
  const step = def.steps[stepId];
  if (!step || !Object.hasOwn(def.steps, stepId)) throw new Error(`unknown step ${stepId}`);
  const defaults = def.defaults ?? {};
  const setting = <K extends keyof StepSettings>(key: K): StepSettings[K] => step[key] ?? defaults[key];
  const retry = setting("retry");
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
      initialMs: parseDuration(retry?.backoff?.initial ?? "30s")!,
      factor: retry?.backoff?.factor ?? 2,
      maxMs: parseDuration(retry?.backoff?.max ?? "10m")!,
    },
    concurrency: setting("concurrency") ?? 1,
    trust: setting("trust") ?? "trusted",
    interventionTimeoutMs: parseDuration(setting("interventionTimeout") ?? globals.interventionTimeout ?? BUILTIN_DEFAULTS.interventionTimeout)!,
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

export interface InputValidation {
  values: Record<string, string | number | boolean>;
  errors: { name: string; message: string }[];
}

/** Validate and coerce manual trigger inputs. */
export function validateInputs(trigger: ManualTrigger | undefined, raw: Record<string, unknown>): InputValidation {
  const specs: Record<string, InputSpec> = trigger?.inputs ?? {};
  const values: Record<string, string | number | boolean> = {};
  const errors: { name: string; message: string }[] = [];
  for (const k of Object.keys(raw)) if (!Object.hasOwn(specs, k)) errors.push({ name: k, message: "unknown input" });
  for (const [name, spec] of Object.entries(specs)) {
    let v = Object.hasOwn(raw, name) ? raw[name] : undefined;
    if (v === undefined || v === "") {
      if (spec.default !== undefined) v = spec.default;
      else if (spec.required) { errors.push({ name, message: "required" }); continue; }
      else continue;
    }
    if (!(typeof v === "string" || typeof v === "boolean" || Number.isFinite(v))) {
      errors.push({ name, message: "must be a string, number or boolean" });
      continue;
    }
    const type = spec.type ?? "string";
    if (type === "number") {
      const n = typeof v === "string" && v.trim() ? Number(v) : v;
      if (typeof n !== "number" || !Number.isFinite(n)) { errors.push({ name, message: "must be a number" }); continue; }
      values[name] = n;
    } else if (type === "boolean") {
      if (typeof v === "boolean") values[name] = v;
      else if (v === "true" || v === "false") values[name] = v === "true";
      else { errors.push({ name, message: "must be true or false" }); continue; }
    } else {
      const sv = String(v);
      if (spec.maxLength !== undefined && sv.length > spec.maxLength) { errors.push({ name, message: `must be at most ${spec.maxLength} characters` }); continue; }
      if (sv.length > MAX_INPUT_LENGTH) { errors.push({ name, message: "too long (max 10,000 characters)" }); continue; }
      values[name] = sv;
    }
  }
  return { values, errors };
}

/** Replace ${inputs.x} and ${run.id} in a template. Unknown references are left as-is. */
export function renderTemplate(tpl: string, ctx: { inputs: Record<string, unknown>; run?: { id: string } }): string {
  return tpl.replace(/\$\{\s*(inputs|run)\.([A-Za-z0-9_-]+)\s*\}/g, (m, ns: string, key: string) => {
    const src = ns === "inputs" ? ctx.inputs : (ctx.run as Record<string, unknown> | undefined);
    const v = src && Object.hasOwn(src, key) ? src[key] : undefined;
    return v === undefined || v === null ? m : String(v);
  });
}
