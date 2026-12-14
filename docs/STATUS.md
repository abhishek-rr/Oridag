# Implementation status

**As of 2026-12-08 · v0.1.0**

This page records what was built against [DESIGN.md](design/DESIGN.md) and [IMPLEMENTATION_PLAN.md](plan/IMPLEMENTATION_PLAN.md), how each part was checked, and what is still open.

## Built

| Stage | What | State |
|---|---|---|
| S0 | Monorepo; `@oridag/schema`: types, YAML parsing with line:col diagnostics and suggestions, validation, canonical hash, resolution | Done |
| S1 | Daemon: SQLite (WAL) state and migrations, HTTP + SSE over a 0600 Unix socket, durable event log with `Last-Event-ID` and 410 on expired cursors, single instance (exit 75) | Done |
| S2 | Harness adapters: Claude (`claude -p` stream-json, `bypassPermissions`, MCP approval relay), Codex (ACP client for `codex-acp`, `agent-full-access`, `session/request_permission`), Kiro (`chat --no-interactive --trust-all-tools`, session ID from the sessions folder, one per working directory), and a scriptable test harness | Done |
| S3 | DAG scheduler and Task | Done; details below |
| S4 | Recovery, safe mode and service files | Done; details below |
| S5 | Interventions: approvals and questions, timeouts (`fail` / `cancel`), orphaning on restart, cancel while waiting | Done |
| S6 | UI: runs list, live DAG canvas, inspector (Transcript, Overview, Task with versions and edit, Artifacts), approval banners, Inbox, Settings (harness detection, defaults, limits, CLI paths, schedules, safe mode), run dialog with typed inputs; light and dark | Done |
| S7 (editor) | Canvas editor: add, connect (drag) and delete steps; undo/redo and shortcuts; a settings pane per step, for the Start node (inputs, schedules) and for the workflow; inherited values shown; problems on fields and nodes; conflict dialog on save; duplicate; YAML only via export/import | Done |
| S7 (shell) | Electron shell: sandboxed renderer, `oridag://` protocol that serves the UI and proxies the API (including SSE); starts the daemon if needed, with the login shell's PATH; native folder picker; closing the window leaves runs going | Done |
| — | Packaging: electron-builder (dmg and zip for macOS arm64/x64; AppImage and deb for Linux x64/arm64), daemon bundled into one file; GitHub Actions for CI (Linux, macOS) and tagged releases | Done; see below |
| S8 | `oridag` CLI: every command in the README, `--json`, documented exit codes; `oridag ui` local server (token cookie, Host and Origin checks) | Done |
| — | Harness sign-in: detection reads `claude auth status`, `codex login status` and `kiro-cli whoami`; sign-in failures become `auth_required` (not retried) with a clear message; Settings warning and sidebar mark; **Sign in** runs `claude auth login` / `codex login` from the daemon (URL and pasted code relayed, nothing stored), Kiro gets the terminal command; inherited Claude Code session variables are dropped from harness processes | Done |
| — | Optional project folder: a step with none works in a fresh per-run workspace (`<data>/workspaces/<run-id>/`, shared by the run's steps); `oridag apply --dir` sets the folder at import; saving warns when a folder doesn't exist on this machine; `oridag settings` get/set/unset; `service install` warns when systemd lingering is off | Done |
| — | Data folder is `~/.oridag` on every OS (no spaces in the paths agents read; matches `~/.claude`, `~/.codex`). The old platform folder is moved there once, after its daemon stops; stored log paths are rewritten; a service started with the old folder is redirected and `doctor` says to reinstall it. The desktop app reads the location from the daemon's `paths` module | Done |
| S9 | Schedules: cron with IANA timezone (croner), misfire `skip` / `run_once`, overlap `allow` / `skip_if_running` / `queue`; new scheduled workflows start disabled | Done |

S3, DAG scheduler and Task:

- Per-step, per-harness and global concurrency limits.
- Holds; pause and resume; cancel, which kills the process group.
- Retries with backoff. A manual retry keeps the attempt history and resets the retry budget.
- Overall and idle timeouts.
- Blocked propagation.
- `TASK.md` with per-attempt copies and a three-way merge. Failed attempts land in a callout, conflicts under "unmerged edits".
- Versions, required outputs and digest-checked input bindings.

S4, recovery, safe mode and service files:

- Stray processes are killed only when the PID and process start time both match.
- Idempotent steps re-queue; other steps go to `interrupted`, and Resume retries them.
- A lost attempt's notes are kept in the Task.
- The crash ledger triggers safe mode after three unclean starts.
- `oridag service install` writes a launchd LaunchAgent on macOS and a systemd user unit on Linux.

## How it was checked

- **Automated tests** (`pnpm test`): 121 tests across schema, daemon, adapters, sign-in, project folders, schedules, edge cases and CLI. They drive a real daemon over its socket, with a real child process per step. Coverage includes:
  - DAG order and fan-in.
  - Dedupe on request ID.
  - Retries, timeouts, cancel and pause.
  - Holds and concurrency limits.
  - Interventions: allow, deny, answer, expiry, cancel.
  - Task merge under 12 parallel writers; 25 concurrent runs.
  - Crash recovery with real orphaned processes; safe mode.
  - SSE resume and 410.
  - Path traversal, oversized bodies, YAML alias bombs.
  - Unicode, secret redaction, symlinked outputs.
  - Schedules with an injected clock, including DST.
  - Project folders: per-run workspaces shared by a run's steps, a set folder still used, missing-folder warnings on save; `apply --dir` (file untouched, comments kept); `oridag settings`.
  - Sign-in: status parsing for each CLI, the exact "OAuth session expired" message, a run that fails signed-out and succeeds on retry after an in-app sign-in (pasted code and browser callback), failure and cancel, the timeout, and the session-variable filter.
- **Adapter protocol tests** use stand-in CLIs that speak each harness's protocol:
  - Claude: stream-json, plus a real MCP round trip through the approval relay.
  - Codex: ACP JSON-RPC, including permission requests and `session/cancel`.
  - Kiro: text output and the sessions folder.
- **UI end-to-end** (`pnpm test:e2e`): headless Chromium against the built UI.
  - Empty states.
  - Building a workflow on the canvas: the side pane forms, Start inputs, workflow settings, the problems list, loop prevention, undo and redo, deleting a connection.
  - No folder warning on a new workflow, and no "unsaved changes" prompt when nothing changed.
  - Export and import of YAML, including an import with errors.
  - Running it with inputs and approving from the banner.
  - Reading the Task and artifacts; editing the Task.
  - Retrying a failed step.
  - Settings validation.
  - No console errors.
- **Real Claude Code** (CLI 2.1.x, this machine):
  - A two-step workflow: find a bug and write `artifacts/bug.md`, then fix it with the bound input. It succeeded, `TASK.md` had both sections, and the resume commands were recorded.
  - A `trust: ask` step: its Bash call stopped and waited in the Inbox. `oridag approve` released it and the command ran. Edits to the task folder no longer prompt.
- **Chaos**: `kill -9` on the real daemon mid-run, then a restart.
  - Orphaned harness processes were killed.
  - The idempotent step re-ran.
  - The other step waited for Resume.
- **Electron**: launched under Xvfb. It started the daemon, rendered the UI, held a live event stream, and the daemon kept running after the app quit.
- **Packaged Linux build**: built the AppImage and .deb here. The archive holds only the main process, preload, bundled daemon and UI (12 entries). Launched the packaged binary under Xvfb: it started the daemon from `app.asar.unpacked` under Electron's Node, rendered the UI, and exposed the folder picker. The bundled daemon also ran a two-step workflow with an approval under both Node and the Electron binary.
- **Lockfile age**: every package version in `pnpm-lock.yaml` is more than 3 days old; `pnpm-workspace.yaml` sets `minimumReleaseAge` so it stays that way.

## Not verified, and known gaps

- **Codex and Kiro.** Not run against the real CLIs; neither is installed here. Their adapters follow the documented protocols and pass the stand-in tests. The open questions are the design's V2 (codex-acp login reuse) and the Kiro items marked [U]: whether Kiro waits or fails when it still asks, and the exact session file names. Check these first on a real machine.
- **The `codex-acp` package name.** The npx fallback runs `@agentclientprotocol/codex-acp`, as recorded in D-19. If that name is wrong, install `codex-acp` on PATH or set its path in Settings.
- **macOS.** All runs were on Linux. Not exercised on macOS:
  - The launchd service (`launchctl bootstrap`).
  - `ps -o lstart` for process start times.
  - The `hiddenInset` title bar.
- **Acceptance items not implemented in v0.1:**
  - A7: retry with an edited config. A retry uses the run's original revision.
  - F7: marking an attempt as handed off. The resume command is shown, but the hand-off is not recorded.
  - C7: degraded read-only mode on a full disk.
  - G2: a peer-uid check on the socket. Protection relies on 0700/0600 permissions.
  - F1: version-range gating of harness CLIs. Detection shows the version but does not refuse any.
  - E4: performance targets with 10k runs. Keyset paging exists but was not benchmarked.
- **macOS packages.** The .dmg is built only on the macOS runner in GitHub Actions, and has not been opened on a Mac yet. It is ad-hoc signed until the signing secrets are added; then it is signed and notarized.
- **Sign-in on real CLIs.** `claude auth login` was run through Oridag here (with a scratch home folder, canceled before signing in): it found the sign-in URL and the code prompt. A full sign-in, and the browser opening from the launchd service on macOS, weren't done. `codex login status` / `codex login` and `kiro-cli whoami` follow their documented behavior but weren't run (not installed here); an unexpected answer shows as "Sign-in not checked" rather than a false warning.
- **Per-run workspaces with Codex.** Claude Code and Kiro work in any folder. `codex exec` refuses folders that aren't git repositories unless told otherwise; whether `codex-acp` does the same in a workspace wasn't checked (Codex isn't installed here). Workspaces are not cleaned up yet; they stay until removed by hand, like run logs.
- **Systemd lingering.** The check (`loginctl show-user … --property=Linger`) couldn't run here (no systemd session); it reports nothing when it can't tell.
- **Native folder picker.** Wired through the preload and checked to be exposed; the dialog itself wasn't clicked through (no desktop session here).
- **Test harness quirk.** In the Electron test, Playwright waits on a pipe that the detached daemon inherits. The app itself quits normally.
