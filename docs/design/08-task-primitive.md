# 08 · Task: the run's shared context

**Status:** owner decision 2026-12-08 (replaces D-03 "env + files only"). Shape per owner: **a markdown file, not a structured record.** Detail below is [R].

## 1. What a Task is

Each workflow run gets one **Task**: a folder holding a markdown file, `TASK.md`, plus an `artifacts/` folder. It lives from admission to the run's end. Every step reads `TASK.md` and adds to it in plain markdown: what it found, what it did, decisions, and links to the artifacts it produced or changed. There is no schema.

```
~/.oridag/tasks/<run-id>/                    (or $ORIDAG_HOME/tasks/<run-id>/)
├── TASK.md          # the shared context, free-form markdown
└── artifacts/       # files steps want to hand on (design.md, report.json, ...)
```

**How it fits the settled rules** [S]: every step still starts with fresh agent context. The Task is an explicit file that steps choose to read and write, not a transcript or hidden memory.

## 2. What Oridag seeds

Oridag starts `TASK.md` with a `## Log` heading. If the workflow sets `taskTitle`, Oridag renders it as a title above the log. The prompt asks each step to append its own section.

## 3. Why light guardrails are still needed (and nothing more)

Free-form text itself causes no problems. The risks come from how the file gets written. Oridag handles them from outside the file:

| Risk with a bare shared file | Guardrail | Agent sees |
|---|---|---|
| Two parallel steps edit at once and one overwrites the other | **Per-attempt copy + merge on exit.** Each attempt edits its own copy. When it ends, Oridag three-way-merges the copy into the canonical `TASK.md` (base = the copy it was given) | Just a file |
| Someone saves a draft after another writer changed the file | The editor keeps the draft and shows the current text for review | The last saved text |
| A failed or crashed attempt leaves half-written notes | **Failed attempts are merged too, but labelled.** Oridag wraps their changes in a `> From failed attempt 1 of Implement` callout, so retries can still learn from them | A labelled block |
| The file grows huge | Soft cap of 1 MiB with a warning in the UI; the preamble inlines the file only when it is small (§4) | Nothing |

**Merge rules:**
- Sequential steps fast-forward, so there is nothing to merge.
- Parallel steps that each append their own section merge cleanly.
- On a real conflict, Oridag keeps the canonical text and appends the step's edits under `### <step name> (unmerged edits)`. Nothing is lost, and the UI flags it.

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
- Oridag records the digest with the step's declared outputs. A downstream step bound to it (`inputs: { design: { from: st_design.design } }`) is refused with `failed_inputs` if a later step deleted or changed it unexpectedly.
- Without declarations, nothing is gated: the Task is purely shared context.

This replaces the earlier `ORIDAG_INPUTS`/`ORIDAG_OUTPUTS` manifest and `{locator}` JSON files. The artifact contract in [03 §2](03-workflow-schema-artifacts-triggers.md#2-artifact-contract-r) is simplified to "files in the Task's `artifacts/` folder, optionally declared".

## 6. Lifecycle

| Event | Effect |
|---|---|
| Run admitted | Task folder created; header seeded |
| Attempt starts | Copy of the canonical folder made for the attempt (`attempts/<attempt-id>/`, hard links or copy-on-write where available) |
| Attempt ends (any outcome) | Oridag merges changes into the shared Task as described in §3. |
| Retry | New attempt gets the canonical folder, which includes the labelled notes from the failed attempt |
| User adds a note | Steps that start after the save see the new text. |
| Run ends | Task frozen read-only; kept with the run's retention policy |
| Rerun from step / replay | New Task seeded with a copy of the parent's `TASK.md` and `artifacts/` and a line "Continued from run R-41" |
| Daemon crash | The attempt copy survives on disk; recovery merges it as "interrupted" and labels it like a failed attempt |

## 7. Persistence

Each run has one current `TASK.md` file. The daemon sends a `task.updated` event when the notes or artifacts change.

## 8. Security
- **Untrusted text:** `TASK.md` is written by agents and can carry prompt-injection text to later steps. The preamble frames it as "shared notes written by earlier steps". This is accepted residual risk under D-08, the same as artifacts.
- **Symlinks:** symlinks in `artifacts/` that point outside the Task folder are dropped on merge and noted.

## 9. UI

The Task tab shows the current notes and an Edit button. The Artifacts tab lists shared files.

## 10. Acceptance additions

| # | Scenario | Expected |
|---|---|---|
| T1 | Step A appends notes and writes `artifacts/design.md`; step B runs next | B's preamble and copy include both |
| T2 | Two parallel steps each append a section | Both sections present after merge |
| T3 | Two parallel steps edit the same line | Canonical kept, other edit appended under "(unmerged edits)", flagged in the UI |
| T4 | A step saves notes while a user edits the Task | The editor preserves the draft and asks the user to review the new text |
| T5 | Attempt fails after writing notes | Notes merged inside a "From failed attempt" callout; retry sees them |
| T6 | Daemon killed mid-attempt | On restart the attempt copy is merged as interrupted |
| T7 | Required output missing | Attempt fails `missing_output`; downstream not started |
| T8 | Declared artifact changed by a later step before a bound step starts | Bound step `failed_inputs` with the reason |
