import { randomUUID } from "node:crypto";
import { ClientError, type OridagClient } from "@oridag/daemon";
import type { HealthView, Intervention, RunView, RunSummary } from "@oridag/schema";
import { setTimeout as delay } from "node:timers/promises";
import { c, fmtAgo, fmtDur, statusIcon, table } from "./format.js";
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
  need(1, "run <workflow> [-i key=value]");
  const workflow = await resolveWorkflow(client, rest[0]);
  const inputs: Record<string, string> = Object.create(null);
  for (const input of flags.input ?? []) {
    const separator = input.indexOf("=");
    if (separator < 1) throw new Exit(EXIT.usage, `input must be key=value: ${input}`);
    inputs[input.slice(0, separator)] = input.slice(separator + 1);
  }
  const requestId = flags["request-id"] ?? randomUUID();
  if (!requestId.trim()) throw new Exit(EXIT.usage, "--request-id needs a nonempty value");
  const health = await client.get<HealthView>("/v1/health");
  if (!health.capabilities?.includes("runRevision") || !workflow.revision) {
    throw new Exit(EXIT.conflict, "Update and restart oridagd to check the workflow revision before starting a run.");
  }
  let result;
  try {
    result = await client.post<{ run: RunSummary; deduped: boolean }>(`/v1/workflows/${workflow.id}/runs`, {
      inputs, requestId, expectedRevisionId: workflow.revision.id, triggerId: flags.trigger,
    });
  } catch (error) {
    if (error instanceof ClientError && error.code === "invalid_inputs") throw new Exit(EXIT.invalid, error.message);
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
    run.id, run.workflowName, `${statusIcon(run.status)} ${run.status}${run.openInterventions ? c.yellow(` (${run.openInterventions} waiting)`) : ""}`,
    fmtAgo(run.createdAt), fmtDur((run.endedAt ?? Date.now()) - run.createdAt), run.triggerType,
  ])), runs);
  return 0;
}

export async function show({ rest, io, json, client, need }: CommandContext) {
  need(1, "show <run>");
  const run = await client.get<RunView>(`/v1/runs/${await resolveRun(client, rest[0])}`);
  if (json) { io.out(JSON.stringify(run, null, 2)); return 0; }
  io.out(`${statusIcon(run.status)} ${c.bold(run.workflowName)} ${c.dim(run.id)}\n  ${run.status} · started ${fmtAgo(run.createdAt)} · ${fmtDur((run.endedAt ?? Date.now()) - run.createdAt)}${run.error ? `\n  ${c.red(run.error)}` : ""}`);
  io.out(table(["STEP", "HARNESS", "STATUS", "ATTEMPTS", "DURATION", ""], run.steps.map((step) => [
    step.name, step.harness, `${statusIcon(step.status)} ${step.status}${step.held ? c.yellow(" (held)") : ""}`, String(step.attemptCount),
    step.startedAt ? fmtDur((step.endedAt ?? Date.now()) - step.startedAt) : "", step.error ? c.dim(step.error.slice(0, 60)) : (step.nativeCommand ? c.dim(step.nativeCommand) : ""),
  ])));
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
  if (!list.length && !json) { io.out(c.dim("Nothing is waiting for you.")); return 0; }
  print(list.map((i) => `${c.yellow("?")} ${c.bold(i.title)}\n  ${c.dim(`${i.id} · ${i.workflowName} › ${i.stepId} · ${fmtAgo(i.createdAt)}`)}\n  ${i.kind === "question" ? `oridag answer ${i.id} "<text>"` : `oridag approve ${i.id}   |   oridag deny ${i.id}`}`).join("\n\n"), list);
  return 0;
}

export async function respond({ cmd, rest, flags, client, need, print }: CommandContext) {
  need(cmd === "answer" ? 2 : 1, cmd === "answer" ? "answer <id> <text>" : `${cmd} <id>`);
  const body = cmd === "answer" ? { decision: "answer", text: rest.slice(1).join(" ") } : { decision: cmd === "approve" ? "allow" : "deny", text: flags.message };
  const intervention = await client.post<Intervention>(`/v1/interventions/${rest[0]}/respond`, body);
  print(`${cmd === "approve" ? "Approved" : cmd === "deny" ? "Denied" : "Answered"}: ${intervention.title}`, intervention);
  return 0;
}

async function waitRun(client: OridagClient, runId: string, log: (line: string) => void) {
  const stepStatuses = new Map<string, string>();
  let previousWaiting = 0;
  for (;;) {
    const run = await client.get<RunView>(`/v1/runs/${runId}`);
    for (const step of run.steps) {
      if (stepStatuses.get(step.stepId) !== step.status) {
        stepStatuses.set(step.stepId, step.status);
        if (step.status !== "waiting_deps") log(`  ${statusIcon(step.status)} ${step.name}: ${step.status}${step.error ? c.dim(` — ${step.error}`) : ""}`);
      }
    }
    if (["succeeded", "failed", "canceled", "interrupted"].includes(run.status)) {
      log(`${statusIcon(run.status)} run ${run.status}${run.error ? `: ${run.error}` : ""}`);
      return run;
    }
    if (run.openInterventions && previousWaiting !== run.openInterventions) {
      log(c.yellow("  ? waiting for you — run 'oridag inbox'"));
    }
    previousWaiting = run.openInterventions;
    await delay(500);
  }
}
