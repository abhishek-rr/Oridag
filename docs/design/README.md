# Oridag: revised technical and product design (for owner review)

**Status:** design review draft, 2026-12-07. This package covers design and research only. No implementation has started, and none will start until the owner explicitly requests it.

**Baseline:** the "Oridag · Technical and product design · Claude research handoff" document. Settled decisions are preserved and marked **[S]**. New content is labelled **[V]** verified evidence, **[I]** inference, **[R]** recommendation or **[O]** open decision.

| Doc | Contents |
|---|---|
| **[DESIGN.md](DESIGN.md)** | **Consolidated design v1.0: start here** |
| **[Implementation plan](../plan/IMPLEMENTATION_PLAN.md)** | **Staged plan S0–S9 with dependencies, tests, rollback and exit criteria** |
| [08 · Task primitive](08-task-primitive.md) | Shared `TASK.md` per run: seeding, per-attempt copies, merge, versions, optional declared outputs |
| [01 · Provider evidence matrix](01-provider-evidence-matrix.md) | Sources and versions, capability matrix, MVP route per provider, wrong-choice implications, what needs the owner's account, manual verification protocol |
| [02 · Architecture](02-architecture.md) | Decision register, component boundaries, domain model, run/step/attempt/intervention state machines, scheduler and promotion, persistence sketch, daemon lifecycle, recovery and dispatch sequences, API/CLI, adapter contract |
| [03 · Schema, artifacts, triggers](03-workflow-schema-artifacts-triggers.md) | Draft schema with YAML, SDK and canvas examples, validation, revisions, artifact contract, trigger semantics |
| [04 · Security and trust](04-security-threat-model.md) | Boundaries, threat table, trust policy by run origin, field exposure, onboarding safety |
| [05 · Open decisions](05-open-decisions.md) | D-01…D-18 with recommendations |
| [06 · UI flows](06-ui-flows.md) | Onboarding, editing, runs and history, run canvas, inspector and interventions, settings, recovery surfaces |
| [07 · Acceptance criteria](07-acceptance-criteria.md) | Design acceptance scenarios: restart, stale approval, duplicated delivery, invalid YAML, history pagination, partial external failure and more |

## Owner decisions recorded
| Date | Decision |
|---|---|
| 2026-12-07 | **D-12** macOS + Linux first; Windows later |
| 2026-12-08 | **D-01** CLI routes by default: `claude -p --permission-mode bypassPermissions` |
| 2026-12-08 | **D-20** Kiro via `kiro-cli chat --no-interactive --trust-all-tools` ("basic" route until verified) |
| 2026-12-08 | **D-02 / D-19** Codex via the ACP adapter `codex-acp`, so Codex runs can halt and wait on approvals; reuses the user's `~/.codex` login |
| 2026-12-08 | **D-08** skip approvals by default for every run; a run halts on `awaiting_intervention` only when the harness still asks |
| 2026-12-08 | **D-10** webhook triggers removed from MVP (manual + schedule only); future feature |

## Summary of findings
1. **Claude Code via the CLI** is the clearly permitted subscription path. Anthropic restricts Agent-SDK products (which the Claude ACP adapter is) but explicitly allows a user's own sign-in to the unmodified `claude` binary. `--session-id` lets Oridag fix the session ID before launch, and `--permission-prompt-tool` lets a run halt and wait on an approval.
2. **Codex via `codex-acp`**: the only non-experimental route where an approval request reaches Oridag and the run waits for the user. It reads the user's existing `~/.codex` login [V source]; Oridag points it at the user's installed `codex` to keep one version.
3. **Kiro via `kiro-cli chat --no-interactive`** has the thinnest evidence: `--trust-all-tools` and `--resume-id` are documented, but no structured output mode or headless session-ID report was found (D-20).
4. **Gemini CLI is no longer a consumer route** (free and Google AI Pro/Ultra users moved to Antigravity CLI on 2026-06-18). Out of MVP.
5. **Not yet verified on a real account:** existing-login reuse from the daemon, session handoff, approval behaviour under bypass mode, and service-context auth (01 §5).

## Omissions found in the baseline
- **Vendor policy** is a design input: subscription eligibility depends on the route, not only on the provider.
- **Process ownership and fencing** were stated as goals. They now have a mechanism (pid + start time + nonce, attempt epochs).
- **Restart-storm bound inside the daemon** (crash ledger → safe mode) in addition to supervisor limits.
- **Workspace trust for untrusted repos.** Harness project configs can execute code (T16).
- **Approval behaviour under trust-all differs per CLI**: Claude and Codex can halt and wait, Kiro unknown (02 §9.4).
- **Artifact commit protocol** (outputs dir + digest + bind-time re-check) and the `failed_inputs` state.
- **Version-range policy** per harness CLI.
- **Disk-full, corruption and backup behaviour**, plus event-cursor expiry.
- **Per-process harness log isolation.** Kiro's default log is one shared file per machine [V KiroCrew].
- **The 10-minute background-work cap in `claude -p`**, which must be aligned with step timeouts.

## Delivery-affecting flags
- **Platform:** macOS + Linux first (D-12, accepted). Windows later needs Job Objects and a different service model.
- **Packaging:** the daemon is a separate executable (Node SEA) supervised by the OS (D-13). Electron code signing and notarization cover both binaries. Provider CLIs are never bundled (D-18).
- **Authentication:** macOS keychain access from a LaunchAgent with the GUI session locked is [U]. If it fails, the daemon may need to run inside the logged-in GUI session only (LaunchAgent `LimitLoadToSessionType=Aqua`). Linux headless keyring is also [U].
- **Service lifecycle:** installing a LaunchAgent or systemd user unit needs a consent step and an uninstall path. The upgrade path must restart the service.
- **Migration:** schema `apiVersion` v1alpha1 and SQLite `user_version` migrations run forward-only with a backup. Provider CLI output formats change between releases, so each adapter pins a tested version range.

## Review gate
Deliverables in this package: revised design, evidence matrix, open decisions, acceptance criteria. **Next step is the owner's design review.** After approval, a separate staged implementation plan will cover dependencies, deliverables, test strategy, migration/rollback and exit criteria per stage.

The handoff's candidate sequence still fits, revised for the decisions above:
1. Runtime + fake-harness foundations.
2. First verified provider (**Claude CLI**).
3. Scheduler + recovery.
4. **Codex ACP adapter and Kiro CLI adapter** (Kiro as a "basic" route, D-20).
5. Desktop/editor + history.
6. Manual + schedule triggers, `oridag` CLI, hardening.

Webhooks move to a post-MVP iteration.
