import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseWorkflowYaml, stringifyWorkflow, validateWorkflow, hasErrors, contentHash, resolveStep, validateInputs,
  renderTemplate, newId, parseDuration, type WorkflowDef, type ResolvedStep, type GlobalDefaults, type ManualTrigger, type Diagnostic,
  type HarnessId,
} from "@oridag/schema";
import { q, tx, type Database } from "./db.js";
import { EventLog } from "./events.js";
import { TaskService, PREAMBLE_INLINE_LIMIT } from "./task.js";
import { ApiError, conflict, invalid, notFound } from "./errors.js";
import type { Adapter, AttemptEvent, InterventionAnswer, InterventionAsk } from "./adapters/types.js";
import { processStart, isAlive, killGroup } from "./adapters/proc.js";

export type RunStatus = "running" | "paused" | "canceling" | "succeeded" | "failed" | "canceled" | "interrupted";
export type StepStatus =
  | "waiting_deps" | "ready" | "running" | "awaiting_intervention" | "retry_wait"
  | "succeeded" | "failed" | "blocked" | "failed_inputs" | "interrupted" | "canceled";

const ACTIVE_STEP: StepStatus[] = ["running", "awaiting_intervention"];
const TERMINAL_STEP: StepStatus[] = ["succeeded", "failed", "blocked", "failed_inputs", "canceled"];
const BAD_STEP: StepStatus[] = ["failed", "blocked", "failed_inputs", "canceled"];
export const TERMINAL_RUN: RunStatus[] = ["succeeded", "failed", "canceled"];

export interface Settings {
  maxConcurrent: number;
  perHarness: number;
  defaults: Partial<GlobalDefaults>;
  harnessPaths: Partial<Record<HarnessId | "codex-acp", string>>;
  logRetentionDays: number;
}

export const defaultSettings = (): Settings => ({
  maxConcurrent: Math.max(2, Math.floor(cpus().length / 2)),
  perHarness: 4,
  defaults: {},
  harnessPaths: {},
  logRetentionDays: 30,
});

interface ActiveAttempt {
  attemptId: string; runId: string; stepRunId: string; stepId: string; workflowId: string;
  harness: HarnessId; cwd: string; abort: AbortController; abortReason?: string;
  pending: Map<string, (a: InterventionAnswer) => void>;
}

interface RunRow {
  id: string; workflow_id: string; revision_id: string; trigger_id: string; trigger_type: string; request_id: string | null;
  inputs_json: string; status: RunStatus; paused: number; error: string | null; created_at: number; started_at: number | null; ended_at: number | null;
}
interface StepRow {
  id: string; run_id: string; step_id: string; status: StepStatus; held: number; attempt_count: number; ready_at: number | null;
  next_retry_at: number | null; retry_base: number; error: string | null; error_code: string | null; harness: HarnessId; session_ref: string | null;
  outputs_json: string | null; started_at: number | null; ended_at: number | null;
}

export interface EngineOptions {
  db: Database; events: EventLog; tasks: TaskService; logsDir: string; workspacesDir?: string;
  adapters: Record<string, Adapter>; safeMode?: boolean; homeDir?: string;
}

export class Engine {
  db: Database; events: EventLog; tasks: TaskService; adapters: Record<string, Adapter>;
  safeMode: boolean;
  private logsDir: string;
  private workspacesDir: string;
  private active = new Map<string, ActiveAttempt>();
  private defCache = new Map<string, WorkflowDef>();
  private tickQueued = false;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private homeDir: string;

  constructor(o: EngineOptions) {
    this.db = o.db; this.events = o.events; this.tasks = o.tasks; this.adapters = o.adapters;
    this.logsDir = o.logsDir; this.workspacesDir = o.workspacesDir ?? join(dirname(o.logsDir), "workspaces"); this.safeMode = !!o.safeMode; this.homeDir = o.homeDir ?? homedir();
  }

  /** The folder a run's steps work in when no project folder is set: fresh for each run, shared by its steps. */
  workspace(runId: string) { return join(this.workspacesDir, runId); }

  /** Resolve a step, with the run's workspace standing in for a missing project folder. */
  private resolveIn(def: WorkflowDef, stepId: string, defaults: Settings["defaults"], runId: string): ResolvedStep {
    const rs = resolveStep(def, stepId, defaults);
    return rs.workingDirectory ? rs : { ...rs, workingDirectory: this.workspace(runId) };
  }

  start() {
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
    this.tick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    // Leave running harnesses alone? No: a clean stop interrupts attempts so recovery is deterministic.
    const waits = [...this.active.values()].map((a) => { a.abortReason = "daemon_stopped"; a.abort.abort(); return a; });
    const deadline = Date.now() + 8000;
    while (this.active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return waits.length;
  }

  // ───────────────────────── settings ─────────────────────────
  settings(): Settings {
    const r = q.get<{ value: string }>(this.db, "SELECT value FROM settings WHERE key='settings'");
    return { ...defaultSettings(), ...(r ? JSON.parse(r.value) : {}) };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const s = { ...this.settings(), ...patch };
    if (!Number.isInteger(s.maxConcurrent) || s.maxConcurrent < 1 || s.maxConcurrent > 64) throw invalid("maxConcurrent must be 1–64");
    if (!Number.isInteger(s.perHarness) || s.perHarness < 1 || s.perHarness > 64) throw invalid("perHarness must be 1–64");
    for (const k of ["timeout", "idleTimeout", "interventionTimeout"] as const) {
      const v = s.defaults[k];
      if (v !== undefined && (typeof v !== "string" || !parseDuration(v) || parseDuration(v)! <= 0)) throw invalid(`${k} must be a duration like 30s, 45m or 2h`);
    }
    if (s.defaults.harness !== undefined && !["claude-code", "codex", "kiro", "fake"].includes(s.defaults.harness)) throw invalid("unknown default harness");
    if (s.harnessPaths && typeof s.harnessPaths !== "object") throw invalid("harnessPaths must be an object");
    for (const [k, v] of Object.entries(s.harnessPaths ?? {})) if (v !== undefined && (typeof v !== "string" || (v && !v.startsWith("/")))) throw invalid(`path for ${k} must be absolute`);
    if (s.defaults.workingDirectory) {
      const w = s.defaults.workingDirectory;
      if (!w.startsWith("/") || w === "/" || w.replace(/\/+$/, "") === this.homeDir) throw invalid("default working directory must be an absolute project folder");
    }
    q.run(this.db, "INSERT INTO settings(key,value) VALUES('settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(s));
    this.events.emitEvent("settings.updated", {});
    this.queueTick();
    return s;
  }

  // ───────────────────────── workflows ─────────────────────────
  private parse(input: { yaml?: string; definition?: unknown }): { def?: WorkflowDef; yaml: string; diagnostics: Diagnostic[] } {
    const opts = { homeDir: this.homeDir, hasGlobalWorkingDirectory: !!this.settings().defaults.workingDirectory };
    if (typeof input.yaml === "string") {
      const r = parseWorkflowYaml(input.yaml, opts);
      return { def: r.workflow, yaml: input.yaml, diagnostics: r.diagnostics };
    }
    if (input.definition && typeof input.definition === "object") {
      const d = validateWorkflow(input.definition, opts);
      if (hasErrors(d)) return { yaml: "", diagnostics: d };
      const def = input.definition as WorkflowDef;
      return { def, yaml: stringifyWorkflow(def), diagnostics: d };
    }
    throw invalid("provide yaml or definition");
  }

  validate(input: { yaml?: string; definition?: unknown }) {
    const r = this.parse(input);
    // Check folders even while other errors remain, so the editor can flag the field right away.
    const shape = r.def ?? (input.definition && typeof input.definition === "object" ? input.definition as WorkflowDef : undefined);
    if (shape) { try { r.diagnostics.push(...this.folderWarnings(shape)); } catch { /* malformed; other diagnostics cover it */ } }
    return { valid: !hasErrors(r.diagnostics), diagnostics: r.diagnostics, definition: r.def, yaml: r.def ? r.yaml : undefined };
  }

  /** Working directories that don't exist yet: fine to save, but every step there would fail. */
  private folderWarnings(def: WorkflowDef): Diagnostic[] {
    const out: Diagnostic[] = [];
    const seen = new Set<string>();
    const check = (dir: string | undefined, path: (string | number)[]) => {
      if (typeof dir !== "string" || !dir || seen.has(dir) || !dir.startsWith("/")) return;
      seen.add(dir);
      if (!existsSync(dir)) out.push({ severity: "warning", code: "working_dir_missing", message: `folder ${dir} does not exist on this machine, so steps that use it will fail`, path });
    };
    check(def.defaults?.workingDirectory, ["defaults", "workingDirectory"]);
    for (const [k, st] of Object.entries(def.steps ?? {})) check(st?.workingDirectory, ["steps", k, "workingDirectory"]);
    return out;
  }

  createWorkflow(input: { yaml?: string; definition?: unknown }) {
    const r = this.parse(input);
    if (!r.def || hasErrors(r.diagnostics)) throw new ApiError(422, "invalid_workflow", "workflow has errors", r.diagnostics);
    r.diagnostics.push(...this.folderWarnings(r.def));
    const id = r.def.metadata.id && /^[A-Za-z0-9_-]{1,64}$/.test(r.def.metadata.id) ? r.def.metadata.id : newId("wf");
    if (q.get(this.db, "SELECT 1 FROM workflows WHERE id=? AND deleted_at IS NULL", id)) throw conflict(`workflow ${id} already exists`);
    const now = Date.now();
    tx(this.db, () => {
      q.run(this.db, "DELETE FROM workflows WHERE id=? AND deleted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM runs WHERE workflow_id=?)", id, id);
      if (q.get(this.db, "SELECT 1 FROM workflows WHERE id=?", id)) {
        q.run(this.db, "UPDATE workflows SET deleted_at=NULL, name=?, updated_at=? WHERE id=?", r.def!.metadata.name, now, id);
      } else {
        // A new workflow with schedules starts with them off, so nothing fires before the user reviews it.
        const hasSchedule = (r.def!.triggers ?? []).some((t) => t.type === "schedule");
        q.run(this.db, "INSERT INTO workflows(id,name,enabled,created_at,updated_at) VALUES (?,?,?,?,?)", id, r.def!.metadata.name, hasSchedule ? 0 : 1, now, now);
      }
      this.addRevision(id, r.def!, r.yaml);
    });
    this.events.emitEvent("workflow.updated", { workflowId: id });
    return { workflow: this.getWorkflow(id), diagnostics: r.diagnostics };
  }

  private addRevision(workflowId: string, def: WorkflowDef, yaml: string): string {
    const seq = (q.get<{ s: number | null }>(this.db, "SELECT MAX(seq) s FROM revisions WHERE workflow_id=?", workflowId)?.s ?? 0) + 1;
    const id = newId("rev");
    q.run(this.db, "INSERT INTO revisions(id,workflow_id,seq,hash,yaml,def_json,created_at) VALUES (?,?,?,?,?,?,?)",
      id, workflowId, seq, contentHash(def), yaml, JSON.stringify(def), Date.now());
    q.run(this.db, "UPDATE workflows SET current_revision_id=?, name=?, updated_at=? WHERE id=?", id, def.metadata.name, Date.now(), workflowId);
    return id;
  }

  updateWorkflow(id: string, input: { yaml?: string; definition?: unknown }, ifMatch?: string) {
    const wf = this.wfRow(id);
    if (ifMatch && ifMatch !== wf.current_revision_id) throw conflict("workflow was changed elsewhere; reload to see the latest", { currentRevision: wf.current_revision_id });
    const r = this.parse(input);
    if (!r.def || hasErrors(r.diagnostics)) throw new ApiError(422, "invalid_workflow", "workflow has errors", r.diagnostics);
    r.diagnostics.push(...this.folderWarnings(r.def));
    const cur = q.get<{ hash: string; yaml: string }>(this.db, "SELECT hash, yaml FROM revisions WHERE id=?", wf.current_revision_id);
    // Layout-only edits replace the yaml of the current revision without creating a new one.
    if (cur && cur.hash === contentHash(r.def)) {
      q.run(this.db, "UPDATE revisions SET yaml=?, def_json=? WHERE id=?", r.yaml, JSON.stringify(r.def), wf.current_revision_id);
      this.defCache.delete(wf.current_revision_id!);
    } else {
      tx(this.db, () => this.addRevision(id, r.def!, r.yaml));
    }
    this.events.emitEvent("workflow.updated", { workflowId: id });
    return { workflow: this.getWorkflow(id), diagnostics: r.diagnostics };
  }

  setWorkflowEnabled(id: string, enabled: boolean) {
    this.wfRow(id);
    q.run(this.db, "UPDATE workflows SET enabled=?, updated_at=? WHERE id=?", enabled ? 1 : 0, Date.now(), id);
    this.events.emitEvent("workflow.updated", { workflowId: id });
    return this.getWorkflow(id);
  }

  deleteWorkflow(id: string) {
    this.wfRow(id);
    const activeRuns = q.get<{ n: number }>(this.db, "SELECT COUNT(*) n FROM runs WHERE workflow_id=? AND status NOT IN ('succeeded','failed','canceled')", id)!.n;
    if (activeRuns) throw conflict(`workflow has ${activeRuns} active run(s); cancel them first`);
    q.run(this.db, "UPDATE workflows SET deleted_at=? WHERE id=?", Date.now(), id);
    this.events.emitEvent("workflow.deleted", { workflowId: id });
  }

  private wfRow(id: string) {
    const r = q.get<{ id: string; name: string; current_revision_id: string | null; enabled: number; created_at: number; updated_at: number }>(
      this.db, "SELECT * FROM workflows WHERE id=? AND deleted_at IS NULL", id);
    if (!r) throw notFound(`workflow ${id}`);
    return r;
  }

  def(revisionId: string): WorkflowDef {
    let d = this.defCache.get(revisionId);
    if (!d) {
      const r = q.get<{ def_json: string }>(this.db, "SELECT def_json FROM revisions WHERE id=?", revisionId);
      if (!r) throw notFound("revision");
      d = JSON.parse(r.def_json) as WorkflowDef;
      this.defCache.set(revisionId, d);
    }
    return d;
  }

  getWorkflow(id: string) {
    const w = this.wfRow(id);
    const rev = q.get<{ id: string; seq: number; yaml: string; hash: string; created_at: number }>(this.db, "SELECT id, seq, yaml, hash, created_at FROM revisions WHERE id=?", w.current_revision_id);
    const def = rev ? this.def(rev.id) : undefined;
    return {
      id: w.id, name: w.name, enabled: !!w.enabled, createdAt: w.created_at, updatedAt: w.updated_at,
      revision: rev ? { id: rev.id, seq: rev.seq, hash: rev.hash, createdAt: rev.created_at } : null,
      yaml: rev?.yaml ?? "", definition: def,
      lastRun: this.runSummary(q.get<RunRow>(this.db, "SELECT * FROM runs WHERE workflow_id=? ORDER BY created_at DESC LIMIT 1", id)),
      activeRuns: q.get<{ n: number }>(this.db, "SELECT COUNT(*) n FROM runs WHERE workflow_id=? AND status NOT IN ('succeeded','failed','canceled')", id)!.n,
    };
  }

  listWorkflows() {
    return q.all<{ id: string }>(this.db, "SELECT id FROM workflows WHERE deleted_at IS NULL ORDER BY updated_at DESC").map((r) => {
      const w = this.getWorkflow(r.id);
      return { ...w, yaml: undefined };
    });
  }

  revisions(id: string) {
    this.wfRow(id);
    return q.all<{ id: string; seq: number; hash: string; created_at: number }>(this.db, "SELECT id, seq, hash, created_at FROM revisions WHERE workflow_id=? ORDER BY seq DESC", id)
      .map((r) => ({ id: r.id, seq: r.seq, hash: r.hash, createdAt: r.created_at }));
  }

  revisionYaml(revisionId: string) {
    const r = q.get<{ yaml: string }>(this.db, "SELECT yaml FROM revisions WHERE id=?", revisionId);
    if (!r) throw notFound("revision");
    return r.yaml;
  }

  // ───────────────────────── runs ─────────────────────────
  startRun(workflowId: string, o: { triggerId?: string; inputs?: Record<string, unknown>; requestId?: string; triggerType?: "manual" | "schedule" } = {}) {
    const wf = this.wfRow(workflowId);
    if (!wf.current_revision_id) throw conflict("workflow has no revision");
    if (o.requestId !== undefined && (typeof o.requestId !== "string" || o.requestId.length > 200)) throw invalid("requestId must be a string up to 200 chars");
    if (o.requestId) {
      const ex = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE workflow_id=? AND request_id=?", workflowId, o.requestId);
      if (ex) return { run: this.getRun(ex.id), deduped: true };
    }
    const def = this.def(wf.current_revision_id);
    const triggerType = o.triggerType ?? "manual";
    let trigger = (def.triggers ?? []).find((t) => (o.triggerId ? t.id === o.triggerId : t.type === triggerType));
    if (o.triggerId && !trigger) throw invalid(`unknown trigger '${o.triggerId}'`);
    if (!trigger && triggerType === "manual") trigger = { id: "manual", type: "manual" };
    if (!trigger) throw invalid("no trigger");
    let inputs: Record<string, unknown> = {};
    if (trigger.type === "manual") {
      const v = validateInputs(trigger as ManualTrigger, o.inputs ?? {});
      if (v.errors.length) throw new ApiError(422, "invalid_inputs", v.errors.map((e) => `${e.name}: ${e.message}`).join("; "), v.errors);
      inputs = v.values;
    } else inputs = { ...(trigger.inputs ?? {}) };
    if (this.safeMode && triggerType === "schedule") throw conflict("safe mode: schedules are paused");
    const runId = newId("run");
    const now = Date.now();
    const settings = this.settings();
    tx(this.db, () => {
      q.run(this.db, `INSERT INTO runs(id,workflow_id,revision_id,trigger_id,trigger_type,request_id,inputs_json,status,created_at,started_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, runId, workflowId, wf.current_revision_id, trigger!.id, trigger!.type, o.requestId ?? null,
        JSON.stringify(inputs), "running", now, now);
      for (const stepId of Object.keys(def.steps)) {
        const rs = resolveStep(def, stepId, settings.defaults);
        q.run(this.db, "INSERT INTO step_runs(id,run_id,step_id,status,harness) VALUES (?,?,?,?,?)",
          newId("sr"), runId, stepId, rs.dependsOn.length ? "waiting_deps" : "ready", rs.harness);
        if (!rs.dependsOn.length) q.run(this.db, "UPDATE step_runs SET ready_at=? WHERE run_id=? AND step_id=?", now, runId, stepId);
      }
    });
    const title = renderTemplate(def.taskTitle ?? def.metadata.name, { inputs, run: { id: runId } });
    this.tasks.seed(runId, title, def.metadata.name, inputs);
    this.events.emitEvent("run.created", { runId, workflowId }, runId);
    this.queueTick();
    return { run: this.getRun(runId), deduped: false };
  }

  private runSummary(r: RunRow | undefined) {
    if (!r) return null;
    const counts = q.all<{ status: string; n: number }>(this.db, "SELECT status, COUNT(*) n FROM step_runs WHERE run_id=? GROUP BY status", r.id);
    const openInterventions = q.get<{ n: number }>(this.db, "SELECT COUNT(*) n FROM interventions WHERE run_id=? AND status='open'", r.id)!.n;
    return {
      id: r.id, workflowId: r.workflow_id, revisionId: r.revision_id, triggerId: r.trigger_id, triggerType: r.trigger_type,
      requestId: r.request_id, inputs: JSON.parse(r.inputs_json), status: r.paused && r.status === "running" ? "paused" : r.status,
      paused: !!r.paused, error: r.error, createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at,
      stepCounts: Object.fromEntries(counts.map((c) => [c.status, c.n])), openInterventions,
    };
  }

  listRuns(f: { workflowId?: string; status?: string; limit?: number; before?: string } = {}) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.workflowId) { where.push("workflow_id=?"); args.push(f.workflowId); }
    if (f.status === "active") where.push("status NOT IN ('succeeded','failed','canceled')");
    else if (f.status) { where.push("status=?"); args.push(f.status); }
    if (f.before) { where.push("id < ?"); args.push(f.before); }
    const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
    const rows = q.all<RunRow>(this.db, `SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, ...args, limit);
    const names = new Map(q.all<{ id: string; name: string }>(this.db, "SELECT id, name FROM workflows").map((w) => [w.id, w.name]));
    return rows.map((r) => ({ ...this.runSummary(r)!, workflowName: names.get(r.workflow_id) ?? r.workflow_id }));
  }

  getRun(id: string) {
    const r = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE id=?", id);
    if (!r) throw notFound(`run ${id}`);
    const def = this.def(r.revision_id);
    const settings = this.settings();
    const steps = q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", id).map((s) => {
      const rs = def.steps[s.step_id] ? this.resolveIn(def, s.step_id, settings.defaults, id) : undefined;
      const attempts = q.all<Record<string, unknown>>(this.db, "SELECT * FROM attempts WHERE step_run_id=? ORDER BY n", s.id).map((a) => ({
        id: a.id, n: a.n, status: a.status, exitCode: a.exit_code, error: a.error, errorCode: a.error_code,
        sessionRef: a.session_ref, startedAt: a.started_at, endedAt: a.ended_at,
      }));
      return {
        id: s.id, stepId: s.step_id, name: rs?.name ?? s.step_id, status: s.status, held: !!s.held, harness: s.harness,
        attemptCount: s.attempt_count, nextRetryAt: s.next_retry_at, error: s.error, errorCode: s.error_code,
        sessionRef: s.session_ref, outputs: s.outputs_json ? JSON.parse(s.outputs_json) : null,
        startedAt: s.started_at, endedAt: s.ended_at, dependsOn: rs?.dependsOn ?? [], attempts,
        workingDirectory: rs?.workingDirectory ?? null, inWorkspace: !!rs && rs.workingDirectory === this.workspace(id),
        nativeCommand: s.session_ref && rs ? this.adapters[s.harness]?.nativeCommand(s.session_ref, rs.workingDirectory) ?? null : null,
      };
    });
    const order = Object.keys(def.steps);
    steps.sort((a, b) => order.indexOf(a.stepId) - order.indexOf(b.stepId));
    const wf = q.get<{ name: string }>(this.db, "SELECT name FROM workflows WHERE id=?", r.workflow_id);
    return {
      ...this.runSummary(r)!, workflowName: wf?.name ?? r.workflow_id, definition: def, steps,
      interventions: this.listInterventions({ runId: id }),
      taskVersion: this.tasks.latestVersion(id),
    };
  }

  private run_(id: string): RunRow {
    const r = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE id=?", id);
    if (!r) throw notFound(`run ${id}`);
    return r;
  }

  private step_(runId: string, stepId: string): StepRow {
    const s = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=? AND step_id=?", runId, stepId);
    if (!s) throw notFound(`step ${stepId}`);
    return s;
  }

  private setRun(id: string, fields: Partial<Record<keyof RunRow, unknown>>) {
    const keys = Object.keys(fields);
    q.run(this.db, `UPDATE runs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`, ...keys.map((k) => (fields as Record<string, unknown>)[k]), id);
    this.events.emitEvent("run.updated", { runId: id, ...fields }, id);
  }

  private setStep(sr: StepRow, fields: Partial<Record<keyof StepRow, unknown>>) {
    const keys = Object.keys(fields);
    q.run(this.db, `UPDATE step_runs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`, ...keys.map((k) => (fields as Record<string, unknown>)[k]), sr.id);
    this.events.emitEvent("step.updated", { runId: sr.run_id, stepId: sr.step_id, ...fields }, sr.run_id);
  }

  cancelRun(id: string) {
    const r = this.run_(id);
    if (TERMINAL_RUN.includes(r.status)) return this.getRun(id);
    tx(this.db, () => {
      this.setRun(id, { status: "canceling", paused: 0 });
      for (const s of q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", id)) {
        if (!ACTIVE_STEP.includes(s.status) && !TERMINAL_STEP.includes(s.status)) this.setStep(s, { status: "canceled", ended_at: Date.now() });
      }
    });
    for (const a of this.active.values()) if (a.runId === id) { a.abortReason = "canceled"; a.abort.abort(); }
    this.queueTick();
    return this.getRun(id);
  }

  pauseRun(id: string) {
    const r = this.run_(id);
    if (r.status !== "running") throw conflict(`run is ${r.status}`);
    this.setRun(id, { paused: 1 });
    return this.getRun(id);
  }

  resumeRun(id: string) {
    const r = this.run_(id);
    if (r.status === "interrupted") {
      for (const s of q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=? AND status='interrupted'", id)) this.retryStep(id, s.step_id);
      return this.getRun(id);
    }
    if (r.status !== "running") throw conflict(`run is ${r.status}`);
    this.setRun(id, { paused: 0 });
    this.queueTick();
    return this.getRun(id);
  }

  /** Re-run a step that ended badly; downstream steps that were blocked by it are reset too. */
  retryStep(runId: string, stepId: string) {
    const r = this.run_(runId);
    if (r.status === "canceling") throw conflict("run is canceling");
    const s = this.step_(runId, stepId);
    if (!["failed", "failed_inputs", "canceled", "interrupted", "blocked"].includes(s.status)) throw conflict(`step is ${s.status}`);
    const def = this.def(r.revision_id);
    tx(this.db, () => {
      const down = downstreamOf(def, stepId);
      for (const d of [stepId, ...down]) {
        const sr = this.step_(runId, d);
        if (d !== stepId && !["blocked", "canceled", "failed_inputs", "interrupted"].includes(sr.status)) continue;
        this.setStep(sr, { status: "waiting_deps", error: null, error_code: null, next_retry_at: null, ended_at: null, ...(d === stepId ? { retry_base: sr.attempt_count } : {}) });
      }
      if (r.status !== "running") this.setRun(runId, { status: "running", ended_at: null, error: null });
    });
    this.queueTick();
    return this.getRun(runId);
  }

  holdStep(runId: string, stepId: string, held: boolean) {
    const s = this.step_(runId, stepId);
    if (TERMINAL_STEP.includes(s.status)) throw conflict(`step is ${s.status}`);
    this.setStep(s, { held: held ? 1 : 0 });
    this.queueTick();
    return this.getRun(runId);
  }

  // ───────────────────────── interventions ─────────────────────────
  listInterventions(f: { runId?: string; status?: string } = {}) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.runId) { where.push("i.run_id=?"); args.push(f.runId); }
    if (f.status) { where.push("i.status=?"); args.push(f.status); }
    return q.all<Record<string, unknown>>(this.db, `SELECT i.*, s.step_id, w.name workflow_name FROM interventions i
      JOIN step_runs s ON s.id=i.step_run_id JOIN runs r ON r.id=i.run_id JOIN workflows w ON w.id=r.workflow_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY i.created_at DESC LIMIT 500`, ...args).map((i) => ({
      id: i.id, runId: i.run_id, stepId: i.step_id, attemptId: i.attempt_id, kind: i.kind, status: i.status, title: i.title,
      workflowName: i.workflow_name, payload: JSON.parse(i.payload_json as string),
      response: i.response_json ? JSON.parse(i.response_json as string) : null,
      createdAt: i.created_at, expiresAt: i.expires_at, resolvedAt: i.resolved_at,
    }));
  }

  respondIntervention(id: string, answer: InterventionAnswer) {
    const i = q.get<{ id: string; status: string; attempt_id: string; step_run_id: string; run_id: string; kind: string }>(this.db, "SELECT * FROM interventions WHERE id=?", id);
    if (!i) throw notFound("intervention");
    if (i.status !== "open") throw conflict(`intervention is ${i.status}`);
    if (!["allow", "deny", "answer", "cancel"].includes(answer?.decision)) throw invalid("decision must be allow, deny, answer or cancel");
    if (answer.decision === "answer" && typeof answer.text !== "string") throw invalid("answer needs text");
    if (i.kind === "approval" && answer.decision === "answer") throw invalid("a permission request takes allow or deny, not a text answer");
    if (i.kind === "question" && (answer.decision === "allow" || answer.decision === "deny")) throw invalid("a question takes a text answer");
    if (answer.text !== undefined && (typeof answer.text !== "string" || answer.text.length > 20_000)) throw invalid("text must be a string up to 20,000 characters");
    const a = this.active.get(i.attempt_id);
    const resolver = a?.pending.get(id);
    if (!a || !resolver) {
      q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE id=?", Date.now(), id);
      this.events.emitEvent("intervention.updated", { interventionId: id, status: "orphaned" }, i.run_id);
      throw conflict("the step that asked is no longer running");
    }
    this.closeIntervention(i, a, answer, "resolved");
    return this.listInterventions({ runId: i.run_id }).find((x) => x.id === id);
  }

  private closeIntervention(i: { id: string; run_id: string; step_run_id: string; attempt_id: string }, a: ActiveAttempt, answer: InterventionAnswer, status: string) {
    q.run(this.db, "UPDATE interventions SET status=?, response_json=?, resolved_at=? WHERE id=?", status, JSON.stringify(answer), Date.now(), i.id);
    this.events.emitEvent("intervention.updated", { interventionId: i.id, status }, i.run_id);
    const resolver = a.pending.get(i.id);
    a.pending.delete(i.id);
    if (!a.pending.size && answer.decision !== "cancel") {
      const sr = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", i.step_run_id)!;
      if (sr.status === "awaiting_intervention") this.setStep(sr, { status: "running" });
      q.run(this.db, "UPDATE attempts SET status='running' WHERE id=? AND status='waiting'", i.attempt_id);
    }
    if (answer.decision === "cancel") { a.abortReason = "intervention_canceled"; a.abort.abort(); }
    resolver?.(answer);
  }

  private checkInterventionTimeouts() {
    const now = Date.now();
    for (const i of q.all<{ id: string; run_id: string; step_run_id: string; attempt_id: string; payload_json: string }>(
      this.db, "SELECT * FROM interventions WHERE status='open' AND expires_at IS NOT NULL AND expires_at <= ?", now)) {
      const a = this.active.get(i.attempt_id);
      if (!a) { q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE id=?", now, i.id); continue; }
      const onTimeout = JSON.parse(i.payload_json).onTimeout ?? "fail";
      this.closeIntervention(i, a, { decision: onTimeout === "cancel" ? "cancel" : "deny", text: "timed out" }, "expired");
    }
  }

  // ───────────────────────── scheduler ─────────────────────────
  queueTick() {
    if (this.tickQueued || this.stopped) return;
    this.tickQueued = true;
    setImmediate(() => { this.tickQueued = false; this.tick(); });
  }

  tick() {
    if (this.stopped) return;
    try {
      this.checkInterventionTimeouts();
      const runs = q.all<RunRow>(this.db, "SELECT * FROM runs WHERE status IN ('running','canceling') ORDER BY created_at");
      for (const r of runs) this.advance(r);
      if (!this.safeMode) this.dispatch();
    } catch (e) {
      console.error("[oridagd] tick error", e);
    }
  }

  /** Move steps through dependency states and finish runs. */
  private advance(r: RunRow) {
    const def = this.def(r.revision_id);
    const steps = q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", r.id);
    const byId = new Map(steps.map((s) => [s.step_id, s]));
    const now = Date.now();
    let changed = true;
    while (changed && r.status === "running") {
      changed = false;
      for (const s of steps) {
        if (s.status === "waiting_deps") {
          const deps = (def.steps[s.step_id]?.dependsOn ?? []).map((d) => byId.get(d)!);
          if (deps.some((d) => d && BAD_STEP.includes(d.status))) {
            const bad = deps.find((d) => BAD_STEP.includes(d.status))!;
            this.setStep(s, { status: "blocked", error: `upstream step '${bad.step_id}' ${bad.status === "blocked" ? "was blocked" : bad.status.replace("_", " ")}`, ended_at: now });
            s.status = "blocked"; changed = true;
          } else if (deps.every((d) => d?.status === "succeeded")) {
            this.setStep(s, { status: "ready", ready_at: now });
            s.status = "ready"; changed = true;
          }
        } else if (s.status === "retry_wait" && (s.next_retry_at ?? 0) <= now) {
          this.setStep(s, { status: "ready", ready_at: now, next_retry_at: null });
          s.status = "ready";
        }
      }
    }
    const hasActive = steps.some((s) => ACTIVE_STEP.includes(s.status)) || [...this.active.values()].some((a) => a.runId === r.id);
    if (r.status === "canceling") {
      if (!hasActive) this.setRun(r.id, { status: "canceled", ended_at: now });
      return;
    }
    if (hasActive) return;
    if (steps.some((s) => ["waiting_deps", "ready", "retry_wait"].includes(s.status))) return;
    if (steps.some((s) => s.status === "interrupted")) {
      if (r.status !== "interrupted") this.setRun(r.id, { status: "interrupted" });
      return;
    }
    const failed = steps.filter((s) => s.status !== "succeeded");
    if (!failed.length) this.setRun(r.id, { status: "succeeded", ended_at: now, paused: 0 });
    else {
      const first = failed.find((s) => s.status !== "blocked") ?? failed[0];
      this.setRun(r.id, { status: "failed", ended_at: now, paused: 0, error: `step '${first.step_id}' ${first.status.replace("_", " ")}${first.error ? `: ${first.error}` : ""}` });
    }
  }

  private dispatch() {
    const settings = this.settings();
    const ready = q.all<StepRow & { workflow_id: string; revision_id: string; inputs_json: string }>(this.db,
      `SELECT s.*, r.workflow_id, r.revision_id, r.inputs_json FROM step_runs s JOIN runs r ON r.id=s.run_id
       WHERE s.status='ready' AND s.held=0 AND r.status='running' AND r.paused=0 ORDER BY s.ready_at, s.id`);
    for (const s of ready) {
      if (this.active.size >= settings.maxConcurrent) return;
      const def = this.def(s.revision_id);
      if (!def.steps[s.step_id]) continue;
      const rs = this.resolveIn(def, s.step_id, settings.defaults, s.run_id);
      const act = [...this.active.values()];
      if (act.filter((a) => a.harness === rs.harness).length >= settings.perHarness) continue;
      if (act.filter((a) => a.workflowId === s.workflow_id && a.stepId === s.step_id).length >= rs.concurrency) continue;
      // kiro-cli keeps per-directory state; never run two in the same folder at once.
      if (rs.harness === "kiro" && act.some((a) => a.harness === "kiro" && a.cwd === rs.workingDirectory)) continue;
      this.launch(s, def, rs, JSON.parse(s.inputs_json));
    }
  }

  private launch(s: StepRow & { workflow_id: string }, def: WorkflowDef, rs: ResolvedStep, inputs: Record<string, unknown>) {
    const now = Date.now();
    const adapter = this.adapters[rs.harness];
    // Pre-flight checks that fail the step without spending an attempt.
    const pre = this.preflight(s, rs, adapter);
    if (pre) {
      this.setStep(s, { status: pre.code === "failed_inputs" ? "failed_inputs" : "failed", error: pre.message, error_code: pre.code, ended_at: now });
      this.queueTick();
      return;
    }
    const attemptId = newId("att");
    const n = s.attempt_count + 1;
    const nonce = randomBytes(12).toString("hex");
    const logFile = join(this.logsDir, s.run_id, `${attemptId}.log`);
    tx(this.db, () => {
      q.run(this.db, `INSERT INTO attempts(id,step_run_id,run_id,n,status,epoch,nonce,log_path,started_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        attemptId, s.id, s.run_id, n, "launching", n, nonce, logFile, now);
      this.setStep(s, { status: "running", attempt_count: n, started_at: s.started_at ?? now, error: null, error_code: null });
    });
    const a: ActiveAttempt = {
      attemptId, runId: s.run_id, stepRunId: s.id, stepId: s.step_id, workflowId: s.workflow_id,
      harness: rs.harness, cwd: rs.workingDirectory, abort: new AbortController(), pending: new Map(),
    };
    this.active.set(attemptId, a);
    this.events.emitEvent("attempt.updated", { runId: s.run_id, stepId: s.step_id, attemptId, n, status: "launching" }, s.run_id);
    void this.execute(a, s, def, rs, inputs, n, nonce, logFile).catch((e) => console.error("[oridagd] attempt crashed", e));
  }

  private preflight(s: StepRow, rs: ResolvedStep, adapter: Adapter | undefined): { code: string; message: string } | null {
    if (!adapter) return { code: "harness_unknown", message: `no adapter for harness '${rs.harness}'` };
    if (rs.workingDirectory === this.workspace(s.run_id)) mkdirSync(rs.workingDirectory, { recursive: true });
    if (!existsSync(rs.workingDirectory)) return { code: "working_directory_missing", message: `working directory ${rs.workingDirectory} does not exist` };
    if (rs.trust === "ask" && !adapter.supportsAsk) return { code: "trust_unsupported", message: `${adapter.label} cannot ask for approval` };
    const upstreamOutputs = new Map<string, Record<string, { file: string; digest: string | null }>>();
    for (const [name, b] of Object.entries(rs.inputs)) {
      const [from, out] = b.from.split(".");
      if (!upstreamOutputs.has(from)) {
        const up = q.get<{ outputs_json: string | null }>(this.db, "SELECT outputs_json FROM step_runs WHERE run_id=? AND step_id=?", s.run_id, from);
        upstreamOutputs.set(from, up?.outputs_json ? JSON.parse(up.outputs_json) : {});
      }
      const rec = upstreamOutputs.get(from)![out];
      const required = b.required !== false;
      if (!rec || rec.digest === null) {
        if (required) return { code: "failed_inputs", message: `input '${name}' (${b.from}) was not produced` };
        continue;
      }
      const cur = this.tasks.outputDigest(s.run_id, rec.file);
      if (cur !== rec.digest && required) return { code: "failed_inputs", message: `input '${name}' (${rec.file}) changed or disappeared after '${from}' finished` };
    }
    return null;
  }

  private buildPrompt(runId: string, def: WorkflowDef, rs: ResolvedStep, inputs: Record<string, unknown>, taskDir: string): string {
    const body = renderTemplate(rs.prompt, { inputs, run: { id: runId } });
    const taskFile = join(taskDir, "TASK.md");
    const content = existsSync(taskFile) ? readFileSync(taskFile, "utf8") : "";
    const lines = [
      `You are running step "${rs.name}" of the Oridag workflow "${def.metadata.name}" (run ${runId}).`,
      ...(rs.workingDirectory === this.workspace(runId)
        ? [`No project folder is set for this step, so you are working in a folder created for this run (${rs.workingDirectory}). Other steps of this run share it.`] : []),
      `The shared task folder for this run is: ${taskDir}`,
      `- TASK.md holds the run's shared context: what earlier steps did and decided. Read it first.`,
      `- When you finish, append a section to TASK.md titled "### ${rs.name}" with what you did, key decisions, and any files you produced. Do not rewrite other sections.`,
      `- Put files meant for later steps in ${join(taskDir, "artifacts")}/.`,
    ];
    const outs = Object.entries(rs.outputs);
    if (outs.length) {
      lines.push("Required outputs (write these files, relative to the task folder):");
      for (const [k, o] of outs) lines.push(`- ${k}: ${o.file}${o.required === false ? " (optional)" : ""}`);
    }
    const ins = Object.entries(rs.inputs);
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
    lines.push("", "Your instructions for this step:", "", body);
    return lines.join("\n");
  }

  private async execute(a: ActiveAttempt, s: StepRow, def: WorkflowDef, rs: ResolvedStep, inputs: Record<string, unknown>, n: number, nonce: string, logFile: string) {
    const adapter = this.adapters[rs.harness]!;
    const taskDir = this.tasks.prepareAttempt(s.run_id, a.attemptId);
    const eventsFile = logFile.replace(/\.log$/, ".events.jsonl");
    mkdirSync(join(this.logsDir, s.run_id), { recursive: true });
    let lastActivity = Date.now();
    let timedOut: string | undefined;
    const overall = setTimeout(() => { timedOut = "timeout"; a.abortReason = "timeout"; a.abort.abort(); }, rs.timeoutMs);
    const idle = setInterval(() => {
      if (a.pending.size) { lastActivity = Date.now(); return; }
      if (Date.now() - lastActivity > rs.idleTimeoutMs) { timedOut = "idle_timeout"; a.abortReason = "idle_timeout"; a.abort.abort(); }
    }, Math.min(1000, Math.max(50, rs.idleTimeoutMs / 4)));
    const record = (ev: AttemptEvent) => {
      lastActivity = Date.now();
      const text = redact(ev.text.length > 20_000 ? ev.text.slice(0, 20_000) + "…" : ev.text);
      const line = { ts: Date.now(), ...ev, text };
      try { appendFileSync(eventsFile, JSON.stringify(line) + "\n"); } catch { /* disk issues should not kill the attempt */ }
      this.events.emitEphemeral("attempt.output", { runId: s.run_id, stepId: s.step_id, attemptId: a.attemptId, event: line }, s.run_id);
    };
    const fenced = () => q.get<{ status: string }>(this.db, "SELECT status FROM attempts WHERE id=?", a.attemptId)?.status;
    let result;
    try {
      const prompt = this.buildPrompt(s.run_id, def, rs, inputs, taskDir);
      record({ kind: "status", text: rs.workingDirectory === this.workspace(s.run_id)
        ? `Starting ${adapter.label} in this run's workspace (${rs.workingDirectory})` : `Starting ${adapter.label} in ${rs.workingDirectory}` });
      result = await adapter.run({
        attemptId: a.attemptId, attemptNumber: n, nonce, prompt, cwd: rs.workingDirectory, taskDir, model: rs.model, trust: rs.trust, timeoutMs: rs.timeoutMs,
        logFile, signal: a.abort.signal,
        env: {
          ORIDAG_TASK_DIR: taskDir, ORIDAG_RUN_ID: s.run_id, ORIDAG_STEP_ID: s.step_id, ORIDAG_ATTEMPT: String(n),
          ORIDAG_ATTEMPT_NONCE: nonce,
        },
        onEvent: record,
        onSpawn: (pid) => {
          void processStart(pid).then((start) => {
            q.run(this.db, "UPDATE attempts SET pid=?, pid_start=?, status=CASE WHEN status='launching' THEN 'running' ELSE status END WHERE id=?", pid, start, a.attemptId);
            this.events.emitEvent("attempt.updated", { runId: s.run_id, stepId: s.step_id, attemptId: a.attemptId, status: "running" }, s.run_id);
          });
        },
        onSession: (ref) => {
          q.run(this.db, "UPDATE attempts SET session_ref=? WHERE id=?", ref, a.attemptId);
          const sr = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", s.id)!;
          this.setStep(sr, { session_ref: ref });
        },
        ask: (ask) => this.ask(a, s, rs, ask),
      });
    } catch (e) {
      result = { ok: false, exitCode: null, errorCode: "adapter_error", error: (e as Error).message };
    } finally {
      clearTimeout(overall);
      clearInterval(idle);
    }
    // Close any interventions still open for this attempt.
    for (const id of a.pending.keys()) {
      q.run(this.db, "UPDATE interventions SET status='canceled', resolved_at=? WHERE id=? AND status='open'", Date.now(), id);
      this.events.emitEvent("intervention.updated", { interventionId: id, status: "canceled" }, s.run_id);
    }
    a.pending.clear();
    this.active.delete(a.attemptId);

    // Epoch fence: recovery or a newer attempt may have taken over.
    const st = fenced();
    if (!st || !["launching", "running", "waiting"].includes(st)) { this.tasks.discardAttempt(s.run_id, a.attemptId); this.queueTick(); return; }

    const reason = a.abortReason;
    if (timedOut) { result = { ...result, ok: false, errorCode: timedOut, error: timedOut === "timeout" ? `step exceeded its ${fmtMs(rs.timeoutMs)} timeout` : `no output for ${fmtMs(rs.idleTimeoutMs)}` }; }
    else if (reason === "canceled" || reason === "intervention_canceled") result = { ...result, ok: false, errorCode: "canceled", error: reason === "canceled" ? "canceled" : "canceled from an intervention" };
    else if (reason === "daemon_stopped") result = { ...result, ok: false, errorCode: "interrupted", error: "Oridag stopped while the step was running" };

    const label = `${rs.name} (attempt ${n})`;
    let merge;
    try { merge = this.tasks.mergeAttempt(s.run_id, a.attemptId, label, result.ok); } catch (e) { record({ kind: "stderr", text: `task merge failed: ${(e as Error).message}` }); }
    if (merge?.version) this.events.emitEvent("task.updated", { runId: s.run_id, version: merge.version, by: s.step_id, conflicts: merge.conflicts }, s.run_id);

    let outputs: Record<string, { file: string; digest: string | null }> | null = null;
    if (result.ok) {
      outputs = {};
      const missing: string[] = [];
      for (const [k, o] of Object.entries(rs.outputs)) {
        const digest = this.tasks.outputDigest(s.run_id, o.file);
        outputs[k] = { file: o.file, digest };
        if (digest === null && o.required !== false) missing.push(o.file);
      }
      if (missing.length) result = { ...result, ok: false, errorCode: "missing_output", error: `required output not written: ${missing.join(", ")}` };
    }
    const now = Date.now();
    const attemptStatus = result.ok ? "exited_ok" : result.errorCode === "canceled" ? "canceled" : result.errorCode === "interrupted" ? "lost" : "exited_error";
    tx(this.db, () => {
      q.run(this.db, "UPDATE attempts SET status=?, exit_code=?, error=?, error_code=?, session_ref=COALESCE(?, session_ref), ended_at=? WHERE id=?",
        attemptStatus, result.exitCode, result.error ?? null, result.errorCode ?? null, result.sessionRef ?? null, now, a.attemptId);
      const sr = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", s.id)!;
      const run = this.run_(s.run_id);
      if (result.ok) {
        this.setStep(sr, { status: "succeeded", outputs_json: JSON.stringify(outputs), ended_at: now, session_ref: result.sessionRef ?? sr.session_ref });
      } else if (result.errorCode === "canceled" || run.status === "canceling") {
        this.setStep(sr, { status: "canceled", error: result.error ?? "canceled", error_code: "canceled", ended_at: now });
      } else if (result.errorCode === "interrupted") {
        this.setStep(sr, { status: rs.idempotent ? "ready" : "interrupted", error: result.error, error_code: "interrupted", ready_at: now });
      } else {
        const retryable = !["permission_denied", "harness_missing", "auth_required", "out_of_credit"].includes(result.errorCode ?? "");
        const k = n - sr.retry_base;
        if (retryable && k <= rs.retry.max) {
          const delay = Math.min(rs.retry.maxMs, rs.retry.initialMs * Math.pow(rs.retry.factor, k - 1));
          this.setStep(sr, { status: "retry_wait", next_retry_at: now + delay, error: result.error, error_code: result.errorCode });
        } else {
          this.setStep(sr, { status: "failed", error: result.error, error_code: result.errorCode, ended_at: now });
        }
      }
    });
    this.events.emitEvent("attempt.updated", { runId: s.run_id, stepId: s.step_id, attemptId: a.attemptId, status: attemptStatus, error: result.error }, s.run_id);
    record({ kind: "status", text: result.ok ? "Finished" : `Ended: ${result.error ?? result.errorCode}` });
    this.queueTick();
  }

  private ask(a: ActiveAttempt, s: StepRow, rs: ResolvedStep, ask: InterventionAsk): Promise<InterventionAnswer> {
    if (a.abort.signal.aborted) return Promise.resolve({ decision: "cancel" });
    const id = newId("int");
    const now = Date.now();
    q.run(this.db, `INSERT INTO interventions(id,run_id,step_run_id,attempt_id,kind,status,title,payload_json,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, s.run_id, s.id, a.attemptId, ask.kind, "open", ask.title.slice(0, 500),
      JSON.stringify({ detail: ask.detail ?? {}, options: ask.options ?? [], onTimeout: rs.onInterventionTimeout }), now, now + rs.interventionTimeoutMs);
    q.run(this.db, "UPDATE attempts SET status='waiting' WHERE id=?", a.attemptId);
    const sr = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", s.id)!;
    this.setStep(sr, { status: "awaiting_intervention" });
    this.events.emitEvent("intervention.created", { interventionId: id, runId: s.run_id, stepId: s.step_id, kind: ask.kind, title: ask.title }, s.run_id);
    return new Promise((resolve) => {
      a.pending.set(id, resolve);
      a.abort.signal.addEventListener("abort", () => {
        if (!a.pending.has(id)) return;
        a.pending.delete(id);
        q.run(this.db, "UPDATE interventions SET status='canceled', resolved_at=? WHERE id=? AND status='open'", Date.now(), id);
        this.events.emitEvent("intervention.updated", { interventionId: id, status: "canceled" }, s.run_id);
        resolve({ decision: "cancel" });
      }, { once: true });
    });
  }

  // ───────────────────────── recovery ─────────────────────────
  /** After a crash or restart: fence old attempts, kill strays, and decide what each step does next. */
  async recover(): Promise<{ lost: number; killed: number }> {
    let lost = 0, killed = 0;
    const rows = q.all<{ id: string; step_run_id: string; run_id: string; pid: number | null; pid_start: string | null; nonce: string }>(
      this.db, "SELECT * FROM attempts WHERE status IN ('intent','launching','running','waiting')");
    for (const at of rows) {
      if (at.pid && isAlive(at.pid)) {
        const start = await processStart(at.pid);
        if (start && start === at.pid_start) { killGroup(at.pid, "SIGTERM"); killed++; setTimeout(() => isAlive(at.pid!) && killGroup(at.pid!, "SIGKILL"), 3000).unref(); }
      }
      lost++;
      tx(this.db, () => {
        q.run(this.db, "UPDATE attempts SET status='lost', error='Oridag restarted while this attempt was running', error_code='lost', ended_at=? WHERE id=?", Date.now(), at.id);
        const sr = q.get<StepRow & { revision_id: string; run_status: string }>(this.db,
          "SELECT s.*, r.revision_id, r.status run_status FROM step_runs s JOIN runs r ON r.id=s.run_id WHERE s.id=?", at.step_run_id);
        if (!sr) { this.tasks.discardAttempt(at.run_id, at.id); return; }
        const def = this.def(sr.revision_id);
        // Keep what the lost attempt wrote, marked as unfinished.
        try {
          const n = q.get<{ n: number }>(this.db, "SELECT n FROM attempts WHERE id=?", at.id)?.n ?? 0;
          const m = this.tasks.mergeAttempt(at.run_id, at.id, `${def.steps[sr.step_id]?.name ?? sr.step_id} (attempt ${n})`, false);
          if (m.version) this.events.emitEvent("task.updated", { runId: at.run_id, version: m.version, by: sr.step_id }, at.run_id);
        } catch { this.tasks.discardAttempt(at.run_id, at.id); }
        const idempotent = !!def.steps[sr.step_id]?.idempotent;
        if (sr.run_status === "canceling") this.setStep(sr, { status: "canceled", ended_at: Date.now() });
        else if (ACTIVE_STEP.includes(sr.status)) {
          this.setStep(sr, idempotent
            ? { status: "ready", ready_at: Date.now(), error: "restarted after Oridag stopped", error_code: "lost" }
            : { status: "interrupted", error: "Oridag stopped while this step was running. Resume to retry it.", error_code: "lost" });
        }
      });
    }
    const orphaned = q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE status IN ('open','sending')", Date.now());
    if (Number(orphaned.changes)) this.events.emitEvent("intervention.updated", { status: "orphaned" });
    this.tick();
    return { lost, killed };
  }

  activeCount() { return this.active.size; }

  attemptEvents(attemptId: string) {
    const a = q.get<{ log_path: string | null }>(this.db, "SELECT log_path FROM attempts WHERE id=?", attemptId);
    if (!a) throw notFound("attempt");
    const f = a.log_path?.replace(/\.log$/, ".events.jsonl");
    if (!f || !existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).slice(-5000).map((l) => { try { return JSON.parse(l); } catch { return { kind: "message", text: l }; } });
  }

  attemptLog(attemptId: string, tailBytes = 256 * 1024): string {
    const a = q.get<{ log_path: string | null }>(this.db, "SELECT log_path FROM attempts WHERE id=?", attemptId);
    if (!a) throw notFound("attempt");
    if (!a.log_path || !existsSync(a.log_path)) return "";
    const buf = readFileSync(a.log_path);
    return buf.subarray(Math.max(0, buf.length - tailBytes)).toString("utf8");
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, /\b(github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(AKIA[0-9A-Z]{16})\b/g, /\b(xox[abprs]-[A-Za-z0-9-]{10,})/g, /\b(AIza[0-9A-Za-z_-]{30,})/g,
  /(Bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
/** Mask token-like strings before they are written to transcripts. */
export function redact(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, a, b) => (b !== undefined && typeof b === "string" && a.startsWith("Bearer") ? `${a}[redacted]` : "[redacted]"));
  return out;
}

export function downstreamOf(def: WorkflowDef, stepId: string): string[] {
  const out = new Set<string>();
  const visit = (id: string) => {
    for (const [k, s] of Object.entries(def.steps)) if ((s.dependsOn ?? []).includes(id) && !out.has(k)) { out.add(k); visit(k); }
  };
  visit(stepId);
  return [...out];
}

function fmtMs(ms: number) {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}
