# 02 · Revised architecture

Labels: **[S]** settled in the handoff (preserved), **[V]** verified evidence, **[I]** inference, **[R]** recommendation, **[O]** open decision (see [05-open-decisions.md](05-open-decisions.md)).

## 1. Decision register

| ID | Decision | Status | Basis |
|---|---|---|---|
| A-01 | Local workflows of agent steps as a DAG; Electron is the first UI | [S] | handoff §1 |
| A-02 | Each accepted trigger invocation creates an independent run | [S] | handoff §1 |
| A-03 | Every step starts with fresh context; exchange is through artifacts or shared sources only | [S] | handoff §3 |
| A-04 | Per-step concurrency, default 1; eligible instances queue | [S] | handoff §5 |
| A-05 | Single per-user daemon owns scheduling and persistence; survives UI close | [S] objective, [R] shape | handoff §6 |
| A-06 | Oridag stores no provider credentials; harness owns MCP, sandbox, native permissions | [S] | handoff §7 |
| A-07 | **Daemon and SDK in TypeScript on Node.js** (single language with Electron and the shared schema package) | [R] | reuse; one schema package |
| A-08 | **SQLite (WAL) is the authoritative store**; large logs and artifacts live on the filesystem, referenced by digest | [R] | §6 |
| A-09 | **Client API: versioned HTTP + SSE over a Unix domain socket / Windows named pipe**; optional loopback TCP with a bearer token only for the future browser UI | [R] | §8; D-11 |
| A-10 | **Claude and Kiro through their own CLIs; Codex through the ACP adapter `@agentclientprotocol/codex-acp`** (needed so Codex runs can halt and wait on approvals) | **Owner decisions 2026-12-08** (CLI default, Codex exception D-19) | 01 §3; D-01, D-02, D-19 |
| A-11 | Workflow definitions are daemon-owned; YAML is import/export with semantic round-trip | [R] | D-05 |
| A-12 | Promotion control = **step admission hold** (freeze admission; running attempts continue); edge-level controls deferred | [R] | §5.4; D-06 |
| A-13 | OS service manager supervises the daemon (launchd LaunchAgent / systemd user unit / Windows per-user Scheduled Task); Electron is a fallback launcher only | [R] | §7; D-12 |
| A-14 | Dispatch intent persisted before spawn; attempts carry a fencing epoch; process ownership is verified by (pid, start time, launch nonce), never pid alone | [R] | §7.3 |
| A-15 | **Trust-all (no approvals) is the default for every run.** A run halts in `awaiting_intervention` only when the harness itself still asks (guardrails, managed policy, protected actions) | **Owner decision 2026-12-08** | 04 §3; D-08 |
| A-16 | **No webhook triggers in MVP**: manual and schedule only. Webhooks are a future feature (needs ingress/tunnel design) | **Owner decision 2026-12-08** | D-10 |

## 2. Component boundaries

```mermaid
flowchart LR
  subgraph Clients
    UI[Electron renderer<br/>React + React Flow]
    MAIN[Electron main<br/>IPC bridge, no business logic]
    CLI[oridag CLI]
    SDK[TS SDK / future agent skill]
  end
  subgraph Daemon["oridagd (per user)"]
    API[API server<br/>HTTP+SSE on UDS/pipe]
    WF[Workflow service<br/>definitions, revisions, validation]
    TRG[Trigger service<br/>manual, schedule]
    SCH[Scheduler<br/>dependency + capacity + holds]
    EXE[Executor<br/>attempt lifecycle, process supervision]
    INT[Intervention service]
    ART[Artifact service<br/>manifests, blobs]
    EVT[Event log + projector]
    ADP[Harness adapter host]
    DB[(SQLite WAL)]
    FS[(blob/log store)]
  end
  subgraph Harnesses
    CC[claude CLI]
    CX[codex-acp → codex app-server]
    KR[kiro-cli chat]
  end
  UI <--> MAIN <--> API
  CLI --> API
  SDK --> API
  API --> WF & TRG & SCH & INT & EVT
  TRG --> SCH --> EXE --> ADP
  ADP --> CC & CX & KR
  ADP --> INT
  EXE --> ART
  WF & TRG & SCH & EXE & INT & ART --> DB
  EVT --> DB
  ART --> FS
  EXE --> FS
```

Boundary rules [R]:
- **Scheduler knows nothing about harness CLIs** [S]. It sees `StepRun` readiness, capacity and holds only.
- **Adapters know nothing about workflows.** They receive `AttemptSpec {cwd, prompt, policy, inputs manifest path, sessionRef?}` and emit normalized `AdapterEvent`s.
- **Renderer has no Node integration** (`contextIsolation: true`, `sandbox: true`). Main exposes a typed, allow-listed preload API that forwards to the daemon socket.
- **One writer.** Only the daemon writes the DB. The CLI and UI never open SQLite directly.

## 3. Domain model [R]

```mermaid
erDiagram
  WorkflowDefinition ||--o{ WorkflowRevision : has
  WorkflowDefinition ||--o{ Trigger : "entry nodes"
  WorkflowRevision ||--o{ StepDef : "snapshot"
  Trigger ||--o{ TriggerEvent : receives
  TriggerEvent ||--o| WorkflowRun : "admits (0 if rejected/dedup)"
  WorkflowRevision ||--o{ WorkflowRun : pins
  WorkflowRun ||--o{ StepRun : contains
  StepRun ||--o{ StepAttempt : tries
  StepAttempt ||--o| ProviderSession : uses
  StepAttempt ||--o{ InterventionRequest : raises
  StepAttempt ||--o{ ArtifactRecord : produces
  StepRun ||--o| QueueEntry : "while ready"
  StepHold }o--|| WorkflowDefinition : "on step id"
```

- **WorkflowDefinition** `wf_…`: stable identity, enabled flag, current revision pointer, draft.
- **WorkflowRevision** `rev_…`: immutable, content-hashed canonical JSON. Runs pin a revision [S: historical canvases use the original snapshot].
- **StepDef**: keyed by **stable step ID** `st_…` that survives renames [S proposal adopted]. The display name is separate.
- **Edges**: derived from `dependsOn` and have no IDs or runtime state in MVP [R]. They need IDs only if edge holds (D-06 option B) are adopted.
- **TriggerEvent** `tev_…`: the receipt of every inbound invocation, including rejected and deduped ones, with `dedupeKey`, `payloadRef`, `decision`.
- **WorkflowRun** `run_…`, **StepRun** `sr_…` (one per step per run), **StepAttempt** `att_…` (one per execution try), **ProviderSession** (opaque `{adapterId, adapterVersion, sessionId, cwd, accountFingerprint?}`), **InterventionRequest** `int_…`.

### 3.1 Action semantics [R]

| Action | New StepRun? | New Attempt? | Session | Revision | Downstream |
|---|---|---|---|---|---|
| **Retry** (same config) | no | yes | fresh session | run's pinned revision | downstream StepRuns not yet started stay pending; already-succeeded downstream untouched |
| **Continue** (same-session follow-up) | no | no: a new *turn* within the attempt | same session (capability `followUp`) | pinned | unchanged until attempt completes |
| **Retry with edited config** (explicit [S]) | no | yes, with `configOverrideRevision` recorded on the attempt | fresh | new revision for that step only; the run's canvas shows an "edited" badge | as Retry |
| **Rerun from step** | new run (`parentRunId`, `rerunFrom: st_…`) | yes | fresh | choose: pinned or latest (prompted) | upstream artifacts copied by reference from the parent run |
| **Replay run** | new run | all | fresh | latest or pinned (prompted) | full |

Artifacts are never mutated. A new attempt writes new artifact versions, and dependents bind to the attempt that made the StepRun succeed.

## 4. State machines [R]

### 4.1 WorkflowRun

```mermaid
stateDiagram-v2
  [*] --> running: admitted
  running --> paused: pause
  paused --> running: resume
  running --> canceling: cancel
  paused --> canceling: cancel
  canceling --> canceled: all attempts terminal
  running --> succeeded: all StepRuns succeeded
  running --> failed: no StepRun can progress and >=1 failed
  running --> interrupted: daemon recovery could not settle (operator action needed)
  interrupted --> running: operator resume
  succeeded --> [*]
  failed --> [*]
  canceled --> [*]
```

`paused`: no new attempts are dispatched for this run; running attempts continue to completion [R] (the alternative is D-07). Interventions stay answerable.

### 4.2 StepRun

```mermaid
stateDiagram-v2
  [*] --> waiting_deps
  waiting_deps --> ready: all deps succeeded & inputs valid
  waiting_deps --> blocked: a dep failed/canceled/skipped
  waiting_deps --> failed_inputs: required artifact missing/invalid
  ready --> held: StepHold active
  held --> ready: hold released
  ready --> dispatching: claimed slot
  dispatching --> running: attempt started
  running --> awaiting_intervention: provider asks
  awaiting_intervention --> running: answered
  running --> succeeded
  running --> retry_wait: failed & retries left
  retry_wait --> ready: backoff elapsed
  running --> failed: failed & no retries
  running --> interrupted: lost on crash (unsafe to resume)
  interrupted --> ready: operator retry
  blocked --> [*]
  succeeded --> [*]
  failed --> [*]
  ready --> canceled
  held --> canceled
  waiting_deps --> canceled
  running --> canceled
```

The canvas status label is derived from this state plus the reason (for example, "queued: 2 ahead, limit 1"), with an accessible text label alongside colour [S].

### 4.3 StepAttempt

```mermaid
stateDiagram-v2
  [*] --> intent: row written (epoch N, nonce)
  intent --> launching: spawn
  launching --> running: adapter ready + session id known
  launching --> launch_failed
  running --> waiting: intervention open
  waiting --> running
  running --> exited_ok
  running --> exited_error
  running --> cancel_requested
  cancel_requested --> canceled: process tree reaped
  running --> lost: daemon restart, process gone, outcome unknown
  intent --> lost: daemon restart before spawn confirmed
  lost --> [*]
```

### 4.4 InterventionRequest

```mermaid
stateDiagram-v2
  [*] --> open
  open --> sending: user responds
  sending --> acknowledged: adapter confirms delivery
  sending --> open: send failed (retryable)
  acknowledged --> resolved: attempt continues
  open --> expired: timeout policy
  open --> orphaned: attempt ended / process lost
  open --> canceled: step canceled
  expired --> [*]
  orphaned --> [*]
  resolved --> [*]
  canceled --> [*]
```

Responses carry `(attemptId, epoch, requestId, responseNonce)`. A duplicate submission with the same nonce is idempotent. A submission against `orphaned`/`expired` returns 409 with the current state.

## 5. Scheduler

### 5.1 Model [R]
- **Capacity key** = `(workflowId, stepId)` across all runs and revisions [S: capacity per logical step; R: survives revisions because the step ID is stable].
- **Global ceiling** `maxConcurrentAttempts` (default `max(2, cores/2)`) and a per-adapter ceiling (default 4) protect the host [R].
- **Ready queue**: one `queue_entry` per ready StepRun. Ordering is `(priority, readyAt, runCreatedAt, stepRunId)`: **oldest-ready first**, deterministic tiebreak. A retry re-enters with `readyAt = backoffEnd` (no queue jumping) [R].
- **Claim** is one SQLite transaction: check holds, count `running+dispatching+awaiting_intervention(holding)` for the key and global, insert the attempt row in `intent`, delete the queue entry, bump the epoch.

### 5.2 Capacity during waits [R]
- `awaiting_intervention` **holds the slot by default** (the session is live and the provider process is resident). Per-step option `releaseSlotWhileWaiting: true` is allowed only for adapters whose capability `resumeAfterExit` is true. The adapter then stops the process and the slot frees, and on answer the StepRun re-queues to resume the session. → D-04.
- `paused` run: attempts already running keep their slots; nothing new is claimed.
- `retry_wait`: releases the slot.

### 5.3 Limit changes [R]
- Increase: takes effect on the next scheduler tick (event-driven plus a 1 s safety tick).
- Decrease: never preempts. Excess running attempts finish, and new claims wait until `active < limit`.

### 5.4 Promotion: options compared

| | A. Step admission hold **[R default]** | B. Edge pause | C. Promotion gate node |
|---|---|---|---|
| What | Flag on `(workflowId, stepId)`: ready instances stay `held` | Flag on an edge: downstream does not see the upstream success | An explicit step type that waits for release |
| Scope | All runs, all revisions (stable ID); optional `runId` filter for a one-run hold | Needs edge IDs and edge runtime state | Part of the definition: a new revision to add or remove |
| Where work waits | Ready queue (`held`) | `waiting_deps` (misleading reason) | The gate's StepRun |
| Drain vs freeze | Freeze admission; running attempts continue; "cancel queued" is a separate explicit action | same | n/a |
| Release order | Original ready order (oldest first) | dependency resolution order | per gate |
| Overlap | Holds are a set; ready iff no active hold matches | complex with fan-in | composable but heavy |
| Fan-in / fan-out | Hold on the downstream step covers all parents; holding a parent's downstream in fan-out holds each child individually | per edge, so fan-in is partially held | explicit |
| Cost | Low | Medium-high | Medium, and it changes the schema |

Workflow disable = triggers stop admitting (manual runs still allowed, D-09). Run pause = per-run dispatch stop. Step hold = per-step admission stop across runs. Cancel = terminal. Trigger acceptance = per-trigger enable.

### 5.5 Required review scenarios

| Scenario | Persisted state | UI | Scheduler next |
|---|---|---|---|
| Two runs compete for one slot (limit 1) | R1.sA `running` holds the slot; R2.sA `ready` with queue_entry (readyAt t2 > t1) | R2 canvas: sA "Queued: 1 ahead (run R1), limit 1" with link | On R1.sA terminal, the claim transaction picks R2.sA |
| Capacity 1→3 | step config revision row; queue unchanged | inspector shows the new limit | next tick claims up to 2 more, oldest first |
| Capacity 3→1 with 3 running | no preemption | "3 running / limit 1: draining" | no claims until active < 1 |
| Fan-in, one parent failed | child StepRun `blocked`, reason `dep_failed: st_x` | child greyed out with the text "Blocked: build failed"; independent branches keep running | none for the child; the run ends `failed` when nothing else can progress |
| Held downstream queue released | entries `held` → `ready`, ordered by original readyAt | hold banner with count; release button | claims oldest first up to capacity |
| Waiting approval times out | intervention `expired`; the attempt gets a deny (if the provider supports it) or is canceled per `onInterventionTimeout` | step "Approval expired at …" plus Retry | StepRun `failed` (or `retry_wait` if the policy says retry) and the slot is released |
| Crash during dispatch | attempt `intent` (no pid) or `launching` (pid+nonce) | after restart: "Recovering…" | see §7.3 reconcile |

## 6. Persistence sketch [R]

SQLite in WAL mode, `synchronous=NORMAL` (FULL for state-transition transactions), `foreign_keys=ON`. Schema migrations run forward-only with a `user_version` gate and a backup before each migration.

```sql
workflow(id PK, name, enabled, current_rev_id, draft_json, created_at, updated_at, deleted_at)
workflow_revision(id PK, workflow_id FK, seq, content_hash UNIQUE, canonical_json, layout_json, created_at, source{editor|yaml|sdk})
trigger(id PK, workflow_id, kind{manual|schedule}, enabled, config_json)  -- webhook added post-MVP
trigger_event(id PK, trigger_id, received_at, dedupe_key, payload_ref, payload_digest, decision{admitted|rejected|duplicate|disabled|invalid}, run_id NULL, UNIQUE(trigger_id, dedupe_key))
run(id PK, workflow_id, revision_id, trigger_event_id, parent_run_id, status, status_reason, created_at, ended_at)  -- INDEX(workflow_id, created_at DESC, id)
step_run(id PK, run_id, step_id, status, reason, ready_at, succeeded_attempt_id, UNIQUE(run_id, step_id))
queue_entry(step_run_id PK, workflow_id, step_id, priority, ready_at, run_created_at)  -- INDEX(workflow_id, step_id, priority, ready_at)
step_hold(id PK, workflow_id, step_id, run_id NULL, created_at, created_by, note, released_at)
attempt(id PK, step_run_id, n, epoch, status, adapter_id, adapter_version, config_override_rev, pid, pgid, proc_start_time, launch_nonce, session_id, started_at, ended_at, exit_code, error_class, explanation, log_ref)
intervention(id PK, attempt_id, epoch, provider_request_id, kind{permission|question|freeform}, payload_json(redacted), status, response_json(redacted), response_nonce, created_at, expires_at, resolved_at)
artifact(id PK, attempt_id, name, kind, locator, digest, size, media_type, created_at)  -- immutable
event(seq INTEGER PK AUTOINCREMENT, ts, entity, entity_id, type, data_json)  -- durable event log for SSE cursors
setting(key PK, value_json)
```

- **Logs**: `~/.local/share/oridag/logs/<run>/<attempt>.ndjson` (platform equivalents) holding raw adapter events after redaction, with the line count and digest in `attempt.log_ref`.
- **Blobs**: `blobs/sha256/ab/cd…`, referenced from `artifact.locator` when Oridag stores content. External locators (git commit, doc URL, path) are stored as references only.
- **Event cursors**: SSE `Last-Event-ID = event.seq`. The log is retained for N days or M rows. If a cursor is older than the retention floor, the server answers `410 cursor_expired` and the client refetches snapshots [S: replay or snapshot refresh].
- **Retention**: runs keep metadata forever by default; logs and blobs follow a configurable age/size policy. Deleting a run cascades to its attempts, interventions, artifacts and logs; blobs are GC'd by reference count.
- **Disk full**: a state-transition write failure puts the daemon in `degraded(read-only)`. It stops claiming, keeps serving reads, and shows a banner.
- **Corruption**: `PRAGMA quick_check` at startup. On failure, open the last backup read-only and tell the user.
- **History pagination**: keyset `(created_at, id) < cursor`, filters on workflow, status, trigger kind and date range. Never OFFSET.

## 7. Daemon lifecycle and recovery

### 7.1 Lifecycle [R]

| Concern | Design |
|---|---|
| Single instance | Exclusive lock on `<runtime>/oridagd.lock` (flock / `LockFileEx`), held for the process lifetime; the socket path lives next to it. A second instance exits with code 75 ("already running"), which supervisors treat as success, not a crash. |
| Supervisor | macOS: LaunchAgent `KeepAlive={SuccessfulExit:false}`, `ThrottleInterval=10`. Linux: systemd user unit `Restart=on-failure`, `RestartSec=2s`, `StartLimitIntervalSec=300`, `StartLimitBurst=5`. Windows: per-user Scheduled Task at logon with restart-on-failure (3 tries, 1 min) [I; D-12]. **Only one supervisor**: when the service is installed, Electron never spawns the daemon, it only connects. |
| Restart storm guard | The daemon also keeps a `crash_ledger` (timestamps) on disk. More than 5 unclean starts in 10 min puts it in **safe mode**: API up, scheduler off, banner "Oridag paused after repeated crashes", no automatic dispatch until the user clicks Resume. This bounds loops even if the supervisor config is wrong. |
| Readiness | Socket accepts → `GET /v1/health` returns `{state: starting|recovering|ready|degraded|safe_mode}`. The UI shows connection state [S]. |
| Shutdown | SIGTERM: stop claiming, stop schedule admission, terminate attempt process groups gracefully (10 s grace), then mark them `interrupted`. Provider processes never outlive the daemon, so no unsupervised work runs, flush, release the lock. |
| Upgrade | The new binary is installed side by side; `oridag service restart`; migrations run under the lock; downgrade is refused if `user_version` is newer. |
| Uninstall | Stop the service, remove the unit/plist/task, optionally keep data. |
| Sleep/reboot | Reboot = crash path (§7.3). Sleep: missed schedules are handled by the misfire policy (03 §4). |

### 7.2 Process ownership [R]
- Each attempt runs in its own process group (POSIX `setsid`) or Job Object (Windows, kill-on-close).
- Recorded: `pid`, `pgid`, process start time (from `/proc/<pid>/stat`, `proc_pidinfo`, `GetProcessTimes`), and `ORIDAG_LAUNCH_NONCE=<uuid>` in the child environment.
- A process is "ours" only if pid, start time and nonce all match (the nonce is read from `/proc/<pid>/environ` where permitted; otherwise pid plus start time). **Never kill on pid alone** [S].

### 7.3 Recovery sequence [R]

```mermaid
sequenceDiagram
  participant D as oridagd (restart)
  participant DB as SQLite
  participant OS as OS processes
  participant A as Adapter
  D->>DB: acquire lock, quick_check, migrate
  D->>DB: epoch := epoch+1 for all non-terminal attempts (fence stale writers)
  D->>DB: select attempts in intent/launching/running/waiting
  loop each attempt
    alt intent (no pid)
      D->>DB: mark lost(reason=never_started) → StepRun ready (safe: nothing ran)
    else has pid
      D->>OS: verify (pid, start_time, nonce)
      alt process alive & ours
        D->>A: reattach? (capability attachRunning)
        alt reattach supported
          A-->>D: stream resumes
        else not supported
          D->>OS: terminate pgid (grace 10s)
          D->>DB: attempt lost(outcome=unknown)
        end
      else process gone
        D->>DB: attempt lost(outcome=unknown)
      end
      alt step.retryOnLost == "auto" and step.idempotent == true
        D->>DB: StepRun retry_wait
      else
        D->>DB: StepRun interrupted (needs explicit Retry or Resume-session)
      end
    end
  end
  D->>DB: open interventions of lost attempts → orphaned
  D->>DB: recompute slots from attempts (never trust counters)
  D->>D: scheduler on (unless safe_mode)
```

- **Idempotency boundary**: Oridag cannot know whether a provider tool call with external side effects completed. Default `step.idempotent: false`, so a lost attempt becomes `interrupted` and the inspector offers **Retry (fresh)**, **Resume session** (if `resume` capability; a new turn tells the agent it was interrupted), or **Mark succeeded / failed** manually.
- **Claude-specific advantage**: the session ID is preassigned before spawn [V `--session-id`], so even an `intent`/`launching` crash leaves a resumable reference if the CLI created the transcript.
- **Stale reports**: adapter callbacks carry the attempt epoch. Writes with a lower epoch are dropped and logged.

### 7.4 Concurrency sequence: claim and dispatch

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant DB as SQLite
  participant E as Executor
  participant H as Harness proc
  S->>DB: BEGIN IMMEDIATE
  S->>DB: check holds, run paused?, active(key) < limit, global < ceiling
  S->>DB: INSERT attempt(status=intent, epoch, nonce, session_id=uuid if preassignable)
  S->>DB: DELETE queue_entry; step_run=dispatching
  S->>DB: COMMIT
  S->>E: dispatch(attemptId)
  E->>H: spawn (setsid, env nonce)
  E->>DB: attempt=launching(pid, start_time)
  H-->>E: ready / session id
  E->>DB: attempt=running; step_run=running; event
```

## 8. Client API and CLI [R]

- Transport: HTTP/1.1 over UDS (`$XDG_RUNTIME_DIR/oridag/api.sock`, mode 0600, macOS `~/Library/Application Support/Oridag/run/`) or a Windows named pipe with a user-only DACL. Unix socket file permissions plus peer-credential check (`SO_PEERCRED` / `LOCAL_PEERCRED`) authenticate the caller with no token.
- Future browser UI: opt-in loopback TCP with a random bearer token in a 0600 file, strict `Origin`/`Host` checks, no CORS wildcard → D-11.
- Versioning: `/v1/...`; additive changes only within v1; an `X-Oridag-Api` capabilities header.
- Endpoints (sketch): `GET /v1/health`, `/v1/harnesses`, `/v1/workflows[?cursor]`, `POST /v1/workflows:import`, `GET /v1/workflows/{id}:export`, `POST /v1/workflows/{id}:validate`, `PUT /v1/workflows/{id}/draft`, `POST /v1/workflows/{id}/revisions` (save, with `If-Match: <rev>`), `POST /v1/workflows/{id}/runs`, `GET /v1/runs?workflow=&status=&cursor=`, `GET /v1/runs/{id}` (snapshot + canvas), `POST /v1/runs/{id}:pause|resume|cancel`, `POST /v1/step-runs/{id}:retry|cancel`, `POST /v1/holds`, `DELETE /v1/holds/{id}`, `GET /v1/interventions?status=open`, `POST /v1/interventions/{id}:respond`, `GET /v1/events` (SSE, `Last-Event-ID`), `GET /v1/attempts/{id}/log` (range).
- Errors: RFC 9457 problem+json with a stable `type` code.
- CLI (`oridag`): `daemon status|logs|service install|uninstall|restart`, `doctor`, `harness list|check`, `workflow list|validate|import|export|enable|disable`, `run start|list|show|watch|logs|pause|resume|cancel|retry`, `hold add|release`, `intervention list|allow|deny|answer`. `--json` gives stable machine output (NDJSON for watch). Exit codes: 0 ok, 1 generic, 2 usage, 3 validation, 4 not found, 5 conflict, 6 daemon unavailable, 7 run ended non-success (for `run start --wait`), 75 already running.

## 9. Harness adapter contract [R]

```ts
interface HarnessAdapter {
  id: string;                      // "claude-cli", "codex-acp", "kiro-cli"
  detect(): Promise<Detection>;    // installed?, version, path, inRange, signedIn (via vendor status cmd)
  capabilities(v: string): Caps;   // static table per tested version + runtime negotiation
  start(spec: AttemptSpec, sink: EventSink, signal: AbortSignal): Promise<AttemptHandle>;
}
interface Caps { followUp; cancel; permissionRequests; questions: "none"|"form"|"freeform";
  load; resume; resumeAfterExit; attachRunning; nativeOpen; preassignSessionId; trustModes: string[]; }
interface AttemptHandle { sessionRef: ProviderSessionRef; send(turn): Promise<void>;
  respond(requestId, response, nonce): Promise<Ack>; cancel(): Promise<void>; nativeOpenCommand?(): string[]; }
type AdapterEvent = { seq; ts; kind: "text"|"thought"|"tool_call"|"tool_update"|"permission_request"
  |"question"|"usage"|"session"|"result"|"error"|"diagnostic"; correlationId?; data; raw?: RedactedRef };
```

- Event IDs: adapter-local monotonic `seq` plus `(attemptId, epoch)`; the daemon assigns the global `event.seq`.
- Timeouts: `startupTimeout` 60 s (initialize plus session), `idleTimeout` per step (default 30 min of no events → `exited_error(idle)`), `stepTimeout` hard limit.
- Unsupported capability → explicit fallback shown in the UI: no approval channel → a harness approval request ends the attempt as `tool_denied` with an "Open in terminal" action (see §9.4); no resume → "Retry fresh" only; nativeOpen → "Open in terminal" button that runs the vendor's resume command.
- Errors are classified: `auth_required`, `not_installed`, `version_unsupported`, `rate_limited`, `provider_error`, `tool_denied`, `timeout`, `canceled`, `crashed`. Provider diagnostics are kept (redacted) for the inspector.

### 9.1 Claude native adapter specifics [R]
`claude -p --input-format stream-json --output-format stream-json --verbose --session-id <uuid> --permission-mode <m> --setting-sources user,project,local [--permission-prompt-tool mcp__oridag__approve --mcp-config <oridag-approval-server.json>]`, cwd = step workingDirectory. Oridag's approval MCP server is a tiny stdio server, spawned by the CLI, that relays to the daemon socket with the attempt nonce. Set `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` per step timeout [V headless doc: 10-minute idle cap on background work]. Native open: `claude --resume <uuid>` in cwd.

### 9.2 Codex ACP adapter specifics [R]
Route: `@agentclientprotocol/codex-acp` (2.13.0 observed; authors OpenAI, JetBrains, Zed; Apache-2.0 [V]) over ACP v1 JSON-RPC on stdio, using `@agentclientprotocol/sdk`. The adapter starts Codex's app-server and maps ACP to Codex threads [V README].
- **Login reuse**: the adapter spawns the app-server with the inherited environment and sets no `CODEX_HOME` of its own [V `src/CodexJsonRpcConnection.ts`], so Codex reads the user's existing login from `$CODEX_HOME` (default `~/.codex`); `account/read` reports an existing ChatGPT login as authenticated [V `src/CodexAcpClient.ts`]. The daemon must run with the user's `HOME`/`CODEX_HOME`. Keychain-stored credentials from a background service [U] (same question as Claude). Not tested on a real account (M1).
- **Version**: set `CODEX_PATH` to the user's installed `codex` when it is inside the adapter's tested range, so login, thread store and `codex resume` share one version; otherwise fall back to the adapter's bundled `@openai/codex` and show a notice.
- **Trust-all**: initial mode `agent-full-access` (`INITIAL_AGENT_MODE`) [V README]. Requests Codex still raises arrive as `session/request_permission` → Oridag intervention → **the run halts and waits** for the user.
- **Questions**: Codex's async questions arrive as form elicitations [V docs]; MVP renders allow/deny only and offers "Open in terminal" for questions unless D-14 is extended.
- **Sessions**: `session/new`, `session/prompt`, `session/cancel`, `session/load` (`loadSession: true`) [V source]; `auth/status` for sign-in detection [V docs]. Native open: `codex resume <thread_id>` [I; works best with the shared `CODEX_PATH`]. Two writers: Codex holds a writer lock per thread [V README], so Oridag treats "Open in terminal" as a handoff (D-15).
- **Protocol**: request `protocolVersion: 1` (v2 is "Preview… not frozen" [V]). Advertise no fs/terminal client capabilities; pass `mcpServers: []` (Codex keeps its own MCP config [S]).

### 9.3 Kiro CLI adapter specifics [owner decision D-20; weakest evidence]
`kiro-cli chat --no-interactive --trust-all-tools "<prompt>"` in cwd [V vendored Kiro docs in KiroCrew: `--no-interactive`, `--trust-all-tools` "approves calls that would otherwise prompt; deny rules still apply"]. Resume: `kiro-cli chat --no-interactive --resume-id <id>` [V `--resume-id`; combination with `--no-interactive` I]. Sessions are UUIDs in `~/.kiro/sessions/cli/` [V]. **[U] Not found in any source reachable from this research:** a structured/JSON output mode for `--no-interactive`, how the session ID is reported for a headless run, and what happens to an approval request in headless mode. Fallback if there is no structured output: treat stdout as plain text, capture the session ID by diffing `~/.kiro/sessions/cli/` before/after launch (fragile with concurrency 1+ in the same directory), and mark the Kiro route "basic" in the UI (no tool-call view, no in-app approvals). Set `KIRO_CHAT_LOG_FILE` per attempt (default log is one shared file per machine) [V KiroCrew]. Native open: `kiro-cli chat --resume-id <id>` [V].

### 9.4 What "halts on awaiting approval" means per route [R]
| Route | Harness still asks under trust-all? | Can the run halt and wait for the user? |
|---|---|---|
| Claude `claude -p --permission-mode bypassPermissions` | Possible (managed policy, protected paths; exact set [U] until M6) | **Yes**: `--permission-prompt-tool` relays the request to Oridag; the step shows "Waiting for approval" until answered or `interventionTimeout` |
| Codex via codex-acp, mode `agent-full-access` | Rare; managed `prompt-user` rules can still require a human [V app-server README] | **Yes**: `session/request_permission` becomes an Oridag intervention |
| Kiro `kiro-cli chat --no-interactive --trust-all-tools` | Deny rules still apply [V]; prompts [U] | [U] until M6 |
