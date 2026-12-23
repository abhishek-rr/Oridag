<p align="center"><img src="docs/assets/brand/oridag-color.svg" alt="" width="96"></p>

<h1 align="center">Oridag</h1>

Oridag runs **workflows of coding-agent steps** on your own machine. A workflow is a graph (a DAG) of steps. Each step sends one prompt to a coding agent you already use: **Claude Code**, **Codex** or **Kiro**. It uses your existing sign-in. The steps of a run share a **Task**: one `TASK.md` file plus an `artifacts/` folder. Each step reads what earlier steps did and adds its own notes.

A small background service (`oridagd`) does the scheduling, so runs keep going when the window is closed. You can work with it from the desktop app, the web UI or the `oridag` CLI.

```
design ──► implement (Codex) ──► review (Kiro)
   └─────► docs (Claude) ─────────┘
```

## Install

On macOS or Linux, install [Node.js](https://nodejs.org/) 22.13 or later with npm. The following command uses Bash, curl, and tar to run the [installer](install.sh) from `main`. It builds the CLI, daemon, and web UI.

```sh
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/abhishek-rr/Oridag/main/install.sh | sh'
```

If you already have the source, run `./install.sh` from the repository root instead. Both methods download build dependencies. You don't need sudo or a global pnpm installation.

The installer puts `oridag` in `~/.local/bin` and its files in `~/.local/lib/oridag`. If needed, it adds `~/.local/bin` to your shell profile for zsh, bash, fish, or sh. Open a new terminal or run the command the installer prints.

## Quick start

Run these commands from any directory.

```sh
oridag start
oridag status
oridag doctor
```

`oridag start` starts the daemon or connects to the one already running. `oridag status` shows its process ID and active runs. `oridag doctor` checks which coding agents are installed and signed in.

To run a workflow, sign in to at least one of Claude Code (`claude`), Codex (`codex`), or Kiro (`kiro-cli`). For Codex, Oridag uses `codex-acp` when available and falls back to `npx -y @agentclientprotocol/codex-acp`.

Run `oridag ui` to open the web UI in your browser. Press Ctrl-C to stop the web server. The daemon keeps running until you run `oridag stop`.

To update, let active runs finish, stop the daemon, and back up `~/.oridag`. Run the installer again, then run `oridag start`.

### Desktop app

The desktop app has its own installer. Check [Releases](https://github.com/abhishek-rr/Oridag/releases) for available builds.

- On **macOS**, open the DMG for your Mac (arm64 for Apple silicon, x64 for Intel). Drag Oridag to Applications. macOS can block the first launch of a build that Apple hasn't notarized.
- On **Linux**, make the AppImage executable and open it, or install the `.deb` package.

Launch Oridag from your applications menu. It starts the daemon if needed and shares it with the CLI. Quitting the app leaves the daemon and workflows running.

### Start the daemon at login

Run `oridag service install` to install a launchd LaunchAgent on macOS or a systemd user service on Linux.

On Linux, systemd stops user services at logout unless lingering is on. To keep the daemon running after you disconnect from a server, run `sudo loginctl enable-linger $USER`.

## Create a workflow with your agent

In an Oridag checkout, start a chat in Codex with `$oridag-workflow` or in Claude Code with `/oridag-workflow`. Describe what you want to happen.

> Every Monday at 9 a.m. Toronto time, summarize the last week's commits in this repo. Save a report and ask me to review it. Give me the YAML without running it.

The [workflow skill](.agents/skills/oridag-workflow/SKILL.md) helps your agent write the file and check it with `oridag validate`. Validation works without a running daemon. Review the file, then choose **Workflows → Import** or run `oridag apply -f workflow.yaml --dir "$PWD"` from the target project. New scheduled workflows start disabled.

Outside the checkout, point your agent to the installed skill. The CLI installer leaves your agent settings alone.

> Read `~/.local/lib/oridag/skills/oridag-workflow/SKILL.md` and use it to create my Oridag workflow.

To use the shortcut in every project, run the command for your agent once after installing the CLI.

```sh
# Codex
mkdir -p ~/.agents/skills && ln -s ~/.local/lib/oridag/skills/oridag-workflow ~/.agents/skills/

# Claude Code
mkdir -p ~/.claude/skills && ln -s ~/.local/lib/oridag/skills/oridag-workflow ~/.claude/skills/
```

Desktop packages include the same folder under `resources/skills/oridag-workflow` on Linux and `Oridag.app/Contents/Resources/skills/oridag-workflow` on macOS. Install the CLI for command-line validation.

## How it works

- **Tool permissions are trusted by default.** Claude runs with `bypassPermissions`, Codex in `agent-full-access`, and Kiro with `--trust-all-tools`. If a harness still asks for permission, the step pauses and the request waits in the **Inbox** until you allow or deny it.
- **`trust: ask`** on a step makes the harness ask before it runs tools. This works for Claude and Codex. Kiro can't ask, so validation rejects it there.
- **Workflow decisions.** Ask for review in the step prompt. An agent can also request clarification or wait for a pull request to merge. [How the Inbox works](#how-the-inbox-works) explains how the step resumes.
- **Task.** Each attempt works on a private copy of `TASK.md`, and its edits are merged back when it ends. Notes from parallel steps are all kept. Edits from a failed attempt are kept too, inside a "did not finish" callout. True conflicts go under an "unmerged edits" heading, so nothing is lost. You can edit `TASK.md` yourself. If the file changes while you edit, Oridag keeps your draft and shows the current text for review.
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

## The UI

- **Runs.** Every run, with live status and a badge when a run is waiting for you.
- **Run view.** A live graph of the steps, plus an inspector with these tabs:
  - **Transcript**: messages, tool calls and errors from each attempt, streamed live.
  - **Overview** shows run details and a copyable run ID. Select a step to see its error, attempts, outputs and "open in terminal" command.
  - **Task** shows the current `TASK.md` and lets you edit it. New files start with the log unless you set a custom `taskTitle`.
  - **Artifacts**.

  Open requests appear above the graph. The overview retains past decisions. The **⋯** menu lets you copy the run ID or, in the desktop app, open the folder containing `TASK.md` and `artifacts/`.
- **Workflows → editor.** Click **Add a step** on the empty canvas. Steps with no dependencies can run as soon as the run begins.
  - Add steps with **+ Step** (or `N`), connect them by dragging from a step's right edge, and delete with `Delete`. Loops are refused. Undo and redo work as usual.
  - The **Workflow** panel opens on the right. Name the workflow, choose an optional project folder, or expand **Step defaults**, **Variables** or **Schedules**.
  - Select a step to edit its prompt, dependencies and files. Expand **Agent and limits** to see where each value comes from. Click **Overridden** to reset that setting for this step.
  - Click **‹ Workflow** or empty canvas space to return to the workflow. Press `Esc` to go back one level, then again to collapse the panel. **Run** starts the saved revision immediately.
  - Problems show on the step and next to the field, and the header lists them. Saving creates a new revision; moving nodes alone doesn't. Runs in progress keep the revision they started with.
  - YAML is only for moving workflows around: **Export as YAML** in the editor's menu, **Import** on the Workflows page.
- **Inbox.** Decisions, questions, and external waits across all runs. The badge counts requests that need your attention.
- **Settings.**
  - Harness detection, including whether each CLI is signed in. A harness that isn't gets a warning here and a mark on **Settings** in the sidebar.
  - Default project folder (optional), harness and timeouts.
  - Concurrency limits.
  - CLI paths.
  - Upcoming schedules.
  - Leaving safe mode.

It works in light and dark mode.

### How the Inbox works

Steps appear as **Pending**, **Running**, **Blocked**, **Succeeded**, **Failed**, or **Canceled**. A step that cannot run because a dependency failed appears as **Skipped**. Open a step to see the reason and its attempts.

| Request | What you can do | What happens next |
|---|---|---|
| Approval | Review the linked artifact. Choose **Approve** or **Request changes** with feedback. | The agent resumes with your decision. A revised draft needs approval again. |
| Clarification | Enter an answer and choose **Submit**. | The agent resumes with the answer in its Task. |
| Waiting | Open the external link or choose **Check now**. | Oridag checks again at the time shown. This entry does not increase the badge count. |
| Tool permission | Choose **Allow** or **Deny**. | The running agent receives your choice for that tool call. |

A prompt such as "Save the design in artifacts/plan.md and ask me to review it before implementation" requests a workflow decision. The agent must report the request to Oridag. Prompt wording alone cannot guarantee a pause before a tool runs. Use tool permissions to control individual actions.

For external reviews, ask the agent to record the PR link and addressed comments in the Task. Have it address new feedback, wait while the PR is open, and finish after merge. The agent checks the PR with its own tools on each attempt. Oridag does not need a GitHub webhook.

A blocked agent saves progress and exits. Each answer or scheduled check starts a fresh attempt with that progress. These waits survive a daemon restart and use no agent slot. A live tool permission keeps the process and its overall timeout running.

Under **Advanced**, one retry policy controls transient failures and external checks. Each retry or check spends one unit of the shared budget. **Check now** brings the next check forward. Answers and approvals cost no retries.

- Without a policy, failures get no automatic retries. External waits get up to 10 checks. The delay starts at 5 minutes and doubles up to 6 hours.
- With an explicit `retry.max`, both use that limit. Omitted backoff fields retain the existing 30-second initial delay, multiplier of 2, and 10-minute cap. A limit of zero disables both. Exhaustion fails the step.
- Approvals and questions wait for a reply unless you set `interventionTimeout` on the step, workflow, or global defaults. Live tool requests default to 24 hours, subject to the step timeout.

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

To try the [feature pipeline](examples/feature-pipeline.yaml) from a checkout, sign in to all three agents and choose a disposable project. The workflow edits files and skips approvals by default.

```sh
oridag apply -f examples/feature-pipeline.yaml --dir ~/code/your-project
oridag run "Feature pipeline" --wait
```

```
oridag start | stop | status | doctor | daemon | ui | service install|uninstall|print | settings [set <key> <value> | unset <key>]
oridag validate <file> | apply -f <file> [--dir PATH] | workflows | export <wf> | delete <wf> | enable|disable <wf> | schedules
oridag run <wf> [--request-id ID] [--wait] | runs | show <run> | cancel|pause|resume <run> | retry <run> <step>
oridag task <run> | logs <run> [step] [-f] | inbox
oridag approve <id> | deny <id> [--message "<feedback>"] | answer <id> <text> | check <id>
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

Choose where to put a value based on when you know it.

- **Workflow variables** stay fixed for a saved revision. Define them in **Settings → Variables** or in YAML. Step prompts and the Task title can use `${variables.repository}`. Values are plain text, numbers or booleans and are included in exports. Keep secrets out of them.
- **Task context** holds what steps discover. If the first step claims an issue from a queue, have it record the ticket link in `TASK.md` and save any files in `artifacts/`. Make the consuming steps depend on it.

For an older workflow, remove `inputs` from manual and schedule triggers. Move fixed values into `variables` and change `${inputs.ticket}` to `${variables.ticket}` in prompts and task titles. Keep step-level `inputs` for files. If the ticket changes each run, have the first step fetch it from the queue.

See [examples](examples/) for more workflows.

```yaml
apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: { name: Example }
variables: { repository: acme/store, ticket: ENG-123 }
defaults: { harness: claude-code, workingDirectory: /abs/path/to/project, timeout: 30m }   # workingDirectory is optional
steps:
  plan:
    prompt: "Plan the work for ${variables.ticket} in ${variables.repository}. Save it to artifacts/plan.md."
    outputs: { plan: { file: artifacts/plan.md } }
  build:
    dependsOn: [plan]
    harness: codex
    inputs: { plan: { from: plan.plan } }
    retry: { max: 2, backoff: { initial: 30s } }
    prompt: "Implement the plan for ${variables.repository} and run the tests."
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

## Development

To run from a checkout, install Node.js 22.13 or later and pnpm. From the repository root, run the following commands.

```sh
pnpm install
pnpm build
pnpm desktop
```

Use `pnpm oridag status` to run the CLI from this build. The desktop app and installed CLI use the same data directory by default.

### Building the desktop app

```bash
pnpm dist
```

This builds everything, bundles the daemon into one file, and runs electron-builder for the current OS. Output goes to `apps/desktop/release/`.

Tagged pushes (`v*`) build macOS and Linux packages in GitHub Actions and attach them to a draft release (`.github/workflows/release.yml`). To sign and notarize the macOS build, add these repository secrets: `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Without them the build is ad-hoc signed.

## Tests

```bash
pnpm build
pnpm test
node --test scripts/install.test.mjs
pnpm test:e2e
```

`pnpm test` runs the unit and integration tests (schema, daemon, adapters, schedules, edge cases, CLI) against a real daemon over its socket. `pnpm test:e2e` drives the built UI in headless Chromium. It needs `pnpm build` first, and once per machine `pnpm exec playwright install chromium` to download the browser.

The installer test serves this checkout over local HTTP and runs the install command with real curl. It downloads dependencies from npm, installs into a temporary home directory, and runs a fake workflow. It also checks failed downloads and upgrades.

After publishing to `main`, run the same check against GitHub to verify the public download URLs. This executes the published installer on your machine.

```sh
ORIDAG_TEST_PUBLIC=1 node --test scripts/install.test.mjs
```

To check the staged Electron app from a graphical session, run `node apps/desktop/scripts/stage.mjs` followed by `node apps/desktop/scripts/smoke.mjs`. The smoke test sets `ORIDAG_TEST_HIDDEN=1` to keep both launches in the background. It runs a fake workflow on an isolated daemon, edits the Task, and verifies the result through the CLI. It simulates the native dialog.

The adapter tests use stand-in CLIs (`packages/daemon/test/fixtures/`) that speak each harness's real protocol:

- Claude: stream-json, plus the MCP approval relay.
- Codex: ACP JSON-RPC, including `session/request_permission`.
- Kiro: plain text, plus its sessions folder.

See [docs/STATUS.md](docs/STATUS.md) for what was verified against real harnesses and what is still open.
