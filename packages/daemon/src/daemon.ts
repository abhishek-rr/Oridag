import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { Server } from "node:http";
import { join } from "node:path";
import { openDb, rewriteDataDir, type Database } from "./db.js";
import { EventLog } from "./events.js";
import { TaskService } from "./task.js";
import { Engine } from "./engine.js";
import { Scheduler } from "./schedules.js";
import { createApi } from "./api.js";
import { LoginManager } from "./login.js";
import { isLegacyDataDir, lastLegacyMove, MOVED_FROM_FILE, pathsFor, type Paths } from "./paths.js";
import { defaultAdapters, detectAll, setHarnessPaths } from "./adapters/index.js";
import type { Adapter } from "./adapters/types.js";

export const VERSION = "0.1.0";

export class AlreadyRunningError extends Error {
  constructor(public socket: string) { super(`oridagd is already running (${socket})`); }
}

export interface DaemonOptions {
  dataDir?: string;
  socket?: string;
  adapters?: Record<string, Adapter>;
  safeMode?: boolean;
  scheduleIntervalMs?: number;
  quiet?: boolean;
}

export interface DaemonHandle {
  paths: Paths;
  engine: Engine;
  scheduler: Scheduler;
  db: Database;
  server: Server;
  stop(): Promise<void>;
  recovered: { lost: number; killed: number };
}

function probe(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(socket);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

interface Ledger { starts: number[]; clean: boolean }
const CRASH_WINDOW = 10 * 60_000;
const CRASH_LIMIT = 3;

function readLedger(p: string): Ledger {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return { starts: [], clean: true }; }
}

export async function startDaemon(o: DaemonOptions = {}): Promise<DaemonHandle> {
  // A launchd/systemd service installed before the move still passes the old folder; use the new one.
  const legacyArg = !!o.dataDir && isLegacyDataDir(o.dataDir);
  const paths = pathsFor(legacyArg ? undefined : o.dataDir);
  if (o.socket) paths.socket = o.socket;
  const moved = lastLegacyMove();
  if (!o.quiet && moved.status === "moved") console.log(`[oridagd] moved data from ${moved.from} to ${moved.to}`);
  if (!o.quiet && moved.status === "conflict") console.warn(`[oridagd] data exists in both ${moved.from} and ${moved.to}; using ${moved.to} and leaving the other alone`);
  if (!o.quiet && legacyArg) console.warn(`[oridagd] started with the old data folder ${o.dataDir}; using ${paths.dataDir}. If you installed the service, run \`oridag service install\` again.`);
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  try { chmodSync(paths.dataDir, 0o700); } catch { /* not ours */ }
  mkdirSync(paths.tasksDir, { recursive: true });
  mkdirSync(paths.logsDir, { recursive: true });

  if (existsSync(paths.socket)) {
    if (await probe(paths.socket)) throw new AlreadyRunningError(paths.socket);
    unlinkSync(paths.socket);
  }

  // Crash ledger: repeated unclean starts put the daemon in safe mode (no dispatch, no schedules).
  const ledger = readLedger(paths.crashLedger);
  const now = Date.now();
  ledger.starts = ledger.clean ? [] : ledger.starts.filter((t) => now - t < CRASH_WINDOW);
  ledger.starts.push(now);
  const safeMode = o.safeMode ?? ledger.starts.length >= CRASH_LIMIT;
  ledger.clean = false;
  writeFileSync(paths.crashLedger, JSON.stringify(ledger));

  const db = openDb(paths.dbFile);
  const movedFrom = join(paths.dataDir, MOVED_FROM_FILE);
  if (existsSync(movedFrom)) {
    const from = readFileSync(movedFrom, "utf8").trim();
    if (from) rewriteDataDir(db, from, paths.dataDir);
    unlinkSync(movedFrom);
  }
  const events = new EventLog(db);
  const tasks = new TaskService(db, paths.tasksDir);
  const adapters = o.adapters ?? defaultAdapters();
  const engine = new Engine({ db, events, tasks, logsDir: paths.logsDir, workspacesDir: paths.workspacesDir, adapters, safeMode });
  const scheduler = new Scheduler(engine, Date.now, o.scheduleIntervalMs);
  setHarnessPaths(engine.settings().harnessPaths);
  events.on("event", (e) => { if (e.type === "settings.updated") setHarnessPaths(engine.settings().harnessPaths); });
  const recovered = await engine.recover();
  const logins = new LoginManager(adapters, (st) => {
    events.emitEphemeral("harness.login", { ...st });
    if (st.status === "succeeded") engine.events.emitEvent("harness.updated", { harness: st.harness });
  });

  let stopping: Promise<void> | undefined;
  const server = createApi({
    engine, version: VERSION, startedAt: now,
    detect: () => detectAll(adapters, engine.settings().harnessPaths),
    logins,
    exitSafeMode: () => {
      engine.safeMode = false;
      writeFileSync(paths.crashLedger, JSON.stringify({ starts: [], clean: false }));
      engine.events.emitEvent("daemon.updated", { safeMode: false });
      engine.tick();
    },
    scheduleInfo: () => scheduler.info(),
    onShutdown: () => void handle.stop().then(() => { if (!o.quiet) console.log("[oridagd] stopped"); }),
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new AlreadyRunningError(paths.socket) : e));
    const old = process.umask(0o177);
    server.listen(paths.socket, () => { process.umask(old); resolve(); });
  });
  chmodSync(paths.socket, 0o600);
  writeFileSync(paths.lockFile, String(process.pid));

  engine.start();
  scheduler.start();
  const stable = setTimeout(() => {
    writeFileSync(paths.crashLedger, JSON.stringify({ starts: [], clean: false }));
  }, 60_000);
  stable.unref();
  if (safeMode) events.emitEvent("daemon.updated", { safeMode: true });
  if (!o.quiet) console.log(`[oridagd] ${VERSION} listening on ${paths.socket}${safeMode ? " (safe mode)" : ""}`);

  const handle: DaemonHandle = {
    paths, engine, scheduler, db, server, recovered,
    stop() {
      stopping ??= (async () => {
        clearTimeout(stable);
        scheduler.stop();
        await logins.stopAll();
        await engine.stop();
        await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections?.(); });
        try { unlinkSync(paths.socket); } catch { /* gone */ }
        try { unlinkSync(paths.lockFile); } catch { /* gone */ }
        db.close();
        writeFileSync(paths.crashLedger, JSON.stringify({ starts: [], clean: true }));
      })();
      return stopping;
    },
  };
  return handle;
}
