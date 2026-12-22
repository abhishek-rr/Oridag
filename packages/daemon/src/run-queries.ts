import type { AttemptView, HarnessId, Intervention, RunStatus, RunSummary, StepStatus } from "@oridag/schema";
import { q, type Database } from "./db.js";

export interface RunRow {
  id: string; workflow_id: string; revision_id: string; trigger_id: string; trigger_type: string; request_id: string | null;
  defaults_json: string | null; status: Exclude<RunStatus, "paused">; paused: number; error: string | null; created_at: number; started_at: number | null; ended_at: number | null;
}
export interface StepRow {
  id: string; run_id: string; step_id: string; status: StepStatus; held: number; attempt_count: number; ready_at: number | null;
  task_checkpoint: string | null; next_retry_at: number | null; retry_base: number; error: string | null; error_code: string | null; harness: HarnessId; session_ref: string | null;
  outputs_json: string | null; started_at: number | null; ended_at: number | null;
}

export interface RunFilters { workflowId?: string; status?: string; limit?: number; before?: string }

/** Two grouped reads per page, independent of page size. */
export function summarizeRuns(db: Database, rows: RunRow[]): Omit<RunSummary, "workflowName">[] {
  if (!rows.length) return [];
  const ids = rows.map(run => run.id);
  const placeholders = ids.map(() => "?").join(",");
  const counts = new Map<string, Record<string, number>>();
  const stepCounts = q.all<{ run_id: string; status: StepStatus; n: number }>(db,
    `SELECT run_id, status, COUNT(*) n FROM step_runs WHERE run_id IN (${placeholders}) GROUP BY run_id, status`, ...ids);
  for (const row of stepCounts) {
    const byStatus = counts.get(row.run_id) ?? {};
    byStatus[row.status] = row.n;
    counts.set(row.run_id, byStatus);
  }
  const interventions = q.all<{ run_id: string; n: number }>(db,
    `SELECT run_id, COUNT(*) n FROM interventions WHERE run_id IN (${placeholders}) AND status='open' AND kind != 'waiting' GROUP BY run_id`, ...ids);
  const open = new Map(interventions.map(row => [row.run_id, row.n]));
  return rows.map(run => ({
    id: run.id, workflowId: run.workflow_id, revisionId: run.revision_id, triggerId: run.trigger_id, triggerType: run.trigger_type,
    requestId: run.request_id, status: run.paused && run.status === "running" ? "paused" : run.status,
    paused: !!run.paused, error: run.error, createdAt: run.created_at, startedAt: run.started_at, endedAt: run.ended_at,
    stepCounts: counts.get(run.id) ?? {}, openInterventions: open.get(run.id) ?? 0,
  }));
}

export function listRunSummaries(db: Database, filters: RunFilters): RunSummary[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filters.workflowId) { where.push("workflow_id=?"); args.push(filters.workflowId); }
  if (filters.status === "active") where.push("status NOT IN ('succeeded','failed','canceled')");
  else if (filters.status === "paused") where.push("status='running' AND paused=1");
  else if (filters.status === "running") where.push("status='running' AND paused=0");
  else if (filters.status) { where.push("status=?"); args.push(filters.status); }
  if (filters.before) { where.push("id < ?"); args.push(filters.before); }
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const rows = q.all<RunRow & { workflow_name: string }>(db,
    `SELECT runs.*, (SELECT name FROM workflows WHERE id=runs.workflow_id) workflow_name
     FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, ...args, limit);
  return summarizeRuns(db, rows).map((summary, index) => ({
    ...summary, workflowName: rows[index].workflow_name ?? summary.workflowId,
  }));
}

export function attemptsByStep(db: Database, runId: string) {
  const rows = q.all<AttemptView & { step_run_id: string }>(db,
    `SELECT step_run_id, id, n, status, exit_code exitCode, error, error_code errorCode,
            session_ref sessionRef, started_at startedAt, ended_at endedAt
     FROM attempts WHERE step_run_id IN (SELECT id FROM step_runs WHERE run_id=?) ORDER BY n`, runId);
  const byStep = new Map<string, AttemptView[]>();
  for (const { step_run_id, ...attempt } of rows) {
    const attempts = byStep.get(step_run_id) ?? [];
    attempts.push(attempt);
    byStep.set(step_run_id, attempts);
  }
  return byStep;
}

export interface InterventionRow {
  durable: number; step_run_id: string;
  id: string; run_id: string; attempt_id: string; kind: Intervention["kind"]; status: string;
  title: string; payload_json: string; response_json: string | null;
  created_at: number; expires_at: number | null; resolved_at: number | null;
}

export function listInterventions(db: Database, f: { runId?: string; status?: string; id?: string } = {}): Intervention[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.id) { where.push("i.id=?"); args.push(f.id); }
  if (f.runId) { where.push("i.run_id=?"); args.push(f.runId); }
  if (f.status) { where.push("i.status=?"); args.push(f.status); }
  // Never let older open requests fall off the history page.
  const limit = f.status === "open" || f.runId || f.id ? "" : "LIMIT 500";
  type Row = InterventionRow & { step_id: string; workflow_name: string; next_retry_at: number | null };
  return q.all<Row>(db, `SELECT i.*, s.step_id, s.next_retry_at, w.name workflow_name FROM interventions i
    JOIN step_runs s ON s.id=i.step_run_id JOIN runs r ON r.id=i.run_id JOIN workflows w ON w.id=r.workflow_id
    ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY (i.status='open') DESC, (i.kind='waiting'), i.created_at DESC, i.id DESC ${limit}`, ...args).map((i) => ({
    id: i.id, runId: i.run_id, stepId: i.step_id, attemptId: i.attempt_id, kind: i.kind, status: i.status, title: i.title,
    workflowName: i.workflow_name, payload: { ...JSON.parse(i.payload_json), ...(i.durable ? { durable: true } : {}) },
    nextCheckAt: i.kind === "waiting" && i.status === "open" ? i.next_retry_at : null,
    response: i.response_json ? JSON.parse(i.response_json) : null,
    createdAt: i.created_at, expiresAt: i.expires_at, resolvedAt: i.resolved_at,
  }));
}
