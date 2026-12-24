<p align="center"><img src="docs/assets/brand/oridag-color.svg" alt="" width="72"></p>

<h1 align="center">Oridag</h1>

Oridag runs reusable workflows of coding agents on your own machine. Build software factories and automations with the agents you already use: **Claude Code**, **Codex**, or **Kiro**, using their existing sign-in.

Define steps, connect their dependencies, and inspect runs as they happen. Steps share a Task (`TASK.md` and an `artifacts/` folder), so agents can pass their work to one another. The local daemon keeps runs going when you close the desktop app or web UI.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/feature-workflow-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/screenshots/feature-workflow-light.png">
  <img alt="Oridag workflow editor: Claude Code designs a feature, Codex implements it and Claude Code writes documentation in parallel, then Kiro reviews the result." src="docs/assets/screenshots/feature-workflow-light.png">
</picture>

The [feature pipeline](examples/feature-pipeline.yaml) in Oridag's workflow editor. Implementation and documentation can run in parallel after design; review starts when both finish.

[Website](https://oridag.com/) · [Examples](examples/) · [User guide](docs/user-guide.md)

## Install

On macOS or Linux, install [Node.js](https://nodejs.org/) 22.13 or later with npm. The following command uses Bash, curl, and tar to run the [installer](install.sh) from `main`. It builds the CLI, daemon, and web UI, not the Electron desktop app.

```sh
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/abhishek-rr/Oridag/main/install.sh | sh'
```

If you already have the source, run `./install.sh` from the repository root instead. Both methods download build dependencies. You don't need sudo or a global pnpm installation.

The installer puts `oridag` in `~/.local/bin` and its files in `~/.local/lib/oridag`. If needed, it adds `~/.local/bin` to your shell profile for zsh, bash, fish, or sh. Open a new terminal or run the command the installer prints.

### Desktop app

Check [Releases](https://github.com/abhishek-rr/Oridag/releases) for packaged desktop builds. If none are available, use the CLI and web UI or [build from source](#development).

- **macOS:** open the DMG for your Mac (arm64 for Apple silicon, x64 for Intel) and drag Oridag to Applications. macOS may block an unnotarized build.
- **Linux:** make the AppImage executable and open it, or install the `.deb` package.

The desktop app starts the same daemon used by the CLI. Quitting the app leaves workflows running.

## Quick start

Sign in to at least one supported agent (`claude`, `codex`, or `kiro-cli`), then run:

```sh
oridag start
oridag status
oridag doctor
oridag ui
```

`status` shows the daemon and active runs; `doctor` checks which agents are installed and signed in. The last command opens the web UI. Press Ctrl-C to close the web server; use `oridag stop` to stop the daemon.

In **Workflows**, create a workflow, add steps and connect their dependencies. Configure the agent, prompt, and optional required output files for each step. Save and run the workflow, then watch its progress in **Runs**. Requests for decisions appear in **Inbox**.

> **Tool permissions:** agents are trusted by default and may execute tools without asking. Set `trust: ask` for Claude Code or Codex when you want individual tool permission requests; Kiro does not support it. Workflow-level review requests are separate. Use a disposable project when trying a workflow. See [how the Inbox works](docs/user-guide.md#how-the-inbox-works).

### Create a workflow with your agent

In an Oridag checkout, start a chat in Codex with `$oridag-workflow` or in Claude Code with `/oridag-workflow`. Describe what you want to happen.

> Every Monday at 9 a.m. Toronto time, summarize the last week's commits in this repo. Save a report and ask me to review it. Give me the YAML without running it.

The [workflow skill](.agents/skills/oridag-workflow/SKILL.md) helps your agent write the file and check it with `oridag validate`. Validation works without a running daemon. Review the file, then choose **Workflows → Import** or run `oridag apply -f workflow.yaml --dir "$PWD"` from the target project. New scheduled workflows start disabled.

Outside the checkout, point your agent to the installed skill. The CLI installer leaves your agent settings alone.

> Read `~/.local/lib/oridag/skills/oridag-workflow/SKILL.md` and use it to create my Oridag workflow.

See [workflow skill setup](docs/user-guide.md#workflow-skill-setup) for global shortcuts and desktop package paths.

## How it works

- **Local execution:** a background daemon schedules steps, enforces dependencies and concurrency, and retains the run history. The desktop app, web UI, and CLI work with the same daemon.
- **File handoffs:** steps can declare required outputs and bind earlier outputs as inputs. A missing required output fails its producer; a changed input fails its consumer.
- **Human decisions:** agents can request approval, clarification, or an external check. Durable requests resume in a new attempt with the saved Task and your feedback.
- **Scheduling and recovery:** cron triggers, timeouts, retries, pause and cancellation, with recovery after interruptions. Schedules import disabled by default.
- **Inspectability:** see status, transcripts, attempts, the shared Task, and artifacts for every run. Continue a harness session in your terminal if needed.

See the [user guide](docs/user-guide.md) for detailed behavior, [updating](docs/user-guide.md#updating), [running on a server](docs/user-guide.md#running-on-a-server), and the [full CLI reference](docs/user-guide.md#cli).

## Workflow file

You can create workflows visually or import/export YAML. Here is a two-step example using one agent:

```yaml
apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: { name: Documentation checklist }
defaults: { harness: claude-code, timeout: 10m, trust: ask }
steps:
  draft:
    prompt: Write a short documentation checklist to artifacts/checklist.md.
    outputs: { checklist: { file: artifacts/checklist.md } }
  review:
    dependsOn: [draft]
    inputs: { checklist: { from: draft.checklist } }
    prompt: Read the checklist and write feedback to artifacts/review.md.
    outputs: { review: { file: artifacts/review.md } }
```

Save the YAML as `workflow.yaml` and validate it without starting a run:

```sh
oridag validate workflow.yaml
```

Import the file using **Workflows → Import**, or run `oridag apply -f workflow.yaml --dir "$PWD"` from a disposable project. Run it in the UI when ready, or use `oridag run "Documentation checklist" --wait`. See the [examples](examples/) and [workflow file reference](docs/user-guide.md#workflow-file).

## Development

The [maintainer guide](docs/maintainer-guide.md) explains the architecture, run lifecycle, and recovery. The [maintenance review](docs/maintenance-review.md) records pre-refactor findings.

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
