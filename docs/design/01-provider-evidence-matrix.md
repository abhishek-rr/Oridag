# 01 · Provider evidence matrix and MVP routes

Observation date for every claim below: **2026-12-07** unless stated otherwise.
Labels: **[V]** verified evidence (primary doc or source read, or CLI output observed), **[I]** inference, **[R]** recommendation, **[O]** open decision, **[U]** unverified (needs the owner's account or a host this research could not reach).

## 0. Method and limits

- Primary sources were read from versioned source trees cloned on 2026-12-07 and from vendor documentation reachable from the research environment.
- CLI help output was observed for `claude` 2.1.337 and `codex` 0.174.0 (`@openai/codex` from npm).
- **Unreachable from the research environment** (proxy refused the host): `developers.openai.com`, `kiro.dev`, `geminicli.com`, `antigravity.google`, `prod.download.cli.kiro.dev`. Claims that depend on those are marked [U] or rely on vendored copies (see the KiroCrew row below).
- **No provider session was run with a real account.** Every "works with existing sign-in", "session handoff" and "approval round trip" claim is at best [I] until the manual scenarios in §6 run on the owner's machine.

### Source snapshot

| Source | Version / commit | Date |
|---|---|---|
| ACP spec [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) | schema 1.22.0, commit `69b215b` | 2026-11-23 / 2026-12-04 |
| ACP registry [agentclientprotocol/registry](https://github.com/agentclientprotocol/registry) | commit `1383681` | 2026-12-06 |
| [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) | 0.115.0, commit `3923b11`, Agent SDK 0.3.333 | 2026-12-06 |
| Claude Code CLI `@anthropic-ai/claude-code` | 2.1.337 | npm 2026-12-04 |
| Claude Code docs: [headless](https://code.claude.com/docs/en/headless), [CLI reference](https://code.claude.com/docs/en/cli-reference), [legal & compliance](https://code.claude.com/docs/en/legal-and-compliance), [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview) | live pages | fetched 2026-12-07 |
| [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) | article dated 2026-10-30 | fetched 2026-12-07 |
| [openai/codex](https://github.com/openai/codex) | 0.174.0, commit `aea60fb` | 2026-12-07 |
| [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) | 2.13.0, commit `c2fa0a4`, depends on `@openai/codex ^0.174.0` | 2026-12-05 |
| [zed-industries/codex-acp](https://github.com/zed-industries/codex-acp) | README: "Development has moved to agentclientprotocol/codex-acp" | 2026-07-22 |
| [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli) | 0.72.0, commit `8ba1fdb` | 2026-12-04 |
| [kirodotdev/KiroCrew](https://github.com/kirodotdev/KiroCrew) | commit `46beaa74`; vendored Kiro docs fetched 2026-09-06 to 2026-11-30 | 2026-12-06 |
| Kiro CLI (registry entry) | 3.8.2, binary `kiro-cli acp` | 2026-12-06 |

## 1. Headline findings

1. **[V] Anthropic restricts subscription use by Agent-SDK products.** The Agent SDK overview says: *"Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK."* The legal page adds: *"Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users,"* and that this does not *"prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription."* The support article (2026-10-30) says the Agent SDK and `claude -p` *"still draw from your subscription limits"* when signed in with a plan.
   - **[I]** `claude-agent-acp` is built on the Agent SDK (`package.json`), so routing Oridag's Claude traffic through it on a subscription is the case the SDK notice addresses. Driving the user's own unmodified `claude` binary, signed in by the user through Anthropic's flow, is the case the legal page explicitly allows.
   - **[R] Material conflict with the settled selection rule** ("prefer ACP when it works with existing sign-in"). The ACP route technically works with existing sign-in, but its policy position is weaker. Recommend the **native CLI route for Claude Code**, with ACP as a later option only if Anthropic confirms it in writing. Raised as **D-01** for owner reconsideration.
2. **[V] Gemini CLI is no longer the consumer route.** The gemini-cli README (commit `8ba1fdb`) says *"Free individual access and Google AI Pro / Ultra (Google One) moved to Antigravity CLI on June 18, 2026"* and that Gemini CLI is *"Designed for Gemini Code Assist Standard / Enterprise licenses."* Consumer Google users would need Antigravity (`agy`), whose ACP server is a separate proprietary binary (`agy-acp-server` 1.5.2 in the registry).
3. **[V] Codex's ACP route is now vendor co-maintained.** `@agentclientprotocol/codex-acp` 2.13.0 lists OpenAI, JetBrains and Zed as authors. It runs the Codex App Server, advertises `loadSession`, supports permission requests and a ChatGPT login, and implements `auth/status`. `codex exec` *"immediately rejects approval requests it receives"* (`codex-rs/exec/src/approval_warning.rs`). `codex app-server` is labelled `[experimental]` in the CLI help.
4. **[V] Kiro CLI ships native ACP** (`kiro-cli acp`; registry 3.8.2) with `loadSession: true`. KiroCrew's measured notes say its `protocolVersion` is a date string `"2025-08-22"` rather than the integer `1`, so a generic ACP client needs a per-agent quirk.
5. ~~One generic ACP client plus one Claude CLI adapter~~ **Superseded 2026-12-08:** the owner chose CLI routes for all harnesses (D-01), so MVP has three CLI adapters sharing one process-supervision and event-normalisation layer.

## 2. Provider matrix

### 2.1 Distribution, auth and billing

| | Claude Code | OpenAI Codex | Kiro CLI | Gemini CLI | Antigravity CLI |
|---|---|---|---|---|---|
| Candidate routes | (a) native `claude -p` stream-json; (b) `claude-agent-acp` | (a) `codex-acp` (ACP→App Server); (b) native `codex exec --json`; (c) native `codex app-server` | (a) native ACP `kiro-cli acp`; (b) `kiro-cli chat --no-interactive` | (a) `gemini --acp`; (b) `gemini -p --output-format stream-json` | (a) `agy-acp-server` |
| Adapter owner | (a) Anthropic CLI; (b) ACP org, authors "Anthropic, Zed Industries, JetBrains", license *proprietary* [V registry] | (a) ACP org, authors OpenAI/JetBrains/Zed, Apache-2.0 [V]; (b,c) OpenAI | Amazon, proprietary [V registry] | Google, Apache-2.0 [V] | Google, proprietary [V registry] |
| Version observed | CLI 2.1.337; adapter 0.115.0 (needs CLI ≥ 2.1.328 when using an external CLI) [V README] | adapter 2.13.0; codex 0.174.0 [V] | 3.8.2 [V registry] | 0.72.0 [V] | 1.5.2 [V registry] |
| OS | macOS, Linux, Windows (CLI) [I]; adapter binaries darwin/linux only in registry [V] | macOS, Linux, Windows (install scripts in README) [V] | macOS, Linux, Windows 11 per vendored install doc [V KiroCrew]; registry ACP binary darwin/linux only [V] | npm, any Node platform [I] | darwin, linux, windows [V registry] |
| Sign-in detection | `claude auth status --json` → `loggedIn`, `authMethod` [V observed] | ACP `auth/status` (`authenticated`/`unauthenticated`/…) [V docs]; `codex login status` [V help] | `kiro-cli whoami` [V KiroCrew]; KiroCrew bounds the check to 30 s (R-AUTH-5) | [U] | [U] |
| Subscription use | Pro/Max/Team/Enterprise via the user's own login in the unmodified CLI: allowed. Via Agent-SDK products: "not allowed unless previously approved" [V docs] | "Sign in with ChatGPT… Plus, Pro, Business, Edu, or Enterprise" [V README]; third-party/ACP subscription policy [U, developers.openai.com unreachable] | Builder ID, IdC, Google, GitHub, external IdP; API key for Pro tiers and up, drawing the same credits [V KiroCrew vendored docs, 2026-11-23] | Code Assist Standard/Enterprise only; consumer plans moved [V README] | Free / AI Pro / Ultra [V gemini README]; third-party policy [U] |
| API-key billing | `ANTHROPIC_API_KEY` / Console | `CODEX_API_KEY`, `OPENAI_API_KEY` [V] | `KIRO_API_KEY` [V] | `GEMINI_API_KEY`, Vertex [V README] | [U] |
| Credential store | `~/.claude` + OS keychain (`configDirectory` in auth status) [V observed] | `$CODEX_HOME` (`~/.codex`) [V help: "auth still uses CODEX_HOME"] | browser session from `kiro-cli login`, which wins over `KIRO_API_KEY` [V] | [U] | [U] |
| Daemon-user environment | Needs the same `HOME`/keychain as the interactive user. **macOS keychain access from a LaunchAgent is [U].** | Same `CODEX_HOME` [I] | Same `HOME` [I]; KiroCrew pins `KIRO_CHAT_LOG_FILE` per process because the default log is one shared file [V] | | |
| Expiry / recovery | `loginExpiresAt` field (null observed) [V]; on expiry the turn fails `auth_required` (adapter code) [V] | `auth/status_update` pushed on change [V docs] | KiroCrew: "a timeout says 'timed out', not 'sign in'" [V] | | |

### 2.2 Session and control capabilities

| Capability | Claude native (a) | Claude ACP (b) | Codex ACP (a) | Codex exec (b) | Kiro ACP (a) |
|---|---|---|---|---|---|
| Create session | `claude -p`; **caller can preassign `--session-id <uuid>`** [V help] | `session/new` [V] | `session/new` [V] | `codex exec` | `session/new` [V] |
| Stable ID / storage | UUID; transcripts in `~/.claude/projects/...` (`projectsDirectory`) [V]; resume also accepts a `.jsonl` path [V docs] | same store, the SDK drives the CLI [I] | Codex thread ID in `$CODEX_HOME` [I] | session ID printed; `exec resume <id>` [V help] | UUID; `~/.kiro/sessions/cli/<id>.json(l)` [V KiroCrew] |
| Streaming + terminal result | `--output-format stream-json --verbose [--include-partial-messages]`; final `result` event with cost and `permission_denials` [V docs] | `session/update` + prompt response `stopReason` [V spec] | same [V] | `--json` JSONL [V help] | same [V] |
| Same-session follow-up | `--input-format stream-json` (multi-turn stdin) or `--resume <id>` [V] | `session/prompt` again | `session/prompt` [V] | `exec resume` [V] | `session/prompt` |
| Cancellation | SIGINT/SIGTERM to the process group [I]; stream-json control interrupt [U] | `session/cancel` [V spec] | `session/cancel` [V] | signal [I] | `session/cancel` [V] |
| Permission request/response | `--permission-prompt-tool <mcp tool>` or `PermissionRequest` hook; `--permission-prompts none` auto-denies; `claude -p` starts in **Manual** mode since 2.1.302 [V docs] | `session/request_permission` [V] | `session/request_permission` [V] | **rejected immediately** [V source] | `session/request_permission` [I, standard ACP] |
| Structured clarification | `AskUserQuestion` reaches the host [U for raw CLI] | ACP elicitation (form/url) [V adapter has `elicitation.ts`] | async questions as form elicitations [V docs] | none | [U] |
| Load / resume | `--resume <id>`, `--fork-session` [V] | `loadSession: true`, `sessionCapabilities.resume` [V source] | `loadSession: true` [V source] | `exec resume` | `loadSession: true` [V] |
| Native interactive handoff | `claude --resume <id>` in the same cwd [V flag; cross-mode **[U]**] | same store → `claude --resume` [I] | `codex resume <id>` [I; **version coupling** with the adapter's bundled codex] | `codex resume` [I] | `kiro-cli chat --resume-id <id>` [V vendored docs] |
| Working dir / sandbox / trust | `--add-dir`, `--permission-mode {manual,acceptEdits,auto,dontAsk,plan,bypassPermissions}`, `--dangerously-skip-permissions` [V] | `allowBypass` clamps bypass to default unless allowed [V source] | modes `read-only`, `workspace-write`, `agent`, `agent-full-access`, permission profiles [V README] | `--sandbox`, `--dangerously-bypass-approvals-and-sandbox` [V] | kiro agent config; `--trust-all-tools` [U] |
| MCP inheritance | user/project/local settings load by default; `--strict-mcp-config` isolates [V] | `settingSources: ["user","project","local"]` [V source] | Codex config.toml + client MCP [V] | config.toml | `~/.kiro` config [I] |
| Concurrent clients on one session | Docs: `--bg --resume` of a running session "starts a copy" [V help]. Two writers on one transcript [U] | [U] | Codex has a "writer lock"; `_session/read` reads without taking it [V codex-acp README] | [U] | [U] |
| In-flight recovery after crash | Conversation history only; an in-flight tool call is not recoverable [I] | same [I] | same [I] | same | same |

### 2.3 Screened candidates (not priority)

| Harness | Route | Verdict |
|---|---|---|
| Gemini CLI | `gemini --acp` [V docs] | **[R] Tier 3.** Enterprise Code Assist only. It costs nothing extra through the generic ACP client, so offer it as "experimental, enterprise accounts". |
| Antigravity CLI | registry `agy-acp-server` 1.5.2 | **[R] Tier 3, [U].** Separate binary; auth, plan and third-party policy unverified. Revisit after a manual check. |
| GitHub Copilot CLI 1.0.121, Cursor 2026.12.02, OpenCode 2.4.5, Goose, others | registry ACP | **[R] Tier 3 "generic ACP".** No Oridag-specific guarantees. Shown only when detected and only behind an "experimental harness" setting. |

## 3. Recommended MVP route per provider [R]

**Owner decisions 2026-12-08:** CLI routes by default (D-01), with **Codex on ACP** so its runs can halt and wait on approvals (D-19).

| Provider | Tier | MVP route | Strengths | Gaps on this route |
|---|---|---|---|---|
| **Claude Code** (onboarding default) | 1 | `claude -p --input-format stream-json --output-format stream-json --verbose --session-id <oridag-uuid> --permission-mode bypassPermissions --permission-prompt-tool mcp__oridag__approve` | Explicitly permitted subscription path; preassigned session ID anchors crash recovery *before* launch; approvals can halt and wait; handoff via `claude --resume` | structured questions [U] |
| **OpenAI Codex** | 1 | **ACP via `@agentclientprotocol/codex-acp`** (owner decision 2026-12-08, D-19), pinned, `CODEX_PATH` → user's `codex` | Approvals halt and wait; reuses `~/.codex` login [V source]; vendor co-maintained; session load | extra package to pin; bundled-codex version coupling unless `CODEX_PATH` is set |
| **Kiro CLI** | 1b | `kiro-cli chat --no-interactive --trust-all-tools` + `--resume-id` (owner decision D-20) | Vendor CLI; documented resume ID; trust-all flag [V vendored docs] | "basic" route: structured output, headless session-ID report, approval behaviour all [U]. Alternative on record: `kiro-cli acp` (the route Amazon's KiroCrew uses) |
| Gemini CLI, Antigravity, Copilot, others | — | out of MVP (D-17) | | |

**[R] Version policy.** Each route carries a tested range (`min`, `lastTested`), the same rule as KiroCrew R-LAU-3. Below `min` is refused with the install command. Above `lastTested` shows one notice and proceeds.

**[R] Install policy.** Oridag never bundles or modifies a provider CLI. It detects the CLI, shows the vendor's install command, and runs it only after explicit consent (settled proposal). Claude and Kiro need no adapter package. For Codex, Oridag installs a pinned `codex-acp` into its app-data directory with consent and points `CODEX_PATH` at the user's installed `codex`, so headless runs and the user's interactive sessions share one version.

**[R] Sign-in policy.** Oridag never runs a provider login inside its own UI and never reads credential files. It detects status (`claude auth status --json`, ACP `auth/status` for Codex, `kiro-cli whoami`) and opens the user's terminal with the vendor command. This stays clear of "offer Claude.ai login into their own applications" and keeps "provider auth with the harness".

## 4. Implications of a wrong harness choice

| Wrong choice | Subscription friction | Session portability | Support burden |
|---|---|---|---|
| Claude via ACP adapter on a subscription | Policy exposure: Anthropic "may [enforce] without prior notice" (legal page). Users could see refusals or billing moved to credits. | Same transcript store, so similar | Large adapter surface (100+ source files) and a proprietary licence; coupled to Agent SDK releases |
| Codex via `codex exec` only | None | Fine (`exec resume`) | No halt-and-wait on approvals |
| Codex via raw app-server | None | Best | Experimental protocol; breakage on every Codex release |
| Codex via codex-acp with bundled codex | None | The adapter's codex version may differ from the user's `codex` TUI, so `codex resume` of an Oridag thread may fail on a version mismatch [U] | Two version pins to track; mitigated by `CODEX_PATH` **← chosen (D-19)** |
| Gemini CLI for consumer users | Hard failure: consumer plans no longer served | n/a | Users blame Oridag |
| Kiro without the protocolVersion quirk | None | n/a | `-32602 Invalid params` on initialize [V KiroCrew] |

## 5. What needs the owner's account (cannot be verified here)

1. Claude: a headless `claude -p --session-id X` run, then `claude --resume X` interactively in the same cwd: does it show the history, and is any in-flight background work lost?
2. Claude: `--permission-prompt-tool` round trip through an Oridag stdio MCP server; the shape of `AskUserQuestion` in stream-json.
3. Claude: run from a launchd LaunchAgent and a systemd user unit. Does keychain/OAuth work without an unlocked GUI session? Are the token refresh and `loginExpiresAt` behaviour as observed?
4. Codex: does codex-acp, launched by the daemon, reuse the existing `~/.codex` ChatGPT login without a new login? Does a codex-acp thread open with `codex resume`? Which requests still reach Oridag under `agent-full-access`?
5. Kiro: does `kiro-cli chat --no-interactive` have a structured output mode? How is the session ID reported? Does `--no-interactive --resume-id` work? What happens to an approval request in headless mode?
6. Every provider: signed-out behaviour, restart mid-turn, cancellation leaves no orphan processes, one harmless approval (for example, allow `ls` in a temp dir).

## 6. Manual verification protocol (benign, official integrations only)

For each provider route, in a throwaway directory containing one text file:

| # | Scenario | Pass condition recorded |
|---|---|---|
| M1 | Signed in, run "list files and reply DONE" | session ID captured; terminal result; exit 0 |
| M2 | Signed out (vendor logout), same run | Oridag shows "signed out" with the vendor command; no retry loop |
| M3 | Follow-up in the same session | prior context visible |
| M4 | Cancel mid-run | process tree gone within 5 s; state `canceled` |
| M5 | Kill the daemon mid-run, restart | attempt marked `interrupted` or reattached per capability; no duplicate process |
| M6 | One approval: "create hello.txt" under a policy that asks | request shown; allow → file exists; deny → step reports denial |
| M7 | Native handoff: open the session in the vendor TUI | history visible; Oridag marks the session "handed off" |

Record CLI version, OS, date, raw event excerpts (redacted) and any deviation, separately from the documentation claims above.
