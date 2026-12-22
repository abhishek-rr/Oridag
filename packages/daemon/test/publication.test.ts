import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, tx, type Database } from "../src/db.js";
import { sha256, TaskService } from "../src/task.js";

let root: string, db: Database, tasks: TaskService;
const run = "run_test";
const report = "artifacts/report.md";
const outputs = { report: { file: report } };
const publish = (id: string) => tx(db, () => tasks.publishAttempt(run, id, id, true, outputs));
const read = (file: string) => readFileSync(join(tasks.dir(run), file), "utf8");

function open() {
  db = openDb(join(root, "db"));
  tasks = new TaskService(db, join(root, "tasks"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "publication-"));
  open();
  tasks.seed(run, "Demo", "Demo", {});
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("attempt publication", () => {
  it("never attributes another parallel writer's output to this attempt", () => {
    const first = tasks.prepareAttempt(run, "a");
    const second = tasks.prepareAttempt(run, "b");
    const third = tasks.prepareAttempt(run, "c");
    writeFileSync(join(first, report), "first");
    writeFileSync(join(second, report), "second");
    writeFileSync(join(third, "TASK.md"), "partial");
    expect(publish("a").outputs.report.digest).toBe(sha256("first"));
    expect(publish("b")).toMatchObject({ errorCode: "output_conflict", outputs: {} });
    expect(read(report)).toBe("first");
    expect(read("artifacts/.unfinished/b/report.md")).toBe("second");
    expect(tasks.outputDigest(run, "artifacts/.unfinished/b/report.md")).toBeNull();
    expect(publish("c")).toMatchObject({ errorCode: "missing_output", outputs: {} });
    expect(tasks.read(run).content).toContain("did not finish");
  });

  it("checks the private TASK.md against concurrent writers when it is a declared output", () => {
    const declared = { notes: { file: "TASK.md" } };
    tasks.prepareAttempt(run, "a");
    tasks.write(run, "another writer", 1);
    const stale = tx(db, () => tasks.publishAttempt(run, "a", "a", true, declared));
    expect(stale).toMatchObject({ errorCode: "output_conflict", outputs: {} });
    tasks.prepareAttempt(run, "b");
    const inherited = tx(db, () => tasks.publishAttempt(run, "b", "b", true, declared));
    expect(inherited.warnings.join(" ")).toContain("unchanged");
    expect(inherited.outputs.notes.digest).toBe(sha256("another writer"));
  });

  it("warns for unchanged inherited outputs and excludes unfinished files from the next attempt", () => {
    const first = tasks.prepareAttempt(run, "a");
    writeFileSync(join(first, report), "first");
    publish("a");
    const failed = tasks.prepareAttempt(run, "b");
    writeFileSync(join(failed, report), "partial");
    tasks.mergeAttempt(run, "b", "bad", false);
    const next = tasks.prepareAttempt(run, "c");
    expect(readdirSync(join(next, "artifacts"))).toEqual(["report.md"]);
    const result = publish("c");
    expect(result.outputs.report.digest).toBe(sha256("first"));
    expect(result.warnings.join(" ")).toMatch(/unchanged/);
  });

  it("restores prior files and removes new ones after rollback, retaining the attempt for salvage", () => {
    const prior = tasks.read(run);
    writeFileSync(join(tasks.dir(run), report), "old");
    const work = tasks.prepareAttempt(run, "a");
    writeFileSync(join(work, "TASK.md"), prior.content + "new notes");
    writeFileSync(join(work, report), "new");
    writeFileSync(join(work, "artifacts/new"), "new file");
    expect(() => tx(db, () => {
      tasks.publishAttempt(run, "a", "a", true, outputs);
      throw new Error("interrupted before commit");
    })).toThrow("interrupted before commit");
    db.close();
    open();
    tasks.rollbackPublication(run, "a");
    tasks.rollbackPublication(run, "a");
    expect(tasks.read(run)).toEqual(prior);
    expect(read(report)).toBe("old");
    expect(existsSync(join(tasks.dir(run), "artifacts/new"))).toBe(false);
    expect(readFileSync(join(work, report), "utf8")).toBe("new");
    tasks.mergeAttempt(run, "a", "lost", false);
    expect(tasks.read(run).content).toContain("new notes");
    expect(read(report)).toBe("old");
  });

  it("never publishes, copies, or serves files through symlinks", () => {
    const artifactLink = join(tasks.dir(run), "artifacts/link");
    symlinkSync(root, artifactLink);
    const work = tasks.prepareAttempt(run, "a");
    expect(existsSync(join(work, "artifacts/link"))).toBe(false);
    symlinkSync(tasks.file(run), join(work, report));
    expect(publish("a").errorCode).toBe("missing_output");
    expect(() => tasks.artifactPath(run, "link/db")).toThrow();
    expect(tasks.outputDigest(run, "artifacts/link/db")).toBeNull();
  });

  it("keeps an optional missing output unbound without failing the attempt", () => {
    tasks.prepareAttempt(run, "a");
    const result = tx(db, () => tasks.publishAttempt(run, "a", "a", true, { report: { file: report, required: false } }));
    expect(result.outputs.report).toEqual({ file: report, digest: null });
    expect(result.errorCode).toBeUndefined();
  });

  it("keeps committed content when cleanup follows a restart", () => {
    const work = tasks.prepareAttempt(run, "a");
    writeFileSync(join(work, report), "published");
    writeFileSync(join(work, "TASK.md"), "published notes");
    publish("a");
    db.close();
    open();
    // Simulate a process exit after SQLite committed the outcome and before discardAttempt ran.
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare("INSERT INTO attempts (id, step_run_id, run_id, n, status, epoch, nonce, started_at, ended_at) VALUES (?, ?, ?, 1, 'exited_ok', 1, 'x', 1, 2)")
      .run("a", "step", run);
    db.exec("PRAGMA foreign_keys=ON");
    tasks.recoverPublications();
    expect(existsSync(work)).toBe(false);
    expect(read(report)).toBe("published");
    expect(tasks.read(run)).toEqual({ content: "published notes", version: 2 });
  });
});

describe("user edits", () => {
  it("leaves ordinary external edits alone on restart", () => {
    writeFileSync(tasks.file(run), "external edits");
    tasks.reconcile(run);
    expect(tasks.read(run).content).toBe("external edits");
  });

  it("restores the previous version after a failed database write", () => {
    const prior = tasks.read(run);
    db.exec("CREATE TRIGGER reject_edit BEFORE INSERT ON task_versions BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    expect(() => tasks.write(run, "edit", prior.version)).toThrow("simulated failure");
    expect(tasks.read(run)).toEqual(prior);
  });

  it("recovers the last committed version without losing interrupted edits", () => {
    const prior = tasks.read(run);
    const marker = join(root, "tasks", ".pending-edits", run);
    mkdirSync(join(root, "tasks", ".pending-edits"), { recursive: true });
    writeFileSync(marker, "");
    writeFileSync(tasks.file(run), "pending edit");
    tasks.recoverPublications();
    expect(existsSync(marker)).toBe(false);
    expect(tasks.read(run)).toEqual(prior);
    const files = readdirSync(join(tasks.dir(run), ".versions"));
    expect(files.map((file) => read(".versions/" + file))).toContain("pending edit");
    writeFileSync(marker, "");
    rmSync(tasks.file(run));
    tasks.reconcile(run);
    expect(tasks.read(run)).toEqual(prior);
  });
});
