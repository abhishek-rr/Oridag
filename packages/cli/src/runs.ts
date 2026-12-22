import { randomUUID } from "node:crypto";
import { ClientError, type OridagClient } from "@oridag/daemon";
import { stepDisplayStatus, type HealthView, type Intervention, type RunView, type RunSummary, type StepView } from "@oridag/schema";
import { setTimeout as delay } from "node:timers/promises";
import { c, decisionLabel, fmtAgo, fmtDur, formatIntervention, statusIcon, table } from "./format.js";
import { Exit, EXIT, type CommandContext } from "./args.js";
import { resolveWorkflow } from "./workflows.js";
import { showLogs } from "./logs.js";

async function resolveRun(client: OridagClient, ref: string) {
  if (ref === "last" || ref === "latest") {
    const runs = await client.get<RunSummary[]>("/v1/runs?limit=1");
    if (!runs.length) throw new Exit(EXIT.notFound, "no runs yet");
    return runs[0].id;
  }
  if (ref.startsWith("run_")) return ref;
  const runs = await client.get<RunSummary[]>("/v1/runs?limit=500");
  const matches = runs.filter((x) => x.id.endsWith(ref) || x.id.toLowerCase().includes(ref.toLowerCase()));
  if (matches.length === 1) return matches[0].id;
  throw new Exit(matches.length ? EXIT.usage : EXIT.notFound, matches.length ? `'${ref}' matches several runs` : `no run '${ref}'`);
}

export async function start({ rest, flags, io, json, client, need, print }: CommandContext) {
  need(1, "run <workflow>");
  const workflow = await resolveWorkflow(client, rest[0]);
  const requestId = flags["request-id"] ?? randomUUID();
  if (!requestId.trim()) throw new Exit(EXIT.usage, "--request-id needs a nonempty value");
  const health = await client.get<HealthView>("/v1/health");
  if (!health.capabilities?.includes("runRevision") || !workflow.revision) {
    throw new Exit(EXIT.conflict, "Update and restart oridagd to check the workflow revision before starting a run.");
  }
  let result;
  try {
    result = await client.post<{ run: RunSummary; deduped: boolean }>(`/v1/workflows/${workflow.id}/runs`, {
      requestId, expectedRevisionId: workflow.revision.id, triggerId: flags.trigger,
    });
  } catch (error) {
    if (error instanceof ClientError && (!error.status || error.status >= 500)) {
      io.err(`Run status unknown. Retry with the same options and --request-id ${requestId}.`);
    }
    throw error;
  }
  if (!json || !flags.wait) print(`${result.deduped ? "Existing run" : "Started"} ${result.run.id} · ${workflow.name}`, result);
  if (!flags.wait) return EXIT.ok;
  const final = await waitRun(client, result.run.id, json ? () => {} : io.out);
  if (json) io.out(JSON.stringify(final, null, 2));
  return final.status === "succeeded" ? EXIT.ok : EXIT.runFailed;
}

export async function list({ flags, io, json, client, print }: CommandContext) {
  const qs = new URLSearchParams();
  if (flags.workflow) qs.set("workflowId", (await resolveWorkflow(client, flags.workflow)).id);
  if (flags.status) qs.set("status", flags.status);
  qs.set("limit", String(flags.limit ?? 20));
  const runs = await client.get<RunSummary[]>(`/v1/runs?${qs}`);
  if (!runs.length && !json) { io.out(c.dim("No runs.")); return 0; }
  print(table(["RUN", "WORKFLOW", "STATUS", "STARTED", "DURATION", "TRIGGER"], runs.map((run) => [
    run.id, run.workflowName, `${statusIcon(run.status)} ${run.status}${run.openInterventions ? c.yellow(` (${run.openInterventions} in inbox)`) : ""}`,
    fmtAgo(run.createdAt), fmtDur((run.endedAt ?? Date.now()) - run.createdAt), run.triggerType,
  ])), runs);
  return 0;
}

function stepStatus(step: StepView, runId: string): string {
  const status = stepDisplayStatus(step.status);
  let detail = "";
  if (step.status === "interrupted") detail = `interrupted · oridag resume ${runId}`;
  else if (step.held) detail = "held";
  else if (step.status === "retry_wait" && step.nextRetryAt) detail = `retry at ${new Date(step.nextRetryAt).toLocaleString()}`;
  return `${statusIcon(status)} ${status}${detail ? c.yellow(` (${detail})`) : ""}`;
}

export async function show({ rest, io, json, client, need }: CommandContext) {
  need(1, "show <run>");
  const run = await client.get<RunView>(`/v1/runs/${await resolveRun(client, rest[0])}`);
  if (json) { io.out(JSON.stringify(run, null, 2)); return 0; }
  io.out(`${statusIcon(run.status)} ${c.bold(run.workflowName)} ${c.dim(run.id)}\n  ${run.status} · started ${fmtAgo(run.createdAt)} · ${fmtDur((run.endedAt ?? Date.now()) - run.createdAt)}${run.error ? `\n  ${c.red(run.error)}` : ""}`);
  io.out(table(["STEP", "HARNESS", "STATUS", "ATTEMPTS", "DURATION", ""], run.steps.map((step) => [
    step.name, step.harness, stepStatus(step, run.id), String(step.attemptCount),
    step.startedAt ? fmtDur((step.endedAt ?? Date.now()) - step.startedAt) : "", step.error ? c.dim(step.error) : (step.nativeCommand ? c.dim(step.nativeCommand) : ""),
  ])));
  for (const item of run.interventions) io.out(`\n${formatIntervention(item)}`);
  return 0;
}

export async function control({ cmd, rest, client, need, print }: CommandContext) {
  need(1, `${cmd} <run>`);
  const run = await client.post<RunSummary>(`/v1/runs/${await resolveRun(client, rest[0])}/${cmd}`);
  print(`${run.id}: ${run.status}`, run);
  return 0;
}

export async function retry({ rest, client, need, print }: CommandContext) {
  need(2, "retry <run> <step>");
  const run = await client.post<RunSummary>(`/v1/runs/${await resolveRun(client, rest[0])}/steps/${encodeURIComponent(rest[1])}/retry`);
  print(`Retrying ${rest[1]} in ${run.id}`, run);
  return 0;
}

export async function task({ rest, io, json, client, need }: CommandContext) {
  need(1, "task <run>");
  const task = await client.get<{ content: string }>(`/v1/runs/${await resolveRun(client, rest[0])}/task`);
  io.out(json ? JSON.stringify(task, null, 2) : task.content.trimEnd());
  return 0;
}

export async function logs({ rest, flags, io, json, client, need }: CommandContext) {
  need(1, "logs <run> [step]");
  await showLogs(client, await resolveRun(client, rest[0]), rest[1], !!flags.follow, json, io.out);
  return EXIT.ok;
}

export async function inbox({ io, json, client, print }: CommandContext) {
  const list = await client.get<Intervention[]>("/v1/interventions?status=open");
  if (!list.length && !json) { io.out(c.dim("Inbox is empty.")); return 0; }
  print(list.map(formatIntervention).join("\n\n"), list);
  return 0;
}

export async function respond({ cmd, rest, flags, client, need, print }: CommandContext) {
  need(cmd === "answer" ? 2 : 1, cmd === "answer" ? "answer <id> <text>" : `${cmd} <id>`);
  const decision = cmd === "approve" ? "allow" : cmd;
  const text = cmd === "answer" ? rest.slice(1).join(" ") : flags.message;
  const intervention = await client.post<Intervention>(`/v1/interventions/${encodeURIComponent(rest[0])}/respond`, { decision, text });
  print(`${decisionLabel(decision, intervention.payload.durable)}: ${intervention.title}`, intervention);
  return 0;
}

async function waitRun(client: OridagClient, runId: string, log: (line: string) => void) {
  const stepStatuses = new Map<string, string>();
  const announced = new Set<string>();
  for (;;) {
    const run = await client.get<RunView>(`/v1/runs/${runId}`);
    for (const step of run.steps) {
      const status = stepStatus(step, runId);
      if (stepStatuses.get(step.stepId) !== status) {
        stepStatuses.set(step.stepId, status);
        log(`  ${step.name}: ${status}${step.error ? c.dim(` — ${step.error}`) : ""}`);
      }
    }
    if (["succeeded", "failed", "canceled", "interrupted"].includes(run.status)) {
      log(`${statusIcon(run.status)} run ${run.status}${run.error ? `: ${run.error}` : ""}`);
      return run;
    }
    for (const item of run.interventions) {
      if (item.status !== "open" || announced.has(item.id)) continue;
      announced.add(item.id);
      log(formatIntervention(item));
    }
    await delay(500);
  }
}
