# Oridag maintenance review

Review of `f8c1e30` on `main`. Phases 1–3 only. [Findings](#engineering-audit) · [Experiments](#evidence-and-decisions) · [Implementation plan](#implementation-plan) · [Decisions to approve](#decisions-to-approve)

**Recommendation.** Keep the local daemon and existing clients. First make it clear which version of the work an agent or person is acting on, what happens when that work stops, and what counts as success. A factory that runs unattended depends on those answers. Then simplify the code around those decisions.

## Architecture map

Oridag turns a reusable workflow into individual runs of coding agents. The graph decides **when** a step may start. The prompt, Task and project folder determine **what** the agent sees. A dependency requires success. A file binding adds a separate check that the upstream file still matches its recorded digest.

```text
React editor and run inspector ─┬─ Electron main, oridag://app ─┐
                                └─ CLI web server, loopback ────┤
CLI commands ────────────────────── OridagClient ───────────────┘
                                      │ HTTP + SSE over a Unix socket
                               oridagd /v1 API
                                      │
                cron Scheduler ──► Engine ◄── manual commands
                                    ├─ SQLite + EventLog
                                    ├─ TaskService + run files
                                    └─ adapter per attempt ──► local harness CLI
```

| Where to start | Who owns what |
|---|---|
| [CLI main](../packages/cli/src/main.ts), [web server](../packages/cli/src/ui-server.ts) | CLI parses flags, resolves names, formats output and maps exit codes. Local validation works offline. The web server owns browser access checks and forwards requests. |
| [Desktop main](../apps/desktop/main.cjs), [preload](../apps/desktop/preload.cjs), [staging](../apps/desktop/scripts/stage.mjs) | Main finds the login shell PATH, starts a detached daemon if needed and bridges Fetch to the socket. Preload exposes folder selection and window facts. The packaged daemon runs outside the archive with adjacent helper scripts. Closing the window leaves execution alive. |
| [React entry](../packages/ui/src/main.tsx), [App](../packages/ui/src/App.tsx), [API hooks](../packages/ui/src/api.ts) | Hash navigation selects the page. Local state holds drafts, selection and undo. An EventSource triggers resource refreshes. Transcript output also streams directly to the inspector. |
| [Schema](../packages/schema/src/types.ts), [YAML](../packages/schema/src/yaml.ts), [resolution](../packages/schema/src/resolve.ts) | Workflow definitions, located diagnostics and precedence. Step overrides workflow, then applicable global settings and built-ins. YAML is a transport format. |
| [Daemon entry](../packages/daemon/src/main.ts), [startup](../packages/daemon/src/daemon.ts), [service](../packages/daemon/src/service.ts), [paths](../packages/daemon/src/paths.ts) | CLI, desktop or a launchd/systemd user service can start the same daemon. Startup resolves the data folder, handles legacy moves, crash state, migrations and recovery, then serves requests and starts timers. |
| [HTTP routes](../packages/daemon/src/api.ts), [Engine](../packages/daemon/src/engine.ts), [Scheduler](../packages/daemon/src/schedules.ts) | Routes translate requests. Engine owns admission, transitions and live attempt handles. Scheduler decides when a cron trigger is due. The Engine tick decides which ready steps have capacity. |
| [SQLite](../packages/daemon/src/db.ts), [events](../packages/daemon/src/events.ts), [Task](../packages/daemon/src/task.ts) | SQLite stores revisions, run and attempt state, interventions, schedule cursors, settings, version metadata and retained events. Files hold Task content, version blobs, artifacts, raw logs and JSONL transcripts. The event stream can be interrupted. State reads are authoritative. |
| [Adapter contract](../packages/daemon/src/adapters/types.ts), [processes](../packages/daemon/src/adapters/proc.ts), [login](../packages/daemon/src/login.ts) | Adapters translate protocol traffic. Claude uses stream JSON and an MCP relay, Codex uses ACP, Kiro uses text and session file changes. CLI sign-in stays with the provider. LoginManager owns transient login sessions. |

### Three paths worth tracing

1. **Author and save.** [EditorPage](../packages/ui/src/pages/Editor.tsx) sends a cleaned draft for validation. CLI apply sends YAML. Both reach Engine.parse and the same validation rules. Update checks the supplied revision with If-Match. The [semantic hash](../packages/schema/src/canonical.ts) excludes layout, so moving nodes updates the current revision in place. Runs reference a revision ID. Layout and inherited global settings have different lifetimes from the step definitions.
2. **Run the [feature pipeline](../examples/feature-pipeline.yaml).** Engine.startRun records the revision, inputs and one step row per node, then seeds the Task. advance → dispatch → launch → execute admits design, checks its output, admits implementation and docs in parallel, then opens review after both succeed. Each attempt gets a private Task copy. **The project checkout stays shared** when the steps target the same directory. A missing project folder selects a per-run workspace. Retrying creates a new attempt on the existing step run.
3. **Wait, resume or recover.** AdapterContext.ask creates a durable intervention and an in-memory resolver. Inbox or CLI response reaches respondIntervention. Waiting retains capacity. Pausing stops new dispatches. Cancellation signals live process groups. After restart, recover looks for unfinished attempts, checks recorded process identity, salvages notes and requeues idempotent work. Other interrupted work needs the user. Safe mode blocks dispatch and schedules.

The [design](design/DESIGN.md) describes intent. For shipped behavior, check the code and focused tests. For example, the design defers a browser client and discusses a standalone executable. The repository ships a browser proxy and an esbuild bundle launched by Node or Electron. [STATUS](STATUS.md) records historical verification.

## Engineering audit

P1 addresses lost work, mistaken execution or stalled runs. P2 addresses reliability and recurring maintenance cost. P3 is opportunistic. Ratings after priority are **effort / regression risk**. Small means a local change, medium crosses a boundary, large affects persisted state or several lifecycle paths. Risk describes the proposed change. Paths in the findings are relative to `packages/` unless they start with `apps/` or a root file. **Observed** means an isolated probe reproduced the behavior. Other findings come from code inspection.

### Correctness and state ownership

#### 1. Interrupted dependencies can strand a run

*P1 · medium / high · observed*

`daemon/src/engine.ts` — recover, advance, resumeRun, retryStep, listRuns. In A → B, interrupted A leaves B waiting. The waiting check returns before the interruption check. Resume sees a running run and only clears pause. Separately, a paused run is stored as running plus a flag, so filtering by paused misses it. Distinguish stored state from displayed state. Derive run progress in one function, let independent work drain, and explicitly retry interrupted steps on Resume. Preserve hold, cancel and pause precedence. The [recovery test](../packages/daemon/test/daemon.test.ts) uses two independent roots and cancels the run. It never invokes Resume despite its title.

#### 2. An attempt can permanently occupy capacity

*P1 · medium / high · observed*

`Engine.launch/execute/stop` register an active attempt before prepareAttempt and log setup. Those operations precede the guarded adapter call. A rejected setup only reaches console.error. Later persistence exceptions can also strand a running row. Give one owner responsibility for setup through completion, including timer and resolver cleanup, durable failure and slot release. If persistence itself fails, stop admitting work and surface the failure. Never silently replay an agent that might already have edited the checkout. This adds explicit failure paths.

#### 3. Run history and execution can disagree

*P1 · large / high · observed*

`Engine.startRun/resolveIn/dispatch/getRun` store the initial harness but resolve current settings again during dispatch and inspection. Changing defaults switched a queued step's folder and adapter while its API response still named Claude. Previously completed steps can also appear to move. Persist the applicable defaults at admission and use the snapshot for execution, retries and display. Keep capacity and executable paths live. This changes how queued work responds to settings edits and needs a migration. Old rows cannot reveal previously unrecorded values.

#### 4. Stale Task drafts can replace newer notes

*P1 · small / medium · observed at the service boundary*

`ui/src/pages/RunDetail.tsx` TaskTab retains draft text but sends the refreshed data.version. `TaskService.write` correctly accepts that version. A newer agent edit disappears from the current Task, though version history retains it. Store the base version with the draft. On conflict preserve both texts, show the latest version and require deliberate reconciliation. The user may have to resolve a conflict more often.

#### 5. Successful output can belong to another step

*P1 · large / high · observed*

`TaskService.prepareAttempt/mergeAttempt/outputDigest`, `Engine.execute/preflight`. After merge the engine hashes the canonical path. A second producer doing nothing passed with the first producer's digest. A parallel conflict can save a suffixed file yet record the other writer's digest. Merge errors only generate stderr. Required-output checks happen after notes have been published as successful. Validate required files in the attempt, have merge report actual published paths and conflicts, and fail ambiguous bindings before admitting consumers. Keep unfinished notes. A snapshot cannot distinguish an identical rewrite from no write. Preserve unchanged inherited files with a diagnostic. Removing pre-existing outputs before launch would break steps that intentionally update them.

#### 6. A scheduled run can be lost

*P1 · large / high · observed for queue*

`daemon/src/schedules.ts` Scheduler.checkOne uses last_fire_at for both missed time and queued work. A busy trigger leaves its cursor behind. After the grace period, default misfire skip discards that queued slot. It also advances the cursor before startRun succeeds. Persist one pending due time separately, retaining a stable request ID until admission succeeds. Keep missed-fire and overlap decisions separate. This requires a migration and explicit coalescing behavior. The existing [schedule test](../packages/daemon/test/schedules.test.ts) named “skip_if_running and queue” exercises only skip_if_running.

#### 7. Run creation spans two stores without recovery

*P1 · large / high*

`Engine.startRun` commits runnable rows before TaskService.seed. An I/O error can leave a run with no Task. A repeat request ID returns that run. `TaskService.write/recordVersion` also replace content before recording its version. Stage the initial files before making a run dispatchable, reconcile interrupted writes from recorded version blobs and report inconsistencies before dispatch. Keep unknown files for inspection. More recovery work is preferable to assuming SQLite can roll back file renames.

#### 8. Timeout policy depends on the provider

*P1 · medium / high · observed*

`Engine.ask/checkInterventionTimeouts/closeIntervention/execute`, `ui/src/editor/Panels.tsx` StepPanel. Expiry with fail sends a denial and trusts the adapter's result. A cooperative test adapter returned success after expiry. Cancel aborts one attempt while the editor promises to cancel the run. Only the idle clock pauses during approval. Record an explicit terminal reason and make the engine enforce it. Preserve the overall deadline. Keep cancellation scoped to the attempt and correct the label unless whole-run cancellation is chosen. Test late answers, concurrent sibling steps and retry policy.

#### 9. Several starters can act before the daemon owns the data folder

*P1 · large / high*

`daemon.ts` startDaemon probes the requested socket, writes the crash ledger, opens SQLite and calls recover before listen succeeds. recover calls tick, which can launch agents. The PID file is written afterwards. Two starters, especially with different socket overrides, can both touch live work. Claim ownership per data directory before recovery, release on startup failure and shutdown, and defer dispatch until ready. Verify stale-owner handling and exit 75. Extra coordination is needed for legacy data moves and platform differences.

### Boundaries and maintenance

#### 10. External values become trusted too early

*P1 · medium / medium · observed for YAML*

`schema/src/validate.ts` checkSettings, `duration.ts` parseDuration, `daemon/src/api.ts` body and `Engine.updateSettings`. A cast sends null or a list to trim. Quoted false for output.required passes validation and behaves as required. Schedule enabled, layout coordinates and manual input defaults lack complete checks. A null defaults object can throw in settings. Return either a validated value or located diagnostics from one parser for YAML and JSON. Validate request shapes and settings before access, including finite numbers and duration ranges. Preserve numeric milliseconds already accepted. Previously accepted malformed files may need correction.

#### 11. Process and protocol errors can escape the attempt

*P1 · medium / high*

`adapters/proc.ts` spawnHarness, `claude.ts` claudeAdapter, `acp.ts` JsonRpcPeer.handleLine, `codex.ts` onNotification, `login.ts` LoginManager.start. The log stream lacks an error listener. Spawn errors set done before close can end the log. Claude's relay setup lacks a listen rejection path and unconditional cleanup. Successfully parsing JSON still permits null or unexpected content. Event callbacks run outside execute's catch. Make the process owner close streams once, report I/O failures and honor already-aborted signals. Validate consumed protocol fields locally and bound partial lines. Use a rolling buffer for split login prompts. Retain unknown notification tolerance. Tighter parsing requires provider fixtures.

#### 12. Retry and approval decisions cross the wrong boundary

*P1 · medium / high*

`daemon/src/client.ts` OridagClient.send retries every method on a reused connection reset before headers. A missing response cannot tell whether a mutation committed. CLI run omits requestId unless supplied. Separately, `Engine.respondIntervention` accepts optionId without checking its kind and `codex.ts` prefers it over the stated decision. Retry reads and demonstrably deduplicated operations only, reconcile uncertain writes, and check option membership and direction before resolving. Keep the CLI request ID contract. Some ambiguous failures will become visible to callers. Cover lost responses and contradictory options in separate changes.

#### 13. Transaction and notification lifetimes diverge

*P1 · medium / high · observed*

`db.ts` tx uses one module-level depth for all connections. `EventLog.emitEvent` broadcasts immediately even inside a transaction. A rollback followed by a commit produced two different live events with the same sequence. Use connection-scoped transaction state, insert durable events with their mutations and publish only after commit. Prefer a small transaction-local list or explicit post-commit publication. Keep ephemeral output separate. Nested operations must share the outer commit and discard on rollback.

#### 14. History and live output have no reliable handoff

*P2 · medium / medium*

`api.ts` sse requests one page of 10,000 from a log retaining 20,000. A valid cursor can skip retained events. `cli/src/main.ts` logs fetches history before subscribing, then waits even for a completed attempt. `RunDetail.tsx` Transcript can overwrite live entries when its GET finishes and does not refresh on reconnect. Replay through a fixed high-water mark or return the existing 410 refresh signal for an oversized backlog. Give transcript lines a per-attempt position distinct from the durable SSE sequence, reconcile after reconnect and terminate follow on completion or a reported disconnect. Additive metadata costs compatibility testing.

#### 15. Domain rules drift across React and the daemon

*P2 · medium / medium*

`schema/src/types.ts/resolve.ts`, `ui/src/editor/model.ts`, StepPanel, WorkflowsPage, RunDialog and `ui/src/api.ts`. Parallel interfaces and any hide differences. The UI advertises unlimited concurrency where the effective default is one. Entering zero retries removes the override and can inherit retries again. UI caps retries at 10 versus 20 in validation. Workflow cards ignore the global harness. Share browser-safe types, limits and effective-setting logic. Keep incomplete drafts and display labels local. Type the highest-use API responses and check daemon projections against them. Avoid importing the Node-dependent schema barrel at runtime in Vite.

#### 16. Equivalent graph edits have different consequences

*P2 · medium / medium*

`EditorPage.deleteEdge` leaves input bindings alone while `StepPanel.toggleDep` prunes them on the immediate target. Neither reconciles every downstream binding. TriggerPanel's rename updates prompts but leaves taskTitle references behind. Debounced validation can finish out of order, and exportYaml can download a previous draft. Move the equivalent edits into pure editor model functions. Retain invalid bindings with actionable diagnostics until the user resolves them. Associate diagnostics and YAML with one draft generation and export only a matching valid result. More explicit decisions may add a click when removing dependencies.

#### 17. Command parsing is global even when meanings are local

*P2 · medium / medium · observed*

`cli/src/main.ts` parseArgs, main, waitRun. The parser treats -f as a boolean everywhere. Apply works by reading a leftover positional. Aliases -i and --input are grouped and replayed out of order. Unknown flags can be silently ignored. main also handles transport, rendering, settings mutation and process control. Use command-specific option definitions and Node parseArgs. Keep one explicit dispatch switch and group handlers by workflows, runs and daemon operations. Preserve aliases, global flags before or after commands, human output, JSON streams and exit codes. Reject unknown flags with usage errors after checking compatibility.

#### 18. Engine hides unrelated decisions behind shared mutable state

*P2 · medium / medium*

`daemon/src/engine.ts` mixes revision CRUD, settings, query assembly, scheduling, process callbacks and recovery. setStep/setRun accept arbitrary unknown values for any row key. In execute, s, sr, rs and a mean distinct things. `adapters/index.ts` lets detectAll mutate global pathOverrides for all daemon instances. Move independent reads and policy decisions out incrementally. Restrict write parameters to allowed, typed fields. Name values stepRun, resolvedStep and attempt across lifecycle boundaries. Inject per-daemon path lookup. Extra files earn their place only where they isolate a decision or mutable owner.

#### 19. Workflow restoration takes an invalid deletion path

*P2 · small / medium · observed*

`Engine.deleteWorkflow/createWorkflow`, `db.ts` revisions.workflow_id. Reimporting an explicitly named ID after soft deletion with no runs tries to delete its parent while revisions still reference it. With historical runs, restoration retains the old enabled flag even for newly imported schedules. Restore the existing identity, append a revision and apply the documented schedule-off policy. Preserve historical links. Reusing an ID will retain older revisions even when there were no runs.

#### 20. Desktop and web startup have different failure paths

*P2 · medium / medium*

`apps/desktop/main.cjs` ensureDaemon, proxy, serveFile, `cli/src/main.ts` start, `cli/src/ui-server.ts` startUiServer. Launchers retain parent log descriptors and lack child spawn error handling. A rejected request.arrayBuffer can leave the desktop proxy unresolved. Web listen errors lack a rejection path. The two static handlers differ in directory checks and malformed path handling. Close parent descriptors after spawn, settle failures and aborts once, and exercise one set of path and stream cases against both. Keep distinct Node HTTP and Electron Fetch adapters. A shared runtime module would also have to ship in the staged desktop app.

### Cost and cleanup

#### 21. Read cost scales with history and output

*P2 · medium / medium*

`Engine.listRuns/runSummary` issue two extra queries per row. getRun queries attempts per step. defCache retains every read revision. attemptLog and attemptEvents read whole files before slicing, and Transcript appends without a bound. TaskService copies and hashes the artifact tree synchronously for each attempt. Batch page counts, bound the revision cache and read tails by byte range with UTF-8 and line-boundary handling. Preserve a way to access older output. Profile artifact impact before moving work off the main loop. Asynchronous copy or merge could invalidate the current serialization of parallel writes.

#### 22. Setup and unused code obscure what is supported

*P3 · small / low*

`schema/src/validate.ts` has unused warn, defaultsWd and a discarded manualInputs map. `cli/src/main.ts` ends with void dirname. Engine settings expose logRetentionDays without cleanup. `ui/e2e/e2e.test.mjs` falls back to a machine-specific Playwright path and CI still installs a global copy despite the root dependency. Remove proven local leftovers, use the locked test runner and document inactive settings. Preserve published helpers and stored keys pending a compatibility decision. Never infer permission to delete logs from an unused default.

## Evidence and decisions

Probes ran on Node 26.8.2. TypeScript emitted in memory matched all 33 existing JS modules in schema, daemon and CLI. Runtime probes used in-memory SQLite, disposable Task files and in-process stand-ins. No live provider, user workspace, desktop or service was exercised. These are diagnostic experiments. The full pre-change baseline follows approval.

| Question | Evidence | Proposed choice and cost |
|---|---|---|
| Which failures deserve regression tests first? | Simulated a lost attempt in A → B, then called Resume. Both snapshots showed running with interrupted A and waiting B. Throwing from prepareAttempt left one active slot. Overwriting a v1 draft with refreshed v2 produced v3 missing the v2 addition. | Exercise these sequences through the socket and browser. Prefer a few explicit transition functions over adopting a state-machine runtime with separate serialization rules. |
| When should inherited values bind? | Changing global defaults between start and dispatch selected the new adapter and folder. The API retained the old harness. | A defaults snapshot per run is smaller than fully resolved JSON per step. Full step snapshots better preserve future resolver changes. Start with defaults and guard precedence with fixtures. Keep the existing resolution fallback for legacy rows and identify uncertainty in the guide. |
| Can the existing cron library replace validation? | The installed Croner accepted both MON and six fields while current validation rejected them. At 10:05 one run started, 10:10 queued behind it and 10:12 dropped the queued slot after the first finished. | Retain the five-field numeric product grammar and field diagnostics. Compare accepted expressions with Croner in tests. Keep one pending slot per trigger rather than an unbounded queue. A pending slot retains its original due time. |
| How to ensure one daemon? | A custom socket can differ while the DB path stays identical. A readiness probe alone cannot protect recovery. | Compare a lifetime lock on a separate small SQLite file with an established process-lock library. Favor SQLite if a two-process crash/restart test proves release and contention on both platforms. It adds a file and connection. A library adds stale-lock policy and packaging work. Keep socket health checks for readiness. |
| How much validation tooling? | Null and list timeouts threw. Numeric milliseconds succeeded. Existing yaml nodes preserve locations and custom diagnostics. | Start with small typed readers and existing graph rules. A schema library such as Zod could infer structural types, but requires mapping error codes and locations and adds runtime and bundle cost. Revisit if the readers duplicate more structure than they remove. |
| How much CLI tooling? | Command-specific node:util.parseArgs correctly distinguished both -f forms and preserved mixed input order. It rejected a misspelled flag that the current parser accepted. | Prefer the built-in parser with an explicit global-option pass. Commander could generate help and subcommands but would require adapting established output and exit behavior. Compare captured commands before switching. |
| Which performance change is justified? | 10,000 synthetic runs, four step rows each, 100 open interventions, first page of 200. In-memory SQLite, five warmups and 30 alternating samples per variant. Median list construction was 4.60 ms current versus 1.06 ms batched. Serialized page JSON matched exactly. | Use two grouped count queries over page IDs, reducing 402 statements to four. A single large join risks multiplying counts. This measures local query and mapping cost only. Defer other optimizations until measured. |

**Keep the useful conventions.** TypeScript NodeNext source imports ending in .js, CommonJS Electron preload, a sandboxed renderer, React Flow state, versioned SQL migrations, process groups and socket-based tests each solve an existing constraint. Keep yaml, node-diff3, Croner, marked with DOMPurify and React Flow. Replacing these would require retesting document locations, merge behavior, time zones, rendered content or canvas interaction. Keep short domain parsers where the grammar is deliberate. Compare node:util.stripVTControlCharacters against the two ANSI regexes using login and Kiro fixtures. Keep node:readline for complete lines. The small ACP peer is worth retaining while it handles only the current message subset. Compare a maintained ACP SDK against protocol fixtures before expanding that subset. Count removed parsing and lifecycle code against new dependencies and the cost of adapting the packaged daemon. Avoid a new ORM, application-wide state store, generic service framework or transport rewrite.

## Implementation plan

**Approval boundary.** No refactoring or test changes have begun. The work below is proposed. Keep workflow v1alpha1, existing IDs, YAML diagnostics, revision semantics, /v1 routes and error envelopes, CLI aliases and exit codes, trust defaults, on-disk data, browser access checks and the desktop process split. No new factory grouping, worktrees for product runs, remote queue, provider switch or automatic log deletion.

### Decisions to approve

- Freeze applicable global defaults for new runs. Continue reading live capacity limits and CLI locations. Old runs retain their fallback behavior.
- Make approval expiry deterministic. Fail ends the attempt as failed. Cancel ends the attempt as canceled, leaves siblings alone and uses the existing downstream rules. The overall timeout still applies.
- Keep one queued occurrence per trigger through the grace window and coalesce further overlaps. Preserve the original pending time. Keep true missed fires subject to misfire policy.
- Block ambiguous output conflicts from satisfying a binding. Warn on an unchanged inherited file. Requiring proof of a fresh write would need a stronger contract and is deferred.
- Preserve drafts and surface conflicts. Retain invalidated file bindings for explicit repair. Malformed input and unknown flags should produce actionable validation or usage errors. Avoid automatic replay of uncertain mutations.

### Proposed boundaries

Keep the existing packages. A separate shared-contract package would add another build dependency. Prefer type-only exports and browser-safe subpaths until there is a second implementation of the daemon. Extract in small steps as each area is touched. Names below describe responsibilities, not a requirement to create a file for every function.

| Boundary | Responsibility and interface |
|---|---|
| Schema | A browser-safe entry for types, defaults and pure resolution. Parsing unknown data returns a discriminated success with WorkflowDef and diagnostics or a failure with diagnostics. YAML adds locations. Keep current public parse functions compatible. |
| Daemon workflow and read modules | Workflow operations own revision identity, restore and cache invalidation. Read functions take a database and filters or run ID and return typed views. Expose response types through a type-only export. The renderer should receive no runtime Node imports. |
| Engine and attempt lifecycle | Engine remains the sole writer of run transitions and owner of the active map. Pure functions decide dependency progress, terminal outcomes and retry eligibility. Attempt execution takes a resolved step, context and adapter, then reports a typed outcome. Engine commits changes and emits after commit. No parallel source of scheduler truth. |
| Task and schedule | TaskService owns snapshots, file publication, conflict reporting and versions. Scheduler owns due times and pending occurrences, and calls the existing startRun entry point. Keep file work out of long database transactions. |
| Clients and adapters | Command handlers receive parsed values, the socket client and injected output. The editor model owns graph mutations. React owns local drafts and request lifetimes. Adapters own wire formats and executable lookup. Keep framework-specific errors at delivery boundaries as existing code is touched. |

### Sequence, ownership and checks

Each row can produce multiple focused changes. Separate moves and renames from fixes. Each fix starts with a failing behavior test. Run focused checks before integration and rerun affected suites on the combined tree.

| Order and owner | Work and dependencies | Required evidence before integration |
|---|---|---|
| 0 · lead | Refresh HEAD and concurrent work, establish a clean baseline in an isolated worktree, capture help, JSON, YAML, events, database fixtures and current timings. Inventory existing failures. | Build then typecheck, Vitest and Chromium E2E. Record Node and pnpm versions. Exercise an isolated fake-harness run through CLI and UI. Never migrate the user's home. |
| 1 · lead | Own shared exports, API views, DB migrations, transaction behavior and Engine edits throughout. First add characterization tests for revisions, retries and recovery. Fix 13 and isolate read functions from mutation paths in 18. | Rollback emits nothing, nested writes and distinct databases stay isolated, existing success and 409 responses match captures. Verify migration on copies of prior databases and restart twice. |
| 1 · schema agent | In parallel own schema implementation and tests for 10, subject to agreed exports. Preserve YAML locations and graph rules. | Same malformed data through YAML and JSON yields diagnostics. Check nulls, booleans, numeric durations, invalid layouts, cron corpus and example round trips. |
| 1 · UI agent | In parallel own TaskTab, editor model, pages and their tests for 4 and 16. Coordinate all changes to the single E2E file. | Two clients edit while a step finishes. Prove no silent overwrite, stale validation or stale export. Test keyboard and panel edits, undo, rename and repair. |
| 1 · process agent | In parallel own adapters, login, fixtures and their tests for 11 and option selection in 12. Coordinate the existing AdapterContext with the lead. | Failed spawn and log stream, malformed provider messages, split sign-in prompt, permission choices, early cancellation and relay cleanup leave the daemon usable. |
| 2 · lead | After shared contracts, implement 9, 2, 1, 8, 3 and 7 as separate changes. Include response validation from 12. Apply schema migrations centrally, one at a time. | Race two starts against a disposable DB with equal and different sockets, check exit 75 and no double dispatch. Test failed setup, failed persistence, lost parent, mixed idempotency, pause/hold, timeout with siblings, defaults changed mid-run and restart. |
| 2 · Task and schedule agents | Own task.ts and schedules.ts respectively with separate tests for 5–7. Agree on merge result and pending occurrence storage before parallel work. Land Task changes with the lead’s run-creation changes first. Integrate schedule admission once that contract is stable. | Parallel same-path writers, unchanged files, failed merge, failed seed, restart and digest checks. Inject clock for long overlap, multiple due times, disable, DST, failed start and deduplicated replay. |
| 2 · CLI agent | Independently own CLI parsing, handlers and CLI tests for 17. Leave logs streaming, launcher and shared client changes to the following stage. | Compare captured command output, exit status, aliases, global options, -- delimiter, repeated keys, missing values and help. Check intentional usage errors separately. |
| 3 · lead and client agents | With stable transitions, finish 12 and 14 in client, API and event code first. Then separate owners integrate CLI follow and React transcript. Finish 15 and 16 after schema exports. | Drop a response after commit, reconnect across 10,000+ retained events, expire a cursor, follow an ended attempt and compare history with live output. Confirm settings precedence in editor, cards, CLI and execution. |
| 3 · daemon and shell owners | Sequence 19 and remaining 18 behind Engine changes. Independently address 20 after CLI launcher edits settle. | Delete and reimport with and without history. Exercise bad launch, port conflict, interrupted proxy, orphan cleanup, native folder picker, close/reopen and a staged desktop launch with the daemon still running. |
| 4 · lead | Address measured portions of 21, then 22. Keep cache or tail changes only with demonstrated benefit. Review the integrated diff and remove new dead code. | Repeat the same benchmark, compare response equality, profile large logs and parallel artifacts, verify clean checkout and packaged helper paths. |

**Swarm coordination after approval.** The lead sequences waves within available agent slots. Give each worker a pinned base, file ownership, agreed interfaces, observable acceptance tests and an isolated worktree for concurrent edits. Keep shared test helpers, manifests and lockfile under one owner. Integrate small reviewed diffs in dependency order. Recheck the other contributor's changes before each integration. Pause a conflicting stream while unrelated work continues.

**Final verification.** Run pnpm build, pnpm typecheck, pnpm test and pnpm test:e2e from clean outputs. There is no configured lint script at this revision. Check unused TypeScript symbols and diff whitespace, run any lint task present by integration time, and report gaps. Verify macOS and Linux CI results where available. Exercise a feature-pipeline equivalent with the fake harness through the running clients including approval, retry, Task conflict, cancellation and recovery. Verify desktop startup and service rendering without changing an installed service. Distinguish simulated protocols from real-provider checks. Request an independent review agent after integration, resolve findings and rerun affected checks.

**Handoff.** Update the architecture map against the final code and leave a short maintainer guide covering ownership, precedence, transaction and restart invariants, tracing a run by ID, and how to change a workflow field, add an adapter or extend a run view. Keep this review as historical evidence. Report any unverified platform paths and benchmark methodology with the final diff.
