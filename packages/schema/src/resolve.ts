import { parseDuration } from "./duration.js";
import { BUILTIN_DEFAULTS, type RetryPolicy, type GlobalDefaults, type ResolvedStep, type WorkflowDef, type ManualTrigger, type InputSpec } from "./types.js";

export function resolveStep(def: WorkflowDef, stepId: string, globals: Partial<GlobalDefaults> = {}): ResolvedStep {
  const s = def.steps[stepId];
  if (!s) throw new Error(`unknown step ${stepId}`);
  const d = def.defaults ?? {};
  const g = { ...BUILTIN_DEFAULTS, ...stripUndef(globals) };
  const pick = <K extends keyof typeof s>(k: K) => (s[k] !== undefined ? s[k] : (d as Record<string, unknown>)[k as string]);
  const retry = (pick("retry") as RetryPolicy | undefined) ?? { max: 0 };
  return {
    id: stepId,
    name: s.name ?? stepId,
    prompt: s.prompt,
    dependsOn: s.dependsOn ?? [],
    harness: (pick("harness") as ResolvedStep["harness"]) ?? g.harness,
    model: pick("model") as string | undefined,
    workingDirectory: (pick("workingDirectory") as string | undefined) ?? g.workingDirectory ?? "",
    timeoutMs: parseDuration((pick("timeout") as string) ?? g.timeout)!,
    idleTimeoutMs: parseDuration((pick("idleTimeout") as string) ?? g.idleTimeout)!,
    retry: {
      max: retry.max ?? 0,
      initialMs: parseDuration(retry.backoff?.initial ?? "30s")!,
      factor: retry.backoff?.factor ?? 2,
      maxMs: parseDuration(retry.backoff?.max ?? "10m")!,
    },
    concurrency: (pick("concurrency") as number | undefined) ?? 1,
    trust: (pick("trust") as ResolvedStep["trust"]) ?? "trusted",
    interventionTimeoutMs: parseDuration((pick("interventionTimeout") as string) ?? g.interventionTimeout)!,
    onInterventionTimeout: (pick("onInterventionTimeout") as ResolvedStep["onInterventionTimeout"]) ?? "fail",
    outputs: s.outputs ?? {},
    inputs: s.inputs ?? {},
    idempotent: s.idempotent ?? false,
  };
}

function stripUndef<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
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
  for (const k of Object.keys(raw)) if (!(k in specs)) errors.push({ name: k, message: "unknown input" });
  for (const [name, spec] of Object.entries(specs)) {
    let v = raw[name];
    if (v === undefined || v === "") {
      if (spec.default !== undefined) v = spec.default;
      else if (spec.required) { errors.push({ name, message: "required" }); continue; }
      else continue;
    }
    const type = spec.type ?? "string";
    if (type === "number") {
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isFinite(n)) { errors.push({ name, message: "must be a number" }); continue; }
      values[name] = n;
    } else if (type === "boolean") {
      if (typeof v === "boolean") values[name] = v;
      else if (v === "true" || v === "false") values[name] = v === "true";
      else { errors.push({ name, message: "must be true or false" }); continue; }
    } else {
      const sv = String(v);
      if (spec.maxLength !== undefined && sv.length > spec.maxLength) { errors.push({ name, message: `must be at most ${spec.maxLength} characters` }); continue; }
      if (sv.length > 10_000) { errors.push({ name, message: "too long (max 10,000 characters)" }); continue; }
      values[name] = sv;
    }
  }
  return { values, errors };
}

/** Replace ${inputs.x} and ${run.id} in a template. Unknown references are left as-is. */
export function renderTemplate(tpl: string, ctx: { inputs: Record<string, unknown>; run?: { id: string } }): string {
  return tpl.replace(/\$\{\s*(inputs|run)\.([A-Za-z0-9_-]+)\s*\}/g, (m, ns: string, key: string) => {
    const src = ns === "inputs" ? ctx.inputs : (ctx.run as Record<string, unknown> | undefined);
    const v = src?.[key];
    return v === undefined || v === null ? m : String(v);
  });
}
