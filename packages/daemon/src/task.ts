import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, renameSync, lstatSync } from "node:fs";
import { dirname, join, relative, normalize, sep } from "node:path";
import type { ResolvedStep } from "@oridag/schema";
import { diff3Merge } from "node-diff3";
import { q, tx, type Database } from "./db.js";
import { ApiError, conflict, notFound, badRequest } from "./errors.js";

export const PREAMBLE_INLINE_LIMIT = 16 * 1024;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const RESERVED_ARTIFACT = /^artifacts\/\.(unfinished|conflicts)(\/|$)/;

export const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

export interface TaskVersion { seq: number; author: string; note: string | null; sha: string; size: number; createdAt: number }

function atomicWrite(file: string, data: string | Buffer, staging = dirname(file)) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(staging, `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Walk regular files under dir (skips symlinks), returning relative posix paths. */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return out;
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

export interface Publication extends MergeOutcome {
  outputs: Record<string, { file: string; digest: string | null }>;
  warnings: string[];
  errorCode?: string;
  error?: string;
}

interface Artifact {
  file: string;
  source: string;
  digest: string;
  changed: boolean;
  conflict: boolean;
}

interface UndoEntry { file: string; existed: boolean }

// The undo file lives on disk. Check its paths again on recovery before changing any files.
function taskPath(root: string, file: string): string {
  if (file !== "TASK.md" && !(file.startsWith("artifacts/") && file === normalize(file)))
    throw badRequest("invalid publication path");
  let path = root;
  for (const part of file.split("/")) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw badRequest("unexpected link in publication path");
  }
  return path;
}

/** Compare the private snapshot against both the original and the latest published content. */
function inspectArtifacts(root: string, work: string, original: Record<string, string>, declared: Set<string>, warnings: string[]) {
  const artifacts = new Map<string, Artifact>();
  for (const name of listFiles(join(work, "artifacts"))) {
    const file = join("artifacts", name);
    const source = join(work, file);
    if (RESERVED_ARTIFACT.test(file) || statSync(source).size > MAX_ARTIFACT_BYTES) {
      warnings.push(`Skipped ${file} (reserved folder or file exceeds 50 MiB)`);
      continue;
    }
    const digest = sha256(readFileSync(source));
    const before = Object.hasOwn(original, name) ? original[name] : undefined;
    if (before === digest && !declared.has(file)) continue;
    const destination = taskPath(root, file);
    const current = existsSync(destination) ? sha256(readFileSync(destination)) : undefined;
    const conflict = current !== before && current !== digest;
    artifacts.set(file, { file, source, digest, changed: before !== digest, conflict });
  }
  return artifacts;
}

/**
 * Per-run shared context: TASK.md + artifacts/. Each attempt gets a private copy; on exit
 * the copy is three-way merged back (base = what the attempt started with).
 */
export class TaskService {
  private readonly pendingEdits: string;
  private readonly publishing: string;

  constructor(private db: Database, private tasksDir: string) {
    this.pendingEdits = join(tasksDir, ".pending-edits");
    this.publishing = join(tasksDir, ".publishing");
    mkdirSync(this.pendingEdits, { recursive: true });
    mkdirSync(this.publishing, { recursive: true });
  }

  /** Small marker directories avoid scanning every historical Task on each restart. */
  recoverPublications() {
    for (const runId of readdirSync(this.pendingEdits)) this.reconcile(runId);
    for (const attemptId of readdirSync(this.publishing)) {
      const ended = q.get<{ run_id: string }>(this.db,
        "SELECT run_id FROM attempts WHERE id=? AND ended_at IS NOT NULL", attemptId);
      // Unfinished attempts are handled by Engine recovery after the old process has stopped.
      if (ended) this.discardAttempt(ended.run_id, attemptId);
    }
  }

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
    if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw badRequest("TASK.md is limited to 2 MiB");
    const cur = this.latestVersion(runId);
    if (!existsSync(this.file(runId))) throw notFound("task");
    if (ifVersion !== undefined && ifVersion !== cur) throw conflict(`task changed (now version ${cur})`, { version: cur });
    const marker = join(this.pendingEdits, runId);
    writeFileSync(marker, "");
    let version: number;
    try {
      atomicWrite(this.file(runId), content);
      version = this.recordVersion(runId, author, "edited");
    } catch (error) {
      this.reconcile(runId);
      throw error;
    }
    rmSync(marker);
    return version;
  }

  /** A user edit may have replaced TASK.md just before a crash rolled back its version row. */
  reconcile(runId: string) {
    const marker = join(this.pendingEdits, runId);
    if (!existsSync(marker)) return;
    const file = this.file(runId);
    const recorded = this.versionContent(runId, this.latestVersion(runId));
    const current = existsSync(file) ? readFileSync(file) : undefined;
    if (!current?.equals(Buffer.from(recorded))) {
      if (current) atomicWrite(join(this.dir(runId), ".versions", `uncommitted-${randomUUID()}`), current);
      atomicWrite(file, recorded);
    }
    rmSync(marker);
  }

  /** Create the private copy for an attempt. Returns the copy's directory. */
  prepareAttempt(runId: string, attemptId: string): string {
    const base = join(this.dir(runId), ".attempts", attemptId);
    const work = join(base, "work");
    const snap = join(base, "base");
    rmSync(base, { recursive: true, force: true });
    mkdirSync(join(work, "artifacts"), { recursive: true });
    cpSync(this.file(runId), join(work, "TASK.md"));
    const artifacts = join(this.dir(runId), "artifacts");
    cpSync(artifacts, join(work, "artifacts"), {
      recursive: true,
      filter: (file) => file !== join(artifacts, ".unfinished") && file !== join(artifacts, ".conflicts")
        && !lstatSync(file).isSymbolicLink(),
    });
    mkdirSync(snap, { recursive: true });
    cpSync(this.file(runId), join(snap, "TASK.md"));
    atomicWrite(join(snap, "artifacts.json"), JSON.stringify(hashDir(join(work, "artifacts"))));
    return work;
  }

  attemptDir(runId: string, attemptId: string) { return join(this.dir(runId), ".attempts", attemptId, "work"); }

  /** Back up every destination before publishing the manifest. Until then no live file has changed. */
  private saveUndo(runId: string, attemptId: string, files: string[]) {
    const attempt = dirname(this.attemptDir(runId, attemptId));
    const undo = join(attempt, "undo");
    mkdirSync(undo, { recursive: true });
    const entries = files.map((file, index) => {
      const target = taskPath(this.dir(runId), file);
      const existed = existsSync(target);
      if (existed) cpSync(target, join(undo, String(index)));
      return { file, existed };
    });
    atomicWrite(join(attempt, "undo.json"), JSON.stringify(entries));
    writeFileSync(join(this.publishing, attemptId), "");
  }

  /** Replayable even if the daemon stops halfway through undo. Keep work for lost-attempt recovery. */
  rollbackPublication(runId: string, attemptId: string) {
    const attempt = dirname(this.attemptDir(runId, attemptId));
    const manifest = join(attempt, "undo.json");
    if (!existsSync(manifest)) return;
    const entries: UndoEntry[] = JSON.parse(readFileSync(manifest, "utf8"));
    entries.forEach(({ file, existed }, index) => {
      const target = taskPath(this.dir(runId), file);
      if (existed) atomicWrite(target, readFileSync(join(attempt, "undo", String(index))), attempt);
      else rmSync(target, { force: true });
    });
    rmSync(join(this.publishing, attemptId), { force: true });
    rmSync(manifest);
  }

  /**
   * Call inside the transaction that records the attempt outcome. Only discard the attempt after
   * commit. On rollback or interrupted publication, restore the originals with rollbackPublication.
   */
  publishAttempt(runId: string, attemptId: string, label: string, ok: boolean, declared: ResolvedStep["outputs"]): Publication {
    const root = this.dir(runId);
    const work = this.attemptDir(runId, attemptId);
    const base = join(dirname(work), "base");
    const result: Publication = { conflicts: 0, changed: false, artifactsChanged: [], outputs: {}, warnings: [] };
    if (!ok && !existsSync(join(base, "artifacts.json"))) return result; // interrupted during preparation
    const original = readFileSync(join(base, "TASK.md"), "utf8");
    const current = readFileSync(this.file(runId), "utf8");
    const taskFile = taskPath(work, "TASK.md");
    const edited = existsSync(taskFile) ? readFileSync(taskFile, "utf8") : original;
    const merged = ok && edited !== original ? mergeText(current, original, edited, label) : { text: current, conflicts: 0 };
    const hashes = JSON.parse(readFileSync(join(base, "artifacts.json"), "utf8"));
    const declaredPaths = new Set(Object.values(declared).map(({ file }) => normalize(file)));
    const artifacts = inspectArtifacts(root, work, hashes, declaredPaths, result.warnings);

    // Validate what this attempt can actually publish, before publishing any successful notes.
    if (ok) {
      const missing: string[] = [], conflicts: string[] = [];
      for (const [name, { file, required }] of Object.entries(declared)) {
        const path = normalize(file);
        const artifact = artifacts.get(path);
        const isTask = path === "TASK.md" && existsSync(taskFile);
        const digest = isTask ? sha256(merged.text) : artifact?.digest ?? null;
        const inheritedTask = isTask && edited === original;
        if (artifact?.conflict || (isTask && merged.conflicts) || (inheritedTask && current !== original)) conflicts.push(file);
        if (!digest && required !== false) missing.push(file);
        if (inheritedTask || (artifact && !artifact.changed)) result.warnings.push(`Declared output ${file} is unchanged from the inherited copy`);
        result.outputs[name] = { file, digest };
      }
      if (conflicts.length) {
        result.errorCode = "output_conflict";
        result.error = `declared output changed concurrently: ${conflicts.join(", ")}`;
      } else if (missing.length) {
        result.errorCode = "missing_output";
        result.error = `required output not written: ${missing.join(", ")}`;
      }
    }

    const finished = ok && !result.errorCode;
    if (!finished) result.outputs = {};
    result.conflicts = merged.conflicts;
    const text = finished ? merged.text : unfinishedNotes(current, original, edited, label);
    result.changed = text !== current;
    const changes = new Map<string, Artifact>();
    for (const artifact of artifacts.values()) {
      if (!artifact.changed) continue;
      const name = relative("artifacts", artifact.file);
      if (artifact.conflict) result.conflicts++;
      const destination = !finished ? join(".unfinished", attemptId, name)
        : artifact.conflict ? join(".conflicts", attemptId, name) : name;
      result.artifactsChanged.push(destination);
      changes.set(join("artifacts", destination), artifact);
    }
    if (!result.changed && !changes.size) return result;
    const files = [...changes.keys()];
    if (result.changed) files.push("TASK.md");
    this.saveUndo(runId, attemptId, files);
    for (const [file, artifact] of changes) {
      const data = readFileSync(artifact.source);
      if (sha256(data) !== artifact.digest) throw new Error(`artifact changed during publication: ${artifact.file}`);
      atomicWrite(taskPath(root, file), data, dirname(work));
    }
    if (result.changed) atomicWrite(this.file(runId), text);
    result.version = this.recordVersion(runId, label, finished ? "merged" : "merged (unfinished)");
    return result;
  }

  /** Standalone merge for callers that do not need an atomic step-status update. */
  mergeAttempt(runId: string, attemptId: string, label: string, ok: boolean): MergeOutcome {
    let result: Publication;
    try {
      result = tx(this.db, () => this.publishAttempt(runId, attemptId, label, ok, {}));
    } catch (error) {
      this.rollbackPublication(runId, attemptId);
      throw error;
    }
    this.discardAttempt(runId, attemptId);
    return result;
  }

  discardAttempt(runId: string, attemptId: string) {
    try {
      rmSync(join(this.dir(runId), ".attempts", attemptId), { recursive: true, force: true });
      rmSync(join(this.publishing, attemptId), { force: true });
    } catch (error) {
      console.warn("[oridagd] deferred attempt cleanup", attemptId, error);
    }
  }

  artifactPath(runId: string, rel: string): string {
    const root = join(this.dir(runId), "artifacts");
    const p = join(root, rel);
    if (!p.startsWith(root + sep)) throw badRequest("invalid artifact path");
    return taskPath(this.dir(runId), join("artifacts", rel));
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
    try {
      if (RESERVED_ARTIFACT.test(normalize(file))) return null;
      const path = taskPath(this.dir(runId), normalize(file));
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
      return sha256(readFileSync(path));
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }

  remove(runId: string) { rmSync(this.dir(runId), { recursive: true, force: true }); }
}

function unfinishedNotes(current: string, original: string, edited: string, label: string) {
  if (original === edited) return current;
  const added = addedLines(original, edited);
  if (!added.trim()) return current;
  const quoted = added.split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
  return ensureTrailingNewline(current) +
    `\n> [!WARNING]\n> Notes from ${label}, which did not finish. Treat as unverified.\n>\n${quoted}\n`;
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
