import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, renameSync, lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { diff3Merge } from "node-diff3";
import { q, tx, type Database } from "./db.js";
import { conflict, notFound, badRequest } from "./errors.js";

export const PREAMBLE_INLINE_LIMIT = 16 * 1024;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

export const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

export interface TaskVersion { seq: number; author: string; note: string | null; sha: string; size: number; createdAt: number }

function atomicWrite(file: string, data: string | Buffer) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

/** Walk regular files under dir (skips symlinks), returning relative posix paths. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

const hashDir = (dir: string) =>
  Object.fromEntries(listFiles(dir).map((f) => [f, sha256(readFileSync(join(dir, f)))]));

export interface MergeOutcome { conflicts: number; changed: boolean; artifactsChanged: string[]; version?: number }

/**
 * Per-run shared context: TASK.md + artifacts/. Each attempt gets a private copy; on exit
 * the copy is three-way merged back (base = what the attempt started with).
 */
export class TaskService {
  constructor(private db: Database, private tasksDir: string) {}

  dir(runId: string) { return join(this.tasksDir, runId); }
  file(runId: string) { return join(this.dir(runId), "TASK.md"); }

  seed(runId: string, title: string, workflowName: string, inputs: Record<string, unknown>) {
    const d = this.dir(runId);
    mkdirSync(join(d, "artifacts"), { recursive: true });
    const inputLines = Object.entries(inputs).map(([k, v]) => `- **${k}:** ${String(v).replace(/\n/g, " ")}`);
    const body = [
      `# ${title}`,
      "",
      `Workflow: ${workflowName} · Run: ${runId}`,
      "",
      "<!-- Shared context for this run. Each step appends a section titled \"### <step name>\"",
      "     with what it did, decisions, and pointers to files in artifacts/. Keep earlier sections intact. -->",
      "",
      ...(inputLines.length ? ["## Inputs", "", ...inputLines, ""] : []),
      "## Log",
      "",
    ].join("\n");
    atomicWrite(this.file(runId), body);
    this.recordVersion(runId, "oridag", "created");
  }

  read(runId: string): { content: string; version: number } {
    const f = this.file(runId);
    if (!existsSync(f)) throw notFound("task");
    return { content: readFileSync(f, "utf8"), version: this.latestVersion(runId) };
  }

  latestVersion(runId: string): number {
    return q.get<{ s: number | null }>(this.db, "SELECT MAX(seq) s FROM task_versions WHERE run_id=?", runId)?.s ?? 0;
  }

  versions(runId: string): TaskVersion[] {
    return q.all<{ seq: number; author: string; note: string | null; sha: string; size: number; created_at: number }>(
      this.db, "SELECT * FROM task_versions WHERE run_id=? ORDER BY seq", runId,
    ).map((r) => ({ seq: r.seq, author: r.author, note: r.note, sha: r.sha, size: r.size, createdAt: r.created_at }));
  }

  versionContent(runId: string, seq: number): string {
    const v = q.get<{ sha: string }>(this.db, "SELECT sha FROM task_versions WHERE run_id=? AND seq=?", runId, seq);
    if (!v) throw notFound("task version");
    const p = join(this.dir(runId), ".versions", v.sha);
    if (!existsSync(p)) throw notFound("task version blob");
    return readFileSync(p, "utf8");
  }

  private recordVersion(runId: string, author: string, note: string): number {
    const content = readFileSync(this.file(runId));
    const sha = sha256(content);
    const blob = join(this.dir(runId), ".versions", sha);
    if (!existsSync(blob)) atomicWrite(blob, content);
    return tx(this.db, () => {
      const seq = this.latestVersion(runId) + 1;
      q.run(this.db, "INSERT INTO task_versions(run_id, seq, author, note, sha, size, created_at) VALUES (?,?,?,?,?,?,?)",
        runId, seq, author, note, sha, content.length, Date.now());
      return seq;
    });
  }

  /** User edit from the UI, with optimistic concurrency. */
  write(runId: string, content: string, ifVersion: number | undefined, author = "you"): number {
    if (content.length > 2 * 1024 * 1024) throw badRequest("TASK.md is limited to 2 MiB");
    const cur = this.latestVersion(runId);
    if (!existsSync(this.file(runId))) throw notFound("task");
    if (ifVersion !== undefined && ifVersion !== cur) throw conflict(`task changed (now version ${cur})`, { version: cur });
    atomicWrite(this.file(runId), content);
    return this.recordVersion(runId, author, "edited");
  }

  /** Create the private copy for an attempt. Returns the copy's directory. */
  prepareAttempt(runId: string, attemptId: string): string {
    const base = join(this.dir(runId), ".attempts", attemptId);
    const work = join(base, "work");
    const snap = join(base, "base");
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(work, "artifacts"), { recursive: true });
    cpSync(this.file(runId), join(work, "TASK.md"));
    cpSync(join(this.dir(runId), "artifacts"), join(work, "artifacts"), { recursive: true });
    mkdirSync(snap, { recursive: true });
    cpSync(this.file(runId), join(snap, "TASK.md"));
    writeFileSync(join(snap, "artifacts.json"), JSON.stringify(hashDir(join(work, "artifacts"))));
    return work;
  }

  attemptDir(runId: string, attemptId: string) { return join(this.dir(runId), ".attempts", attemptId, "work"); }

  /**
   * Merge an attempt's copy back. Successful attempts merge normally; failed ones land inside
   * a callout so a later reader knows they did not finish. Conflicting hunks are never lost.
   */
  mergeAttempt(runId: string, attemptId: string, label: string, ok: boolean): MergeOutcome {
    const base = join(this.dir(runId), ".attempts", attemptId);
    const work = join(base, "work");
    if (!existsSync(work)) return { conflicts: 0, changed: false, artifactsChanged: [] };
    const o = readFileSync(join(base, "base", "TASK.md"), "utf8");
    const theirs = existsSync(join(work, "TASK.md")) ? readFileSync(join(work, "TASK.md"), "utf8") : o;
    const ours = readFileSync(this.file(runId), "utf8");
    let result = ours;
    let conflicts = 0;
    if (theirs !== o) {
      if (ok) {
        const m = mergeText(ours, o, theirs, label);
        result = m.text;
        conflicts = m.conflicts;
      } else {
        const added = addedLines(o, theirs);
        if (added.trim()) {
          result = ensureTrailingNewline(ours) + "\n" +
            `> [!WARNING]\n> Notes from ${label}, which did not finish. Treat as unverified.\n>\n` +
            added.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n") + "\n";
        }
      }
    }
    // Artifacts: copy files the attempt created or changed. If the canonical copy also changed
    // since the attempt started, keep both (the attempt's version gets a suffix).
    const artifactsChanged: string[] = [];
    const baseHashes: Record<string, string> = JSON.parse(readFileSync(join(base, "base", "artifacts.json"), "utf8"));
    const canonDir = join(this.dir(runId), "artifacts");
    const workDir = join(work, "artifacts");
    for (const f of listFiles(workDir)) {
      const src = join(workDir, f);
      if (statSync(src).size > MAX_ARTIFACT_BYTES) continue;
      const data = readFileSync(src);
      const h = sha256(data);
      if (baseHashes[f] === h) continue;
      const dst = join(canonDir, f);
      const canonHash = existsSync(dst) ? sha256(readFileSync(dst)) : undefined;
      let target = dst;
      if (canonHash !== undefined && canonHash !== baseHashes[f] && canonHash !== h) {
        target = dst.replace(/(\.[^./]*)?$/, (ext) => `.${label.replace(/[^A-Za-z0-9_-]+/g, "-")}${ext}`);
        conflicts++;
      }
      if (!ok) target = target.replace(/(\.[^./]*)?$/, (ext) => `.unfinished${ext}`);
      atomicWrite(target, data);
      artifactsChanged.push(relative(canonDir, target).split(sep).join("/"));
    }
    const changed = result !== ours;
    let version: number | undefined;
    if (changed) atomicWrite(this.file(runId), result);
    if (changed || artifactsChanged.length) version = this.recordVersion(runId, label, ok ? "merged" : "merged (unfinished)");
    rmSync(base, { recursive: true, force: true });
    return { conflicts, changed, artifactsChanged, version };
  }

  discardAttempt(runId: string, attemptId: string) {
    rmSync(join(this.dir(runId), ".attempts", attemptId), { recursive: true, force: true });
  }

  artifactPath(runId: string, rel: string): string {
    const root = join(this.dir(runId), "artifacts");
    const p = join(root, rel);
    if (!p.startsWith(root + sep)) throw badRequest("invalid artifact path");
    return p;
  }

  artifacts(runId: string) {
    const root = join(this.dir(runId), "artifacts");
    return listFiles(root).map((f) => {
      const st = statSync(join(root, f));
      return { path: f, size: st.size, modifiedAt: st.mtimeMs };
    });
  }

  /** Digest of a declared output inside the canonical task folder (relative to the task dir). */
  outputDigest(runId: string, file: string): string | null {
    const p = join(this.dir(runId), file);
    if (!p.startsWith(this.dir(runId) + sep) || !existsSync(p)) return null;
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null; // never follow links out of the task folder
    return sha256(readFileSync(p));
  }

  remove(runId: string) { rmSync(this.dir(runId), { recursive: true, force: true }); }
}

const ensureTrailingNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n");
const lines = (s: string) => s.split("\n");

export function mergeText(ours: string, base: string, theirs: string, label: string): { text: string; conflicts: number } {
  const regions = diff3Merge(lines(ours), lines(base), lines(theirs), { excludeFalseConflicts: true });
  const out: string[] = [];
  const unmerged: string[] = [];
  let conflicts = 0;
  for (const r of regions) {
    if (r.ok) out.push(...r.ok);
    else if (r.conflict) {
      conflicts++;
      const a = r.conflict.a;
      const b = r.conflict.b;
      const o = r.conflict.o;
      // Both sides only appended after the same point: keep both, ours first.
      if (o.length === 0 || (o.every((l) => l.trim() === "") )) {
        out.push(...a, ...(a.length && b.length && a[a.length - 1] !== "" ? [""] : []), ...b);
        conflicts--;
      } else {
        out.push(...a);
        unmerged.push(...b);
      }
    }
  }
  let text = out.join("\n");
  if (unmerged.length) {
    text = ensureTrailingNewline(text) + `\n### (unmerged edits from ${label})\n\n` + unmerged.join("\n") + "\n";
  }
  return { text, conflicts };
}

/** Lines present in `theirs` but not in `base` (in order). */
export function addedLines(base: string, theirs: string): string {
  const regions = diff3Merge(lines(base), lines(base), lines(theirs), { excludeFalseConflicts: true });
  const out: string[] = [];
  const baseSet = new Set(lines(base));
  // With a == o, any change from theirs appears as an ok region of b's lines; diff it simply.
  for (const r of regions) if (r.ok) for (const l of r.ok) if (!baseSet.has(l)) out.push(l);
  return out.join("\n").replace(/^\n+|\n+$/g, "");
}
