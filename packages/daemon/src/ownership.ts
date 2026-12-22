import { join } from "node:path";

// Hold a separate, empty SQLite database exclusively. The OS releases the lock
// on process death. Never unlink the lock file while another starter can open it.
export const OWNERSHIP_FILE = ".daemon-owner.db";

export function claimDirectory(directory: string, waitMs = 0) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const owner = new DatabaseSync(join(directory, OWNERSHIP_FILE));
  try {
    owner.exec(`PRAGMA busy_timeout=${waitMs}; BEGIN EXCLUSIVE`);
    return owner;
  } catch (error) {
    owner.close();
    if ((error as { errcode?: number }).errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
}
