import { claimDirectory } from "../src/ownership.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeDataDir, legacyDataDir, moveLegacyDataDir, MOVED_FROM_FILE } from "../src/paths.js";
import { startDaemon } from "../src/daemon.js";
import { OridagClient } from "../src/client.js";
import { runTo, wf } from "./helpers.js";

let dir: string, from: string, to: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "odp-"));
  from = join(dir, "Application Support", "Oridag");
  to = join(dir, ".oridag");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function oldData(files: Record<string, string> = {}) {
  mkdirSync(join(from, "tasks", "run_1"), { recursive: true });
  mkdirSync(join(from, "logs"), { recursive: true });
  writeFileSync(join(from, "oridag.db"), "db");
  writeFileSync(join(from, "tasks", "run_1", "TASK.md"), "# task");
  for (const [f, s] of Object.entries(files)) writeFileSync(join(from, f), s);
}

describe("data folder location", () => {
  it("is ~/.oridag, and the old default was the platform's app-data folder", () => {
    expect(homeDataDir("/home/u")).toBe("/home/u/.oridag");
    expect(legacyDataDir("darwin", "/Users/u", {})).toBe("/Users/u/Library/Application Support/Oridag");
    expect(legacyDataDir("linux", "/home/u", {})).toBe("/home/u/.local/share/oridag");
    expect(legacyDataDir("linux", "/home/u", { XDG_DATA_HOME: "/x" })).toBe("/x/oridag");
  });

  it("does nothing when the old folder is missing or empty", () => {
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "none" });
    mkdirSync(from, { recursive: true });
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "none" });
    expect(existsSync(to)).toBe(false);
  });

  it("moves the folder, drops the stopped daemon's socket and lock, and leaves a marker", () => {
    oldData({ "oridagd.sock": "", "oridagd.lock": "999999999" }); // a lock whose process is gone
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "moved", from, to });
    expect(existsSync(from)).toBe(false);
    expect(readFileSync(join(to, "tasks", "run_1", "TASK.md"), "utf8")).toBe("# task");
    expect(existsSync(join(to, "oridagd.sock"))).toBe(false);
    expect(existsSync(join(to, "oridagd.lock"))).toBe(false);
    expect(readFileSync(join(to, MOVED_FROM_FILE), "utf8")).toBe(from);
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "none" }); // once only
  });

  it("leaves the folder alone while its daemon is still running", () => {
    oldData({ "oridagd.lock": String(process.ppid) });
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "running", from, pid: process.ppid });
    expect(existsSync(join(from, "oridag.db"))).toBe(true);
    expect(existsSync(to)).toBe(false);
  });

  it("respects ownership even before the legacy daemon writes its PID", () => {
    oldData();
    const owner = claimDirectory(from)!;
    try {
      expect(moveLegacyDataDir(from, to).status).toBe("conflict");
      expect(readFileSync(join(from, "oridag.db"), "utf8")).toBe("db");
    } finally {
      owner.close();
    }
    expect(moveLegacyDataDir(from, to).status).toBe("moved");
  });

  it("leaves both alone when each has a database", () => {
    oldData();
    mkdirSync(to);
    writeFileSync(join(to, "oridag.db"), "other");
    expect(moveLegacyDataDir(from, to)).toEqual({ status: "conflict", from, to });
    expect(readFileSync(join(to, "oridag.db"), "utf8")).toBe("other");
    expect(existsSync(join(from, "oridag.db"))).toBe(true);
  });

  it("merges into a new folder that only holds files made before the move", () => {
    oldData();
    writeFileSync(join(from, "logs", "daemon.log"), "old log");
    mkdirSync(join(to, "logs"), { recursive: true });
    writeFileSync(join(to, "logs", "daemon.log"), "new log");
    expect(moveLegacyDataDir(from, to).status).toBe("moved");
    expect(existsSync(from)).toBe(false);
    expect(readFileSync(join(to, "oridag.db"), "utf8")).toBe("db");
    expect(readFileSync(join(to, "logs", "daemon.log"), "utf8")).toBe("new log");
    expect(readFileSync(join(to, "logs", "daemon.log.before-move"), "utf8")).toBe("old log");
  });

  it("finishes an interrupted move before opening a partially moved database", () => {
    oldData({ "oridag.db-wal": "wal" });
    mkdirSync(to);
    writeFileSync(join(to, MOVED_FROM_FILE), from);
    renameSync(join(from, "oridag.db"), join(to, "oridag.db"));
    expect(moveLegacyDataDir(from, to).status).toBe("moved");
    expect(readFileSync(join(to, "oridag.db-wal"), "utf8")).toBe("wal");
    expect(readFileSync(join(to, "tasks", "run_1", "TASK.md"), "utf8")).toBe("# task");
  });

  it("keeps old runs' logs readable after a move", async () => {
    const project = join(dir, "proj");
    mkdirSync(project);
    let d = await startDaemon({ dataDir: from, socket: join(dir, "a.sock"), quiet: true });
    let c = new OridagClient(d.paths.socket);
    const w = (await c.post("/v1/workflows", { yaml: wf(project, "  a:\n    prompt: \"@say hello from before\"\n") })).workflow;
    const run = (await c.post(`/v1/workflows/${w.id}/runs`, {})).run;
    const att = (await runTo(c, run.id)).steps[0].attempts[0];
    await d.stop();

    expect(moveLegacyDataDir(from, to).status).toBe("moved");
    d = await startDaemon({ dataDir: to, socket: join(dir, "b.sock"), quiet: true });
    try {
      c = new OridagClient(d.paths.socket);
      expect(existsSync(join(to, MOVED_FROM_FILE))).toBe(false);
      expect((await c.get(`/v1/attempts/${att.id}/events`)).some((x: any) => x.text === "hello from before")).toBe(true);
      expect((await c.get(`/v1/attempts/${att.id}/log`)).log).toContain("hello from before");
      const row = d.db.prepare("SELECT log_path FROM attempts WHERE id=?").get(att.id) as { log_path: string };
      expect(row.log_path.startsWith(`${to}/logs/`)).toBe(true);
    } finally { await d.stop(); }
  });
});
