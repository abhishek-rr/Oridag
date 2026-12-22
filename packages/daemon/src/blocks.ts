import { newId, type ResolvedStep } from "@oridag/schema";
import type { BlockRequest } from "./outcome.js";
import type { InterventionAnswer } from "./adapters/types.js";
import type { StepRow, InterventionRow } from "./run-queries.js";
import type { StepChange } from "./progress.js";
import { sha256, type TaskService } from "./task.js";
import type { EventLog } from "./events.js";
import { q, type Database } from "./db.js";
import { conflict, invalid } from "./errors.js";
import { retryDelay } from "./attempt.js";

export type InboxReply = InterventionAnswer | { decision: "check"; text?: never; optionId?: never };

export interface Block {
  request: BlockRequest;
  nextCheck: number | null;
  expires: number | null;
  artifactDigest?: string;
}

/** Human decisions do not spend the retry budget. Only explicit time limits expire them. */
export function planBlock(request: BlockRequest, step: ResolvedStep, retryNumber: number): Block | null {
  if (request.kind !== "waiting") {
    return { request, nextCheck: null, expires: step.decisionTimeoutMs === null ? null : Date.now() + step.decisionTimeoutMs };
  }
  const delay = retryDelay({ ...step.retry, max: step.retry.maxChecks }, retryNumber);
  return delay === null ? null : { request, nextCheck: Date.now() + delay, expires: null };
}

function decisionNote(title: string, answer: InboxReply) {
  const action = answer.decision === "allow" ? "Approved" : answer.decision === "deny" ? "Changes requested" : "Answer";
  return [title, action, answer.text?.trim()].filter(Boolean).join("\n");
}

/** A durable block outlives its process. Engine commits each change with the step transition. */
export class StepBlocks {
  constructor(private db: Database, private events: EventLog, private tasks: TaskService) {}

  open(row: StepRow, attemptId: string, block: Block, onTimeout: ResolvedStep["onInterventionTimeout"]): StepChange {
    const { request, nextCheck, expires } = block;
    const { kind, title, url, artifact } = request;
    const id = newId("int");
    q.run(this.db, `INSERT INTO interventions
      (id,run_id,step_run_id,attempt_id,kind,status,title,payload_json,created_at,expires_at,durable)
      VALUES (?,?,?,?,?,'open',?,?,?,?,1)`, id, row.run_id, row.id, attemptId, kind, title,
      JSON.stringify({ url, artifact, artifactDigest: block.artifactDigest, onTimeout }), Date.now(), expires);
    this.events.emitEvent("intervention.created", {
      interventionId: id, runId: row.run_id, stepId: row.step_id, kind, title,
    }, row.run_id);
    return { status: "suspended", next_retry_at: nextCheck, task_checkpoint: this.tasks.outputDigest(row.run_id, "TASK.md") };
  }

  current(step: StepRow) {
    const item = q.get<InterventionRow>(this.db,
      "SELECT * FROM interventions WHERE step_run_id=? AND durable=1 AND status='open'", step.id);
    if (!item) throw conflict("step has no open request");
    return item;
  }

  resolve(step: StepRow, item: InterventionRow, reply: InboxReply): StepChange {
    if (step.status !== "suspended" || item.step_run_id !== step.id) throw conflict("step is no longer blocked");
    if (reply.optionId !== undefined) throw invalid("this request has no options");
    if (item.kind === "waiting") {
      if (reply.decision !== "check" || reply.text !== undefined) throw invalid("waiting takes check only");
    } else {
      if (item.kind === "approval" && reply.decision !== "allow" && reply.decision !== "deny") throw invalid("approve or request changes");
      if (item.kind === "question" && reply.decision !== "answer") throw invalid("provide an answer");
      if (reply.decision !== "allow" && !reply.text?.trim()) throw invalid("provide feedback or an answer");
    }
    if (reply.decision === "allow" && !this.artifactMatches(item)) {
      throw conflict("The artifact changed. Request changes and review a new copy.");
    }
    this.close(item, "resolved", reply);
    let checkpoint = step.task_checkpoint;
    if (item.kind !== "waiting") {
      const task = this.tasks.read(step.run_id);
      const note = decisionNote(item.title, reply).replace(/^/gm, "> ");
      const content = task.content + `\n### Feedback for ${step.step_id}\n\n${note}\n`;
      this.tasks.writeFeedback(step.run_id, item.id, task.content, content);
      // A required TASK.md input may advance through this step's own feedback only.
      if (checkpoint === sha256(task.content)) checkpoint = sha256(content);
      this.events.emitEvent("task.updated", { runId: step.run_id, by: "you" }, step.run_id);
    }
    return {
      status: "ready", ready_at: Date.now(), next_retry_at: null, task_checkpoint: checkpoint,
      // Exclude human continuations from both failure retries and scheduled checks.
      retry_base: step.retry_base + (item.kind === "waiting" ? 0 : 1),
    };
  }

  close(item: InterventionRow, status: "canceled" | "expired" | "resolved", reply?: InboxReply) {
    const result = q.run(this.db,
      "UPDATE interventions SET status=?,response_json=?,resolved_at=? WHERE id=? AND status='open' AND durable=1",
      status, reply ? JSON.stringify(reply) : null, Date.now(), item.id);
    if (!result.changes) throw conflict("request already closed");
    this.events.emitEvent("intervention.updated", { interventionId: item.id, status }, item.run_id);
  }

  /** The approved file can change while a run is paused or waiting for capacity. */
  refreshReview(step: StepRow, settings: ResolvedStep): StepChange | undefined {
    const review = this.previousRequest(step);
    if (review?.kind !== "approval" || !review.response_json || JSON.parse(review.response_json).decision !== "allow") return;
    const { url, artifact, artifactDigest } = JSON.parse(review.payload_json);
    if (!artifact) return;
    const digest = this.tasks.outputDigest(step.run_id, artifact);
    if (digest === artifactDigest) return;
    if (!digest) return { status: "failed_inputs", error_code: "failed_inputs", error: "The reviewed artifact is missing", ended_at: Date.now() };
    const block = planBlock({ status: "blocked", kind: "approval", title: review.title, url, artifact }, settings, 0)!;
    block.artifactDigest = digest;
    const change = this.open(step, review.attempt_id, block, settings.onInterventionTimeout);
    // Replace the invalid decision. No new attempt has run.
    return { ...change, retry_base: Math.max(0, step.retry_base - 1) };
  }

  /** Once requested, review remains required across revisions and intermediate questions. */
  requiredReview(step: StepRow, attemptId: string): BlockRequest | undefined {
    const review = q.get<InterventionRow>(this.db,
      `SELECT * FROM interventions WHERE step_run_id=? AND durable=1 AND kind='approval'
       ORDER BY rowid DESC LIMIT 1`, step.id);
    if (!review) return;
    const { url, artifact, artifactDigest } = JSON.parse(review.payload_json);
    if (review.response_json && JSON.parse(review.response_json).decision === "allow" &&
        (!artifact || (this.artifactMatches(review) && this.tasks.outputDigest(step.run_id, artifact, attemptId) === artifactDigest))) return;
    return { status: "blocked", kind: "approval", title: review.title, url, artifact };
  }

  private artifactMatches(item: InterventionRow) {
    const { artifact, artifactDigest } = JSON.parse(item.payload_json);
    return !artifact || this.tasks.outputDigest(item.run_id, artifact) === artifactDigest;
  }

  private previousRequest(step: StepRow) {
    return q.get<InterventionRow>(this.db,
      `SELECT i.* FROM interventions i JOIN attempts a ON a.id=i.attempt_id
       WHERE i.step_run_id=? AND i.durable=1 AND a.n=? ORDER BY i.rowid DESC LIMIT 1`, step.id, step.attempt_count);
  }

  /** A reply is scoped to the exact attempt that asked. Never replay an older approval. */
  continuation(step: StepRow) {
    const last = this.previousRequest(step);
    if (!last) return;
    if (last.status !== "resolved" || !last.response_json) {
      return `Previous request was ${last.status}. It was not approved. Re-evaluate: ${last.title}`;
    }
    const answer: InboxReply = JSON.parse(last.response_json);
    const { url, artifact } = JSON.parse(last.payload_json);
    const message = answer.decision === "check" ? `Recheck: ${last.title}` : decisionNote(last.title, answer);
    const next = answer.decision === "deny" ? "Revise the work and request approval again." : undefined;
    return [message, url, artifact, next].filter(Boolean).join("\n");
  }
}
