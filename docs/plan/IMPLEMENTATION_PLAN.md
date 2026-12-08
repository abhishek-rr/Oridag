# Oridag: staged implementation plan

**Date:** 2026-12-08. **Based on:** [DESIGN.md v1.0](../design/DESIGN.md).
**Status:** plan for owner review. Implementation begins only when the owner asks.

Sizes are relative: **S** ≈ 1 week, **M** ≈ 2–3 weeks, **L** ≈ 4+ weeks for one engineer. They are for sequencing, not commitments. Acceptance IDs (A1, B3, …) refer to [07-acceptance-criteria.md](../design/07-acceptance-criteria.md).

## 1. Stage map

```mermaid
flowchart LR
  S0[S0 Foundations] --> S1[S1 Runtime core + fake harness]
  S1 --> S2[S2 Claude CLI adapter]
  S1 --> S3[S3 DAG scheduler + artifacts]
  S2 --> S4[S4 Lifecycle + recovery]
  S3 --> S4
  S4 --> S5[S5 Codex ACP + Kiro CLI]
  S1 --> S6[S6 Desktop: runs, inspector, onboarding]
  S3 --> S6
  S6 --> S7[S7 Editor, YAML, SDK]
  S4 --> S8[S8 Schedules + oridag CLI]
  S5 --> S9[S9 Hardening + release]
  S7 --> S9
  S8 --> S9
```

| Stage | Size | Can run in parallel with |
|---|---|---|
| S0 Foundations | S | — |
| S1 Runtime core + fake harness | L | — |
| S2 Claude CLI adapter | M | S3, S6 (once the S1 API freezes) |
| S3 DAG scheduler + artifacts | L | S2, S6 |
| S4 Daemon lifecycle + recovery | L | S6, S7 |
| S5 Codex ACP + Kiro CLI adapters | M | S7, S8 |
| S6 Desktop: runs, history, inspector, onboarding | L | S2–S5 |
| S7 Editor, YAML import/export, SDK | M | S5, S8 |
| S8 Schedule triggers + `oridag` CLI parity | M | S5, S7 |
| S9 Hardening and release | M | — |

The critical path is S0 → S1 → S3 → S4 → S5 → S9. Desktop work (S6, S7) runs alongside it once the S1 API contract is frozen.

## 2. Cross-cutting decisions for implementation

| Area | Choice | Why |
|---|---|---|
| Repo | pnpm workspace monorepo: `packages/schema`, `packages/daemon`, `packages/adapters` (`claude-cli`, `codex-acp`, `kiro-cli`, `fake`), `packages/client` (typed API client), `packages/sdk`, `packages/cli`, `packages/ui` (shared React renderer), `apps/desktop` (Electron shell) | One schema and one client for UI, CLI and SDK |
| Runtime | Current Node.js LTS; TypeScript strict | D-13; matches Electron |
| DB | SQLite (WAL) through `better-sqlite3`; forward-only migrations gated on `user_version` | Synchronous transactions suit the claim-and-transition logic; revisit `node:sqlite` at S9 |
| Validation | JSON Schema + `ajv`; the `yaml` package for source positions | Line:col diagnostics (E1) |
| Scheduling lib | `croner` (cron with time zones) | IANA zones, DST handling |
| ACP | `@agentclientprotocol/sdk` (v1 protocol) | Codex route |
| UI | React, `@xyflow/react` (React Flow), Vite | Settled proposal |
| Tests | Vitest (unit and integration), Playwright for Electron (e2e), property tests (`fast-check`) for the scheduler | |
| CI | GitHub Actions on macOS and Linux runners; lint, typecheck, unit, integration, e2e smoke | D-12 |
| Packaging | electron-builder for the app; Node single-executable application (SEA) for `oridagd` and `oridag`; signing and notarization at S9 | D-13 |

**Fake harness.** A scriptable adapter (`packages/adapters/fake`) is built in S1 and used by every later stage. Scripts are JSON lists of steps such as: emit text, emit a tool call, request permission, sleep, hang, crash, exit with a code, write an output, or ignore SIGTERM. Most scheduler, recovery and UI tests run against it, not against real providers.

**Real-provider tests.** These run as a manual or nightly job on the owner's machine (signed-in CLIs), never in public CI. They follow the protocol in [01 §6](../design/01-provider-evidence-matrix.md).

## 3. Stages

### S0 Foundations (S)
- **Deliverables**
  - Monorepo skeleton and toolchain (pnpm, TS project references, ESLint, Prettier).
  - CI matrix on macOS and Linux.
  - `packages/schema` with the v1alpha1 JSON Schema and types, generated from one source.
  - Architecture decision records (ADRs) copied from the decision log.
  - Contribution guide.
- **Depends on:** nothing.
- **Tests:** schema unit tests on fixture workflows (valid and invalid).
- **Rollback:** not applicable.
- **Exit criteria:** CI green on both OSes; schema fixtures pass; `pnpm dev` starts an empty daemon and prints health.

### S1 Runtime core + fake harness (L)
- **Deliverables**
  - `oridagd` process with a single-instance lock and a Unix socket server (0600, peer-uid check).
  - `/v1/health` endpoint.
  - SQLite store holding all tables from [02 §6](../design/02-architecture.md#6-persistence-sketch-r), with migration framework and backup-before-migrate.
  - Workflow service: create, draft, validate, save revision, `If-Match` conflicts.
  - Manual trigger admission, with dedupe on request ID.
  - Single-step runs, end to end: attempt intent row → spawn in its own process group with a nonce → stream events → terminal state.
  - Durable event log with an SSE endpoint, `Last-Event-ID` and `410` on an expired cursor.
  - Attempt log files with redaction.
  - Typed API client.
  - Fake adapter.
  - Adapter interface and error classes.
- **Depends on:** S0.
- **Tests**
  - Integration tests through the real socket using the fake harness: a single-step run, cancel (F5 against a fake that ignores SIGTERM), a duplicate manual admission (D1), SSE replay and expiry (E5, E6), and a save conflict (E3).
  - DB: migration up from an empty database, transition atomicity under injected failures, disk full simulated with a size-capped tmpfs (C7).
- **Migration/rollback:** first schema version; downgrade refused by `user_version`.
- **Exit criteria:**
  - D1, E3, E5, E6, F5 and C7 pass.
  - API contract `v1` frozen for S6 (OpenAPI document published from the route definitions).
  - Redaction unit tests pass (G4).

### S2 Claude CLI adapter (M)
- **Deliverables**
  - `claude-cli` adapter: detect via `claude --version` and `claude auth status --json`, tested version range, launch line per DESIGN §3.1, stream-json parser mapped to normalized events, multi-turn over stdin, cancel, and `--session-id` chosen before launch.
  - Approval relay: a tiny stdio MCP server (`mcp__oridag__approve`) launched by the CLI. It authenticates to the daemon with the attempt nonce and turns requests into interventions.
  - Intervention service: open → sending → acknowledged → resolved, plus expired and orphaned; responses bound to (attempt, epoch, request, nonce).
  - `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` aligned with step timeouts; the Task folder passed with `--add-dir`.
  - "Open in terminal" command for `claude --resume`.
- **Depends on:** S1.
- **Gate:** check **V1** on the owner's machine before the exit review.
- **Tests**
  - Recorded stream-json fixtures (golden files, pinned to the CLI version) replayed through the parser.
  - Relay tested against a fake daemon.
  - Intervention tests: B1, B2, B3, B5 and B6 (fake harness), plus F8 against real Claude in the manual job.
  - F1 and F2 against a stubbed `claude` binary.
- **Migration/rollback:** adapter behind the `harness: claude-code` value; no data migration.
- **Exit criteria:**
  - B1–B3, B5, B6, F1, F2 and F8 pass.
  - V1 results recorded in the evidence doc.
  - Manual protocol M1–M7 recorded for Claude.

### S3 DAG scheduler + Task (L)
- **Deliverables**
  - Scheduler: `dependsOn` resolution, ready queue ordered oldest first, claim-in-one-transaction, per-step and global capacity, per-harness ceiling, limit changes without preemption.
  - Holds (step and run scope), run pause and resume, retry with backoff, and retry with edited config (override revision recorded).
  - Blocked propagation from failed parents, and terminal-state computation for runs.
  - Task service ([08](../design/08-task-primitive.md)): seed `TASK.md`, per-attempt copies (copy-on-write where available), three-way merge on every attempt end (`git merge-file` semantics), failed/interrupted callouts, conflict fallback, version history in the blob store, symlink dropping, 1 MiB soft cap.
  - Optional declared outputs: required-file check, digests, bind-time recheck leading to `failed_inputs`.
  - Prompt preamble builder (inline `TASK.md` under 16 KiB, convention text) and templating of `${inputs.*}`.
- **Depends on:** S1. It can use the fake harness only.
- **Tests**
  - Property tests: random DAGs and capacities, checking invariants (never more than the limit, no starvation, deterministic order, every run reaches a terminal state).
  - Scenario tests A1–A8.
  - Task scenarios T1–T5, T7, T8; F4 (declared artifact changed at bind time) and G5 (symlink escape).
  - Intervention timeout B4, slot held vs released (D-04).
- **Migration/rollback:** adds columns and tables through migration 2; migrations are tested forward on a database copied from S1.
- **Exit criteria:** A1–A8, B4, T1–T5, T7, T8, F4 and G5 pass; property tests run 10k cases in CI nightly with no failures.

### S4 Daemon lifecycle + recovery (L)
- **Deliverables**
  - Service install and uninstall: LaunchAgent (KeepAlive on failure, ThrottleInterval) and systemd user unit (Restart=on-failure, StartLimitBurst). The UI-facing install API takes a consent token.
  - Crash ledger and safe mode.
  - Graceful shutdown (stop claiming, terminate process groups with a grace period, mark attempts interrupted).
  - Recovery on start per DESIGN §4.5: epoch bump, intent requeue, process verification by pid + start time + nonce, reattach or terminate, lost → interrupted or retry, orphaned interventions, slot recompute.
  - Interrupted-step actions: retry fresh, resume session (where supported), mark succeeded or failed.
  - `oridag doctor` diagnostics bundle (redacted).
  - Upgrade path: side-by-side binary, restart, migrate under the lock.
- **Depends on:** S2, S3.
- **Gate:** check **V4** (keychain credentials from service context) on macOS and Linux.
- **Tests**
  - Chaos tests with the fake harness, including T6 (attempt Task copy merged as interrupted after a crash): kill -9 the daemon at each of the claim, spawn, running and waiting points (C2); crash loop (C3); second instance (C4); stale epoch report (C5); PID reuse with a recycled pid and a different start time (C6); UI closed mid-run (C1).
  - Real-service tests on CI runners: systemd user unit (Linux); launchd LaunchAgent (macOS).
- **Migration/rollback:** service files versioned. `oridag service uninstall` restores the pre-install state, and the data directory is kept unless the user removes it.
- **Exit criteria:**
  - C1–C7 pass.
  - No orphan processes after 100 randomized chaos iterations; T6 (Task copy merged after a crash).
  - Safe mode verified with a deliberately crashing build.
  - V4 recorded.

### S5 Codex ACP + Kiro CLI adapters (M)
- **Deliverables**
  - **Codex:** a generic ACP client layer (v1, initialize and capability negotiation, `session/new|prompt|cancel|load`, `session/request_permission` turned into an intervention, `auth/status`) plus a `codex-acp` adapter config.
    - Pinned adapter install into app data, with consent.
    - `CODEX_PATH` set to the user's `codex` when it is in the tested range, with a notice otherwise.
    - `INITIAL_AGENT_MODE=agent-full-access`.
    - Open in terminal with `codex resume`.
  - **Kiro:** `kiro-cli` adapter (detect, `kiro-cli whoami` with a 30 s bound, `chat --no-interactive --trust-all-tools`, `--resume-id` follow-ups, a per-attempt `KIRO_CHAT_LOG_FILE`).
    - Plain-text event mapping, unless V3 finds a structured mode.
    - Session-ID capture by directory diff; concurrency is forced to 1 per working directory for Kiro steps until a reliable ID is available.
    - "Basic route" capability flags shown in the UI.
- **Depends on:** S4. Recovery semantics need to be proven on Claude first.
- **Gates:** checks **V2** and **V3**. If V3 shows that Kiro approvals fail the step, record it in the UI copy. The fallback (`kiro-cli acp`) needs an owner decision; it is not automatic.
- **Tests:**
  - ACP client contract tests against a scripted fake ACP agent (JSON-RPC level).
  - Recorded codex-acp frames.
  - F6 (Codex approval waits) and F9 (Kiro basic route).
  - Version-range tests (F1).
  - Manual M1–M7 per provider.
- **Migration/rollback:** the new harness values are additive. Each adapter can be disabled in Settings if a provider release breaks it.
- **Exit criteria:** F6 and F9 pass; V2 and V3 recorded; manual protocol recorded for Codex and Kiro; a three-step workflow (Claude → Codex → Kiro) passes artifacts end to end.

### S6 Desktop: runs, history, inspector, onboarding (L)
- **Deliverables**
  - Electron shell (sandboxed renderer, context isolation, typed preload, CSP, `openExternal` allow-list).
  - Shared `packages/ui`.
  - Connection badge and reconnect with SSE cursor.
  - Runs pane (grouped, newest 3), history page (filters, keyset pagination), pending-approval indicator.
  - Run canvas from the revision snapshot, with accessible status labels and queue explanations.
  - Task tab (rendered `TASK.md`, artifacts, version timeline with diffs, restore, Add note).
  - Step inspector (Overview, Session, Artifacts, "what this step saw / changed"), approval card with text states, Retry / Retry with edited config / Open in terminal.
  - Onboarding: service install with consent, harness detection cards, install command with consent, sign-in through the user's terminal, template workflow.
  - Settings: defaults, harnesses, retention, service status, diagnostics.
- **Depends on:** the S1 API, now frozen. It shows real data as S2–S5 land.
- **Tests:**
  - Playwright e2e against a daemon with the fake harness: run lifecycle, approval flow, reconnect, and pagination with 10k runs (E4).
  - Accessibility checks with axe.
  - G3: script and HTML in agent output render inert.
- **Exit criteria:**
  - E4 and G3 pass.
  - Onboarding is completed on clean macOS and Linux VMs.
  - Every acceptance scenario that touches the UI shows the specified UI state.

### S7 Editor, YAML import/export, SDK (M)
- **Deliverables**
  - Canvas editor: add, connect and delete steps; undo/redo; keyboard shortcuts with a legend; inspector forms with inherited values; live validation and a problems panel; save with conflict dialog; duplicate workflow.
  - YAML import (review screen, imported workflows land disabled) and deterministic export.
  - `@oridag/sdk` with an `oridag workflow import ./wf.ts` compile path.
- **Depends on:** S6, plus the S0 schema.
- **Tests:**
  - E1 (invalid YAML corpus with line:col).
  - E2 round-trip property tests.
  - G1 (imported workflow lands disabled).
  - Editor e2e tests.
- **Exit criteria:** E1, E2 and G1 pass; the three example workflows can be authored in the editor, YAML and SDK and produce identical revisions.

### S8 Schedule triggers + `oridag` CLI (M)
- **Deliverables**
  - Schedule triggers: cron with time zone, persisted next fire time, misfire and overlap policies, enable/disable semantics (D-09).
  - `oridag` CLI with the full command set from DESIGN §8, `--json`, the exit codes, and `run start --wait`.
- **Depends on:** S4.
- **Tests:**
  - D3, D4 and D6 (fake clock, DST transitions in two zones), C8 (simulated sleep).
  - CLI golden tests for human and JSON output, and E7 (exit codes).
- **Exit criteria:** D3–D7, C8 and E7 pass.

### S9 Hardening and release (M)
- **Deliverables**
  - Security review against [04](../design/04-security-threat-model.md): T3–T16 verified, G2 tested with a second OS user.
  - Performance pass: daemon idle CPU, 1k-step-run soak test, log caps.
  - Packaging: signed and notarized macOS app with embedded `oridagd`/`oridag`; Linux AppImage and deb.
  - Auto-update for the app, and service restart on update.
  - Retention and backup/restore commands.
  - User docs.
  - Vendor policy confirmation (V5) before any public distribution.
- **Depends on:** S5, S7, S8.
- **Tests:** full acceptance suite; 72 h soak with the fake harness plus a nightly real-provider run; upgrade from every previous internal build.
- **Rollback:** app updates keep the previous version for one release. Database migrations take a backup first, and `oridag restore` brings back the pre-upgrade database.
- **Exit criteria:** all acceptance scenarios pass; no open high-severity security findings; V5 resolved or distribution limited to private use.

## 4. Test strategy summary

| Layer | Tool | Runs where | Covers |
|---|---|---|---|
| Unit | Vitest | CI, every push | schema, parsers, redaction, state transitions |
| Property | fast-check | CI nightly | scheduler invariants, YAML round-trip |
| Integration | Vitest + real daemon on a temporary socket + fake harness | CI, every push | API, scheduler, recovery, interventions |
| Chaos | scripted kill/restart harness | CI nightly | C1–C7 |
| Service | systemd user unit / launchd LaunchAgent | CI (macOS and Linux runners) | install, restart limits, safe mode |
| E2E | Playwright for Electron | CI, every push (smoke) and nightly (full) | UI flows, E4, G3 |
| Provider | real CLIs, signed in | owner's machine, manual or nightly | M1–M7, V1–V3, version-range golden files |

## 5. Migration and rollback principles
- One SQLite `user_version` step per schema change, forward-only, with a backup before migrating. A newer database refuses to open on an older daemon, which tells the user to upgrade.
- Workflow `apiVersion` changes ship with a converter. Old revisions are never rewritten; they are converted on read.
- Adapters are versioned by tested range. A provider release that breaks one is handled by disabling that adapter in Settings while a fix ships. Other harnesses keep working.
- Service files carry a version marker. Upgrading reinstalls them idempotently.

## 6. Risk register

| Risk | Likelihood | Impact | Mitigation | Stage |
|---|---|---|---|---|
| Claude keychain/OAuth unavailable from a background service | Medium | High | V1/V4 early; fallback to a LaunchAgent limited to the GUI session (`LimitLoadToSessionType=Aqua`) | S2, S4 |
| Kiro headless output unusable or approvals fail steps | Medium | Medium | Basic-route UI; owner decision on `kiro-cli acp` if V3 fails | S5 |
| codex-acp or Codex app-server breaking changes | Medium | Medium | Pinned range; recorded-frame tests; disable switch | S5 |
| Provider policy changes (subscription use) | Low–Medium | High | V5 before public release; no in-app login; user-owned CLIs | S9 |
| Scheduler or recovery bugs causing duplicate work | Medium | High | Property and chaos tests; epoch fencing; intent-before-spawn | S3, S4 |
| Electron security regressions | Low | High | Strict renderer config, CSP, IPC validation, S9 review | S6, S9 |
| Scope creep (webhooks, Windows, more harnesses) | Medium | Medium | Out-of-scope list in DESIGN §1.1; post-MVP backlog | all |

## 7. Post-MVP backlog
- Webhook triggers, including the ingress/tunnel decision.
- Windows.
- Localhost browser UI.
- Structured questions (ACP elicitation for Codex).
- Kiro on ACP.
- Edge-level promotion controls.
- More harnesses.
- An Oridag agent skill built on the SDK and CLI.
- Embedded step-session chat.
