<p align="center"><img src="docs/assets/brand/oridag-color.svg" alt="" width="96"></p>

<h1 align="center">Oridag</h1>

Oridag runs **workflows of coding-agent steps** on your own machine. A workflow is a graph (a DAG) of steps. Each step sends one prompt to a coding agent you already use: **Claude Code**, **Codex** or **Kiro**. It uses your existing sign-in. The steps of a run share a **Task**: one `TASK.md` file plus an `artifacts/` folder. Each step reads what earlier steps did and adds its own notes.

A small background service (`oridagd`) does the scheduling, so runs keep going when the window is closed. You can work with it from the desktop app, the web UI or the `oridag` CLI.

```
design ──► implement (Codex) ──► review (Kiro)
   └─────► docs (Claude) ─────────┘
```

## How it works

- **Approvals are skipped by default.** Claude runs with `bypassPermissions`, Codex in `agent-full-access`, and Kiro with `--trust-all-tools`. If a harness still asks for permission, the step pauses and the request waits in the **Inbox** until you allow or deny it.
- **`trust: ask`** on a step makes the harness ask before it runs tools. This works for Claude and Codex. Kiro can't ask, so validation rejects it there.
- **Task.** Each attempt works on a private copy of `TASK.md`, and its edits are merged back when it ends. Notes from parallel steps are all kept. Edits from a failed attempt are kept too, inside a "did not finish" callout. True conflicts go under an "unmerged edits" heading, so nothing is lost. Every change is versioned, and you can edit `TASK.md` yourself.
- **Outputs and inputs.** A step can declare required output files (`outputs`). Later steps can bind to them (`inputs`). If a required file is missing, the step fails with `missing_output`. If a bound file changes after it was produced, the downstream step fails with `failed_inputs`. Conflicting declared writes fail with `output_conflict`. Oridag warns if a declared output is unchanged from the inherited copy.
- **Reliability.**
  - New runs retain inherited workflow execution settings through retries. Capacity limits and executable paths stay live.
  - Retries back off over time.
  - Timeouts: one for the whole step, one for a step that stops producing output.
  - Concurrency limits apply per step, per harness and globally.
  - You can hold and release single steps, and pause, resume or cancel a run. Cancel kills the whole process group.
  - After a crash, Oridag checks process identity before stopping stray harnesses. Only `idempotent` steps whose prior process is confirmed stopped can restart automatically. Check interrupted work before **Resume**. Repeated crashes trigger **safe mode**. A storage failure can require a restart.
- **Schedules.** Cron triggers run in an IANA timezone. If the machine was off or asleep at the scheduled time, `misfire: skip` drops that run and `misfire: run_once` runs it once afterwards. When a run is still going at the next scheduled time, choose `allow`, `skip_if_running` or `queue`. Queue keeps one pending run at the first overlapping time until it can start. Disabling the workflow or creating a new revision clears that pending run.
- **Open in terminal.** Every step records its harness session. Copy `claude --resume …`, `codex resume …` or `kiro-cli chat --resume-id …` to continue that session yourself.

## Install

Download the desktop app from [Releases](https://github.com/abhishek-rr/oridag/releases):

- **macOS**: `Oridag-<version>-mac-arm64.dmg` (Apple silicon) or `-mac-x64.dmg` (Intel). Until releases are signed and notarized, macOS blocks the first launch: open **System Settings › Privacy & Security** and click **Open Anyway**.
- **Linux**: `Oridag-<version>-linux-x86_64.AppImage` (make it executable, then run it), or the `.deb`.

The app starts the background service the first time it opens. You still need at least one harness CLI, installed and signed in (see Requirements).

To build from source, read on.

## Requirements

- macOS or Linux, Node.js ≥ 22.13, pnpm.
- At least one harness CLI, installed and signed in:
  - Claude Code: `claude`.
  - Codex: `codex`, plus `codex-acp`. If `codex-acp` isn't installed, Oridag runs it with `npx -y @agentclientprotocol/codex-acp`.
  - Kiro: `kiro-cli`.

## Quick start

```bash
pnpm install
```

```bash
pnpm build
```

```bash
pnpm oridag start
```

```bash
pnpm oridag doctor
```

`oridag start` launches the daemon in the background. `oridag doctor` shows which harnesses it found and whether each one is signed in.

To try an example from the CLI, import it and point it at one of your projects:

```bash
pnpm oridag apply -f examples/feature-pipeline.yaml --dir ~/code/your-project
```

```bash
pnpm oridag run "Feature pipeline" -i feature="health endpoint" --wait
```

Open the UI:

```bash
pnpm oridag ui
```

This opens a web UI on 127.0.0.1. Or launch the desktop app:

```bash
pnpm desktop
```

To keep the daemon running across logins, install the service (a launchd LaunchAgent on macOS, a systemd user unit on Linux):

```bash
pnpm oridag service install
```

On Linux, systemd stops your services when you log out unless lingering is on for your user; `service install` says so when it's off. On a server you reach over SSH, turn it on once: `sudo loginctl enable-linger $USER`.

## The UI

- **Runs.** Every run, with live status and a badge when a run is waiting for you.
- **Run view.** A live graph of the steps, plus an inspector with these tabs:
  - **Transcript**: messages, tool calls and errors from each attempt, streamed live.
  - **Overview**: the step's error, its attempts, its outputs and the "open in terminal" command.
  - **Task**: the rendered `TASK.md`, its version history and an editor.
  - **Artifacts**.

  Approvals show up as a banner with Allow and Deny buttons.
- **Workflows → editor.** A canvas of steps, starting from a **Start** node.
  - Add steps with **+ Step** (or `N`), connect them by dragging from a step's right edge, and delete with `Delete`. Loops are refused. Undo and redo work as usual.
  - Click a step to open its settings on the right: name, prompt, which steps it runs after, the files it produces and uses, and agent and limits (harness, model, project folder, permissions, time limits, retries). Blank fields inherit from the workflow or from Settings, and the inherited value is shown.
  - Click **Start** for run inputs and schedules. **Settings** holds the workflow's name, project folder and defaults.
  - Problems show on the step and next to the field, and the header lists them. Saving creates a new revision; moving nodes alone doesn't. Runs in progress keep the revision they started with.
  - YAML is only for moving workflows around: **Export as YAML** in the editor's menu, **Import** on the Workflows page.
- **Inbox.** Every open approval and question across all runs.
- **Settings.**
  - Harness detection, including whether each CLI is signed in. A harness that isn't gets a warning here and a mark on **Settings** in the sidebar.
  - Default project folder (optional), harness and timeouts.
  - Concurrency limits.
  - CLI paths.
  - Upcoming schedules.
  - Leaving safe mode.

It works in light and dark mode.

### Signing in to a harness

Oridag uses each CLI's own login; it never sees your credentials. When a CLI's login is missing or has expired (for example, Claude Code's saved login couldn't be refreshed), Settings shows a warning, and a step that fails because of it says so, with a **Sign in** button instead of the raw error. Retry the step after signing in; Oridag doesn't retry these failures by itself.

- **Claude Code and Codex.** **Sign in** runs `claude auth login` or `codex login` for you. The CLI opens your browser and finishes the sign-in through its own local callback. If no browser opens, the dialog links to the sign-in page, and it has a box for the code the page shows when the redirect can't reach the CLI.
- **Kiro.** `kiro-cli login` asks which kind of account to use, so run it in a terminal; the dialog shows the command.

Or sign in from a terminal: `claude auth login`, `codex login`, `kiro-cli login`. Then **Check again** on the Settings page.

A daemon started from inside a Claude Code session (a terminal in the desktop app, or an agent's shell) ignores the variables that session sets for its children, such as `CLAUDE_CODE_ENTRYPOINT`, so harnesses behave as if started from a plain terminal. Your own settings, such as `ANTHROPIC_API_KEY` or `CLAUDE_CODE_USE_BEDROCK`, are kept.

## Project folders

A step works in a **project folder** when it has one: its own, the workflow's, or the default in Settings. That's the repository the agent reads, edits and runs commands in, and where it picks up project instructions such as `CLAUDE.md`.

A project folder is optional. Without one, each run gets a fresh folder of its own (under Oridag's data folder, in `workspaces/<run-id>/`), shared by that run's steps. That suits workflows that don't work on a codebase: research, summaries, drafting. The run's Overview tab shows which folder a step used.

## Running on a server

Build a workflow in the desktop app, then move it to a server and run it with the CLI:

1. In the editor, **⋯ → Export as YAML** (or `oridag export <workflow>`).
2. Copy the file to the server, sign in to the harness there (see [Signing in to a harness](#signing-in-to-a-harness); `claude auth login` prints a URL to open on any machine, then takes the code), and start the daemon (`oridag start`, or `oridag service install` plus `loginctl enable-linger`, above).
3. Import it, pointing it at the project on the server if it uses one:

   ```bash
   oridag apply -f nightly-tests.yaml --dir /srv/app
   ```

   `--dir` sets the workflow's project folder on this machine; the file itself isn't changed. Without it, a laptop path in the file gets a warning ("does not exist on this machine"), and a workflow with no folder runs in a fresh folder per run. Applying the file again updates the same workflow (matched by name).
4. `oridag run "Nightly tests" --wait`, or `oridag enable "Nightly tests"` to turn its schedules on (imported schedules start off).

`oridag settings` shows the server's settings; `oridag settings set defaults.workingDirectory /srv/app` sets a default project folder, and `oridag settings unset <key>` removes one.

## CLI

```
oridag start | stop | status | doctor | daemon | ui | service install|uninstall|print | settings [set <key> <value> | unset <key>]
oridag validate <file> | apply -f <file> [--dir PATH] | workflows | export <wf> | delete <wf> | enable|disable <wf> | schedules
oridag run <wf> [-i k=v]... [--request-id ID] [--wait] | runs | show <run> | cancel|pause|resume <run> | retry <run> <step>
oridag task <run> | logs <run> [step] [-f] | inbox | approve <id> | deny <id> | answer <id> <text>
```

`last` works anywhere a run ID is expected. `--json` gives output a script can read.

Exit codes:

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | error |
| 2 | usage |
| 3 | invalid |
| 4 | not found |
| 5 | conflict |
| 6 | daemon unavailable |
| 7 | run did not succeed |
| 75 | already running |

## Workflow file

See `examples/` and [docs/design/03-workflow-schema-artifacts-triggers.md](docs/design/03-workflow-schema-artifacts-triggers.md). The essentials:

```yaml
apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: { name: Example }
defaults: { harness: claude-code, workingDirectory: /abs/path/to/project, timeout: 30m }   # workingDirectory is optional
triggers:
  - { id: manual, type: manual, inputs: { ticket: { required: true } } }
steps:
  plan:
    prompt: "Plan the work for ${inputs.ticket}. Save it to artifacts/plan.md."
    outputs: { plan: { file: artifacts/plan.md } }
  build:
    dependsOn: [plan]
    harness: codex
    inputs: { plan: { from: plan.plan } }
    retry: { max: 2, backoff: { initial: 30s } }
    prompt: Implement the plan and run the tests.
```

## Layout

The [maintainer guide](docs/maintainer-guide.md) traces a run, explains recovery and points to the modules to change. The [maintenance review](docs/maintenance-review.md) records the pre-refactor findings and plan.

| Path | What it is |
|---|---|
| `packages/schema` | Workflow types, YAML parsing with located diagnostics, validation, canonical hashing, settings resolution |
| `packages/daemon` | `oridagd`: SQLite (WAL) state, HTTP + SSE API on a 0600 Unix socket, scheduler, Task service, harness adapters, recovery, schedules, service files |
| `packages/cli` | `oridag` CLI and the local UI server (token cookie, Host and Origin checks, proxy to the socket) |
| `packages/ui` | React UI: runs, live graph canvas (`@xyflow/react`), inspector, canvas editor with step settings, inbox, settings |
| `apps/desktop` | Electron shell: sandboxed renderer, `oridag://` protocol that serves the UI and proxies the API, native folder picker; packaging (`electron-builder.yml`, `scripts/stage.mjs`) |
| `.github/workflows` | CI on Linux and macOS; release builds |
| `docs/` | Design (v1.0) and the staged implementation plan |

Where your data lives:

- **Data.** `~/.oridag` on every OS. Override it with `ORIDAG_HOME`. Older versions used `~/Library/Application Support/Oridag` (macOS) or `~/.local/share/oridag` (Linux); the first start of a newer daemon, CLI or desktop app moves that folder to `~/.oridag` once the old daemon has stopped. If you installed the background service before the move, run `oridag service install` again.
- **Tasks.** `<data>/tasks/<run-id>/TASK.md`.
- **Transcripts and raw logs.** `<data>/logs/<run-id>/`.

## Building the desktop app

```bash
pnpm dist
```

This builds everything, bundles the daemon into one file, and runs electron-builder for the current OS. Output goes to `apps/desktop/release/`.

Tagged pushes (`v*`) build macOS and Linux packages in GitHub Actions and attach them to a draft release (`.github/workflows/release.yml`). To sign and notarize the macOS build, add these repository secrets: `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Without them the build is ad-hoc signed.

## Tests

```bash
pnpm build
pnpm test
pnpm test:e2e
```

`pnpm test` runs the unit and integration tests (schema, daemon, adapters, schedules, edge cases, CLI) against a real daemon over its socket. `pnpm test:e2e` drives the built UI in headless Chromium. It needs `pnpm build` first, and once per machine `pnpm exec playwright install chromium` to download the browser.

To check the staged Electron app from a graphical session, run `node apps/desktop/scripts/stage.mjs` followed by `node apps/desktop/scripts/smoke.mjs`. This starts an isolated daemon, runs a fake workflow through the CLI, checks the renderer and reopens the window. The native dialog response is simulated.

The adapter tests use stand-in CLIs (`packages/daemon/test/fixtures/`) that speak each harness's real protocol:

- Claude: stream-json, plus the MCP approval relay.
- Codex: ACP JSON-RPC, including `session/request_permission`.
- Kiro: plain text, plus its sessions folder.

See [docs/STATUS.md](docs/STATUS.md) for what was verified against real harnesses and what is still open.
