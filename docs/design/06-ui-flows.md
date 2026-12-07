# 06 · Desktop UI flows

Layout [S]: navigation rail (Runs, Workflows, Settings) · contextual left pane · canvas · right inspector. React + React Flow in a shared renderer package; Electron-specific features live behind a host interface, so the same UI can later be served on localhost [S proposal].

## F1. First launch and onboarding [S direction, R detail]
1. The daemon is not installed → "Oridag runs a small background service so workflows keep running when this window is closed." [Install service] (writes the LaunchAgent / systemd unit; D-12 for Windows).
2. Harness detection (daemon-side) → cards per harness: *Installed 2.1.337 ✓ · Signed in ✓*, *Not installed*, *Signed out*, *Version below tested range*.
3. None installed → Claude Code card first [S]: shows the vendor install command and source, [Install] after a consent dialog, or [Copy command].
4. Signed out → [Open terminal to sign in] runs the vendor command (`claude`, `codex login`, `kiro-cli login`) in the user's terminal; the card polls status every 3 s for 5 min. Oridag never shows its own login form (01 §3).
5. Offer a template workflow ("Summarize repo changes daily") with `trust: ask` → the first run shows one approval (F5) → offer to switch to Trusted.

## F2. Create and edit a workflow [S]
- Workflows → [New] → empty canvas with a manual trigger node.
- Add step (`N`), connect (drag the port), delete (`Del`), undo/redo (`⌘Z`/`⇧⌘Z`), save (`⌘S`); a shortcut legend opens with `?` [S].
- Inspector tabs for a step: **Prompt**, **Inputs/Outputs**, **Dependencies** (read-only list mirrored from canvas edges plus the rule "all succeed"), **Execution** (harness, working dir, timeout, retry, concurrency, trust: inherited values are shown greyed with their source, e.g. "60m · workflow default") [S defaults visible].
- Live validation: errors pinned on nodes, plus a problems panel; Save is disabled while errors exist; the unsaved-changes dot is shown on the tab [S].
- Save conflict → 409 dialog (03 §1.5).
- YAML: [Export] / [Import] in the workflow menu. Import goes to the review screen (04 T3) and creates the workflow disabled.

## F3. Runs list and history [S]
- Runs pane groups by workflow, newest 3 per workflow, each with status chip (icon + text), trigger icon, start time, duration, and pending-approval badge.
- "View all runs" → dedicated history: filters (workflow, status, trigger, date range), keyset-paginated table, URL-addressable filter state.
- Top-of-pane **Pending** indicator (count) → jumps to the oldest open intervention [S].
- Connection badge: Connected / Reconnecting (with backoff timer) / Daemon not running [Start] / Safe mode [Resume].

## F4. Run canvas (historical or live) [S]
- Uses the run's pinned revision snapshot [S]; banner "This run used revision 7 (current: 9)".
- Node status: icon + text label + colour (Succeeded, Failed, Running, Queued, Held, Blocked, Waiting for approval, Not run) [S accessible labels].
- Queue explanation on node hover/inspector: "Queued: 2 ahead (run R-41, R-42) · limit 1 · [Raise limit] [Hold step]" [S].
- Run toolbar: Pause/Resume, Cancel, Replay (choose revision).

## F5. Step inspector during and after execution
Tabs: **Overview** · **Session** · **Artifacts** [S candidates adopted].
- Overview: state + reason; a 1–3 sentence explanation (agent-supplied, labelled "Agent's explanation"), separate from the authoritative state and diagnostics [S]; attempt list (n, started, duration, outcome, adapter@version); actions **Retry step**, **Retry with edited config** (opens the editor diff, then confirm) [S explicit], **Edit workflow**, **View session**, **Open in terminal** (native handoff, D-15).
- Session: harness session ID with copy [S]; live stream (text, tool calls collapsed, usage); historical replay from the stored log.
- Artifacts: inputs manifest and outputs with kind, locator, digest, producer, and open/reveal actions.
- Intervention card (when open): *"Claude wants to run `git push origin feature/x` in /Users/me/src/app"*, the provider options as buttons (Allow once / Allow always for session / Deny), and the expiry countdown. States are shown as text: Waiting → Sending… → Delivered → (agent continues) / Expired / Orphaned (the attempt ended). Duplicate clicks are disabled after the first; if the network drops after send, the card re-queries the state instead of resending.
- Structured question card (D-14): rendered form from the elicitation schema; Decline/Cancel buttons [ACP elicitation rules: "Clients MUST… provide clear decline and cancel controls" V].
- Unsupported → "This harness can't answer here. [Open in terminal]".

## F6. Settings [S]
Global defaults (harness, working-dir roots, timeouts, concurrency ceiling, trust defaults by origin), harness management (status, version, tested range, install/update commands, sign-in instructions), webhook listener (port, enable), retention, diagnostics export, service status (installed, running, restart, logs).

## F7. Error and recovery surfaces
- After a daemon restart with interrupted attempts: a toast plus Runs badge "2 steps interrupted by restart: review"; each shows **Retry fresh / Resume session / Mark…** (02 §7.3).
- Safe mode banner with crash count and [View logs] [Resume scheduling].
- Signed-out mid-run: step fails `auth_required`; the inspector shows "Codex is signed out. [Open terminal to sign in] then [Retry]".
- Invalid YAML import: error list with line:col; nothing is created.
