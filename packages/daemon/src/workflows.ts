import { existsSync } from "node:fs";
import {
  parseWorkflowYaml, stringifyWorkflow, parseWorkflow, hasErrors, contentHash, newId,
  type WorkflowDef, type WorkflowView, type Diagnostic,
} from "@oridag/schema";
import { q, tx, type Database } from "./db.js";
import type { EventLog } from "./events.js";
import { ApiError, conflict, invalid, notFound } from "./errors.js";
import { summarizeRuns, type RunRow } from "./run-queries.js";

export interface WorkflowInput { yaml?: string; definition?: unknown }

export class WorkflowStore {
  private defCache = new Map<string, WorkflowDef>();

  constructor(private db: Database, private events: EventLog, private homeDir: string) {}

  private parse(input: WorkflowInput): { def?: WorkflowDef; yaml: string; diagnostics: Diagnostic[] } {
    const opts = { homeDir: this.homeDir };
    if (input.yaml !== undefined && typeof input.yaml !== "string") throw invalid("yaml must be a string");
    if (typeof input.yaml === "string") {
      const r = parseWorkflowYaml(input.yaml, opts);
      return { def: r.workflow, yaml: input.yaml, diagnostics: r.diagnostics };
    }
    if (input.definition && typeof input.definition === "object") {
      const { workflow, diagnostics } = parseWorkflow(input.definition, opts);
      return { def: workflow, yaml: workflow ? stringifyWorkflow(workflow) : "", diagnostics };
    }
    throw invalid("provide yaml or definition");
  }

  validate(input: WorkflowInput) {
    const r = this.parse(input);
    // Check folders even while other errors remain, so the editor can flag the field right away.
    r.diagnostics.push(...this.folderWarnings(r.def ?? input.definition));
    return { valid: !hasErrors(r.diagnostics), diagnostics: r.diagnostics, definition: r.def, yaml: r.def ? r.yaml : undefined };
  }

  /** Working directories that don't exist yet: fine to save, but every step there would fail. */
  private folderWarnings(def: unknown): Diagnostic[] {
    const out: Diagnostic[] = [];
    if (!def || typeof def !== "object") return out;
    const seen = new Set<string>();
    const check = (dir: unknown, path: (string | number)[]) => {
      if (typeof dir !== "string" || !dir || seen.has(dir) || !dir.startsWith("/")) return;
      seen.add(dir);
      if (!existsSync(dir)) out.push({ severity: "warning", code: "working_dir_missing", message: `folder ${dir} does not exist on this machine, so steps that use it will fail`, path });
    };
    const directory = (value: unknown) => value && typeof value === "object" && "workingDirectory" in value ? value.workingDirectory : undefined;
    if ("defaults" in def) check(directory(def.defaults), ["defaults", "workingDirectory"]);
    if ("steps" in def && def.steps && typeof def.steps === "object") {
      for (const [key, step] of Object.entries(def.steps)) check(directory(step), ["steps", key, "workingDirectory"]);
    }
    return out;
  }

  private validated(input: WorkflowInput) {
    const { def, diagnostics, yaml } = this.parse(input);
    if (!def || hasErrors(diagnostics)) throw new ApiError(422, "invalid_workflow", "workflow has errors", diagnostics);
    return { definition: def, yaml, diagnostics: diagnostics.concat(this.folderWarnings(def)) };
  }

  createWorkflow(input: WorkflowInput) {
    const { definition, diagnostics, yaml } = this.validated(input);
    const id = definition.metadata.id && /^[A-Za-z0-9_-]{1,64}$/.test(definition.metadata.id) ? definition.metadata.id : newId("wf");
    if (q.get(this.db, "SELECT 1 FROM workflows WHERE id=? AND deleted_at IS NULL", id)) throw conflict(`workflow ${id} already exists`);
    const now = Date.now();
    tx(this.db, () => {
      // Restoring a soft-deleted ID keeps the revision history, even without runs.
      const hasSchedule = definition.triggers?.some(trigger => trigger.type === "schedule");
      q.run(this.db, `INSERT INTO workflows(id,name,enabled,created_at,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET deleted_at=NULL, name=excluded.name,
          enabled=excluded.enabled, updated_at=excluded.updated_at`, id, definition.metadata.name, hasSchedule ? 0 : 1, now, now);
      this.addRevision(id, definition, yaml);
      this.events.emitEvent("workflow.updated", { workflowId: id });
    });
    return { workflow: this.getWorkflow(id), diagnostics };
  }

  private addRevision(workflowId: string, def: WorkflowDef, yaml: string): string {
    const seq = (q.get<{ s: number | null }>(this.db, "SELECT MAX(seq) s FROM revisions WHERE workflow_id=?", workflowId)?.s ?? 0) + 1;
    const id = newId("rev");
    q.run(this.db, "INSERT INTO revisions(id,workflow_id,seq,hash,yaml,def_json,created_at) VALUES (?,?,?,?,?,?,?)",
      id, workflowId, seq, contentHash(def), yaml, JSON.stringify(def), Date.now());
    q.run(this.db, "UPDATE workflows SET current_revision_id=?, name=?, updated_at=? WHERE id=?", id, def.metadata.name, Date.now(), workflowId);
    // A queued occurrence belongs to the definition the user enabled.
    q.run(this.db, "DELETE FROM schedule_state WHERE workflow_id=?", workflowId);
    return id;
  }

  updateWorkflow(id: string, input: WorkflowInput, ifMatch?: string) {
    const wf = this.requireWorkflow(id);
    if (ifMatch && ifMatch !== wf.current_revision_id) throw conflict("workflow was changed elsewhere; reload to see the latest", { currentRevision: wf.current_revision_id });
    const { definition, diagnostics, yaml } = this.validated(input);
    const cur = q.get<{ hash: string; yaml: string }>(this.db, "SELECT hash, yaml FROM revisions WHERE id=?", wf.current_revision_id);
    // Layout-only edits replace the yaml of the current revision without creating a new one.
    const hash = contentHash(definition);
    tx(this.db, () => {
      if (cur && (cur.hash === hash || contentHash(this.def(wf.current_revision_id!)) === hash)) {
        q.run(this.db, "UPDATE revisions SET hash=?, yaml=?, def_json=? WHERE id=?", hash, yaml, JSON.stringify(definition), wf.current_revision_id);
        this.defCache.delete(wf.current_revision_id!);
      } else {
        this.addRevision(id, definition, yaml);
      }
      this.events.emitEvent("workflow.updated", { workflowId: id });
    });
    return { workflow: this.getWorkflow(id), diagnostics };
  }

  setWorkflowEnabled(id: string, enabled: boolean) {
    this.requireWorkflow(id);
    tx(this.db, () => {
      q.run(this.db, "UPDATE workflows SET enabled=?, updated_at=? WHERE id=?", enabled ? 1 : 0, Date.now(), id);
      if (!enabled) q.run(this.db, "DELETE FROM schedule_state WHERE workflow_id=?", id);
      this.events.emitEvent("workflow.updated", { workflowId: id });
    });
    return this.getWorkflow(id);
  }

  deleteWorkflow(id: string) {
    this.requireWorkflow(id);
    const activeRuns = q.get<{ n: number }>(this.db, "SELECT COUNT(*) n FROM runs WHERE workflow_id=? AND status NOT IN ('succeeded','failed','canceled')", id)!.n;
    if (activeRuns) throw conflict(`workflow has ${activeRuns} active run(s); cancel them first`);
    tx(this.db, () => {
      q.run(this.db, "UPDATE workflows SET deleted_at=? WHERE id=?", Date.now(), id);
      this.events.emitEvent("workflow.deleted", { workflowId: id });
    });
  }

  requireWorkflow(id: string) {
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
      if (this.defCache.size >= 256) this.defCache.delete(this.defCache.keys().next().value!);
      this.defCache.set(revisionId, d);
    }
    return d;
  }

  getWorkflow(id: string): WorkflowView {
    const w = this.requireWorkflow(id);
    const rev = q.get<{ id: string; seq: number; yaml: string; hash: string; created_at: number }>(this.db, "SELECT id, seq, yaml, hash, created_at FROM revisions WHERE id=?", w.current_revision_id);
    if (!rev) throw notFound("workflow revision");
    const last = q.get<RunRow>(this.db, "SELECT * FROM runs WHERE workflow_id=? ORDER BY created_at DESC LIMIT 1", id);
    return {
      id: w.id, name: w.name, enabled: !!w.enabled, createdAt: w.created_at, updatedAt: w.updated_at,
      revision: { id: rev.id, seq: rev.seq, hash: rev.hash, createdAt: rev.created_at },
      yaml: rev.yaml, definition: this.def(rev.id),
      lastRun: last ? summarizeRuns(this.db, [last])[0] : null,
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
    this.requireWorkflow(id);
    return q.all<{ id: string; seq: number; hash: string; created_at: number }>(this.db, "SELECT id, seq, hash, created_at FROM revisions WHERE workflow_id=? ORDER BY seq DESC", id)
      .map((r) => ({ id: r.id, seq: r.seq, hash: r.hash, createdAt: r.created_at }));
  }

  revisionYaml(revisionId: string) {
    const r = q.get<{ yaml: string }>(this.db, "SELECT yaml FROM revisions WHERE id=?", revisionId);
    if (!r) throw notFound("revision");
    return r.yaml;
  }
}
