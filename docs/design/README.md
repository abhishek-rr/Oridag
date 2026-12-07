# Oridag: revised technical and product design (for owner review)

**Status:** design review draft, 2026-12-07. This package covers design and research only. No implementation has started, and none will start until the owner explicitly requests it.

**Baseline:** the "Oridag · Technical and product design · Claude research handoff" document. Settled decisions are preserved and marked **[S]**. New content is labelled **[V]** verified evidence, **[I]** inference, **[R]** recommendation or **[O]** open decision.

| Doc | Contents |
|---|---|
| [01 · Provider evidence matrix](01-provider-evidence-matrix.md) | Sources and versions, capability matrix, MVP route per provider, wrong-choice implications, what needs the owner's account, manual verification protocol |
| [02 · Architecture](02-architecture.md) | Decision register, component boundaries, domain model, run/step/attempt/intervention state machines, scheduler and promotion, persistence sketch, daemon lifecycle, recovery and dispatch sequences, API/CLI, adapter contract |
| [03 · Schema, artifacts, triggers](03-workflow-schema-artifacts-triggers.md) | Draft schema with YAML, SDK and canvas examples, validation, revisions, artifact contract, trigger semantics |
| [04 · Security and trust](04-security-threat-model.md) | Boundaries, threat table, trust policy by run origin, field exposure, onboarding safety |
| [05 · Open decisions](05-open-decisions.md) | D-01…D-18 with recommendations |
| [06 · UI flows](06-ui-flows.md) | Onboarding, editing, runs and history, run canvas, inspector and interventions, settings, recovery surfaces |
| [07 · Acceptance criteria](07-acceptance-criteria.md) | Design acceptance scenarios: restart, stale approval, duplicated delivery, invalid YAML, history pagination, partial external failure and more |

## Summary of findings

1. **⚠ Claude Code should use the native CLI, not ACP (D-01).** This conflicts with the settled "prefer ACP" rule. The Claude ACP adapter is built on the Agent SDK. Anthropic says third parties may not offer claude.ai login or rate limits for Agent-SDK products unless previously approved, while it explicitly allows a user to sign in to the unmodified `claude` binary with their own plan. The native route also lets Oridag preassign the session ID (`--session-id`), which strengthens crash recovery.
2. **Codex should use the vendor co-maintained `codex-acp` adapter (D-02).** `codex exec` rejects approval requests outright, and `codex app-server` is experimental.
3. **Kiro CLI has native ACP** (`kiro-cli acp`, `loadSession`). It needs one protocol-version quirk.
4. **Gemini CLI is no longer a consumer route.** Free and Google AI Pro/Ultra users moved to Antigravity CLI on 2026-06-18, so Gemini drops to Tier 3.
5. **Two adapters cover the priority providers:** one Claude native-CLI adapter and one generic ACP client (Codex, Kiro and Tier-3 agents).
6. **Not yet verified on a real account:** existing-login reuse, session handoff, approval round trips and service-context auth (01 §5). These block D-01, D-02, D-04, D-14 and D-15 from being fully closed.

## Omissions found in the baseline
- **Vendor policy** is a design input: subscription eligibility depends on the route, not only on the provider.
- **Process ownership and fencing** were stated as goals. They now have a mechanism (pid + start time + nonce, attempt epochs).
- **Restart-storm bound inside the daemon** (crash ledger → safe mode) in addition to supervisor limits.
- **Workspace trust for untrusted repos.** Harness project configs can execute code (T16).
- **Run-origin-based trust**, so external triggers do not inherit trust-all silently.
- **Artifact commit protocol** (outputs dir + digest + bind-time re-check) and the `failed_inputs` state.
- **Version-range policy** per harness route, and adapter-bundled CLI version coupling (codex-acp).
- **Disk-full, corruption and backup behaviour**, plus event-cursor expiry.
- **Per-process harness log isolation.** Kiro's default log is one shared file per machine [V KiroCrew].
- **The 10-minute background-work cap in `claude -p`**, which must be aligned with step timeouts.

## Delivery-affecting flags
- **Platform:** Windows lacks registry ACP binaries for claude-agent-acp and kiro, and needs Job Objects plus a different service model. Recommend macOS + Linux first (D-12).
- **Packaging:** the daemon is a separate executable (Node SEA) supervised by the OS (D-13). Electron code signing and notarization cover both binaries. Proprietary adapters are installed on demand, never bundled (D-18).
- **Authentication:** macOS keychain access from a LaunchAgent with the GUI session locked is [U]. If it fails, the daemon may need to run inside the logged-in GUI session only (LaunchAgent `LimitLoadToSessionType=Aqua`). Linux headless keyring is also [U].
- **Service lifecycle:** installing a LaunchAgent or systemd user unit needs a consent step and an uninstall path. The upgrade path must restart the service.
- **Migration:** schema `apiVersion` v1alpha1 and SQLite `user_version` migrations run forward-only with a backup. ACP v1 is targeted now; v2 is "Preview, not frozen", so plan an adapter upgrade.

## Review gate
Deliverables in this package: revised design, evidence matrix, open decisions, acceptance criteria. **Next step is the owner's design review.** After approval, a separate staged implementation plan will cover dependencies, deliverables, test strategy, migration/rollback and exit criteria per stage.

The handoff's candidate sequence still fits, with one revision from this research:
1. Runtime + fake-harness foundations.
2. First verified provider (**Claude native CLI**).
3. Scheduler + recovery.
4. Generic ACP client (**Codex + Kiro together**).
5. Desktop/editor + history.
6. Triggers, CLI, hardening.

Moving the ACP client after recovery lets crash semantics be proven on one adapter first.
