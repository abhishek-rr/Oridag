import { claimDirectory, OWNERSHIP_FILE } from "./ownership.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmdirSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface Paths {
  dataDir: string;
  dbFile: string;
  socket: string;
  tasksDir: string;
  logsDir: string;
  /** Per-run folders that steps without a project folder work in. */
  workspacesDir: string;
  lockFile: string;
  crashLedger: string;
}

/**
 * Written into the data dir when it is moved from its old location, holding the old path. The daemon
 * rewrites the paths its database stored under the old location, then deletes the file.
 */
export const MOVED_FROM_FILE = "moved-from";

/** ~/.oridag: the same short path, without spaces, on every OS. Agents read these paths in their prompts. */
export function homeDataDir(home = homedir()): string {
  return join(home, ".oridag");
}

/** Where Oridag kept its data before ~/.oridag: the platform's app-data folder. */
export function legacyDataDir(platform: NodeJS.Platform = process.platform, home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Oridag");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "oridag");
}

export type LegacyMove =
  /** Nothing at the old location. */
  | { status: "none" }
  | { status: "moved"; from: string; to: string }
  /** A daemon is still running from the old location; left in place until it stops. */
  | { status: "running"; from: string; pid: number }
  /** Both locations hold a database or a daemon owns one of the directories. */
  | { status: "conflict"; from: string; to: string; sourceBusy?: boolean };

let lastMove: LegacyMove = { status: "none" };
/** What the last defaultDataDir() call found at the old location, so callers can tell the user. */
export function lastLegacyMove(): LegacyMove { return lastMove; }

/**
 * Default data dir: $ORIDAG_HOME, else ~/.oridag. Data left at the old platform location is moved here
 * the first time; while a daemon from before the move is still running, its folder is used instead, so
 * `oridag stop` can still reach it.
 */
export function defaultDataDir(): string {
  if (process.env.ORIDAG_HOME) return process.env.ORIDAG_HOME;
  lastMove = moveLegacyDataDir();
  if (lastMove.status === "running") return lastMove.from;
  // A legacy owner may have acquired the lock but not yet written its PID.
  // Avoid initializing a second, empty database while that startup is in progress.
  if (lastMove.status === "conflict" && lastMove.sourceBusy) return lastMove.from;
  return homeDataDir();
}

/** True if dir is the old default location and ORIDAG_HOME doesn't point there. */
export function isLegacyDataDir(dir: string): boolean {
  return !process.env.ORIDAG_HOME && resolve(dir) === legacyDataDir();
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The pid in a data dir's lock file, if that process is still running. The daemon removes the file on a clean stop. */
function runningDaemon(dir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dir, "oridagd.lock"), "utf8").trim());
    return pid > 0 && pid !== process.pid && alive(pid) ? pid : null;
  } catch { return null; }
}

function isDir(p: string): boolean {
  try { return lstatSync(p).isDirectory(); } catch { return false; }
}

function move(from: string, to: string) {
  try { renameSync(from, to); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    // Publish only complete copies across filesystems.
    const temporary = `${to}.moving-${randomUUID()}`;
    cpSync(from, temporary, { recursive: true, preserveTimestamps: true });
    renameSync(temporary, to);
    rmSync(from, { recursive: true, force: true });
  }
}

/** Move everything in from into to, which exists already. A file present on both sides keeps both, the old one renamed. */
function merge(from: string, to: string, top = false) {
  const names = readdirSync(from);
  // Move the database last so the destination never appears ready without its files.
  if (top) names.sort((a, b) => Number(a === "oridag.db") - Number(b === "oridag.db"));
  for (const name of names) {
    if (top && name === OWNERSHIP_FILE) continue;
    const src = join(from, name), dst = join(to, name);
    if (!existsSync(dst)) move(src, dst);
    else if (isDir(src) && isDir(dst)) merge(src, dst);
    else move(src, `${dst}.before-move`);
  }
  if (!top) rmSync(from, { recursive: true, force: true });
}

/**
 * Move a data dir from its old location to the new one, once. Safe to call on every start: it does
 * nothing when the old location is empty or gone, when a daemon is still running from it, or when the
 * new location already has a database.
 */
export function moveLegacyDataDir(from = legacyDataDir(), to = homeDataDir()): LegacyMove {
  from = resolve(from); to = resolve(to);
  if (from === to || !isDir(from) || readdirSync(from).length === 0) return { status: "none" };
  const pid = runningDaemon(from);
  if (pid) return { status: "running", from, pid };
  const marker = join(to, MOVED_FROM_FILE);
  const separateDatabase = () => existsSync(join(to, "oridag.db")) &&
    (existsSync(join(from, "oridag.db")) || !existsSync(marker) || readFileSync(marker, "utf8") !== from);
  if (separateDatabase()) return { status: "conflict", from, to };
  mkdirSync(to, { recursive: true, mode: 0o700 });
  const destination = claimDirectory(to, 2000);
  if (!destination) return { status: "conflict", from, to };
  try {
    // Another client may have finished migration while we waited.
    if (!isDir(from)) return { status: "none" };
    if (separateDatabase()) return { status: "conflict", from, to };
    const source = claimDirectory(from);
    if (!source) return { status: "conflict", from, to, sourceBusy: true };
    try {
      for (const f of ["oridagd.sock", "oridagd.lock"]) rmSync(join(from, f), { force: true });
      writeFileSync(marker, from);
      merge(from, to, true);
    } finally {
      source.close();
    }
    rmSync(join(from, OWNERSHIP_FILE), { force: true });
    rmdirSync(from);
    return { status: "moved", from, to };
  } finally {
    destination.close();
  }
}

export function pathsFor(dataDir = defaultDataDir()): Paths {
  return {
    dataDir,
    dbFile: join(dataDir, "oridag.db"),
    // Unix socket paths are limited to ~104 bytes; tests use short temp dirs.
    socket: process.env.ORIDAG_SOCKET || join(dataDir, "oridagd.sock"),
    tasksDir: join(dataDir, "tasks"),
    logsDir: join(dataDir, "logs"),
    workspacesDir: join(dataDir, "workspaces"),
    lockFile: join(dataDir, "oridagd.lock"),
    crashLedger: join(dataDir, "crash-ledger.json"),
  };
}
