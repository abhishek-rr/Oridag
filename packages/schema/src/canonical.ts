import { createHash } from "node:crypto";
import type { StepDef, StepSettings, TriggerDef, WorkflowDef } from "./types.js";

const SETTINGS_ORDER: (keyof StepSettings)[] = [
  "harness", "model", "workingDirectory", "timeout", "idleTimeout", "retry", "concurrency", "trust",
  "interventionTimeout", "onInterventionTimeout",
];

function prune<T extends Record<string, unknown>>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out as T;
}

function settings(s: StepSettings): StepSettings {
  const out: Record<string, unknown> = {};
  for (const k of SETTINGS_ORDER) if (s[k] !== undefined) out[k] = s[k];
  // v1alpha1 also accepts numeric milliseconds. The editor and the resolver use duration strings.
  for (const key of ["timeout", "idleTimeout", "interventionTimeout"]) {
    if (typeof out[key] === "number") out[key] = `${Math.round(out[key])}ms`;
  }
  if (s.retry?.backoff) {
    const backoff = { ...s.retry.backoff };
    for (const key of ["initial", "max"] as const) {
      if (typeof backoff[key] === "number") backoff[key] = `${Math.round(backoff[key])}ms`;
    }
    out.retry = { ...s.retry, backoff };
  }
  return out as StepSettings;
}

function step(s: StepDef): StepDef {
  return prune({
    name: s.name,
    dependsOn: s.dependsOn && s.dependsOn.length ? [...s.dependsOn] : undefined,
    ...settings(s),
    prompt: s.prompt,
    inputs: s.inputs && Object.keys(s.inputs).length ? s.inputs : undefined,
    outputs: s.outputs && Object.keys(s.outputs).length ? s.outputs : undefined,
    idempotent: s.idempotent,
  }) as StepDef;
}

function trigger(t: TriggerDef): TriggerDef {
  if (t.type === "manual") return { id: t.id, type: t.type };
  return prune({
    id: t.id, type: t.type, cron: t.cron, timezone: t.timezone, misfire: t.misfire, overlap: t.overlap,
    enabled: t.enabled,
  }) as TriggerDef;
}

/** Deterministic key order and no undefined values. Semantics are unchanged. */
export function canonicalize(def: WorkflowDef): WorkflowDef {
  const steps: Record<string, StepDef> = {};
  for (const [id, s] of Object.entries(def.steps)) steps[id] = step(s);
  return prune({
    apiVersion: def.apiVersion,
    kind: def.kind,
    metadata: prune({
      id: def.metadata.id,
      name: def.metadata.name,
      description: def.metadata.description,
      annotations: def.metadata.annotations && Object.keys(def.metadata.annotations).length ? def.metadata.annotations : undefined,
    }),
    defaults: def.defaults && Object.keys(def.defaults).length ? settings(def.defaults) : undefined,
    variables: def.variables && Object.keys(def.variables).length ? def.variables : undefined,
    taskTitle: def.taskTitle,
    triggers: def.triggers && def.triggers.length ? def.triggers.map(trigger) : undefined,
    steps,
    "x-oridag-layout": def["x-oridag-layout"] && Object.keys(def["x-oridag-layout"]).length ? def["x-oridag-layout"] : undefined,
  }) as WorkflowDef;
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v as object).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Hash of the semantic content (layout excluded so moving nodes doesn't create a new revision identity). */
export function contentHash(def: WorkflowDef): string {
  const { ["x-oridag-layout"]: _layout, ...rest } = canonicalize(def);
  return "sha256:" + createHash("sha256").update(stableStringify(rest)).digest("hex");
}

/** Semantic equality (ignores key order and layout). */
export function semanticallyEqual(a: WorkflowDef, b: WorkflowDef): boolean {
  return contentHash(a) === contentHash(b);
}
