# Oridag: technical and product design

**Version:** 1.0 (consolidated after owner review). **Date:** 2026-12-08.
**Status:** design decisions recorded. The implementation plan is in [../plan/IMPLEMENTATION_PLAN.md](../plan/IMPLEMENTATION_PLAN.md). Implementation starts only when the owner asks.

This document is the single source of truth for the design. Supporting detail and evidence live in the appendices:
- [01 Provider evidence](01-provider-evidence-matrix.md)
- [02 Architecture detail](02-architecture.md)
- [03 Schema, artifacts, triggers](03-workflow-schema-artifacts-triggers.md)
- [04 Security](04-security-threat-model.md)
- [05 Decision log](05-open-decisions.md)
- [06 UI flows](06-ui-flows.md)
- [07 Acceptance criteria](07-acceptance-criteria.md)
- [08 Task: the run's shared context](08-task-primitive.md)

Labels used where it matters: **[V]** verified evidence, **[U]** unverified (needs a check on the owner's machine), **[O]** owner decision.

---

## 1. What Oridag is

Oridag defines, runs and inspects **local workflows of agent steps**. A workflow is a directed acyclic graph (DAG) of steps. Each step runs one prompt in a coding-agent harness (Claude Code, Codex or Kiro) on the user's machine, using the user's existing harness sign-in. The first-release UI is an Electron desktop app. A per-user background service (the daemon) does the scheduling and keeps state, so workflows keep running when the window is closed.

### 1.1 MVP scope

**In scope**
- **Platforms:** macOS and Linux [O D-12].
- **Harnesses:** Claude Code, Codex and Kiro.
- **Triggers:** manual and schedule. Webhooks are out [O D-10].
- **Workflows:** DAG, dependencies on success, per-step concurrency (default 1), retries and timeouts.
- **Run controls:** pause/resume, cancel, retry, retry with edited config, and step holds.
- **Task:** each run has one shared markdown file plus an artifacts folder. Steps read it and add their notes, decisions and files. Each step still starts with fresh agent context.
- **Interventions:** approvals surface in the step inspector, and the run waits for an answer.
- **History and replay:** run history with canvas snapshots, live session output, and "Open in terminal" handoff.
- **Authoring:** visual editor, YAML import/export and a TypeScript SDK.
- **CLI:** an `oridag` CLI with parity for status, validate, import/export, run, watch, pause/resume/cancel/retry and interventions.

**Out of scope (future)**
- Windows.
- Webhooks.
- Browser UI on localhost.
- Embedded interactive chat.
- Factory grouping and independently triggered steps.
- Edge-level promotion controls.
- Structured agent questions beyond allow/deny.
- Other harnesses (Gemini enterprise, Antigravity, Copilot and others).

## 2. Decisions

| ID | Decision | Source |
|---|---|---|
| D-01 | Harnesses are driven through their own CLIs by default; Codex is the exception (D-19) | Owner, 2026-12-08 |
| D-02 / D-19 | **Codex via the ACP adapter `@agentclientprotocol/codex-acp`**, pinned, with `CODEX_PATH` pointing at the user's `codex`. It is the only non-experimental route where approvals stop the run and wait | Owner, 2026-12-08 |
| D-20 | **Kiro via `kiro-cli chat --no-interactive --trust-all-tools`**. It ships as a "basic" route until verified | Owner, 2026-12-08 |
| D-08 | **Approvals are skipped by default for every run.** A run stops in *Waiting for approval* only when the harness itself still asks | Owner, 2026-12-08 |
| D-10 | No webhooks in the MVP | Owner, 2026-12-08 |
| D-12 | macOS and Linux first | Owner, 2026-12-07 |
| D-03 | **Task primitive:** one free-form `TASK.md` plus `artifacts/` per run, shared by all steps. Oridag adds per-attempt copies, a merge on exit and version history. No MCP or CLI is needed for steps | Owner, 2026-12-08 |
| D-04 | A step waiting for approval holds its concurrency slot by default. A per-step option releases it where the harness can resume | Adopted recommendation |
| D-05 | Workflow definitions are owned by the daemon. YAML is import/export with a semantic round-trip guarantee | Adopted recommendation |
| D-06 | Promotion control is a **step admission hold**. Edge pauses are deferred | Adopted recommendation |
| D-07 | Pausing a run stops new dispatches. Running attempts finish | Adopted recommendation |
| D-09 | A disabled workflow still accepts manual runs, with a warning | Adopted recommendation |
| D-11 | Browser-UI transport is deferred. The API is ready for loopback TCP plus a token | Adopted recommendation |
| D-13 | The daemon ships as a separate Node single-executable binary, supervised by the OS | Adopted recommendation |
| D-14 | Interventions in the MVP are allow/deny only. Anything else gets "Open in terminal" | Adopted recommendation |
| D-15 | "Open in terminal" hands the session off: Oridag stops driving it | Adopted recommendation |
| D-16 | Approvals time out after 24 h by default, and the step then fails | Adopted recommendation |
| D-18 | Oridag never bundles or modifies provider CLIs. It installs only with the user's consent | Adopted recommendation |

Any adopted recommendation can still be overridden. The impact of each is listed in the [decision log](05-open-decisions.md).

## 3. Harness integration

### 3.1 Routes

| Harness | How Oridag runs it | Trust-all (D-08) | If the harness still asks | Session ID | Open in terminal |
|---|---|---|---|---|---|
| **Claude Code** (onboarding default) | `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <uuid> --permission-mode bypassPermissions --permission-prompt-tool mcp__oridag__approve` | `bypassPermissions` | **Waits.** The request goes through a small stdio MCP relay to the daemon | Chosen by Oridag *before* launch [V] | `claude --resume <uuid>` |
| **Codex** | `codex-acp` over ACP v1 (stdio JSON-RPC). The adapter runs Codex's app-server | mode `agent-full-access` | **Waits.** `session/request_permission` becomes an intervention | From `session/new` | `codex resume <thread>` |
| **Kiro** | `kiro-cli chat --no-interactive --trust-all-tools "<prompt>"`, with `--resume-id` for follow-ups | `--trust-all-tools` | **[U]** It may fail instead of waiting | Read from `~/.kiro/sessions/cli/` by diffing before and after launch (basic route) | `kiro-cli chat --resume-id <id>` |

**Why the Claude CLI route:**
- Anthropic restricts third-party products built on the Agent SDK from offering claude.ai login or plan rate limits. The Claude ACP adapter is such a product.
- Anthropic explicitly allows a user to sign in to the unmodified `claude` binary with their own plan [V legal page and Agent SDK docs, fetched 2026-12-07].
- The Claude CLI also needs an explicit permission mode. Since 2.1.302, `claude -p` starts in Manual mode, which denies anything that would need approval [V].

**Why ACP for Codex:**
- `codex exec` rejects approval requests outright [V source].
- `--approve-for-me` hands approvals to Codex's own AI reviewer, so the user never answers them.
- The app-server is marked experimental [V].
- codex-acp is co-maintained by OpenAI, JetBrains and Zed. It reads the user's `~/.codex` login [V source].

**What the Kiro choice gives up:** Kiro shows plain-text output with no tool-call view, captures its session ID less reliably, and has unknown approval behaviour. The alternative on record is `kiro-cli acp`, the route Amazon's KiroCrew uses.

### 3.2 Policies

- **Sign-in:** Oridag never shows its own login form and never reads credential files. It detects sign-in status with `claude auth status --json`, ACP `auth/status` for Codex and `kiro-cli whoami`. When the user is signed out, it opens the vendor command in the user's terminal.
- **Install:** Oridag detects the CLI, shows the vendor's install command, and runs it only after consent. It pins `codex-acp` inside Oridag's app-data directory.
- **Versions:** each route has a tested range (`min`, `lastTested`). A version below the range is refused with the install command. A version above it gets one notice and proceeds.
- **Environment:** the daemon runs with the user's `HOME` and harness home directories. Keychain access from a background service is [U] and is a check for the first stage.

### 3.3 Adapter contract

All three routes implement one interface: detect, capabilities, start, then send, respond, cancel and native-open. Each emits normalized events (`text`, `tool_call`, `tool_update`, `permission_request`, `usage`, `session`, `result`, `error`, `diagnostic`). Errors are classified as `auth_required`, `not_installed`, `version_unsupported`, `rate_limited`, `provider_error`, `tool_denied`, `timeout`, `canceled` or `crashed`.

The scheduler never sees harness details. Detail: [02 §9](02-architecture.md#9-harness-adapter-contract-r).

## 4. Architecture

```mermaid
flowchart LR
  UI[Electron renderer] <--> MAIN[Electron main] <--> API
  CLI[oridag CLI] --> API
  SDK[TS SDK] --> API
  subgraph oridagd["oridagd (per user, OS-supervised)"]
    API[HTTP + SSE on Unix socket] --> WF[Workflows] & TRG[Triggers: manual, schedule] & SCH[Scheduler] & INT[Interventions]
    TRG --> SCH --> EXE[Executor] --> ADP[Adapters]
    EXE --> ART[Artifacts]
    WF & SCH & EXE & INT & ART --> DB[(SQLite WAL)]
    ART & EXE --> FS[(blobs and logs)]
  end
  ADP --> C[claude -p] & X[codex-acp] & K[kiro-cli chat]
```

- **Language:** TypeScript on Node.js for the daemon, CLI and SDK. One shared schema package.
- **Store:** SQLite in WAL mode is authoritative. Large logs and artifacts live on disk, addressed by digest.
- **Client API:** versioned HTTP plus SSE over a Unix domain socket (mode 0600, peer-uid check). The CLI and UI never open the database.
- **Renderer:** sandboxed, with context isolation and no Node integration. A typed, validated preload API forwards calls to the daemon.

### 4.1 Domain model

- **WorkflowDefinition:** stable `wf_` ID and a draft. It points to immutable, content-hashed **WorkflowRevision**s.
- **Steps:** keyed by stable `st_` IDs that survive renames.
- **TriggerEvent:** a receipt for every invocation, with a dedupe key.
- **WorkflowRun:** pins one revision.
- **StepRun:** one per step per run.
- **StepAttempt:** one per execution try. It carries an epoch (fencing token), pid, process start time and launch nonce.
- **ProviderSession:** an opaque reference.
- **Task:** one per run, holding `TASK.md` and `artifacts/` on disk, with a version per merge. See [08](08-task-primitive.md).
- **InterventionRequest.**

How retry, continue, retry-with-edits, rerun-from-step and replay differ is defined in [02 §3.1](02-architecture.md#31-action-semantics-r).

### 4.2 States

- **Run:** `running`, `paused`, `canceling`, then `succeeded`, `failed`, `canceled` or `interrupted`.
- **StepRun:**
  - `waiting_deps` leads to `ready` (it can be `held`).
  - `ready` leads to `dispatching`, then `running`, which can enter `awaiting_intervention`.
  - `running` ends in `succeeded`, `retry_wait`, `failed` or `interrupted`.
  - `waiting_deps` can also end in `blocked` or `failed_inputs`, and most states can end in `canceled`.
- **Attempt:** `intent`, `launching`, `running` (or `waiting`), then `exited_ok`, `exited_error`, `canceled` or `lost`.
- **Intervention:** `open`, `sending`, `acknowledged`, `resolved`. It can also end `expired`, `orphaned` or `canceled`.

Full diagrams: [02 §4](02-architecture.md#4-state-machines-r).

### 4.3 Scheduler

- **Capacity key:** the slot count applies per `(workflowId, stepId)` across all runs. There is also a global ceiling (default `max(2, cores/2)`) and a per-harness ceiling (default 4).
- **Queue:** a durable ready queue ordered oldest-ready first, with a deterministic tiebreak. A slot is claimed in one transaction, and the attempt row (`intent`) is written before any process is spawned.
- **Limit changes:** raising a limit takes effect on the next tick. Lowering it never preempts running work.
- **Step hold:** stops new admissions for that step across runs (or for one run). Running attempts continue, and release happens in the original order.

Scenario traces: [02 §5.5](02-architecture.md#55-required-review-scenarios).

### 4.4 Task and artifacts

- **Task folder:** each run has a Task folder with `TASK.md` (free-form shared notes) and `artifacts/`. Each attempt works on its own copy (`ORIDAG_TASK_DIR`). The prompt preamble inlines `TASK.md` when it is under 16 KiB and states the convention: append a `### <step name>` section and put files in `artifacts/`.
- **Merge on exit:** at every attempt end (any outcome), Oridag three-way-merges the copy into the canonical folder. Failed or interrupted attempts are merged inside a labelled callout. On a conflict, the step's edits are kept under "(unmerged edits)". Every merge saves an attributed version, so diffs and restore are always available.
- **Optional declared outputs** (`outputs: { design: { file: artifacts/design.md, required: true } }`): checked when the attempt exits successfully (otherwise `missing_output`). Their digests are recorded, and a dependent step bound to them gets `failed_inputs` if the file changed or disappeared.
- **No implicit context:** transcripts and model memory never cross steps.

### 4.5 Daemon lifecycle and recovery

- **Supervision:** a single instance per user, enforced by a lock file. The OS supervises it: a launchd LaunchAgent on macOS, a systemd user unit on Linux. Both use bounded restarts.
- **Restart-storm guard:** the daemon keeps a crash ledger. More than 5 unclean starts in 10 minutes puts it in **safe mode**: the API stays up, nothing is dispatched, and the user must resume. This bounds restart storms even if the supervisor is misconfigured.
- **Process ownership:** each attempt runs in its own process group. A process is identified by pid, start time and nonce, never by pid alone.
- **Recovery on start:**
  1. Bump the epoch of every unfinished attempt, so stale reports from old processes are ignored.
  2. Attempts that never launched (`intent`) go back to the queue.
  3. A live process that belongs to Oridag is reattached, or terminated if the route can't reattach.
  4. A dead process marks the attempt `lost`. The step becomes `interrupted` (steps are non-idempotent by default) or is retried if marked idempotent.
  5. Open interventions on lost attempts become `orphaned`.
  6. Slot counts are recomputed from attempt rows.
- **After an interrupt,** the user can retry fresh, resume the session, or mark the step's outcome manually.

Sequence diagrams: [02 §7](02-architecture.md#7-daemon-lifecycle-and-recovery).

## 5. Workflow model

- **Schema:** `apiVersion: oridag.dev/v1alpha1`.
  - Fields: `metadata`, `defaults`, `triggers` (manual or schedule), and `steps` keyed by stable ID.
  - Per-step fields: `dependsOn`, `prompt`, `harness`, `workingDirectory`, `timeout`, `idleTimeout`, `retry`, `concurrency`, `trust`, `inputs`, `outputs`, `idempotent` and `interventionTimeout`.
  - Defaults resolve in this order: step, then workflow defaults, then global settings, then built-ins.
- **Validation:** strict.
  - Unknown fields are errors.
  - Cycles are reported with their path, and broken references with line and column.
  - Input bindings must point at upstream outputs.
  - Paths must be absolute and cannot be `/` or `$HOME`.
  - `trust: ask` is allowed only on routes with an approval channel (Claude and Codex).
- **Revisions:** editor drafts are autosaved. Saving creates an immutable revision, guarded by `If-Match`, and a conflict gets a three-way choice.
- **YAML:** import goes through a review screen, and imported workflows land disabled. Export is deterministic. Only semantic round-trip is guaranteed; comments are not kept.
- **SDK:** compiles to the same canonical JSON.

Examples: [03 §1.3–1.4](03-workflow-schema-artifacts-triggers.md#13-example-yaml).

**Schedules:**
- Cron with a required IANA time zone.
- DST: a nonexistent local time fires at the next valid instant, and an ambiguous time fires once.
- Next fire time is persisted.
- Misfire policy: `skip`, `run_once` (default) or `run_all(max)`.
- Overlap policy: `allow`, `skip_if_running` or `queue`.

## 6. Security

The main risks are prompt injection through artifacts and MCP sources, and side effects of trust-all execution. The design accepts both as residual risks under D-08 and limits them as follows:
- Imported workflows land disabled and go through a review screen.
- The first run in a new working directory needs a one-time confirmation. Harness project configs can execute code, and Oridag never passes Codex `--trust` automatically.
- Steps are scoped to their working directory, with timeouts and a global concurrency ceiling.
- Per-step tool deny-lists are passed to the harness where it supports them.
- Untrusted content is delimited in prompts.

Local attack surface:
- The API is reachable only over the Unix socket, with a peer-uid check.
- The renderer is sandboxed, with a strict content security policy and sanitized markdown.
- Each approval response is bound to its attempt, epoch, request ID and nonce, so stale and duplicate answers are rejected.
- A free-text answer never grants permission.
- Oridag never reads credentials. Logs are redacted. Child processes get a scrubbed environment.

Threat table: [04](04-security-threat-model.md).

## 7. Desktop UI

- **Layout:** a rail with Runs, Workflows and Settings; a contextual left pane; the canvas; and a right-side inspector.
- **Onboarding:**
  1. Install the background service, with consent.
  2. Detect harnesses, with Claude first.
  3. Show the vendor install command, and send sign-in to the user's terminal.
  4. Offer a template workflow, which runs trusted (no approvals).
- **Runs:** grouped by workflow, newest 3 each. History is filterable and keyset-paginated. A pending-approval indicator and a daemon connection badge sit at the top.
- **Run canvas:** uses the revision snapshot. Statuses show an icon, a text label and a colour. A queue explanation shows on hover.
- **Step inspector:**
  - **Overview:** state, reason, the agent's explanation and attempts, with Retry / Retry with edited config / Edit workflow / Open in terminal.
  - **Session:** session ID and live or historical stream.
  - **Artifacts.**
  - **Approval card:** the exact action, the provider's options and the expiry, with states shown as text.
- **Editor:** add and connect steps, with keyboard shortcuts and a legend. Undo/redo. Inherited values are visible. Live validation runs in the editor. Canvas connections populate dependencies.

Full flows: [06](06-ui-flows.md).

## 8. Client API and CLI

- **API:** `/v1` endpoints for health, harnesses, workflows (draft, revisions, validate, import, export), runs (start, list, show, pause, resume, cancel), step-runs (retry, cancel), holds, interventions (list, respond), events (SSE with `Last-Event-ID`; an expired cursor returns `410`) and attempt logs. Errors use RFC 9457 problem+json.
- **CLI:** `oridag daemon|service|doctor|harness|workflow|run|hold|intervention`.
  - `--json` gives stable output.
  - Exit codes: 0 ok, 1 generic, 2 usage, 3 validation, 4 not found, 5 conflict, 6 daemon unavailable, 7 run not successful, 75 already running.

Detail: [02 §8](02-architecture.md#8-client-api-and-cli-r).

## 9. Acceptance

The design is accepted against the scenarios in [07](07-acceptance-criteria.md):
- **Scheduling:** A1–A8.
- **Interventions:** B1–B6, including stale approvals.
- **Lifecycle and recovery:** C1–C8, including restart, crash loop and PID reuse.
- **Triggers:** D1–D7, including duplicated admission and DST.
- **Definitions and API:** E1–E7, including invalid YAML and history pagination.
- **Harnesses and external failure:** F1–F9, including partial external failure.
- **Security:** G1–G5.
- **Task:** T1–T8 ([08 §10](08-task-primitive.md#10-acceptance-additions)).

## 10. Open items to verify on the owner's machine

These don't block planning. They are gates in the plan.

| # | Check | Affects |
|---|---|---|
| V1 | Claude: a headless run followed by `claude --resume` shows the history; the approval relay works under `bypassPermissions`; sign-in works from a LaunchAgent or systemd user unit | Stage 2 |
| V2 | Codex: codex-acp reuses the `~/.codex` login when launched by the daemon; one approval round trip; `codex resume` opens the thread | Stage 5 |
| V3 | Kiro: output format, how the session ID is reported, what happens to an approval under `--no-interactive --trust-all-tools`, and `--resume-id` with `--no-interactive` | Stage 5 |
| V4 | Keychain-backed credentials from background services, on macOS and Linux | Stage 4 |
| V5 | Vendor policy confirmation before public distribution (Anthropic contact; OpenAI policy unverified) | Release |
