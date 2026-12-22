import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  newId, renderTemplate, resolveStep, topoOrder, hasRunInputReference, RUN_INPUTS_REMOVED,
  type WorkflowDef, type ResolvedStep, type RunView, type HarnessId,
} from "@oridag/schema";
import { afterCommit, q, tx, type Database } from "./db.js";
import { EventLog } from "./events.js";
import { TaskService } from "./task.js";
import { readOutcome } from "./outcome.js";
import { StepBlocks, planBlock, type Block, type InboxReply } from "./blocks.js";
import { conflict, invalid, notFound } from "./errors.js";
import type { Adapter, AttemptResult, InterventionAnswer, InterventionAsk } from "./adapters/types.js";
import { buildPrompt, applyStopReason, retryDelay, type StopReason } from "./attempt.js";
import { createRecorder, readTranscript, readLogTail } from "./transcripts.js";
import { processStart, stopRecoveredProcess } from "./adapters/proc.js";
import { listRunSummaries, summarizeRuns, attemptsByStep, listInterventions, type RunRow, type StepRow, type InterventionRow, type RunFilters } from "./run-queries.js";
import { WorkflowStore, type WorkflowInput } from "./workflows.js";
import { ACTIVE_STEP, TERMINAL_STEP, TERMINAL_RUN, dependencyChange, runOutcome, type RunChange, type StepChange } from "./progress.js";
import { applySettings, defaultSettings, type Settings } from "./settings.js";

export { defaultSettings, type Settings } from "./settings.js";
export { redact } from "./transcripts.js";
export type { RunStatus, StepStatus } from "@oridag/schema";
export { TERMINAL_RUN } from "./progress.js";

interface ActiveAttempt {
  attemptId: string; runId: string; stepId: string; workflowId: string;
  harness: HarnessId; cwd: string; abort: AbortController; abortReason?: StopReason;
  pending: Map<string, (a: InterventionAnswer) => void>;
}

interface RunOptions {
  triggerId?: string;
  triggerType?: "manual" | "schedule";
  requestId?: string;
  expectedRevisionId?: string;
}

export interface EngineOptions {
  db: Database; events: EventLog; tasks: TaskService; logsDir: string; workspacesDir?: string;
  adapters: Record<string, Adapter>; safeMode?: boolean; homeDir?: string;
}

export class Engine {
  db: Database; events: EventLog; tasks: TaskService; adapters: Record<string, Adapter>;
  safeMode: boolean;
  restartRequired = false;
  private logsDir: string;
  private workspacesDir: string;
  private active = new Map<string, ActiveAttempt>();
  private readonly workflows: WorkflowStore;
  private readonly blocks: StepBlocks;
  private tickQueued = false;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private homeDir: string;

  constructor(o: EngineOptions) {
    this.db = o.db; this.events = o.events; this.tasks = o.tasks; this.adapters = o.adapters;
    this.logsDir = o.logsDir;
    this.workspacesDir = o.workspacesDir ?? join(dirname(o.logsDir), "workspaces");
    this.safeMode = !!o.safeMode;
    this.homeDir = o.homeDir ?? homedir();
    this.blocks = new StepBlocks(o.db, o.events, o.tasks);
    this.workflows = new WorkflowStore(o.db, o.events, this.homeDir);
  }

  /** The folder a run's steps work in when no project folder is set: fresh for each run, shared by its steps. */
  workspace(runId: string) { return join(this.workspacesDir, runId); }

  /** Resolve a step, with the run's workspace standing in for a missing project folder. */
  private resolveIn(def: WorkflowDef, stepId: string, defaults: Settings["defaults"], runId: string): ResolvedStep {
    const resolved = resolveStep(def, stepId, defaults);
    return resolved.workingDirectory ? resolved : { ...resolved, workingDirectory: this.workspace(runId) };
  }

  start() {
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
    this.tick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    // Interrupt active attempts before closing the database.
    const count = this.active.size;
    for (const attempt of this.active.values()) {
      attempt.abortReason ??= "daemon_stopped";
      attempt.abort.abort();
    }
    const deadline = Date.now() + 8000;
    while (this.active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    // Timed-out adapters are fenced. Their unfinished rows are reconciled on restart.
    this.active.clear();
    return count;
  }

  // ───────────────────────── settings ─────────────────────────
  settings(): Settings {
    const r = q.get<{ value: string }>(this.db, "SELECT value FROM settings WHERE key='settings'");
    const settings: Settings = { ...defaultSettings(), ...(r ? JSON.parse(r.value) : {}) };
    settings.harnessPaths ??= {}; // Older releases allowed null to clear overrides.
    return settings;
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const s = applySettings(this.settings(), patch, this.homeDir);
    tx(this.db, () => {
      q.run(this.db, "INSERT INTO settings(key,value) VALUES('settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(s));
      this.events.emitEvent("settings.updated", {});
    });
    this.queueTick();
    return s;
  }

  // ───────────────────────── workflows ─────────────────────────
  // Keep the daemon package's public methods stable. Only WorkflowStore writes revisions.
  validate(input: WorkflowInput) { return this.workflows.validate(input); }
  createWorkflow(input: WorkflowInput) { return this.workflows.createWorkflow(input); }
  updateWorkflow(id: string, input: WorkflowInput, ifMatch?: string) { return this.workflows.updateWorkflow(id, input, ifMatch); }
  setWorkflowEnabled(id: string, enabled: boolean) { return this.workflows.setWorkflowEnabled(id, enabled); }
  deleteWorkflow(id: string) { this.workflows.deleteWorkflow(id); }
  def(revisionId: string) { return this.workflows.def(revisionId); }
  getWorkflow(id: string) { return this.workflows.getWorkflow(id); }
  listWorkflows() { return this.workflows.listWorkflows(); }
  revisions(id: string) { return this.workflows.revisions(id); }
  revisionYaml(id: string) { return this.workflows.revisionYaml(id); }

  // ───────────────────────── runs ─────────────────────────
  startRun(workflowId: string, options: RunOptions = {}) {
    const workflow = this.workflows.requireWorkflow(workflowId);
    if (!workflow.current_revision_id) throw conflict("workflow has no revision");
    if (options.requestId !== undefined && (!options.requestId.trim() || options.requestId.length > 200)) throw invalid("requestId must be a string up to 200 chars");
    if (options.requestId) {
      const existing = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE workflow_id=? AND request_id=?", workflowId, options.requestId);
      if (existing) return { run: this.getRun(existing.id), deduped: true };
    }
    if (this.restartRequired) throw conflict("Restart the daemon to recover from a storage failure");
    // Reconcile an accepted request before checking if the workflow has since changed.
    if (options.expectedRevisionId !== undefined && options.expectedRevisionId !== workflow.current_revision_id) {
      throw conflict("Workflow changed. Review the latest revision before starting a run.", { currentRevision: workflow.current_revision_id });
    }
    const def = this.def(workflow.current_revision_id);
    const triggerType = options.triggerType ?? "manual";
    const selected = def.triggers?.find(t => options.triggerId ? t.id === options.triggerId : t.type === triggerType);
    if (options.triggerId && !selected) throw invalid(`unknown trigger '${options.triggerId}'`);
    const trigger = selected ?? (triggerType === "manual" ? { id: "manual", type: "manual" as const } : undefined);
    if (!trigger) throw invalid("no trigger");
    // Saved revisions can predate the current schema.
    if (def.triggers?.some(t => Object.hasOwn(t, "inputs")) || hasRunInputReference(def.taskTitle ?? "") ||
        Object.values(def.steps).some(step => hasRunInputReference(step.prompt))) throw invalid(RUN_INPUTS_REMOVED);
    if (this.safeMode && triggerType === "schedule") throw conflict("safe mode: schedules are paused");
    const runId = newId("run");
    const now = Date.now();
    const settings = this.settings();
    tx(this.db, () => {
      q.run(this.db, `INSERT INTO runs(id,workflow_id,revision_id,trigger_id,trigger_type,request_id,defaults_json,status,created_at,started_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, runId, workflowId, workflow.current_revision_id, trigger.id, trigger.type, options.requestId ?? null,
        JSON.stringify(settings.defaults), "running", now, now);
      for (const stepId of Object.keys(def.steps)) {
        const step = resolveStep(def, stepId, settings.defaults);
        q.run(this.db, "INSERT INTO step_runs(id,run_id,step_id,status,harness,ready_at) VALUES (?,?,?,?,?,?)",
          newId("sr"), runId, stepId, step.dependsOn.length ? "waiting_deps" : "ready", step.harness, step.dependsOn.length ? null : now);
      }
      const title = def.taskTitle && renderTemplate(def.taskTitle, { variables: def.variables, run: { id: runId } });
      this.tasks.seed(runId, title);
      this.events.emitEvent("run.created", { runId, workflowId }, runId);
    });
    this.queueTick();
    return { run: this.getRun(runId), deduped: false };
  }

  listRuns(filters: RunFilters = {}) {
    return listRunSummaries(this.db, filters);
  }

  getRun(id: string): RunView {
    const run = this.requireRun(id);
    const def = this.def(run.revision_id);
    const defaults = run.defaults_json ? JSON.parse(run.defaults_json) : this.settings().defaults;
    const attempts = attemptsByStep(this.db, id);
    const steps = q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", id).map((stepRun) => {
      const step = def.steps[stepRun.step_id] ? this.resolveIn(def, stepRun.step_id, defaults, id) : undefined;
      return {
        id: stepRun.id, stepId: stepRun.step_id, name: step?.name ?? stepRun.step_id, status: stepRun.status, held: !!stepRun.held, harness: stepRun.harness,
        attemptCount: stepRun.attempt_count, nextRetryAt: stepRun.next_retry_at, error: stepRun.error, errorCode: stepRun.error_code,
        sessionRef: stepRun.session_ref, outputs: stepRun.outputs_json ? JSON.parse(stepRun.outputs_json) : null,
        startedAt: stepRun.started_at, endedAt: stepRun.ended_at, dependsOn: step?.dependsOn ?? [], attempts: attempts.get(stepRun.id) ?? [],
        workingDirectory: step?.workingDirectory ?? null, inWorkspace: !!step && step.workingDirectory === this.workspace(id),
        nativeCommand: stepRun.session_ref && step ? this.adapters[stepRun.harness]?.nativeCommand(stepRun.session_ref, step.workingDirectory) ?? null : null,
      };
    });
    const order = new Map(Object.keys(def.steps).map((id, index) => [id, index]));
    steps.sort((a, b) => order.get(a.stepId)! - order.get(b.stepId)!);
    const wf = q.get<{ name: string }>(this.db, "SELECT name FROM workflows WHERE id=?", run.workflow_id);
    return {
      ...summarizeRuns(this.db, [run])[0], workflowName: wf?.name ?? run.workflow_id, definition: def, steps,
      interventions: this.listInterventions({ runId: id }),
    };
  }

  private requireRun(id: string): RunRow {
    const run = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE id=?", id);
    if (!run) throw notFound(`run ${id}`);
    return run;
  }

  private requireStep(runId: string, stepId: string): StepRow {
    const stepRun = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=? AND step_id=?", runId, stepId);
    if (!stepRun) throw notFound(`step ${stepId}`);
    return stepRun;
  }

  private setRun(id: string, fields: RunChange) {
    tx(this.db, () => {
      const keys = Object.keys(fields);
      q.run(this.db, `UPDATE runs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`, ...Object.values(fields), id);
      this.events.emitEvent("run.updated", { runId: id, ...fields }, id);
    });
  }

  private setStep(stepRun: StepRow, fields: StepChange) {
    tx(this.db, () => {
      const keys = Object.keys(fields);
      q.run(this.db, `UPDATE step_runs SET ${keys.map((k) => `${k}=?`).join(",")} WHERE id=?`, ...Object.values(fields), stepRun.id);
      this.events.emitEvent("step.updated", { runId: stepRun.run_id, stepId: stepRun.step_id, ...fields }, stepRun.run_id);
    });
  }

  cancelRun(id: string) {
    const run = this.requireRun(id);
    if (TERMINAL_RUN.includes(run.status)) return this.getRun(id);
    tx(this.db, () => {
      this.setRun(id, { status: "canceling", paused: 0 });
      for (const stepRun of q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", id)) {
        if (stepRun.status === "suspended") this.blocks.close(this.blocks.current(stepRun), "canceled");
        if (!ACTIVE_STEP.includes(stepRun.status) && !TERMINAL_STEP.includes(stepRun.status)) {
          this.setStep(stepRun, { status: "canceled", next_retry_at: null, ended_at: Date.now() });
        }
      }
    });
    for (const attempt of this.active.values()) if (attempt.runId === id) { attempt.abortReason = "canceled"; attempt.abort.abort(); }
    this.queueTick();
    return this.getRun(id);
  }

  pauseRun(id: string) {
    const run = this.requireRun(id);
    if (run.status !== "running") throw conflict(`run is ${run.status}`);
    this.setRun(id, { paused: 1 });
    return this.getRun(id);
  }

  resumeRun(id: string) {
    const run = this.requireRun(id);
    if (run.status !== "running" && run.status !== "interrupted") throw conflict(`run is ${run.status}`);
    tx(this.db, () => {
      this.setRun(id, { paused: 0 });
      const interrupted = q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=? AND status='interrupted'", id);
      for (const step of interrupted) this.resetStep(run, step.step_id);
    });
    this.queueTick();
    return this.getRun(id);
  }

  /** Retry a failed step and reset its blocked descendants. */
  retryStep(runId: string, stepId: string) {
    const run = this.requireRun(runId);
    if (run.status === "canceling") throw conflict("run is canceling");
    const stepRun = this.requireStep(runId, stepId);
    if (!["failed", "failed_inputs", "canceled", "interrupted", "blocked"].includes(stepRun.status)) throw conflict(`step is ${stepRun.status}`);
    tx(this.db, () => this.resetStep(run, stepId));
    this.queueTick();
    return this.getRun(runId);
  }

  private resetStep(run: RunRow, stepId: string) {
    const downstream = downstreamOf(this.def(run.revision_id), stepId);
    for (const id of [stepId, ...downstream]) {
      const step = this.requireStep(run.id, id);
      if (id !== stepId && !["blocked", "canceled", "failed_inputs", "interrupted"].includes(step.status)) continue;
      this.setStep(step, {
        status: "waiting_deps", error: null, error_code: null, next_retry_at: null, ended_at: null,
        // A direct retry inherits the step's own checkpoint. A rerun parent invalidates it.
        ...(id === stepId ? { retry_base: step.attempt_count } : { task_checkpoint: null }),
      });
    }
    if (run.status !== "running") this.setRun(run.id, { status: "running", ended_at: null, error: null });
  }

  holdStep(runId: string, stepId: string, held: boolean) {
    const stepRun = this.requireStep(runId, stepId);
    if (TERMINAL_STEP.includes(stepRun.status)) throw conflict(`step is ${stepRun.status}`);
    this.setStep(stepRun, { held: held ? 1 : 0 });
    this.queueTick();
    return this.getRun(runId);
  }

  // ───────────────────────── interventions ─────────────────────────
  listInterventions(filters: { runId?: string; status?: string } = {}) {
    return listInterventions(this.db, filters);
  }

  interventionArtifact(id: string) {
    const item = q.get<InterventionRow>(this.db, "SELECT * FROM interventions WHERE id=? AND durable=1", id);
    if (!item) throw notFound("intervention");
    const { artifact, artifactDigest } = JSON.parse(item.payload_json);
    if (!artifact || !artifactDigest) throw notFound("review artifact");
    return { path: this.tasks.artifactPath(item.run_id, artifact.slice("artifacts/".length)), digest: artifactDigest };
  }

  respondIntervention(id: string, answer: InboxReply) {
    const intervention = q.get<InterventionRow>(this.db, "SELECT * FROM interventions WHERE id=?", id);
    if (!intervention) throw notFound("intervention");
    if (intervention.status !== "open") throw conflict(`intervention is ${intervention.status}`);
    if (answer.text !== undefined && (typeof answer.text !== "string" || answer.text.length > 20_000)) throw invalid("text must be a string up to 20,000 characters");
    if (intervention.expires_at !== null && intervention.expires_at <= Date.now()) {
      this.checkInterventionTimeouts();
      throw conflict("intervention has expired");
    }
    if (intervention.durable) {
      const step = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", intervention.step_run_id)!;
      try {
        tx(this.db, () => this.setStep(step, this.blocks.resolve(step, intervention, answer)));
      } catch (error) {
        this.tasks.recoverFeedback(intervention.id);
        throw error;
      }
      this.queueTick();
      return listInterventions(this.db, { id })[0];
    }
    if (answer.decision === "check") throw invalid("only an external wait can be checked");
    if (answer.decision === "answer" && typeof answer.text !== "string") throw invalid("answer needs text");
    if (intervention.kind === "approval" && answer.decision === "answer") throw invalid("a permission request takes allow or deny");
    if (intervention.kind === "question" && (answer.decision === "allow" || answer.decision === "deny")) throw invalid("a question takes a text answer");
    if (answer.optionId !== undefined) {
      const { options } = JSON.parse(intervention.payload_json) as InterventionAsk;
      const option = options?.find(option => option.id === answer.optionId);
      if (!option || option.kind !== answer.decision) throw invalid("option does not match the decision");
    }
    const attempt = this.active.get(intervention.attempt_id);
    if (!attempt?.pending.has(id)) {
      q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE id=?", Date.now(), id);
      this.events.emitEvent("intervention.updated", { interventionId: id, status: "orphaned" }, intervention.run_id);
      throw conflict("the step that asked is no longer running");
    }
    this.closeIntervention(intervention, attempt, answer, "resolved");
    return listInterventions(this.db, { id })[0];
  }

  private closeIntervention(intervention: { id: string; run_id: string; step_run_id: string; attempt_id: string }, attempt: ActiveAttempt, answer: InterventionAnswer, status: string) {
    const resolver = attempt.pending.get(intervention.id);
    if (!resolver) return;
    const stopping = status === "expired" || answer.decision === "cancel";
    const reason = answer.decision === "cancel" ? "intervention_canceled" : "intervention_timeout";
    tx(this.db, () => {
      q.run(this.db, "UPDATE interventions SET status=?, response_json=?, resolved_at=? WHERE id=?", status, JSON.stringify(answer), Date.now(), intervention.id);
      this.events.emitEvent("intervention.updated", { interventionId: intervention.id, status }, intervention.run_id);
      if (stopping) {
        // Recovery must honor this decision even if the child has not exited yet.
        q.run(this.db, "UPDATE attempts SET error_code=? WHERE id=?", reason, attempt.attemptId);
      } else if (attempt.pending.size === 1) {
        const stepRun = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", intervention.step_run_id)!;
        if (stepRun.status === "awaiting_intervention") this.setStep(stepRun, { status: "running" });
        q.run(this.db, "UPDATE attempts SET status='running' WHERE id=? AND status='waiting'", intervention.attempt_id);
      }
    });
    attempt.pending.delete(intervention.id);
    if (stopping) {
      attempt.abortReason ??= reason;
      attempt.abort.abort();
    }
    resolver(answer);
  }

  private checkInterventionTimeouts() {
    const now = Date.now();
    for (const intervention of q.all<InterventionRow>(this.db,
      "SELECT * FROM interventions WHERE status='open' AND expires_at IS NOT NULL AND expires_at <= ?", now)) {
      if (intervention.durable) {
        const step = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", intervention.step_run_id)!;
        const cancel = JSON.parse(intervention.payload_json).onTimeout === "cancel";
        tx(this.db, () => {
          this.blocks.close(intervention, "expired");
          this.setStep(step, { status: cancel ? "canceled" : "failed", ended_at: now,
            error: "Request expired without a response", error_code: cancel ? "canceled" : "intervention_timeout" });
        });
        continue;
      }
      const attempt = this.active.get(intervention.attempt_id);
      if (!attempt) { q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE id=?", now, intervention.id); continue; }
      const onTimeout = JSON.parse(intervention.payload_json).onTimeout ?? "fail";
      this.closeIntervention(intervention, attempt, { decision: onTimeout === "cancel" ? "cancel" : "deny", text: "timed out" }, "expired");
    }
  }

  // ───────────────────────── scheduler ─────────────────────────
  queueTick() {
    if (this.tickQueued || this.stopped) return;
    this.tickQueued = true;
    setImmediate(() => { this.tickQueued = false; this.tick(); });
  }

  tick() {
    if (this.stopped || this.restartRequired) return;
    try {
      this.checkInterventionTimeouts();
      const runs = q.all<RunRow>(this.db, "SELECT * FROM runs WHERE status IN ('running','canceling') ORDER BY created_at");
      for (const run of runs) this.advance(run);
      if (!this.safeMode) this.dispatch();
    } catch (e) {
      this.persistenceFailure(e);
    }
  }

  /** Move steps through dependency states and finish runs. */
  private advance(run: RunRow) {
    const workflow = this.def(run.revision_id);
    const steps = q.all<StepRow>(this.db, "SELECT * FROM step_runs WHERE run_id=?", run.id);
    const byId = new Map(steps.map(step => [step.step_id, step]));
    const now = Date.now();
    if (run.status === "running") {
      // Parents first, so one pass propagates a failed dependency through every descendant.
      for (const id of topoOrder(workflow)) {
        const step = byId.get(id)!;
        if (step.status === "suspended" && step.next_retry_at !== null && step.next_retry_at <= now
            && !this.safeMode && !run.paused && !step.held) {
          tx(this.db, () => {
            const change = this.blocks.resolve(step, this.blocks.current(step), { decision: "check" });
            this.setStep(step, change);
            Object.assign(step, change);
          });
          continue;
        }
        const parents = (workflow.steps[id].dependsOn ?? []).map(parent => byId.get(parent)!);
        const change = dependencyChange(step, parents, now);
        if (!change) continue;
        this.setStep(step, change);
        Object.assign(step, change);
      }
    }
    if ([...this.active.values()].some(attempt => attempt.runId === run.id)) return;
    const outcome = runOutcome(run, steps, now);
    if (outcome) this.setRun(run.id, outcome);
  }

  private dispatch() {
    const settings = this.settings();
    const ready = q.all<StepRow & { workflow_id: string; revision_id: string; defaults_json: string | null }>(this.db,
      `SELECT s.*, r.workflow_id, r.revision_id, r.defaults_json FROM step_runs s JOIN runs r ON r.id=s.run_id
       WHERE s.status='ready' AND s.held=0 AND r.status='running' AND r.paused=0 ORDER BY s.ready_at, s.id`);
    for (const stepRun of ready) {
      if (this.active.size >= settings.maxConcurrent) return;
      const def = this.def(stepRun.revision_id);
      if (!def.steps[stepRun.step_id]) continue;
      const step = this.resolveIn(def, stepRun.step_id, stepRun.defaults_json ? JSON.parse(stepRun.defaults_json) : settings.defaults, stepRun.run_id);
      const active = [...this.active.values()];
      if (active.filter((attempt) => attempt.harness === step.harness).length >= settings.perHarness) continue;
      if (active.filter((attempt) => attempt.workflowId === stepRun.workflow_id && attempt.stepId === stepRun.step_id).length >= step.concurrency) continue;
      // kiro-cli keeps per-directory state; never run two in the same folder at once.
      if (step.harness === "kiro" && active.some((attempt) => attempt.harness === "kiro" && attempt.cwd === step.workingDirectory)) continue;
      this.launch(stepRun, def, step);
    }
  }

  private launch(stepRun: StepRow & { workflow_id: string }, def: WorkflowDef, step: ResolvedStep) {
    const now = Date.now();
    const adapter = this.adapters[step.harness];
    // Pre-flight checks that fail the step without spending an attempt.
    let failure;
    try { failure = this.preflight(stepRun, step, adapter); }
    catch (error) { failure = { code: "preflight_error", message: (error as Error).message }; }
    if (failure) {
      this.setStep(stepRun, { status: failure.code === "failed_inputs" ? "failed_inputs" : "failed", error: failure.message, error_code: failure.code, ended_at: now });
      this.queueTick();
      return;
    }
    if (stepRun.attempt_count > 0) {
      const changed = tx(this.db, () => {
        const review = this.blocks.refreshReview(stepRun, step);
        if (review) this.setStep(stepRun, review);
        return review;
      });
      if (changed) { this.queueTick(); return; }
    }
    const attemptId = newId("att");
    const n = stepRun.attempt_count + 1;
    const nonce = randomBytes(12).toString("hex");
    const logFile = join(this.logsDir, stepRun.run_id, `${attemptId}.log`);
    tx(this.db, () => {
      q.run(this.db, `INSERT INTO attempts(id,step_run_id,run_id,n,status,epoch,nonce,log_path,started_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        attemptId, stepRun.id, stepRun.run_id, n, "launching", n, nonce, logFile, now);
      this.setStep(stepRun, { status: "running", attempt_count: n, started_at: stepRun.started_at ?? now, error: null, error_code: null });
      this.events.emitEvent("attempt.updated", { runId: stepRun.run_id, stepId: stepRun.step_id, attemptId, n, status: "launching" }, stepRun.run_id);
    });
    const attempt: ActiveAttempt = {
      attemptId, runId: stepRun.run_id, stepId: stepRun.step_id, workflowId: stepRun.workflow_id,
      harness: step.harness, cwd: step.workingDirectory, abort: new AbortController(), pending: new Map(),
    };
    this.active.set(attemptId, attempt);
    void this.execute(attempt, stepRun, def, step, n, nonce, logFile)
      .catch(error => this.persistenceFailure(error))
      .finally(() => {
        this.active.delete(attemptId);
        this.queueTick();
      });
  }

  private preflight(stepRun: StepRow, step: ResolvedStep, adapter: Adapter | undefined): { code: string; message: string } | null {
    if (hasRunInputReference(step.prompt)) return { code: "template", message: RUN_INPUTS_REMOVED };
    if (!adapter) return { code: "harness_unknown", message: `no adapter for harness '${step.harness}'` };
    if (step.workingDirectory === this.workspace(stepRun.run_id)) mkdirSync(step.workingDirectory, { recursive: true });
    if (!existsSync(step.workingDirectory)) return { code: "working_directory_missing", message: `working directory ${step.workingDirectory} does not exist` };
    if (step.trust === "ask" && !adapter.supportsAsk) return { code: "trust_unsupported", message: `${adapter.label} cannot ask for approval` };
    const upstreamOutputs = new Map<string, Record<string, { file: string; digest: string | null }>>();
    for (const [name, binding] of Object.entries(step.inputs)) {
      const [from, outputName] = binding.from.split(".");
      if (!upstreamOutputs.has(from)) {
        const upstream = q.get<{ outputs_json: string | null }>(this.db, "SELECT outputs_json FROM step_runs WHERE run_id=? AND step_id=?", stepRun.run_id, from);
        upstreamOutputs.set(from, upstream?.outputs_json ? JSON.parse(upstream.outputs_json) : {});
      }
      const output = upstreamOutputs.get(from)![outputName];
      const required = binding.required !== false;
      if (!output || output.digest === null) {
        if (required) return { code: "failed_inputs", message: `input '${name}' (${binding.from}) was not produced` };
        continue;
      }
      const digest = this.tasks.outputDigest(stepRun.run_id, output.file);
      const expected = output.file === "TASK.md" && stepRun.task_checkpoint ? stepRun.task_checkpoint : output.digest;
      if (digest !== expected && required) return { code: "failed_inputs", message: `input '${name}' (${output.file}) changed or disappeared after '${from}' finished` };
    }
    return null;
  }

  private async execute(attempt: ActiveAttempt, stepRun: StepRow, workflow: WorkflowDef, step: ResolvedStep,
    number: number, nonce: string, logFile: string) {
    const { attemptId, runId, stepId, abort } = attempt;
    const adapter = this.adapters[step.harness];
    const record = createRecorder(this.events, logFile, runId, stepId, attemptId);
    let lastActivity = Date.now();
    const stop = (reason: StopReason) => {
      attempt.abortReason ??= reason;
      abort.abort();
    };
    const overall = setTimeout(() => stop("timeout"), step.timeoutMs);
    const idle = setInterval(() => {
      if (attempt.pending.size) lastActivity = Date.now();
      else if (Date.now() - lastActivity > step.idleTimeoutMs) stop("idle_timeout");
    }, Math.min(1000, Math.max(50, step.idleTimeoutMs / 4)));

    let prepared = false;
    let result: AttemptResult;
    let block: Block | null = null;
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      const taskDir = this.tasks.prepareAttempt(runId, attemptId);
      prepared = true;
      const workspace = this.workspace(runId);
      const continuation = number > 1 ? this.blocks.continuation(stepRun) : undefined;
      const prompt = buildPrompt(workspace, runId, workflow, step, taskDir, continuation);
      record({ kind: "status", text: step.workingDirectory === workspace
        ? `Starting ${adapter.label} in this run's workspace (${workspace})` : `Starting ${adapter.label} in ${step.workingDirectory}` });
      result = await adapter.run({
        attemptId, attemptNumber: number, nonce, prompt, cwd: step.workingDirectory, taskDir,
        model: step.model, trust: step.trust, timeoutMs: step.timeoutMs, logFile, signal: abort.signal,
        env: {
          ORIDAG_TASK_DIR: taskDir, ORIDAG_RUN_ID: runId, ORIDAG_STEP_ID: stepId,
          ORIDAG_ATTEMPT: String(number), ORIDAG_ATTEMPT_NONCE: nonce,
        },
        onEvent: event => { if (this.active.has(attemptId)) { lastActivity = Date.now(); record(event); } },
        onSpawn: pid => this.trackProcess(attempt, pid),
        onSession: ref => {
          if (!this.active.has(attemptId)) return;
          tx(this.db, () => {
            q.run(this.db, "UPDATE attempts SET session_ref=? WHERE id=?", ref, attemptId);
            this.setStep(stepRun, { session_ref: ref });
          });
        },
        ask: question => this.ask(attempt, stepRun, step, question),
      });
      if (result.ok && !abort.signal.aborted && this.active.has(attemptId)) {
        try {
          const reported = readOutcome(taskDir);
          const outcome = reported.status === "succeeded" && number > 1
            ? this.blocks.requiredReview(stepRun, attemptId) ?? reported : reported;
          if (outcome.status === "failed") {
            result = { ...result, ok: false, errorCode: "agent_failed", error: outcome.error };
          } else if (outcome.status === "blocked") {
            block = planBlock(outcome, step, number - stepRun.retry_base);
            if (!block) result = { ...result, ok: false, errorCode: "checks_exhausted", error: `Check limit reached: ${outcome.title}` };
          }
        } catch (error) {
          result = { ...result, ok: false, errorCode: "invalid_outcome", error: (error as Error).message };
        }
      }
    } catch (error) {
      result = { ok: false, exitCode: null, errorCode: prepared ? "adapter_error" : "setup_error", error: (error as Error).message };
    } finally {
      clearTimeout(overall);
      clearInterval(idle);
    }

    if (!this.active.has(attemptId)) return;
    if (attempt.pending.size) abort.abort();
    result = applyStopReason(result, attempt.abortReason, step);
    const label = `${step.name} (attempt ${number})`;
    const warnings: string[] = [];
    try {
      tx(this.db, () => {
        let outputs: unknown;
        if (prepared) {
          // A suspended step publishes progress, but final outputs are only required on success.
          const declared = block && result.ok ? checkpointOutputs(step, block) : step.outputs;
          const publication = this.tasks.publishAttempt(runId, attemptId, label, result.ok, declared);
          outputs = publication.outputs;
          if (block && block.request.artifact) block.artifactDigest = publication.outputs["$review"]?.digest ?? undefined;
          warnings.push(...publication.warnings);
          if (publication.errorCode) {
            result = { ...result, ok: false, errorCode: publication.errorCode, error: publication.error };
          }
          if (publication.changed) this.events.emitEvent("task.updated", {
            runId, by: stepId, conflicts: publication.conflicts,
          }, runId);
        }
        afterCommit(this.db, () => {
          for (const text of warnings) record({ kind: "status", text });
          record({ kind: "status", text: !result.ok ? `Ended: ${result.error ?? result.errorCode}` : block ? `Blocked: ${block.request.title}` : "Finished" });
        });
        this.finishAttempt(attempt, step, number, result, outputs, block);
      });
    } catch (error) {
      // No downstream step may see files from a rolled-back publication.
      this.tasks.rollbackPublication(runId, attemptId);
      result = { ok: false, exitCode: result.exitCode, errorCode: "publication_failed", error: (error as Error).message };
      record({ kind: "stderr", text: `Task publication failed: ${result.error}. The private copy was retained.` });
      tx(this.db, () => this.finishAttempt(attempt, step, number, result));
      return;
    }
    this.tasks.discardAttempt(runId, attemptId);
  }

  private trackProcess(attempt: ActiveAttempt, pid: number) {
    if (!this.active.has(attempt.attemptId)) return;
    const { attemptId, runId, stepId } = attempt;
    q.run(this.db, "UPDATE attempts SET pid=? WHERE id=?", pid, attemptId);
    void processStart(pid).then(marker => {
      if (!this.active.has(attemptId)) return;
      tx(this.db, () => {
        q.run(this.db, "UPDATE attempts SET pid_start=? WHERE id=?", marker, attemptId);
        const changed = q.run(this.db, "UPDATE attempts SET status='running' WHERE id=? AND status='launching'", attemptId);
        if (changed.changes) this.events.emitEvent("attempt.updated", { runId, stepId, attemptId, status: "running" }, runId);
      });
    }).catch(error => this.persistenceFailure(error));
  }

  private persistenceFailure(error: unknown) {
    this.safeMode = true;
    this.restartRequired = true;
    console.error("[oridagd] persistence failure, dispatch suspended", error);
    this.events.emitEphemeral("daemon.updated", { safeMode: true });
  }

  private finishAttempt(attempt: ActiveAttempt, step: ResolvedStep, number: number, result: AttemptResult, outputs?: unknown, block: Block | null = null) {
    const { attemptId, runId, stepId } = attempt;
    const now = Date.now();
    const status = result.ok ? (block ? "suspended" : "exited_ok") : result.errorCode === "canceled" ? "canceled" : result.errorCode === "interrupted" ? "lost" : "exited_error";
    q.run(this.db, `UPDATE attempts SET status=?, exit_code=?, error=?, error_code=?, session_ref=COALESCE(?, session_ref),
      ended_at=? WHERE id=?`, status, result.exitCode, result.error ?? null, result.errorCode ?? null, result.sessionRef ?? null, now, attemptId);
    const stepRun = this.requireStep(runId, stepId);
    if (result.ok && block) {
      this.setStep(stepRun, this.blocks.open(stepRun, attemptId, block, step.onInterventionTimeout));
    } else if (result.ok) {
      this.setStep(stepRun, { status: "succeeded", outputs_json: JSON.stringify(outputs), ended_at: now, session_ref: result.sessionRef ?? stepRun.session_ref });
    } else if (result.errorCode === "canceled" || this.requireRun(runId).status === "canceling") {
      this.setStep(stepRun, { status: "canceled", error: result.error ?? "canceled", error_code: "canceled", ended_at: now });
    } else if (result.errorCode === "interrupted") {
      this.setStep(stepRun, { status: step.idempotent ? "ready" : "interrupted", error: result.error, error_code: "interrupted", ready_at: now });
    } else {
      const failure = { error: result.error ?? "Step failed", error_code: result.errorCode ?? null };
      const delay = retryDelay(step.retry, number - stepRun.retry_base, result.errorCode);
      if (delay !== null) {
        this.setStep(stepRun, { status: "retry_wait", next_retry_at: now + delay, ...failure });
      } else {
        this.setStep(stepRun, { status: "failed", ended_at: now, ...failure });
      }
    }
    this.events.emitEvent("attempt.updated", { runId, stepId, attemptId, status, error: result.error }, runId);
  }

  private ask(attempt: ActiveAttempt, stepRun: StepRow, step: ResolvedStep, ask: InterventionAsk): Promise<InterventionAnswer> {
    if (!this.active.has(attempt.attemptId) || attempt.abort.signal.aborted) return Promise.resolve({ decision: "cancel" });
    const id = newId("int");
    const now = Date.now();
    tx(this.db, () => {
      q.run(this.db, `INSERT INTO interventions(id,run_id,step_run_id,attempt_id,kind,status,title,payload_json,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, stepRun.run_id, stepRun.id, attempt.attemptId, ask.kind, "open", ask.title.slice(0, 500),
        JSON.stringify({ detail: ask.detail ?? {}, options: ask.options ?? [], onTimeout: step.onInterventionTimeout }), now, now + step.interventionTimeoutMs);
      q.run(this.db, "UPDATE attempts SET status='waiting' WHERE id=?", attempt.attemptId);
      this.setStep(stepRun, { status: "awaiting_intervention" });
      this.events.emitEvent("intervention.created", { interventionId: id, runId: stepRun.run_id, stepId: stepRun.step_id, kind: ask.kind, title: ask.title }, stepRun.run_id);
    });
    return new Promise((resolve) => {
      const cancel = () => {
        if (!attempt.pending.has(id)) return;
        attempt.pending.delete(id);
        try {
          tx(this.db, () => {
            q.run(this.db, "UPDATE interventions SET status='canceled', resolved_at=? WHERE id=? AND status='open'", Date.now(), id);
            this.events.emitEvent("intervention.updated", { interventionId: id, status: "canceled" }, stepRun.run_id);
          });
        } catch (error) { this.persistenceFailure(error); }
        resolve({ decision: "cancel" });
      };
      attempt.pending.set(id, answer => {
        attempt.abort.signal.removeEventListener("abort", cancel);
        resolve(answer);
      });
      attempt.abort.signal.addEventListener("abort", cancel, { once: true });
    });
  }

  // ───────────────────────── recovery ─────────────────────────
  /** After a crash or restart: fence old attempts, kill strays, and decide what each step does next. */
  async recover(): Promise<{ lost: number; killed: number }> {
    let killed = 0;
    const rows = q.all<{ id: string; step_run_id: string; run_id: string; pid: number | null; pid_start: string | null; error_code: string | null }>(
      this.db, "SELECT * FROM attempts WHERE status IN ('intent','launching','running','waiting')");
    // Stop all previous writers before touching any of their private files.
    const stopped = await Promise.all(rows.map(attempt => stopRecoveredProcess(attempt.pid, attempt.pid_start)));
    for (const row of rows) this.tasks.rollbackPublication(row.run_id, row.id);
    this.tasks.recoverPublications();

    for (const [index, attempt] of rows.entries()) {
      const { run_id: runId, id: attemptId } = attempt;
      const uncertain = stopped[index] === "uncertain";
      if (stopped[index] === "killed") killed++;
      const stepRun = q.get<StepRow>(this.db, "SELECT * FROM step_runs WHERE id=?", attempt.step_run_id)!;
      const run = this.requireRun(runId);
      const step = this.def(run.revision_id).steps[stepRun.step_id];
      const expired = q.get<{ id: string; payload_json: string }>(this.db,
        "SELECT id, payload_json FROM interventions WHERE attempt_id=? AND status='open' AND expires_at<=? ORDER BY expires_at LIMIT 1",
        attemptId, Date.now());
      let decision = attempt.error_code;
      if (!decision && expired) {
        decision = JSON.parse(expired.payload_json).onTimeout === "cancel" ? "intervention_canceled" : "intervention_timeout";
      }
      let message = uncertain
        ? "Could not verify the old process stopped. Check the project before retrying."
        : "Oridag stopped while this step was running.";
      // Salvage and the lost-attempt state commit together. A malformed working copy
      // gets one fallback transaction that leaves the files for manual inspection.
      const finalize = (salvage: boolean) => tx(this.db, () => {
        if (salvage) {
          const label = `${step.name ?? stepRun.step_id} (attempt ${stepRun.attempt_count})`;
          const merged = this.tasks.publishAttempt(runId, attemptId, label, false, {});
          if (merged.changed) this.events.emitEvent("task.updated", { runId, by: stepRun.step_id }, runId);
        }
        if (expired) q.run(this.db, "UPDATE interventions SET status='expired', resolved_at=? WHERE id=?", Date.now(), expired.id);
        const canceled = run.status === "canceling" || decision === "intervention_canceled";
        const timedOut = decision === "intervention_timeout";
        const status = canceled ? "canceled" : timedOut ? "exited_error" : "lost";
        const code = canceled ? "canceled" : timedOut ? "intervention_timeout" : "lost";
        const error = canceled ? "canceled" : timedOut ? "intervention expired without a response" : message;
        const now = Date.now();
        q.run(this.db, "UPDATE attempts SET status=?, error=?, error_code=?, ended_at=? WHERE id=?", status, error, code, now, attemptId);
        if (canceled || timedOut) {
          this.setStep(stepRun, { status: canceled ? "canceled" : "failed", error, error_code: code, ended_at: now });
        } else if (ACTIVE_STEP.includes(stepRun.status)) {
          this.setStep(stepRun, step.idempotent && salvage
            ? { status: "ready", ready_at: now, error: "restarted after Oridag stopped", error_code: "lost" }
            : { status: "interrupted", error: message, error_code: "lost" });
        }
      });
      try {
        finalize(!uncertain);
      } catch (error) {
        if (uncertain) throw error;
        this.tasks.rollbackPublication(runId, attemptId);
        message = `Could not recover the private Task for ${attemptId}. Check it before retrying. ${(error as Error).message}`;
        finalize(false);
        continue;
      }
      if (!uncertain) this.tasks.discardAttempt(runId, attemptId);
    }
    const orphaned = q.run(this.db, "UPDATE interventions SET status='orphaned', resolved_at=? WHERE durable=0 AND status IN ('open','sending')", Date.now());
    if (Number(orphaned.changes)) this.events.emitEvent("intervention.updated", { status: "orphaned" });
    return { lost: rows.length, killed };
  }

  activeCount() { return this.active.size; }

  attemptEvents(attemptId: string) {
    const a = q.get<{ log_path: string | null }>(this.db, "SELECT log_path FROM attempts WHERE id=?", attemptId);
    if (!a) throw notFound("attempt");
    return a.log_path ? readTranscript(a.log_path) : [];
  }

  attemptLog(attemptId: string, tailBytes = 256 * 1024): string {
    const a = q.get<{ log_path: string | null }>(this.db, "SELECT log_path FROM attempts WHERE id=?", attemptId);
    if (!a) throw notFound("attempt");
    return a.log_path ? readLogTail(a.log_path, tailBytes) : "";
  }
}

/** Check conflicts for declared files and require any artifact linked from the Inbox. */
function checkpointOutputs(step: ResolvedStep, block: Block): ResolvedStep["outputs"] {
  const outputs: ResolvedStep["outputs"] = {};
  for (const [name, { file }] of Object.entries(step.outputs)) outputs[name] = { file, required: false };
  if (block.request.artifact) outputs["$review"] = { file: block.request.artifact };
  return outputs;
}

export function downstreamOf(def: WorkflowDef, stepId: string): string[] {
  const out = new Set<string>();
  const visit = (id: string) => {
    for (const [k, s] of Object.entries(def.steps)) if ((s.dependsOn ?? []).includes(id) && !out.has(k)) { out.add(k); visit(k); }
  };
  visit(stepId);
  return [...out];
}
