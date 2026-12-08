# 05 · Open decisions for the owner

Each item gives options, a recommendation where evidence supports one, and what changes if the owner picks differently. Items marked **⚠ conflicts with settled** raise a settled decision for reconsideration, as the handoff allows.

| ID | Decision | Options | Recommendation | Evidence / why | Impact if different |
|---|---|---|---|---|---|
| **D-01** ✅ | Harness route (settled rule was "prefer ACP") | — | **Accepted 2026-12-08: CLI for every harness**, for one consistent implementation | Claude: unmodified `claude` binary with the user's own sign-in is explicitly allowed; Agent-SDK products are restricted [V] | ACP stays a possible future route (richer approvals for Codex, Kiro) |
| D-02 ✅ | Codex route | — | **Accepted 2026-12-08: `codex exec --json` + `codex exec resume`** (follows D-01) | thread ID in `thread.started` [V]; exec rejects approvals [V] | see D-19 |
| D-03 | Should Oridag pass its own MCP server into sessions (e.g. `oridag_artifacts.publish`, `oridag.ask_user`)? | A. No: env + files only. B. Yes, an opt-in stdio MCP server | **A** for MVP (Claude approval relay excepted) | [S] harness owns MCP config; files work for every harness | B gives more structured outputs but couples Oridag to MCP inheritance quirks per harness |
| D-04 | Capacity while awaiting intervention | A. Hold slot. B. Release slot (requires resumeAfterExit). C. Per-step option | **C**, default hold | live session process is resident; release needs a resume capability that is [U] per provider | Default release → more throughput, more resume-failure risk |
| D-05 | Definition authority | A. YAML files are source of truth (daemon watches). B. Daemon-owned with import/export | **B** | conflict detection, revisions and draft state are simpler; avoids file-watch races | A suits git-centric users; could be added later as "linked file" sync |
| D-06 | Promotion control | A. Step admission hold. B. Edge pause. C. Gate node | **A** | 02 §5.4 table | B needs edge IDs and runtime state |
| D-07 | Run pause semantics | A. Freeze dispatch, running attempts continue. B. Also interrupt running attempts | **A** | interrupting loses in-flight work and is not resumable everywhere | B gives a "hard stop" without cancel |
| D-08 ✅ | Trust defaults | — | **Accepted 2026-12-08: skip approvals for every run**; a run halts on `awaiting_intervention` only when the harness still asks | 04 §3 | Codex cannot halt-and-wait (D-19); Kiro [U] |
| D-09 | Do disabled workflows accept manual runs? | A. Yes with a warning. B. No | **A** | "disable" usually means "stop schedules" | B is stricter and clearer |
| D-10 ✅ | Webhook triggers | — | **Accepted 2026-12-08: removed from MVP**; future feature (needs ingress/tunnel design) | runs on the user's machine; cloud senders cannot reach it without a tunnel | |
| D-11 | Future browser UI transport | A. Loopback TCP + token + Origin checks. B. Electron-only | Decide when that feature is scheduled; API is designed for A | | |
| D-12 ✅ | Windows in MVP? | — | **Accepted 2026-12-07: macOS + Linux first** | Windows needs Job Objects and a different service model | |
| D-13 | Daemon packaging | A. Separate Node SEA binary. B. Electron binary in `ELECTRON_RUN_AS_NODE` mode. C. System Node | **A** | the daemon must run with no UI and be supervised independently; avoids depending on system Node | B is simpler to ship and ties daemon upgrades to app upgrades |
| D-14 | Minimum clarification UX | A. Permission allow/deny only. B. + structured questions | **A** for MVP (Claude relay only); "Open in terminal" otherwise | CLI routes expose no structured question channel except possibly Claude's `AskUserQuestion` [U] | |
| D-15 | Session ownership during native handoff | A. Oridag marks the attempt `handed_off` and stops driving it; result recorded manually. B. Oridag keeps the process and the user attaches | **A** | two writers on one session is [U] for every provider | |
| D-16 | Intervention timeout default | 1h / 24h / none | **24h**, `onInterventionTimeout: fail` | bounded slot holding | |
| D-17 ✅ | Tier-3 harnesses (Gemini enterprise, Antigravity, Copilot…) | — | **Out of MVP** (follows D-01: no generic ACP client); revisit per harness CLI later | | |
| D-18 | Licence / bundling | — | Never bundle or modify provider CLIs; install on demand with consent | | |

| **D-19** | Codex approval requests under `codex exec` (it rejects them instantly, so the run cannot halt and wait) | A. Accept: record `tool_denied`, let the agent react; if the step fails, offer **Retry** or **Open in terminal** (`codex resume <thread>`) so the user approves interactively. B. Pass `--approve-for-me` (routes approvals to Codex's automatic reviewer [V help]). C. Use codex-acp for Codex only (breaks D-01 consistency) | **A**, with B as an opt-in per step | under bypass mode such requests should be rare; A keeps CLI consistency | B delegates the decision to Codex's reviewer; C restores halt-and-wait |
| **D-20** | Kiro headless output and session ID | A. Accept plain-text output + session-dir diff for the ID ("basic" route). B. Wait for M1/M6 on the owner's machine before committing Kiro to MVP | **B**, then A if no structured mode exists | no JSON output mode or headless session-ID report found in reachable sources [U] | A ships Kiro with no tool-call view and fragile ID capture |

## Decisions needing evidence before approval
- Vendor policy confirmation before public distribution (Anthropic: legal page contact; OpenAI: auth docs unreachable from research environment).
- D-04, D-14, D-15, D-19, D-20: manual scenarios M3, M5, M6, M7 on the owner's machine (01 §6).
