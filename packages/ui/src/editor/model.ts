// Pure helpers for the canvas editor. The editor keeps a plain WorkflowDef-shaped object
// in memory and sends it to the daemon as `definition`; YAML is only for export/import.

export type Pos = { x: number; y: number };
export interface InputSpec { type?: "string" | "number" | "boolean"; required?: boolean; default?: string | number | boolean; description?: string }
export interface Step {
  name?: string; prompt: string; dependsOn?: string[];
  harness?: string; model?: string; workingDirectory?: string;
  timeout?: string; idleTimeout?: string; concurrency?: number; trust?: "trusted" | "ask";
  retry?: { max: number; backoff?: { initial?: string; factor?: number; max?: string } };
  interventionTimeout?: string; onInterventionTimeout?: "fail" | "cancel";
  outputs?: Record<string, { file: string; required?: boolean }>;
  inputs?: Record<string, { from: string; required?: boolean }>;
  idempotent?: boolean;
}
export interface Trigger {
  id: string; type: "manual" | "schedule";
  inputs?: Record<string, any>;
  cron?: string; timezone?: string; misfire?: "skip" | "run_once"; overlap?: "allow" | "skip_if_running" | "queue";
}
export interface Def {
  apiVersion: "oridag.dev/v1alpha1"; kind: "Workflow";
  metadata: { id?: string; name: string; description?: string; annotations?: Record<string, string> };
  defaults?: Omit<Step, "name" | "prompt" | "dependsOn" | "outputs" | "inputs" | "idempotent">;
  taskTitle?: string;
  triggers?: Trigger[];
  steps: Record<string, Step>;
  "x-oridag-layout"?: Record<string, Pos>;
}
export interface Diag { severity: "error" | "warning"; code: string; message: string; path: (string | number)[] }

export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function blankWorkflow(): Def {
  return { apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Untitled workflow" }, triggers: [{ id: "manual", type: "manual" }], steps: {} };
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)
  || (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0);

/** Drop empty strings, empty lists and empty mappings, so blank form fields mean "inherit". */
export function clean<T>(v: T): T {
  if (Array.isArray(v)) return v.map(clean).filter((x) => !isEmpty(x)) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) { const c = clean(x); if (!isEmpty(c)) out[k] = c; }
    return out as T;
  }
  return v;
}

/** The definition as it is sent to the daemon. Blank steps are kept so validation can say what is missing. */
export function cleanDef(def: Def): Def {
  const { steps, ...rest } = def;
  const out = clean(rest) as Def;
  out.steps = Object.fromEntries(Object.entries(steps).map(([id, s]) => [id, { ...clean(s), prompt: s.prompt ?? "" }]));
  if (!out.metadata) out.metadata = { name: "" };
  return out;
}

/** Everything `id` depends on, directly or not. */
export function upstreamOf(steps: Record<string, Step>, id: string): Set<string> {
  const out = new Set<string>();
  const walk = (s: string) => { for (const d of steps[s]?.dependsOn ?? []) if (!out.has(d) && steps[d]) { out.add(d); walk(d); } };
  walk(id);
  return out;
}

/** Would adding "target depends on source" create a cycle? */
export function wouldCycle(steps: Record<string, Step>, source: string, target: string): boolean {
  return source === target || upstreamOf(steps, source).has(target);
}

export function nextStepId(steps: Record<string, Step>, base = "step"): string {
  const b = slug(base) || "step";
  if (!steps[b]) return b;
  for (let i = 2; ; i++) if (!steps[`${b}-${i}`]) return `${b}-${i}`;
}

export function slug(s: string): string {
  const v = s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^[^a-z]+/, "").slice(0, 48);
  return v.replace(/-$/, "");
}

/** Rename a step id and every reference to it (dependencies, file bindings, layout). */
export function renameStep(def: Def, from: string, to: string): Def {
  if (from === to || !def.steps[from] || def.steps[to]) return def;
  const steps: Record<string, Step> = {};
  for (const [k, s] of Object.entries(def.steps)) {
    const ns: Step = { ...s };
    if (s.dependsOn) ns.dependsOn = s.dependsOn.map((d) => (d === from ? to : d));
    if (s.inputs) ns.inputs = Object.fromEntries(Object.entries(s.inputs).map(([n, b]) => [n, b.from.startsWith(`${from}.`) ? { ...b, from: to + b.from.slice(from.length) } : b]));
    steps[k === from ? to : k] = ns;
  }
  const layout = def["x-oridag-layout"] ? Object.fromEntries(Object.entries(def["x-oridag-layout"]).map(([k, p]) => [k === from ? to : k, p])) : undefined;
  return { ...def, steps, ...(layout ? { "x-oridag-layout": layout } : {}) };
}

/** Remove a step and every reference to it. */
export function removeStep(def: Def, id: string): Def {
  const steps: Record<string, Step> = {};
  for (const [k, s] of Object.entries(def.steps)) {
    if (k === id) continue;
    const ns: Step = { ...s };
    if (s.dependsOn) ns.dependsOn = s.dependsOn.filter((d) => d !== id);
    if (s.inputs) ns.inputs = Object.fromEntries(Object.entries(s.inputs).filter(([, b]) => !b.from.startsWith(`${id}.`)));
    steps[k] = ns;
  }
  const layout = def["x-oridag-layout"] ? { ...def["x-oridag-layout"] } : undefined;
  if (layout) delete layout[id];
  return { ...def, steps, ...(layout ? { "x-oridag-layout": layout } : {}) };
}

export function manualTrigger(def: Def): Trigger | undefined {
  return (def.triggers ?? []).find((t) => t.type === "manual");
}
export function schedules(def: Def): Trigger[] {
  return (def.triggers ?? []).filter((t) => t.type === "schedule");
}

/** Diagnostics whose path starts with `prefix`. */
export function diagsAt(diags: Diag[], prefix: (string | number)[], exact = false): Diag[] {
  return diags.filter((d) => prefix.every((p, i) => d.path[i] === p) && (!exact || d.path.length === prefix.length));
}

/** Where a diagnostic belongs in the editor: a step, the triggers, or the workflow settings. */
export function diagTarget(d: Diag, def: Def): { kind: "step"; id: string } | { kind: "trigger" } | { kind: "workflow" } {
  if (d.path[0] === "steps" && typeof d.path[1] === "string" && def.steps[d.path[1]]) return { kind: "step", id: d.path[1] };
  if (d.path[0] === "triggers") return { kind: "trigger" };
  return { kind: "workflow" };
}

/** Plain-language description of a cron expression for the common shapes; falls back to the expression. */
export function describeCron(cron: string | undefined): string {
  if (!cron) return "No time set";
  const p = cron.trim().split(/\s+/);
  if (p.length !== 5) return cron;
  const [m, h, dom, mon, dow] = p;
  const t = /^\d+$/.test(m) && /^\d+$/.test(h) ? `${h.padStart(2, "0")}:${m.padStart(2, "0")}` : null;
  if (m === "0" && h === "*" && dom === "*" && mon === "*" && dow === "*") return "Every hour";
  if (t && dom === "*" && mon === "*" && dow === "*") return `Every day at ${t}`;
  if (t && dom === "*" && mon === "*" && dow === "1-5") return `Weekdays at ${t}`;
  const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  if (t && dom === "*" && mon === "*" && /^[0-6]$/.test(dow)) return `${days[+dow]}s at ${t}`;
  if (t && /^\d+$/.test(dom) && mon === "*" && dow === "*") return `Day ${dom} of each month at ${t}`;
  return cron;
}

export const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every day at 9:00", cron: "0 9 * * *" },
  { label: "Weekdays at 9:00", cron: "0 9 * * 1-5" },
  { label: "Mondays at 9:00", cron: "0 9 * * 1" },
  { label: "First of the month at 9:00", cron: "0 9 1 * *" },
];

export function localTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}
