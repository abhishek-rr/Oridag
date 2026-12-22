import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseWorkflowYaml, formatDiagnostic, hasErrors, setYamlValue, type Diagnostic, type WorkflowView, type ScheduleView } from "@oridag/schema";
import { ClientError, type OridagClient } from "@oridag/daemon";
import { c, fmtAgo, statusIcon, table } from "./format.js";
import { Exit, EXIT, type CommandContext, type IO } from "./args.js";

interface WorkflowSave { workflow: WorkflowView; diagnostics: Diagnostic[] }

export async function resolveWorkflow(client: OridagClient, ref: string) {
  const all = await client.get<WorkflowView[]>("/v1/workflows");
  const exact = all.find((workflow) => workflow.id === ref) ?? all.find((workflow) => workflow.name.toLowerCase() === ref.toLowerCase());
  if (exact) return exact;
  const matches = all.filter((workflow) => workflow.id.startsWith(ref) || workflow.name.toLowerCase().startsWith(ref.toLowerCase()));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Exit(EXIT.usage, `'${ref}' matches several workflows: ${matches.map((workflow) => workflow.name).join(", ")}`);
  throw new Exit(EXIT.notFound, `no workflow '${ref}'`);
}

export async function validate({ rest, io, json, need }: CommandContext) {
  need(1, "validate <file>");
  const file = resolve(rest[0]);
  if (!existsSync(file)) throw new Exit(EXIT.notFound, `no such file: ${rest[0]}`);
  const result = parseWorkflowYaml(readFileSync(file, "utf8"));
  printDiagnostics(io, rest[0], result.diagnostics, json);
  if (!result.workflow || hasErrors(result.diagnostics)) return EXIT.invalid;
  const count = Object.keys(result.workflow.steps).length;
  if (!json) io.out(c.green(`✓ ${rest[0]} is valid`) + c.dim(` (${count} step${count === 1 ? "" : "s"})`));
  return 0;
}

export async function apply({ rest, flags, io, json, client, print }: CommandContext) {
  const file = flags.file ?? rest[0];
  if (!file) throw new Exit(EXIT.usage, "usage: oridag apply -f <file>");
  if (!existsSync(file)) throw new Exit(EXIT.notFound, `no such file: ${file}`);
  let yaml = readFileSync(file, "utf8");
  if (flags.dir !== undefined) {
    if (!flags.dir) throw new Exit(EXIT.usage, "usage: oridag apply -f <file> --dir <project folder>");
    const dir = resolve(flags.dir);
    if (!existsSync(dir)) throw new Exit(EXIT.notFound, `no such folder: ${dir}`);
    try { yaml = setYamlValue(yaml, ["defaults", "workingDirectory"], dir); } catch { /* not YAML; the parse below reports it */ }
  }
  const local = parseWorkflowYaml(yaml);
  if (!local.workflow || hasErrors(local.diagnostics)) { printDiagnostics(io, file, local.diagnostics, json); return EXIT.invalid; }
  const { metadata } = local.workflow;
  const all = await client.get<WorkflowView[]>("/v1/workflows");
  const existing = all.find((workflow) => (metadata.id && workflow.id === metadata.id) || (!metadata.id && workflow.name === metadata.name));
  try {
    let result: WorkflowSave;
    if (existing) {
      if (!existing.revision) throw new Exit(EXIT.conflict, "Workflow has no current revision.");
      result = await client.put<WorkflowSave>(`/v1/workflows/${existing.id}`, { yaml }, { "if-match": existing.revision.id });
    } else {
      result = await client.post<WorkflowSave>("/v1/workflows", { yaml });
    }
    const revision = result.workflow.revision;
    if (!revision) throw new Exit(EXIT.error, "Daemon saved the workflow without a revision.");
    const changed = !existing || existing.revision?.id !== revision.id;
    print(`${existing ? (changed ? "Updated" : "Unchanged") : "Created"} ${result.workflow.name} (${result.workflow.id}) · revision ${revision.seq}`, result.workflow);
    printDiagnostics(io, file, result.diagnostics, false, true);
  } catch (e) {
    if (e instanceof ClientError && e.status === 422 && Array.isArray(e.details)) { printDiagnostics(io, file, e.details as Diagnostic[], json); return EXIT.invalid; }
    throw e;
  }
  return 0;
}

export async function list({ io, json, client, print }: CommandContext) {
  const all = await client.get<WorkflowView[]>("/v1/workflows");
  if (!all.length && !json) { io.out(c.dim("No workflows yet. Create one with `oridag apply -f workflow.yaml`.")); return 0; }
  print(table(["NAME", "ID", "STEPS", "LAST RUN", ""], all.map((workflow) => [
    workflow.name, c.dim(workflow.id), String(Object.keys(workflow.definition?.steps ?? {}).length),
    workflow.lastRun ? `${statusIcon(workflow.lastRun.status)} ${workflow.lastRun.status} ${c.dim(fmtAgo(workflow.lastRun.createdAt))}` : c.dim("never"),
    workflow.enabled ? "" : c.dim("disabled"),
  ])), all);
  return 0;
}

export async function exportWorkflow({ rest, io, json, client, need }: CommandContext) {
  need(1, "export <workflow>");
  const workflow = await resolveWorkflow(client, rest[0]);
  const full = await client.get<WorkflowView & { yaml: string }>(`/v1/workflows/${workflow.id}`);
  io.out(json ? JSON.stringify(full.definition, null, 2) : full.yaml.trimEnd());
  return 0;
}

export async function deleteWorkflow({ rest, client, need, print }: CommandContext) {
  need(1, "delete <workflow>");
  const workflow = await resolveWorkflow(client, rest[0]);
  await client.del(`/v1/workflows/${workflow.id}`);
  print(`Deleted ${workflow.name}`, { deleted: workflow.id });
  return 0;
}

export async function setEnabled({ cmd, rest, client, need, print }: CommandContext) {
  need(1, `${cmd} <workflow>`);
  const workflow = await resolveWorkflow(client, rest[0]);
  await client.post(`/v1/workflows/${workflow.id}/${cmd}`);
  print(`${cmd === "enable" ? "Enabled" : "Disabled"} ${workflow.name}`, { id: workflow.id, enabled: cmd === "enable" });
  return 0;
}

export async function schedules({ io, json, client, print }: CommandContext) {
  const s = await client.get<ScheduleView[]>("/v1/schedules");
  if (!s.length && !json) { io.out(c.dim("No schedule triggers.")); return 0; }
  print(table(["WORKFLOW", "TRIGGER", "CRON", "TIMEZONE", "NEXT"], s.map((x) => [x.workflowName, x.triggerId, x.cron, x.timezone, x.nextRunAt ? new Date(x.nextRunAt).toLocaleString() : c.dim("off")])), s);
  return 0;
}

function printDiagnostics(io: IO, file: string, ds: Diagnostic[], json: boolean, warningsOnly = false) {
  if (json) { io.out(JSON.stringify({ diagnostics: ds }, null, 2)); return; }
  for (const d of ds) {
    if (warningsOnly && d.severity === "error") continue;
    io.err(`${file}:${formatDiagnostic(d).replace(/^(error|warning)/, (s) => (s === "error" ? c.red(s) : c.yellow(s)))}`);
  }
}
