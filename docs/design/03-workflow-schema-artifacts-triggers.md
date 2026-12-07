# 03 · Workflow schema, artifacts and triggers

Labels: [S] settled, [V] verified, [I] inference, [R] recommendation, [O] open.

## 1. Canonical model [R]

- **One versioned semantic schema** (`oridag.dev/v1alpha1`) defined once as a JSON Schema plus TypeScript types in a shared package `@oridag/schema`. The daemon validator, YAML parser, SDK and editor all consume it [S direction].
- **Storage authority: the daemon** (D-05 option B). YAML is an import/export format. Imported files are converted to canonical JSON, and export renders canonical JSON to YAML deterministically.
- **Round-trip policy**: *semantic* round-trip is guaranteed (`parse(export(x)) ≡ x`). YAML comments and key order are **not** preserved on import→export in MVP. `metadata.annotations` is the supported place for notes. Layout lives in `x-oridag-layout` (exported, optional, ignored by validation).
- **Excluded from definitions** [S]: runtime state, credentials, webhook secrets (only `secretRef` names), provider session IDs.

### 1.1 Field reference

| Field | Type | Default | Notes |
|---|---|---|---|
| `apiVersion` | `oridag.dev/v1alpha1` | required | migration key |
| `kind` | `Workflow` | required | |
| `metadata.id` | `wf_` ULID | assigned on import if absent | stable identity |
| `metadata.name`, `description`, `annotations` | string, map | | |
| `defaults` | object | see below | precedence: step > workflow defaults > global settings > built-in |
| `defaults.harness` | `claude-code` \| `codex` \| `kiro` \| `acp:<registryId>` | global setting | |
| `defaults.workingDirectory` | absolute path or `${workspace}` | required somewhere | validated: exists, not `/`, not `$HOME` itself |
| `defaults.timeout` | duration | `60m` | hard limit per attempt |
| `defaults.idleTimeout` | duration | `30m` | |
| `defaults.retry` | `{max: int, backoff: {initial, factor, max}}` | `{max: 0}` | |
| `defaults.concurrency` | int ≥ 1 | `1` [S] | per step |
| `defaults.trust` | `trusted` \| `ask` \| `restricted` \| `<profile>` | by trigger kind (04 §3) | maps to provider modes |
| `triggers[]` | list | `[]` (manual always available unless D-09) | entry nodes on canvas [S] |
| `triggers[].id` | `tr_` | | stable |
| `triggers[].type` | `manual` \| `schedule` \| `webhook` | | |
| `triggers[].inputs` | input schema (JSON Schema subset) | | validated at admission |
| `steps` | map keyed by stable step ID | required, ≥1 | |
| `steps.<id>.name` | string | id | display only |
| `steps.<id>.dependsOn` | list of step IDs or `{step, on: success}` | `[]` = root | only `success` in MVP [S default] |
| `steps.<id>.prompt` | string or `{file: relpath}` | required | templating limited to `${inputs.*}`, `${artifacts.<step>.<name>.locator}`, `${run.id}` |
| `steps.<id>.harness`, `workingDirectory`, `timeout`, `idleTimeout`, `retry`, `concurrency`, `trust` | | from defaults | |
| `steps.<id>.inputs` | map name → `{from: "<step>.<output>" \| "trigger.<field>", required: bool}` | | |
| `steps.<id>.outputs` | map name → `{kind: file\|dir\|git_commit\|url\|text\|json, required: bool, schema?}` | `{}` | |
| `steps.<id>.idempotent` | bool | `false` | recovery (02 §7.3) |
| `steps.<id>.onInterventionTimeout` | `deny` \| `cancel` \| `fail` | `fail` | |
| `steps.<id>.interventionTimeout` | duration | `24h` | |
| `steps.<id>.releaseSlotWhileWaiting` | bool | `false` | D-04 |

### 1.2 Validation (strict) [R]
- Unknown fields are **errors**, except under `x-` keys and `metadata.annotations`.
- Cycle detection reports the cycle path (`a → b → c → a`).
- Missing references are reported with YAML line/column (parser keeps a source map), e.g. `steps.review.dependsOn[0]: unknown step 'desing' (did you mean 'design'?) at 14:9`.
- Inputs: every `from` must name an upstream (transitive) step's declared output, or a trigger input.
- Harness capability checks: `trust: ask` on a harness/route without permission requests is an error (e.g. `codex exec`).
- Security checks: absolute paths only, no secrets in literals (best-effort pattern scan → warning), and `workingDirectory` inside the allowed workspace roots if configured.
- Invalid YAML (syntax) → error with location; import produces **no** revision and **no** partial writes.

### 1.3 Example YAML

```yaml
apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  id: wf_01JF8Z3Q4C6V
  name: Design → implement → review
defaults:
  harness: claude-code
  workingDirectory: /Users/me/src/app
  timeout: 45m
  retry: { max: 1, backoff: { initial: 30s, factor: 2, max: 5m } }
triggers:
  - id: tr_manual
    type: manual
    inputs:
      type: object
      required: [ticket]
      properties: { ticket: { type: string, maxLength: 200 } }
  - id: tr_nightly
    type: schedule
    cron: "0 2 * * 1-5"
    timezone: Europe/Berlin
    misfire: run_once        # skip | run_once | run_all(max:3)
    overlap: allow           # allow | skip_if_running | queue
steps:
  st_design:
    name: Design
    prompt: |
      Write a design doc for ticket ${inputs.ticket}. Save it to docs/design.md
      and write {"locator":"docs/design.md"} to $ORIDAG_OUTPUTS/design.json.
    outputs:
      design: { kind: file, required: true }
  st_impl:
    name: Implement
    harness: codex
    dependsOn: [st_design]
    inputs:
      design: { from: st_design.design, required: true }
    prompt: |
      Implement the design at ${artifacts.st_design.design.locator}. Commit on a new branch.
    outputs:
      commit: { kind: git_commit, required: true }
    concurrency: 1
  st_review:
    name: Review
    harness: kiro
    dependsOn: [st_impl]
    inputs:
      commit: { from: st_impl.commit }
    prompt: Review commit ${artifacts.st_impl.commit.locator}. Report blocking issues only.
    trust: ask
x-oridag-layout:
  st_design: { x: 80, y: 120 }
  st_impl: { x: 360, y: 120 }
  st_review: { x: 640, y: 120 }
```

### 1.4 Matching SDK [R]

```ts
import { workflow, step, manual, schedule } from "@oridag/sdk";
export default workflow("Design → implement → review", {
  defaults: { harness: "claude-code", workingDirectory: "/Users/me/src/app" },
  triggers: [manual({ inputs: { ticket: "string" } }), schedule("0 2 * * 1-5", { timezone: "Europe/Berlin" })],
  steps: (s) => {
    const design = s.step("st_design", { prompt: ({ inputs }) => `Write a design doc for ${inputs.ticket}…`,
      outputs: { design: "file" } });
    const impl = s.step("st_impl", { harness: "codex", inputs: { design: design.out.design }, outputs: { commit: "git_commit" },
      prompt: ({ artifacts }) => `Implement ${artifacts.design.locator}` });
    s.step("st_review", { harness: "kiro", inputs: { commit: impl.out.commit }, trust: "ask", prompt: "Review…" });
  },
});
// oridag workflow import ./wf.ts  → compiles to canonical JSON → same validator
```

Canvas flow: dragging a connection from Design's `design` output port to Implement creates `dependsOn: [st_design]` plus the input binding [S: canvas connections populate dependencies]. Deleting the edge removes both after a confirm when bindings exist.

### 1.5 Revisions and conflicts [R]
- Editor edits a **draft** (autosaved server-side; unsaved-changes indicator [S]). **Save** creates an immutable revision after validation. Undo/redo is a client-side command stack over the draft [S].
- Save uses `If-Match: <base revision>`. If another client (the CLI importing YAML) saved first, the result is `409` with a three-way view: keep mine (rebase), take theirs, or duplicate.
- Duplicate workflow = new `wf_` ID, new step IDs (mapping preserved in annotations).

## 2. Artifact contract [R]

- **Mechanism**: each attempt gets `ORIDAG_INPUTS` (path to a read-only JSON manifest of resolved inputs) and `ORIDAG_OUTPUTS` (a writable directory) in its environment, plus the same information in the prompt preamble (agents read prompts more reliably than env vars). For each declared output the agent writes `$ORIDAG_OUTPUTS/<name>.json` = `{locator, kind?, note?}` or a file/dir `<name>` for content outputs.
- **Commit** happens on attempt exit (success path). The daemon reads the outputs directory, validates against declared kinds and schemas, computes digests where feasible (files/dirs: sha256 tree; git_commit: resolves the SHA and verifies it exists in the repo at `workingDirectory`; url: stored as-is with `mutable: true`), copies content outputs into the blob store, and writes immutable `artifact` rows in the same transaction as `attempt → exited_ok`.
- **Missing required output** → the attempt is `exited_error(missing_output)` and normal retry applies. The inspector names the missing output.
- **Manifest** (what the next step sees):

```json
{"run":"run_…","step":"st_impl","attempt":"att_…","inputs":{
  "design":{"artifact":"art_…","producer":{"step":"st_design","attempt":"att_…"},
            "kind":"file","locator":"/…/blobs/sha256/9f/…/design.md","origPath":"docs/design.md",
            "digest":"sha256:9f…","mutable":false,"createdAt":"2026-12-07T10:00:00Z"}},
 "trigger":{"ticket":"APP-42"}}
```

- **Multiple parents**: inputs are explicitly named per binding, so there is no implicit merge. Two parents that produce the same output name are disambiguated by `from`.
- **Inaccessible or changed references**: at bind time (before dispatch) the daemon re-checks `file` digests and `git_commit` existence. On mismatch the result is `failed_inputs` with the reason (`missing`, `digest_changed`, `expired`). `url` artifacts are not checked (mutable, external) and are labelled "unverified external reference".
- **Trigger data** is an explicit input `trigger.<field>`, validated against the trigger's input schema; maximum payload 256 KiB (webhook) [R]. Stored as a blob with a digest. Prompt interpolation of trigger data is wrapped in a delimited, labelled block ("untrusted input") [R].
- **Scope**: content artifacts live in Oridag's data dir. Locators outside it are references only, and Oridag never deletes user files. Retention applies only to Oridag-owned blobs.
- **Untrusted** [S]: artifact contents and trigger payloads are data. Oridag never executes them, and the threat model (04) treats them as prompt-injection vectors.

## 3. Triggers [R]

| | Manual | Schedule | Webhook |
|---|---|---|---|
| Admission input | UI form generated from the input schema; CLI `--input k=v` / `--input-file` | none (or static inputs) | mapped from JSON body via `mapping: {ticket: "$.issue.key"}` (JSONPath subset) |
| Dedupe key | client-generated request ID (protects double-clicks) | `trigger_id + scheduled_fire_time` | header named in config (e.g. `X-GitHub-Delivery`), else body digest |
| Disabled workflow | allowed by default, with a warning (D-09) | not admitted, receipt `disabled` | `409` + receipt `disabled` |
| Busy (step capacity full) | admitted; queues | per `overlap`: `allow` (queue), `skip_if_running`, `queue` (at most 1 pending) | admitted; queues (with backlog limit, below) |
| Revision bound | revision current **at admission** | same | same |

### 3.1 Schedules
- Cron (5-field) + IANA `timezone` (required; default = system zone at creation, stored explicitly).
- DST: a non-existent local time (spring forward) fires at the next valid instant; an ambiguous time (fall back) fires **once**, on the first occurrence. This mirrors common scheduler practice [I, not verified in this research]; the rule is stated explicitly so tests can pin it.
- Next-fire computation is persisted (`next_fire_at`), so restarts do not recompute from "now".
- **Misfire** (daemon down, machine asleep): `skip` | `run_once` (default: one catch-up run with `misfired: true`) | `run_all` (bounded by `max`, default 3).

### 3.2 Webhooks
- A separate listener `127.0.0.1:<port>` (default off; enabled per workflow). External reachability needs a user-run tunnel or reverse proxy. A hosted ingress is out of MVP scope (D-10).
- Auth: HMAC-SHA256 over the raw body with a per-trigger secret (stored in the OS keychain via a secret reference). Constant-time compare. Timestamp header ±5 min to resist replay, where the sender supports it. Unsigned webhooks are allowed only with an explicit `auth: none` and a loud badge.
- Limits: body ≤ 256 KiB, 30 requests/min per trigger (token bucket), backlog ≤ 100 pending runs per workflow. Over the limit → `429` with a receipt.
- Responses: `202 {triggerEventId, runId?}`, `200 {duplicate: true, runId}` for a dedupe hit, `4xx` for invalid input or signature (receipt recorded without the body when the signature fails).

## 4. Already-admitted work on changes [R]
- Editing a workflow does not affect admitted runs (pinned revision) [S].
- Disabling stops new trigger admissions only; queued and running work continues. "Disable and cancel queued" is a separate explicit action.
- Re-enabling does not replay missed schedule fires beyond the misfire policy.
