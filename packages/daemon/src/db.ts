import { createRequire } from "node:module";
import type { DatabaseSync as DB } from "node:sqlite";

// node:sqlite prints an ExperimentalWarning on first load; silence just that one.
const origEmit = process.emitWarning;
(process as { emitWarning: unknown }).emitWarning = function (w: unknown, ...rest: unknown[]) {
  const msg = typeof w === "string" ? w : (w as Error)?.message;
  if (msg && msg.includes("SQLite")) return;
  return (origEmit as (...a: unknown[]) => void).call(process, w, ...rest);
};
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
process.emitWarning = origEmit;

export type Database = DB;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    current_revision_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE TABLE revisions (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    seq INTEGER NOT NULL,
    hash TEXT NOT NULL,
    yaml TEXT NOT NULL,
    def_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(workflow_id, seq)
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    revision_id TEXT NOT NULL REFERENCES revisions(id),
    trigger_id TEXT NOT NULL,
    trigger_type TEXT NOT NULL,
    request_id TEXT,
    status TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    UNIQUE(workflow_id, request_id)
  );
  CREATE INDEX runs_status ON runs(status);
  CREATE INDEX runs_wf ON runs(workflow_id, created_at);
  CREATE TABLE step_runs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    step_id TEXT NOT NULL,
    status TEXT NOT NULL,
    held INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    ready_at INTEGER,
    next_retry_at INTEGER,
    error TEXT,
    error_code TEXT,
    harness TEXT NOT NULL,
    session_ref TEXT,
    outputs_json TEXT,
    started_at INTEGER,
    ended_at INTEGER,
    UNIQUE(run_id, step_id)
  );
  CREATE INDEX step_runs_status ON step_runs(status);
  CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    step_run_id TEXT NOT NULL REFERENCES step_runs(id),
    run_id TEXT NOT NULL,
    n INTEGER NOT NULL,
    status TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    pid INTEGER,
    pid_start TEXT,
    nonce TEXT NOT NULL,
    exit_code INTEGER,
    error TEXT,
    error_code TEXT,
    session_ref TEXT,
    log_path TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE INDEX attempts_status ON attempts(status);
  CREATE TABLE interventions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_run_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    response_json TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    resolved_at INTEGER
  );
  CREATE INDEX interventions_status ON interventions(status);
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    run_id TEXT,
    data_json TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE schedule_state (
    workflow_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    last_fire_at INTEGER NOT NULL,
    PRIMARY KEY(workflow_id, trigger_id)
  );
  `,
  `ALTER TABLE step_runs ADD COLUMN retry_base INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE runs ADD COLUMN defaults_json TEXT;`,
  `ALTER TABLE schedule_state ADD COLUMN pending_at INTEGER;`,
  `CREATE INDEX attempts_step ON attempts(step_run_id, n);
   CREATE INDEX interventions_run ON interventions(run_id, status);`,
  `ALTER TABLE interventions ADD COLUMN durable INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE step_runs ADD COLUMN task_checkpoint TEXT;
   CREATE UNIQUE INDEX one_open_block ON interventions(step_run_id) WHERE durable=1 AND status='open';
   CREATE INDEX block_history ON interventions(step_run_id, resolved_at) WHERE durable=1;`,
  `DROP TABLE IF EXISTS task_versions;`,
];

export function openDb(file: string): Database {
  const db = new DatabaseSync(file);
  try {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version > MIGRATIONS.length) throw Error("This database requires a newer version of Oridag");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    for (let i = version; i < MIGRATIONS.length; i++) {
      tx(db, () => {
        db.exec(MIGRATIONS[i]);
        db.exec(`PRAGMA user_version=${i + 1}`);
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const transactions = new WeakMap<Database, Array<() => void>>();

export function afterCommit(db: Database, publish: () => void) {
  const pending = transactions.get(db);
  if (pending) pending.push(publish);
  else publish();
}

/** Synchronous nested writes join the outer transaction on this connection. */
export function tx<T>(db: Database, fn: () => T): T {
  if (transactions.has(db)) return fn();
  const pending: Array<() => void> = [];
  db.exec("BEGIN IMMEDIATE");
  transactions.set(db, pending);
  let result: T;
  try {
    result = fn();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    transactions.delete(db);
  }
  // A subscriber failure after COMMIT must never trigger filesystem rollback.
  for (const publish of pending) {
    try { publish(); }
    catch (error) { console.error("[oridagd] failed to publish committed change", error); }
  }
  return result;
}

/**
 * After the data dir moved from `from` to `to`, point stored paths at the new location: each attempt's
 * log file, and any path recorded in the event log. Returns the number of rows changed.
 */
export function rewriteDataDir(db: Database, from: string, to: string): number {
  const a = `${from}/`, b = `${to}/`;
  return tx(db, () =>
    Number(db.prepare("UPDATE attempts SET log_path = ? || substr(log_path, ?) WHERE substr(log_path, 1, ?) = ?").run(b, a.length + 1, a.length, a).changes) +
    Number(db.prepare("UPDATE events SET data_json = replace(data_json, ?, ?) WHERE instr(data_json, ?) > 0").run(a, b, a).changes));
}

type Row = Record<string, unknown>;
export const q = {
  get<T = Row>(db: Database, sql: string, ...params: unknown[]): T | undefined {
    return db.prepare(sql).get(...(params as never[])) as T | undefined;
  },
  all<T = Row>(db: Database, sql: string, ...params: unknown[]): T[] {
    return db.prepare(sql).all(...(params as never[])) as T[];
  },
  run(db: Database, sql: string, ...params: unknown[]) {
    return db.prepare(sql).run(...(params as never[]));
  },
};
