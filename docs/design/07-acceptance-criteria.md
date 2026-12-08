# 07 · Proposed design acceptance criteria

The design is accepted when each scenario below has a traced answer in the design (state, UI, next scheduler action). Implementation stages will later turn these into automated tests against a **fake harness** (scriptable adapter: emits events, asks for approval, hangs, crashes, exits with a code) plus the manual provider protocol (01 §6).

## A. Execution and scheduling
| # | Scenario | Expected |
|---|---|---|
| A1 | Two runs of one workflow, step limit 1 | Second waits `ready`, with the reason naming the blocking run; starts within 1 tick of the first finishing; order is oldest-ready |
| A2 | Limit 1→3 while 4 queued | 2 more start next tick; no reorder |
| A3 | Limit 3→1 while 3 running | No preemption; no new start until active < 1 |
| A4 | Fan-in with one failed parent | Child `blocked` with the reason; independent branches complete; run ends `failed` |
| A5 | Held step with 3 queued, then released | Queued stay `held` (visible count); on release they start oldest-first up to the limit |
| A6 | Retry after failure | New attempt, fresh session, same revision; downstream unchanged until success |
| A7 | Retry with edited config | Requires explicit confirm; attempt records the override revision; canvas shows the "edited" badge; historical snapshot unchanged |
| A8 | Global ceiling reached across workflows | Work waits with reason "host limit"; no workflow starves (oldest-ready across keys) |

## B. Interventions
| # | Scenario | Expected |
|---|---|---|
| B1 | Approval allowed | Delivered to the matching (attempt, epoch, request); step continues; audit row |
| B2 | Duplicate submit (double click / two clients) | Exactly one delivered; second gets the current state |
| B3 | **Stale approval**: answer after the attempt ended or the daemon restarted | `409 orphaned`; nothing sent to any process |
| B4 | Approval times out | Per `onInterventionTimeout`; slot released; reason shown |
| B5 | Provider disconnects after send, before ack | State returns to `open` (retryable) or `orphaned` if the process is gone; never "delivered" without an ack |
| B6 | Free-text answer on a permission request | Rejected by the API (free text has no permission semantics) |

## C. Daemon lifecycle and recovery
| # | Scenario | Expected |
|---|---|---|
| C1 | UI closed during a run | Run completes; reopening shows the full history via snapshot + events |
| C2 | **Restart** (kill -9 daemon) with attempts in `intent`, `launching`, `running`, `waiting` | Intent → re-queued; running + alive + ours → reattach or terminate per capability; gone → `lost` → `interrupted` (non-idempotent) or retry (idempotent); open interventions → orphaned; slots recomputed; no duplicate provider processes |
| C3 | Crash loop (daemon crashes on start 6× in 10 min) | Safe mode: API up, no dispatch, banner; supervisor not thrashing (backoff/limit) |
| C4 | Second daemon start while one runs | Exits 75; no second scheduler |
| C5 | Stale worker report with an old epoch | Dropped and logged |
| C6 | PID reuse after reboot | Unrelated process never signalled (start-time/nonce mismatch) |
| C7 | Disk full during a state transition | Degraded read-only; no partial state; recovers when space frees |
| C8 | Machine sleeps through 3 scheduled fires | Misfire policy applied (default one catch-up run flagged `misfired`) |

## D. Triggers and inputs
| # | Scenario | Expected |
|---|---|---|
| D1 | **Duplicated admission** (double-click Run, CLI retry with the same request ID) | One run; second response returns the same runId |
| D3 | Schedule fires while the previous run is still active | `overlap` policy applied (allow / skip_if_running / queue) |
| D4 | Disabled workflow: schedule fire / manual | not admitted / admitted with a warning (D-09) |
| D5 | Edit workflow while runs are admitted | Admitted runs keep their revision; new admissions use the new one |
| D6 | DST spring-forward and fall-back schedule | Fires once at the documented instants |
| D7 | Manual inputs over size limit or failing schema | 413 / 422; no run |

## E. Definitions and API
| # | Scenario | Expected |
|---|---|---|
| E1 | **Invalid YAML** (syntax error, unknown field, cycle, missing ref, bad input binding) | Each reported with line:col and a stable code; no revision created; existing workflow unchanged |
| E2 | Semantic round-trip | `import(export(w)) ≡ w` for a corpus of fixtures |
| E3 | Concurrent save from editor and CLI | Second gets 409 with a resolution path; no lost update |
| E4 | **History pagination** with 10k runs while new runs arrive | Keyset pages are stable (no duplicates or skips); filters combine; p95 < 100 ms locally |
| E5 | SSE reconnect with a cursor inside retention | Missed events replayed in order |
| E6 | SSE reconnect with an expired cursor | 410; client refetches snapshots; UI consistent |
| E7 | CLI `--json` output and exit codes | Stable schema; codes per 02 §8 |

## F. Harnesses and external failure
| # | Scenario | Expected |
|---|---|---|
| F1 | Harness not installed / below tested version / above tested version | Refuse with the install command / refuse / proceed with one notice |
| F2 | Signed out at start; signed out mid-run | `auth_required` with the vendor command; no retry loop |
| F3 | **Partial external failure**: provider rate limit or 5xx mid-run | Classified `rate_limited`/`provider_error`; retry policy with backoff; diagnostics kept |
| F4 | **Partial external failure**: step succeeded but its required artifact reference is inaccessible at bind time (file changed, commit gone) | Downstream `failed_inputs` with the reason; upstream success stands; user can rerun the upstream |
| F5 | Cancel mid-tool-call | Process tree gone ≤ 10 s; attempt `canceled`; no orphan in `ps` |
| F6 | Codex raises an approval under `agent-full-access` | Step `awaiting_intervention`; answering via Oridag resumes the Codex turn |
| F7 | Native handoff | "Open in terminal" runs the vendor resume command; attempt marked `handed_off` (D-15) |
| F8 | Claude halts on an approval under bypass mode | Step `awaiting_intervention`; run waits; answering resumes it; timeout per policy |
| F9 | Kiro basic route run | Plain-text output shown in the Session tab; session ID captured from `~/.kiro/sessions/cli/` (concurrency 1 per working dir); "Open in terminal" runs `kiro-cli chat --resume-id <id>` |

## G. Security
| # | Scenario | Expected |
|---|---|---|
| G1 | Imported workflow with a schedule | Lands disabled; review screen highlights schedule, paths and prompts |
| G2 | Another OS user connects to the socket | Refused (permissions / peer uid) |
| G3 | Renderer receives HTML/script in agent output | Rendered inert |
| G4 | Token-like strings in tool output | Redacted in persisted logs and exports |
| G5 | Output symlink pointing outside the outputs dir | Rejected; step fails `invalid_output` |
