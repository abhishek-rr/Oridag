# 08 · Task: the run's shared context

**Status:** owner decision 2026-12-08 (replaces D-03 "env + files only"). Shape per owner: **a markdown file, not a structured record.** Detail below is [R].

## 1. What a Task is

Each workflow run gets one **Task**: a folder holding a markdown file, `TASK.md`, plus an `artifacts/` folder. It lives from admission to the run's end. Every step reads `TASK.md` and adds to it in plain markdown: what it found, what it did, decisions, and links to the artifacts it produced or changed. There is no schema.

```
~/.local/share/oridag/tasks/<run-id>/        (macOS: ~/Library/Application Support/Oridag/tasks/<run-id>/)
├── TASK.md          # the shared context, free-form markdown
└── artifacts/       # files steps want to hand on (design.md, report.json, ...)
```

**How it fits the settled rules** [S]: every step still starts with fresh agent context. The Task is an explicit file that steps choose to read and write, not a transcript or hidden memory.

## 2. What Oridag seeds

At admission Oridag writes a short header and leaves the rest to the steps:

```markdown
# APP-42: Add rate limiting to the public API
Workflow: Design → implement → review · Run R-57 · started 2026-12-08 10:02

## Inputs
- ticket: APP-42
- summary: Add rate limiting to the public API

## Notes
<!-- Each step: add a "### <step name>" section below with what you did, decisions, and links to files in ./artifacts. Don't rewrite other steps' sections. -->
```

The comment is a convention, not enforcement. The prompt preamble repeats it (§4).

## 3. Why light guardrails are still needed (and nothing more)

Free-form text itself causes no problems. The risks come from how the file gets written. Oridag handles them from outside the file:

| Risk with a bare shared file | Guardrail | Agent sees |
|---|---|---|
| Two parallel steps edit at once and one overwrites the other | **Per-attempt copy + merge on exit.** Each attempt edits its own copy. When it ends, Oridag three-way-merges the copy into the canonical `TASK.md` (base = the copy it was given) | Just a file |
| A step rewrites or deletes earlier steps' notes | **Version history.** Oridag saves `TASK.md` after every merge, attributed to (step, attempt). The UI shows per-step diffs and can restore any version | Nothing |
| A failed or crashed attempt leaves half-written notes | **Failed attempts are merged too, but labelled.** Oridag wraps their changes in a `> From failed attempt 1 of Implement` callout, so retries can still learn from them | A labelled block |
| No idea who wrote what | **Attribution comes from the version history**, not from the text | Nothing |
| The file grows huge | Soft cap of 1 MiB with a warning in the UI; the preamble inlines the file only when it is small (§4) | Nothing |

**Merge rules:**
- Sequential steps fast-forward, so there is nothing to merge.
- Parallel steps that each append their own section merge cleanly.
- On a real conflict, Oridag keeps the canonical text and appends the step's version under `### <step name> (unmerged edits)`. Nothing is lost, and the UI flags it.

## 4. How steps use it

- **Location:** each attempt gets `ORIDAG_TASK_DIR`, the path to its copy of the folder (`TASK.md` + `artifacts/`). The folder is also added to the harness's allowed paths (Claude `--add-dir`; Codex and Kiro run in full-access/trust-all, so no extra flag is needed).
- **Prompt preamble:**
  - Inlines `TASK.md` if it is under 16 KiB. Otherwise it points to the file with a one-line summary of its section headings.
  - Adds two sentences of convention: "Read TASK.md for context from earlier steps. When done, append a `### <your step name>` section with what you did and links to any files you put in `artifacts/`."
- **Artifacts:** an agent copies or writes files into `artifacts/` and links them from its section. Commits, URLs and paths in the working directory are just written as text in the note.
- **No CLI, MCP or token needed.** This works identically for Claude, Codex and Kiro.

## 5. Declared outputs (optional)

For steps where a downstream step *must not* start without something, the workflow can still declare required outputs:

```yaml
st_design:
  outputs:
    design: { file: artifacts/design.md, required: true }
```

- When the attempt exits successfully, Oridag checks the file exists in the attempt's Task copy. If it doesn't, the attempt fails `missing_output` and the Task notes which file was missing.
- On merge, a digest is recorded in the version history. A downstream step bound to it (`inputs: { design: { from: st_design.design } }`) is refused with `failed_inputs` if a later step deleted or changed it unexpectedly.
- Without declarations, nothing is gated: the Task is purely shared context.

This replaces the earlier `ORIDAG_INPUTS`/`ORIDAG_OUTPUTS` manifest and `{locator}` JSON files. The artifact contract in [03 §2](03-workflow-schema-artifacts-triggers.md#2-artifact-contract-r) is simplified to "files in the Task's `artifacts/` folder, optionally declared".

## 6. Lifecycle

| Event | Effect |
|---|---|
| Run admitted | Task folder created; header seeded |
| Attempt starts | Copy of the canonical folder made for the attempt (`attempts/<attempt-id>/`, hard links or copy-on-write where available) |
| Attempt ends (any outcome) | Merged into canonical per §3; version saved with step, attempt and outcome |
| Retry | New attempt gets the canonical folder, which includes the labelled notes from the failed attempt |
| User adds a note | From the UI (Task tab); saved as a version attributed to the user. Useful before Retry ("use the v2 API") |
| Run ends | Task frozen read-only; kept with the run's retention policy |
| Rerun from step / replay | New Task seeded with a copy of the parent's `TASK.md` and `artifacts/` and a line "Continued from run R-41" |
| Daemon crash | The attempt copy survives on disk; recovery merges it as "interrupted" and labels it like a failed attempt |

## 7. Persistence

The files are the source of truth. The DB keeps only an index:

```sql
task(id PK, run_id UNIQUE, dir, parent_task_id NULL, created_at, frozen_at)
task_version(id PK, task_id, seq, step_id NULL, attempt_id NULL, author{step|user|system}, outcome, merge{fast_forward|merged|conflict}, blob_ref, created_at)
```

- **Versions:** each version is a content-addressed snapshot of `TASK.md` in the blob store; artifacts are referenced by digest.
- **Live updates:** a `task.updated` SSE event feeds the UI.

## 8. Security
- **Untrusted text:** `TASK.md` is written by agents and can carry prompt-injection text to later steps. The preamble frames it as "shared notes written by earlier steps". This is accepted residual risk under D-08, the same as artifacts.
- **Symlinks:** symlinks in `artifacts/` that point outside the Task folder are dropped on merge and noted.
- **Secrets:** redaction applies to the saved versions shown in the UI and exports. The live file is left as the agent wrote it.

## 9. UI
- **Run view → Task tab:** rendered `TASK.md`, an artifacts list, and a version timeline (one entry per step) with diffs. Conflicts and failed-attempt blocks are highlighted. Includes an "Add note" box.
- **Step inspector:** "what this step saw" (the version it started from) and "what it changed" (its diff).

## 10. Acceptance additions

| # | Scenario | Expected |
|---|---|---|
| T1 | Step A appends notes and writes `artifacts/design.md`; step B runs next | B's preamble and copy include both |
| T2 | Two parallel steps each append a section | Both sections present after merge; two versions saved |
| T3 | Two parallel steps edit the same line | Canonical kept, other edit appended under "(unmerged edits)", flagged in the UI |
| T4 | A step deletes an earlier step's section | Merge applies; diff visible; restore available |
| T5 | Attempt fails after writing notes | Notes merged inside a "From failed attempt" callout; retry sees them |
| T6 | Daemon killed mid-attempt | On restart the attempt copy is merged as interrupted |
| T7 | Required output missing | Attempt fails `missing_output`; downstream not started |
| T8 | Declared artifact changed by a later step before a bound step starts | Bound step `failed_inputs` with the reason |
