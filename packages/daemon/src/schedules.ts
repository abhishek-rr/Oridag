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

  private checkOne(workflowId: string, enabled: boolean, t: ScheduleTrigger, now: number) {
    const db = this.engine.db;
    const row = q.get<{ last_fire_at: number }>(db, "SELECT last_fire_at FROM schedule_state WHERE workflow_id=? AND trigger_id=?", workflowId, t.id);
    const setLast = (ts: number) => q.run(db, "INSERT INTO schedule_state(workflow_id,trigger_id,last_fire_at) VALUES (?,?,?) ON CONFLICT DO UPDATE SET last_fire_at=excluded.last_fire_at", workflowId, t.id, ts);
    if (!row) { setLast(now); return; }
    if (!enabled) { setLast(now); return; }
    const cron = new Cron(t.cron, { timezone: t.timezone, paused: true });
    const first = cron.nextRun(new Date(row.last_fire_at));
    if (!first || first.getTime() > now) return;
    // Find the latest due time and whether we missed any.
    let latest = first.getTime();
    let count = 1;
    for (let i = 0; i < 10_000; i++) {
      const n = cron.nextRun(new Date(latest));
      if (!n || n.getTime() > now) break;
      latest = n.getTime();
      count++;
    }
    const late = now - latest > GRACE_MS;
    if (late && (t.misfire ?? "skip") === "skip") {
      setLast(now);
      this.engine.events.emitEvent("schedule.skipped", { workflowId, triggerId: t.id, missed: count, reason: "misfire" });
      return;
    }
    const overlap = t.overlap ?? "skip_if_running";
    const active = q.get<{ n: number }>(db, "SELECT COUNT(*) n FROM runs WHERE workflow_id=? AND trigger_id=? AND status NOT IN ('succeeded','failed','canceled')", workflowId, t.id)!.n;
    if (active && overlap === "skip_if_running") {
      setLast(latest);
      this.engine.events.emitEvent("schedule.skipped", { workflowId, triggerId: t.id, reason: "previous run still active" });
      return;
    }
    if (active && overlap === "queue") return; // try again once the active run ends
    setLast(latest);
    this.engine.startRun(workflowId, { triggerId: t.id, triggerType: "schedule", requestId: `schedule:${t.id}:${latest}` });
  }
}
