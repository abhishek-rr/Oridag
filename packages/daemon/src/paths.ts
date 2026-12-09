import { homedir } from "node:os";
import { join } from "node:path";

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

/** Default data dir: $ORIDAG_HOME, else ~/Library/Application Support/Oridag (macOS) or $XDG_DATA_HOME/oridag. */
export function defaultDataDir(): string {
  if (process.env.ORIDAG_HOME) return process.env.ORIDAG_HOME;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Oridag");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "oridag");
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
