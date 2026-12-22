import { Cron } from "croner";
import type { ScheduleTrigger } from "@oridag/schema";
import { q } from "./db.js";
import type { Engine } from "./engine.js";

const GRACE_MS = 90_000;

export interface ScheduleInfo { workflowId: string; workflowName: string; triggerId: string; cron: string; timezone: string; enabled: boolean; nextRunAt: number | null; lastFireAt: number | null }

/** Fires schedule triggers. Missed fires (daemon off, laptop asleep) follow the trigger's misfire policy. */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  constructor(private engine: Engine, private now: () => number = Date.now, private intervalMs = 5000) {}

  start() { this.timer = setInterval(() => this.check(), this.intervalMs); this.timer.unref(); this.check(); }
  stop() { if (this.timer) clearInterval(this.timer); }

  private triggers() {
    const out: { workflowId: string; workflowName: string; enabled: boolean; t: ScheduleTrigger }[] = [];
    for (const w of q.all<{ id: string; name: string; enabled: number; current_revision_id: string }>(this.engine.db,
      "SELECT id, name, enabled, current_revision_id FROM workflows WHERE deleted_at IS NULL AND current_revision_id IS NOT NULL")) {
      const def = this.engine.def(w.current_revision_id);
      for (const t of def.triggers ?? []) if (t.type === "schedule") out.push({ workflowId: w.id, workflowName: w.name, enabled: !!w.enabled && t.enabled !== false, t });
    }
    return out;
  }

  info(): ScheduleInfo[] {
    return this.triggers().map(({ workflowId, workflowName, enabled, t }) => {
      const last = q.get<{ last_fire_at: number }>(this.engine.db, "SELECT last_fire_at FROM schedule_state WHERE workflow_id=? AND trigger_id=?", workflowId, t.id)?.last_fire_at ?? null;
      let next: number | null = null;
      try { next = new Cron(t.cron, { timezone: t.timezone, paused: true }).nextRun(new Date(this.now()))?.getTime() ?? null; } catch { /* invalid */ }
      return { workflowId, workflowName, triggerId: t.id, cron: t.cron, timezone: t.timezone, enabled: enabled && !this.engine.safeMode, nextRunAt: enabled ? next : null, lastFireAt: last };
    });
  }

  check() {
    if (this.engine.safeMode) return;
    const now = this.now();
    for (const { workflowId, enabled, t } of this.triggers()) {
      try { this.checkOne(workflowId, enabled, t, now); } catch (e) { console.error(`[oridagd] schedule ${workflowId}/${t.id}:`, (e as Error).message); }
    }
  }

  private checkOne(workflowId: string, enabled: boolean, trigger: ScheduleTrigger, now: number) {
    const { db, events } = this.engine;
    const triggerId = trigger.id;
    const row = q.get<{ last_fire_at: number; pending_at: number | null }>(db,
      "SELECT last_fire_at, pending_at FROM schedule_state WHERE workflow_id=? AND trigger_id=?", workflowId, triggerId);
    const save = (cursor: number, pending: number | null) => q.run(db,
      `INSERT INTO schedule_state(workflow_id,trigger_id,last_fire_at,pending_at) VALUES (?,?,?,?)
       ON CONFLICT DO UPDATE SET last_fire_at=excluded.last_fire_at,pending_at=excluded.pending_at`,
      workflowId, triggerId, cursor, pending);

    if (!row || !enabled) {
      save(now, null);
      return;
    }

    const requestId = (time: number) => `schedule:${triggerId}:${time}`;
    let pending = row.pending_at;
    // Admission may have committed immediately before the daemon stopped.
    if (pending !== null && q.get(db, "SELECT 1 FROM runs WHERE workflow_id=? AND request_id=?", workflowId, requestId(pending))) {
      pending = null;
      save(row.last_fire_at, null);
    }
    const due = latestDue(trigger, row.last_fire_at, now);
    if (!due && pending === null) return;
    const cursor = due?.time ?? row.last_fire_at;
    if (pending === null && now - cursor > GRACE_MS && trigger.misfire !== "run_once") {
      save(now, null);
      events.emitEvent("schedule.skipped", { workflowId, triggerId, missed: due?.count, reason: "misfire" });
      return;
    }

    const active = trigger.overlap !== "allow" && q.get(db,
      "SELECT 1 FROM runs WHERE workflow_id=? AND trigger_id=? AND status NOT IN ('succeeded','failed','canceled') LIMIT 1",
      workflowId, triggerId);
    if (active && trigger.overlap !== "queue" && pending === null) {
      save(cursor, null);
      events.emitEvent("schedule.skipped", { workflowId, triggerId, reason: "previous run still active" });
      return;
    }

    // Remember the first accepted occurrence separately from the cron cursor. Further
    // overlaps coalesce. Replaying after a crash uses the same request ID.
    const occurrence = pending ?? cursor;
    if (due) save(cursor, occurrence);
    if (active) return;
    this.engine.startRun(workflowId, { triggerId, triggerType: "schedule", requestId: requestId(occurrence) });
    save(cursor, null);
  }
}

function latestDue(trigger: ScheduleTrigger, cursor: number, now: number) {
  const cron = new Cron(trigger.cron, { timezone: trigger.timezone, paused: true });
  let time = cursor;
  let count = 0;
  while (count < 10_000) {
    const next = cron.nextRun(new Date(time));
    if (!next || next.getTime() > now) break;
    time = next.getTime();
    count++;
  }
  return count ? { time, count } : null;
}
