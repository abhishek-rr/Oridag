# Maintaining Oridag

**Start with the run ID.** A workflow is a reusable graph. Each run uses one trigger and a saved revision with its workflow variables. Each node has one step run, which can accumulate multiple attempts. A tool permission belongs to a live attempt. A workflow decision can outlive its attempt. The Task belongs to the whole run.

## Follow one run

1. **Save.** The [editor model](../packages/ui/src/editor/model.ts) owns incomplete graph edits. CLI apply sends YAML. Both reach [WorkflowStore](../packages/daemon/src/workflows.ts) through the [socket API](../packages/daemon/src/api.ts). YAML supplies locations to the same parser used for JSON. Semantic edits create a revision. Layout changes update the current revision in place, so old runs can show a new layout. Restoring a deleted workflow ID preserves its history and starts schedules disabled.
2. **Admit.** [Engine.startRun](../packages/daemon/src/engine.ts) looks up the workflow and request ID before checking the reviewed revision. This order lets a lost response reconcile even after a later edit. Reuse a request ID only for the same submission. The new CLI and UI require the daemon’s `runRevision` capability. Steps inherit from workflow defaults, then the run’s snapshot of global defaults, then built-ins. Older rows without a snapshot use live defaults. Capacity and executable locations always stay live.
3. **Dispatch.** [Scheduler](../packages/daemon/src/schedules.ts) requests runs. Engine.tick advances dependencies in topological order, then dispatches ready steps under capacity limits. [progress.ts](../packages/daemon/src/progress.ts) decides dependency and terminal states. [attempt.ts](../packages/daemon/src/attempt.ts) owns prompt construction, stop reasons and retry delay. The active map in Engine owns process callbacks and answer resolvers until cleanup.
4. **Inspect.** Use `oridag show <run-id> --json` to find the revision, step, attempt and session. Use `oridag logs <run-id> <step-id> -f` for the latest attempt. Compare the step’s working directory with `<data>/workspaces/<run-id>`. Parallel attempts have private Task copies but can write to the same project checkout.

## When a run can move

The daemon owns state. The scheduler chooses **when to request a run**. The engine chooses **which step can start**. SQL rows are durable, while process handles, abort signals and pending answers belong to the current daemon only.

| Event | Effect on running work | Effect on admission |
|---|---|---|
| Pause | Attempts continue and can finish | No new steps in this run. The paused flag overlays the stored running status. |
| Hold | No interruption | This step waits even if all dependencies succeed. Release preserves queue order. |
| Tool permission pending | Keeps the slot. Idle timeout pauses, overall timeout continues. | Other steps can use remaining capacity. |
| Workflow decision pending | The agent exits and publishes its progress. | A reply schedules a fresh attempt. |
| External wait | The agent exits and releases capacity. | The next check time or **Check now** schedules a fresh attempt. |
| Approval expires | Fail or cancel this attempt according to policy | Dependants need success. Siblings can finish. |
| Cancel run | Stop process groups and close questions | No new work. Mark canceled after draining. |
| Interrupted attempt | Verify the old process has stopped before automatic replay | Only idempotent and safely stopped work requeues automatically. Resume explicitly retries interrupted steps. |
| Manual retry | Preserve attempts and reset the selected retry budget | Re-evaluate affected downstream steps and keep holds. |

A queued schedule keeps the first pending occurrence even beyond the misfire grace period. Further overlaps coalesce. The request ID comes from the trigger and scheduled time. Disabling or semantically editing a workflow clears the cursor and pending occurrence. The next schedule check establishes a fresh starting point.

## Follow a blocked step

The [shared prompt](../packages/daemon/src/attempt.ts) describes a file protocol for all providers. After a successful process exit, [readOutcome](../packages/daemon/src/outcome.ts) checks `oridag-result.json` in the private Task folder. A missing file preserves the original success behavior. Invalid reports fail the step. The file stays private to the attempt.

[StepBlocks](../packages/daemon/src/blocks.ts) records a durable Inbox entry in the same transaction as the checkpoint. It verifies linked artifacts at review time. Only final success requires all declared outputs. A request for changes keeps review mandatory even if the next agent reports success.

The scheduler checks `step_runs.next_retry_at` in `Engine.advance`. Cron starts new runs and has no role in resuming a step. Both the timer and **Check now** close the same open request. Human replies update the Task and advance `retry_base` so those continuations do not spend the retry budget. Recovery orphans live tool requests and leaves durable blocks intact.

The CLI and UI use [stepDisplayStatus](../packages/schema/src/views.ts). Raw JSON preserves the old diagnostic states. In particular, `blocked` means an upstream failure and displays as **Skipped**. A durable wait uses `suspended` and displays as **Blocked**.

## Data and restart rules

- [Daemon startup](../packages/daemon/src/daemon.ts) claims the data directory before recovery. The exclusive transaction on a separate SQLite file lasts for the daemon’s lifetime. Leave the owner file in place. The PID file helps older clients locate a daemon. A socket override does not grant a second writer.
- [Database migrations](../packages/daemon/src/db.ts) run in order. Before upgrading, stop the daemon and back up the entire data directory, including Tasks and logs. A newer schema is rejected. To downgrade, restore the pre-upgrade copy. Avoid running an older daemon against migrated state.
- Keep `tx` callbacks synchronous. Nested calls share the outer transaction. [EventLog](../packages/daemon/src/events.ts) broadcasts durable rows after commit. A cursor outside retention returns 410. Refetch state after reconnect. Live output has a separate per-attempt position and the transcript endpoint returns the last 5,000 entries. Raw logs may contain sensitive data. The stored `logRetentionDays` setting does not delete files.
- [TaskService](../packages/daemon/src/task.ts) writes the current `TASK.md` atomically. The editor sends the SHA-256 digest of the text it opened in `If-Match`. A mismatch returns 409 and leaves the draft open. Inbox replies keep an undo file in `.pending-feedback` until the decision commits. On restart, an open request means the reply rolled back and the original text must be restored. Attempt publication saves an undo manifest before replacing files and discards it after SQLite commits. Restart undoes incomplete publication before salvaging notes. Look under `artifacts/.unfinished` and `artifacts/.conflicts` for alternate files. A failed recovery may retain the private copy under `.attempts/<attempt-id>/work`. Check that copy and the project before retrying.
- [Process recovery](../packages/daemon/src/adapters/proc.ts) checks the process start marker before signaling a group. Uncertain identity requires human review. Ordinary safe mode suspends dispatch and schedules. When health reports `restartRequired`, fix the storage problem and restart so recovery can reconcile durable state.

## Where to change behavior

| Change | Touch points and checks |
|---|---|
| Workflow field | Update [types](../packages/schema/src/types.ts), validation, canonical serialization and resolution together. Check JSON, YAML locations, round trips, semantic hash and the editor’s empty or zero value. Runtime imports from the UI use `@oridag/schema/browser`. |
| Harness | Implement [Adapter](../packages/daemon/src/adapters/types.ts), register a per-daemon executable lookup and update the schema IDs and UI labels. Add fixture traffic for login, invalid messages, approval, cancellation and exit. Put bundled helper scripts beside the daemon and verify them in staging. |
| API or CLI | Start in [run-queries.ts](../packages/daemon/src/run-queries.ts) for history, Engine for transitions, and [views.ts](../packages/schema/src/views.ts) for shared response types. Add flags to [args.ts](../packages/cli/src/args.ts) under the owning command. Check human output, JSON, exit codes and mixed client versions. |
| Browser or desktop | [The web server](../packages/cli/src/ui-server.ts) authenticates loopback requests. [Electron main](../apps/desktop/main.cjs) translates the custom scheme to the same socket. Keep native operations in preload IPC. Closing either UI leaves the daemon running. |

Build before running tests. CLI imports compiled packages and the recovery test starts the built daemon. Use a disposable `ORIDAG_HOME` and unset any inherited `ORIDAG_SOCKET` for manual checks. The [README](../README.md#tests) lists browser and staged desktop commands.
