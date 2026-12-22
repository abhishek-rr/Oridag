import { EventEmitter } from "node:events";
import { afterCommit, q, type Database } from "./db.js";

export interface OridagEvent {
  seq: number;
  type: string;
  runId?: string;
  data: Record<string, unknown>;
  ts: number;
}

const RETAIN = 20_000;

/** Durable, ordered event log. Clients resume with Last-Event-ID; too-old cursors get 410. */
export class EventLog extends EventEmitter {
  private sinceTrim = 0;
  constructor(private db: Database) {
    super();
    this.setMaxListeners(1000);
  }

  emitEvent(type: string, data: Record<string, unknown> = {}, runId?: string): OridagEvent {
    const ts = Date.now();
    const r = q.run(this.db, "INSERT INTO events(type, run_id, data_json, ts) VALUES (?,?,?,?)", type, runId ?? null, JSON.stringify(data), ts);
    const ev: OridagEvent = { seq: Number(r.lastInsertRowid), type, runId, data, ts };
    if (++this.sinceTrim > 500) this.trim();
    afterCommit(this.db, () => this.emit("event", ev));
    return ev;
  }

  /** Not persisted (high-volume output); only live subscribers see it. */
  emitEphemeral(type: string, data: Record<string, unknown>, runId?: string) {
    this.emit("event", { seq: 0, type, runId, data, ts: Date.now() } satisfies OridagEvent);
  }

  trim(retain = RETAIN) {
    this.sinceTrim = 0;
    q.run(this.db, "DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events) - ?", retain);
  }

  /** Events after `since`. Returns null if the cursor fell out of retention. */
  after(since: number, limit = 1000): OridagEvent[] | null {
    const min = q.get<{ m: number | null }>(this.db, "SELECT MIN(seq) m FROM events")?.m;
    const max = this.latest();
    if (since > 0 && min !== null && min !== undefined && since < min - 1) return null;
    if (since > max) return null;
    return q
      .all<{ seq: number; type: string; run_id: string | null; data_json: string; ts: number }>(
        this.db, "SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", since, limit)
      .map((r) => ({ seq: r.seq, type: r.type, runId: r.run_id ?? undefined, data: JSON.parse(r.data_json), ts: r.ts }));
  }

  latest(): number {
    return q.get<{ m: number | null }>(this.db, "SELECT MAX(seq) m FROM events")?.m ?? 0;
  }
}
