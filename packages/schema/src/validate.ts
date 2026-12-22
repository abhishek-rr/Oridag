import { parseDuration, MAX_TIMER_MS } from "./duration.js";
import { API_VERSION, HARNESS_IDS, STEP_ID_RE, MAX_RETRIES, MAX_INPUT_LENGTH, type Diagnostic, type WorkflowDef } from "./types.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

type FieldPath = Diagnostic["path"];
const inRange = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const SETTINGS_KEYS = [
  "harness", "workingDirectory", "timeout", "idleTimeout", "retry", "concurrency", "trust",
  "interventionTimeout", "onInterventionTimeout", "model",
];
const TOP_KEYS = ["apiVersion", "kind", "metadata", "defaults", "taskTitle", "triggers", "steps", "x-oridag-layout"];
const META_KEYS = ["id", "name", "description", "annotations"];
const STEP_KEYS = [...SETTINGS_KEYS, "name", "prompt", "dependsOn", "outputs", "inputs", "idempotent"];
const MANUAL_KEYS = ["id", "type", "inputs"];
const SCHEDULE_KEYS = ["id", "type", "cron", "timezone", "misfire", "overlap", "enabled", "inputs"];
const INPUT_SPEC_KEYS = ["type", "required", "default", "description", "maxLength"];

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

export function suggest(name: string, candidates: string[]): string | undefined {
  // Only compare plausible identifiers. A pasted block of text can otherwise allocate a huge matrix.
  if (name.length > 128) return undefined;
  let best: string | undefined;
  let bestD = Infinity;
  for (const c of candidates) {
    if (c.length > 128) continue;
    const d = levenshtein(name.toLowerCase(), c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  return best !== undefined && bestD <= Math.max(2, Math.floor(name.length / 3)) ? best : undefined;
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const CRON_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const CRON_NAMES = ["minute", "hour", "day of month", "month", "day of week"];

export function validateCron(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `expected 5 fields (minute hour day month weekday), got ${parts.length}`;
  for (let i = 0; i < 5; i++) {
    const [lo, hi] = CRON_RANGES[i];
    for (const item of parts[i].split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `${CRON_NAMES[i]} field '${parts[i]}' is not valid`;
      if (m[4] !== undefined && (!Number.isSafeInteger(Number(m[4])) || Number(m[4]) < 1)) return `${CRON_NAMES[i]} step must be at least 1`;
      for (const n of [m[2], m[3]]) {
        if (n === undefined) continue;
        const v = Number(n);
        if (v < lo || v > hi) return `${CRON_NAMES[i]} value ${v} is out of range ${lo}-${hi}`;
      }
      if (m[2] !== undefined && m[3] !== undefined && Number(m[2]) > Number(m[3])) return `${CRON_NAMES[i]} range '${item}' is reversed`;
    }
  }
  return null;
}

export interface ValidateOptions {
  /** User home directory; used to reject `workingDirectory: $HOME`. */
  homeDir?: string;
  /** @deprecated A project folder is always optional. */
  hasGlobalWorkingDirectory?: boolean;
}

export function validateWorkflow(input: unknown, opts: ValidateOptions = {}): Diagnostic[] {
  const d: Diagnostic[] = [];
  const err = (code: string, message: string, path: FieldPath) => d.push({ severity: "error", code, message, path });
  const checkBoolean = (value: unknown, field: string, path: FieldPath) => {
    if (value !== undefined && typeof value !== "boolean") err(field, `${field} must be true or false`, [...path, field]);
  };

  const unknownKeys = (o: Obj, allowed: string[], path: FieldPath) => {
    for (const k of Object.keys(o)) {
      if (k.startsWith("x-")) continue;
      if (!allowed.includes(k)) {
        const s = suggest(k, allowed);
        err("unknown_field", `unknown field '${k}'${s ? ` (did you mean '${s}'?)` : ""}`, [...path, k]);
      }
    }
  };

  if (!isObj(input)) {
    err("not_object", "workflow must be a mapping/object", []);
    return d;
  }
  unknownKeys(input, TOP_KEYS, []);
  if (input.apiVersion !== API_VERSION) err("api_version", `apiVersion must be '${API_VERSION}'`, ["apiVersion"]);
  if (input.kind !== "Workflow") err("kind", "kind must be 'Workflow'", ["kind"]);

  if (!isObj(input.metadata)) err("metadata", "metadata is required", ["metadata"]);
  else {
    unknownKeys(input.metadata, META_KEYS, ["metadata"]);
    const name = input.metadata.name;
    if (typeof name !== "string" || !name.trim()) err("metadata_name", "metadata.name is required", ["metadata", "name"]);
    else if (name.length > 200) err("metadata_name", "metadata.name must be at most 200 characters", ["metadata", "name"]);
    if (input.metadata.id !== undefined && (typeof input.metadata.id !== "string" || !/^wf_[A-Za-z0-9]+$/.test(input.metadata.id)))
      err("metadata_id", "metadata.id must look like 'wf_…'", ["metadata", "id"]);
    if (input.metadata.description !== undefined && typeof input.metadata.description !== "string")
      err("description", "metadata.description must be a string", ["metadata", "description"]);
    const annotations = input.metadata.annotations;
    if (annotations !== undefined) {
      if (!isObj(annotations)) err("annotations", "metadata.annotations must be a mapping", ["metadata", "annotations"]);
      else for (const [key, value] of Object.entries(annotations)) {
        if (typeof value !== "string") err("annotations", "annotation values must be strings", ["metadata", "annotations", key]);
      }
    }
  }

  const checkSettings = (o: Obj, path: FieldPath) => {
    if (o.harness !== undefined && !HARNESS_IDS.some((id) => id === o.harness))
      err("harness", `harness must be one of ${HARNESS_IDS.filter((h) => h !== "fake").join(", ")}`, [...path, "harness"]);
    if (o.workingDirectory !== undefined) {
      const wd = o.workingDirectory;
      if (typeof wd !== "string" || !wd.startsWith("/") || wd.includes("\0")) err("working_dir", "workingDirectory must be an absolute path", [...path, "workingDirectory"]);
      else {
        const norm = wd.replace(/\/+$/, "") || "/";
        if (norm === "/") err("working_dir_root", "workingDirectory must not be '/'", [...path, "workingDirectory"]);
        if (opts.homeDir && norm === opts.homeDir.replace(/\/+$/, ""))
          err("working_dir_home", "workingDirectory must not be your home directory itself; pick a project folder", [...path, "workingDirectory"]);
      }
    }
    for (const k of ["timeout", "idleTimeout", "interventionTimeout"]) {
      if (o[k] !== undefined) {
        const ms = parseDuration(o[k]);
        if (ms === null || ms <= 0) err("duration", `${k} must be a duration like '30s', '45m', '2h' (maximum ${MAX_TIMER_MS}ms)`, [...path, k]);
      }
    }
    if (o.concurrency !== undefined && !inRange(o.concurrency, 1, 64))
      err("concurrency", "concurrency must be an integer between 1 and 64", [...path, "concurrency"]);
    if (o.trust !== undefined && o.trust !== "trusted" && o.trust !== "ask")
      err("trust", "trust must be 'trusted' or 'ask'", [...path, "trust"]);
    if (o.onInterventionTimeout !== undefined && o.onInterventionTimeout !== "fail" && o.onInterventionTimeout !== "cancel")
      err("on_intervention_timeout", "onInterventionTimeout must be 'fail' or 'cancel'", [...path, "onInterventionTimeout"]);
    if (o.model !== undefined && typeof o.model !== "string") err("model", "model must be a string", [...path, "model"]);
    if (o.retry === undefined) return;
    const retryPath = [...path, "retry"];
    if (!isObj(o.retry)) return err("retry", "retry must be a mapping like { max: 1 }", retryPath);
    unknownKeys(o.retry, ["max", "backoff"], retryPath);
    if (!inRange(o.retry.max, 0, MAX_RETRIES))
      err("retry_max", `retry.max must be an integer between 0 and ${MAX_RETRIES}`, [...retryPath, "max"]);

    const { backoff } = o.retry;
    if (backoff === undefined) return;
    const backoffPath = [...retryPath, "backoff"];
    if (!isObj(backoff)) return err("retry_backoff", "retry.backoff must be a mapping", backoffPath);
    unknownKeys(backoff, ["initial", "factor", "max"], backoffPath);
    for (const key of ["initial", "max"]) {
      if (backoff[key] !== undefined && parseDuration(backoff[key]) === null)
        err("duration", `retry.backoff.${key} must be a duration (maximum ${MAX_TIMER_MS}ms)`, [...backoffPath, key]);
    }
    const factor = backoff.factor;
    if (factor !== undefined && !(typeof factor === "number" && factor >= 1 && factor <= 10))
      err("retry_factor", "retry.backoff.factor must be a number between 1 and 10", [...backoffPath, "factor"]);
  };

  let defaultsHarness: unknown;
  let defaultsTrust: unknown;
  if (input.defaults !== undefined) {
    if (!isObj(input.defaults)) err("defaults", "defaults must be a mapping", ["defaults"]);
    else {
      unknownKeys(input.defaults, SETTINGS_KEYS, ["defaults"]);
      checkSettings(input.defaults, ["defaults"]);
      defaultsHarness = input.defaults.harness;
      defaultsTrust = input.defaults.trust;
    }
  }
  if (input.taskTitle !== undefined && typeof input.taskTitle !== "string") err("task_title", "taskTitle must be a string", ["taskTitle"]);

  // Triggers
  const checkManualInput = (name: string, spec: unknown, path: FieldPath) => {
    if (!STEP_ID_RE.test(name)) err("input_name", `invalid input name '${name}'`, path);
    if (!isObj(spec)) return err("input_spec", "input spec must be a mapping", path);
    unknownKeys(spec, INPUT_SPEC_KEYS, path);
    checkBoolean(spec.required, "required", path);
    if (spec.description !== undefined && typeof spec.description !== "string")
      err("description", "description must be a string", [...path, "description"]);
    if (spec.maxLength !== undefined && !inRange(spec.maxLength, 0, Number.MAX_SAFE_INTEGER))
      err("input_length", "maxLength must be a non-negative integer", [...path, "maxLength"]);
    const type = spec.type === undefined ? "string" : spec.type;
    if (type !== "string" && type !== "number" && type !== "boolean")
      return err("input_type", "input type must be string, number or boolean", [...path, "type"]);
    if (spec.default === undefined) return;
    if (typeof spec.default !== type || (type === "number" && !Number.isFinite(spec.default)))
      return err("input_default", `default must be a ${type}`, [...path, "default"]);
    const limit = typeof spec.maxLength === "number" ? Math.min(spec.maxLength, MAX_INPUT_LENGTH) : MAX_INPUT_LENGTH;
    if (typeof spec.default === "string" && spec.default.length > limit)
      err("input_default", `default must be at most ${limit} characters`, [...path, "default"]);
  };
  if (input.triggers !== undefined) {
    if (!Array.isArray(input.triggers)) err("triggers", "triggers must be a list", ["triggers"]);
    else {
      const ids = new Set<string>();
      input.triggers.forEach((t, i) => {
        const p = ["triggers", i];
        if (!isObj(t)) return err("trigger", "trigger must be a mapping", p);
        if (typeof t.id !== "string" || !STEP_ID_RE.test(t.id)) err("trigger_id", "trigger id is required (letters, digits, '_' or '-')", [...p, "id"]);
        else if (ids.has(t.id)) err("trigger_id_dup", `duplicate trigger id '${t.id}'`, [...p, "id"]);
        else ids.add(t.id);
        if (t.type === "manual") {
          unknownKeys(t, MANUAL_KEYS, p);
          if (t.inputs !== undefined) {
            if (!isObj(t.inputs)) err("trigger_inputs", "inputs must be a mapping", [...p, "inputs"]);
            else for (const [name, spec] of Object.entries(t.inputs)) checkManualInput(name, spec, [...p, "inputs", name]);
          }
        } else if (t.type === "schedule") {
          unknownKeys(t, SCHEDULE_KEYS, p);
          if (typeof t.cron !== "string") err("cron", "cron is required for schedule triggers", [...p, "cron"]);
          else {
            const c = validateCron(t.cron);
            if (c) err("cron", `invalid cron: ${c}`, [...p, "cron"]);
          }
          if (typeof t.timezone !== "string") err("timezone", "timezone is required (IANA name, e.g. Europe/Berlin)", [...p, "timezone"]);
          else if (!isValidTimezone(t.timezone)) err("timezone", `unknown timezone '${t.timezone}'`, [...p, "timezone"]);
          if (t.misfire !== undefined && t.misfire !== "skip" && t.misfire !== "run_once") err("misfire", "misfire must be 'skip' or 'run_once'", [...p, "misfire"]);
          if (t.overlap !== undefined && t.overlap !== "allow" && t.overlap !== "skip_if_running" && t.overlap !== "queue")
            err("overlap", "overlap must be 'allow', 'skip_if_running' or 'queue'", [...p, "overlap"]);
          checkBoolean(t.enabled, "enabled", p);
          if (t.inputs !== undefined) {
            if (!isObj(t.inputs)) err("trigger_inputs", "inputs must be a mapping of static values", [...p, "inputs"]);
            else for (const [name, value] of Object.entries(t.inputs)) {
              if (!(typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)))
                err("trigger_inputs", "scheduled input must be a string, number or boolean", [...p, "inputs", name]);
            }
          }
        } else if (t.type === "webhook") {
          err("trigger_type", "webhook triggers are not available yet (planned for a later release)", [...p, "type"]);
        } else {
          err("trigger_type", "trigger type must be 'manual' or 'schedule'", [...p, "type"]);
        }
      });
    }
  }

  // Steps
  if (!isObj(input.steps) || Object.keys(input.steps).length === 0) {
    err("steps", "at least one step is required", ["steps"]);
    return d;
  }
  const steps = input.steps;
  const stepIds = Object.keys(steps);
  for (const id of stepIds) {
    const p = ["steps", id];
    if (!STEP_ID_RE.test(id)) err("step_id", `invalid step id '${id}' (letters, digits, '_' or '-'; must start with a letter)`, p);
    const s = steps[id];
    if (!isObj(s)) { err("step", "step must be a mapping", p); continue; }
    unknownKeys(s, STEP_KEYS, p);
    checkSettings(s, p);
    if (typeof s.prompt !== "string" || !s.prompt.trim()) err("prompt", "prompt is required", [...p, "prompt"]);
    else if (s.prompt.length > 100_000) err("prompt", "prompt must be at most 100,000 characters", [...p, "prompt"]);
    if (s.name !== undefined && typeof s.name !== "string") err("step_name", "name must be a string", [...p, "name"]);
    checkBoolean(s.idempotent, "idempotent", p);
    if (s.dependsOn !== undefined) {
      if (!Array.isArray(s.dependsOn)) err("depends_on", "dependsOn must be a list of step ids", [...p, "dependsOn"]);
      else
        s.dependsOn.forEach((dep, i) => {
          if (typeof dep !== "string") return err("depends_on", "dependsOn entries must be step ids", [...p, "dependsOn", i]);
          if (dep === id) return err("depends_self", `step '${id}' cannot depend on itself`, [...p, "dependsOn", i]);
          if (!Object.hasOwn(steps, dep)) {
            const sg = suggest(dep, stepIds);
            err("unknown_step", `unknown step '${dep}'${sg ? ` (did you mean '${sg}'?)` : ""}`, [...p, "dependsOn", i]);
          }
        });
    }
    if (s.outputs !== undefined) {
      if (!isObj(s.outputs)) err("outputs", "outputs must be a mapping", [...p, "outputs"]);
      else
        for (const [name, o] of Object.entries(s.outputs)) {
          const op = [...p, "outputs", name];
          if (!STEP_ID_RE.test(name)) err("output_name", `invalid output name '${name}'`, op);
          if (!isObj(o)) { err("output", "output must be a mapping like { file: artifacts/x.md }", op); continue; }
          unknownKeys(o, ["file", "required"], op);
          checkBoolean(o.required, "required", op);
          if (typeof o.file !== "string" || !o.file.trim()) err("output_file", "output file is required", [...op, "file"]);
          else if (o.file.startsWith("/") || o.file.includes("\0") || o.file.split("/").includes("..")) err("output_file", "output file must be a relative path inside the Task folder", [...op, "file"]);
        }
    }
    const effectiveHarness = s.harness ?? defaultsHarness;
    const effectiveTrust = s.trust ?? defaultsTrust;
    if (effectiveTrust === "ask" && effectiveHarness === "kiro")
      err("trust_unsupported", "trust 'ask' is not supported for Kiro (its headless CLI has no approval channel); use 'trusted'", [...p, "trust"]);
    // No folder anywhere is fine: the step works in a fresh folder created for its run.
  }

  // Inputs bindings (after we know all steps)
  const upstream = transitiveUpstream(steps);
  for (const id of stepIds) {
    const s = steps[id];
    if (!isObj(s) || s.inputs === undefined) continue;
    if (!isObj(s.inputs)) { err("inputs", "inputs must be a mapping", ["steps", id, "inputs"]); continue; }
    for (const [name, b] of Object.entries(s.inputs)) {
      const bp = ["steps", id, "inputs", name];
      if (!isObj(b) || typeof b.from !== "string") { err("input_binding", "input must be { from: <step>.<output> }", bp); continue; }
      unknownKeys(b, ["from", "required"], bp);
      checkBoolean(b.required, "required", bp);
      const [srcStep, srcOut, ...rest] = b.from.split(".");
      if (!srcStep || !srcOut || rest.length) { err("input_binding", "from must look like '<step>.<output>'", [...bp, "from"]); continue; }
      if (!Object.hasOwn(steps, srcStep)) { err("input_binding", `unknown step '${srcStep}'`, [...bp, "from"]); continue; }
      if (!upstream.get(id)?.has(srcStep)) { err("input_not_upstream", `'${srcStep}' is not upstream of '${id}'; add it to dependsOn`, [...bp, "from"]); continue; }
      const so = steps[srcStep];
      if (!isObj(so) || !isObj(so.outputs) || !Object.hasOwn(so.outputs, srcOut)) err("input_binding", `step '${srcStep}' declares no output '${srcOut}'`, [...bp, "from"]);
    }
  }

  // Cycles
  const cycle = findCycle(steps);
  if (cycle) err("cycle", `dependency cycle: ${cycle.join(" → ")}`, ["steps", cycle[0], "dependsOn"]);

  // Layout
  const layout = input["x-oridag-layout"];
  if (layout !== undefined && !isObj(layout)) err("layout", "x-oridag-layout must be a mapping", ["x-oridag-layout"]);

  if (isObj(layout)) {
    for (const [id, position] of Object.entries(layout)) {
      const path = ["x-oridag-layout", id];
      if (!isObj(position)) { err("layout", "expected a position with x and y", path); continue; }
      for (const axis of ["x", "y"]) {
        if (!Number.isFinite(position[axis])) err("layout", `${axis} must be a finite number`, [...path, axis]);
      }
    }
  }
  return d;
}

function deps(step: unknown): string[] {
  if (!isObj(step) || !Array.isArray(step.dependsOn)) return [];
  return step.dependsOn.filter((value): value is string => typeof value === "string");
}

export function findCycle(steps: Obj): string[] | null {
  const WHITE = 0, GREY = 1, BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];
  let found: string[] | null = null;
  const visit = (n: string): boolean => {
    color.set(n, GREY);
    stack.push(n);
    for (const m of deps(steps[n])) {
      if (!Object.hasOwn(steps, m)) continue;
      const c = color.get(m) ?? WHITE;
      if (c === GREY) {
        found = [...stack.slice(stack.indexOf(m)), m];
        return true;
      }
      if (c === WHITE && visit(m)) return true;
    }
    stack.pop();
    color.set(n, BLACK);
    return false;
  };
  for (const n of Object.keys(steps)) if ((color.get(n) ?? WHITE) === WHITE && visit(n)) break;
  if (!found) return null;
  // Present in dependency direction (a depends on b → show b → a)
  return (found as string[]).reverse();
}

export function transitiveUpstream(steps: Obj): Map<string, Set<string>> {
  const memo = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const up = (n: string): Set<string> => {
    if (memo.has(n)) return memo.get(n)!;
    if (visiting.has(n)) return new Set();
    visiting.add(n);
    const out = new Set<string>();
    for (const m of deps(steps[n])) {
      if (!Object.hasOwn(steps, m)) continue;
      out.add(m);
      for (const x of up(m)) out.add(x);
    }
    visiting.delete(n);
    memo.set(n, out);
    return out;
  };
  for (const n of Object.keys(steps)) up(n);
  return memo;
}

export function topoOrder(def: WorkflowDef): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const m of def.steps[n]?.dependsOn ?? []) if (Object.hasOwn(def.steps, m)) visit(m);
    out.push(n);
  };
  for (const n of Object.keys(def.steps)) visit(n);
  return out;
}

export function hasErrors(d: Diagnostic[]): boolean {
  return d.some((x) => x.severity === "error");
}
