#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OridagClient, ClientError, pathsFor, lastLegacyMove } from "@oridag/daemon";
import { parseArgs, Exit, EXIT, type IO, type CommandContext } from "./args.js";
import { c } from "./format.js";
import * as daemon from "./daemon.js";
import * as workflows from "./workflows.js";
import * as runs from "./runs.js";

export { EXIT, parseArgs };

const HELP = `oridag — run local workflows of coding-agent steps

Usage: oridag <command> [options]

Daemon
  start                     Start the background daemon (if not running)
  stop                      Stop the daemon
  status                    Show daemon status
  daemon                    Run the daemon in the foreground
  doctor                    Check harness CLIs (Claude Code, Codex, Kiro) and their sign-in
  service install|uninstall|print   Manage the login service (launchd / systemd)
  ui [--port N] [--no-open] Open the web UI on 127.0.0.1
  settings                  Show settings
  settings set <key> <value> | unset <key>   Change one (e.g. defaults.workingDirectory)

Workflows
  validate <file>           Validate a workflow YAML file (no daemon needed)
  apply -f <file> [--dir PATH]   Create or update a workflow from YAML. --dir sets its
                            project folder on this machine (the file is left as is)
  workflows                 List workflows
  export <workflow>         Print a workflow's YAML
  delete <workflow>         Delete a workflow
  enable|disable <workflow> Turn schedules on or off for a workflow
  schedules                 List schedule triggers and their next run

Runs
  run <workflow> [--request-id ID] [--wait]
  runs [--workflow W] [--status S] [--limit N]
  show <run>                Show a run and its steps
  cancel|pause|resume <run>
  retry <run> <step>        Re-run a failed step and its skipped dependants
  task <run>                Print the run's TASK.md
  logs <run> [step] [-f]    Show a step's transcript (default: latest step)

Interventions
  inbox                     List open approvals, questions and automatic waits
  approve <id> | deny <id>  Allow or deny a live permission request
  approve <id> | deny <id> --message "<feedback>"
                            Approve work or request changes
  answer <id> <text>        Answer a question
  check <id>                Check a waiting step now (optional)

Global options: --json, --socket PATH, --data-dir PATH
Exit codes: 0 ok, 1 error, 2 usage, 3 invalid, 4 not found, 5 conflict, 6 daemon unavailable, 7 run did not succeed, 75 already running`;

export async function main(argv: string[], io: IO = { out: console.log, err: console.error }): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.err((error as Error).message);
    return EXIT.usage;
  }
  const [cmd, ...rest] = args._;
  if (!cmd || cmd === "help" || args.flags.help) {
    io.out(HELP);
    return EXIT.ok;
  }

  try {
    const paths = pathsFor(args.flags["data-dir"]);
    const moved = lastLegacyMove();
    if (moved.status === "moved") io.err(`Moved Oridag's data from ${moved.from} to ${moved.to}`);
    if (moved.status === "conflict") io.err(`${c.yellow("!")} Oridag data exists in both ${moved.from} and ${moved.to}. Using ${moved.to}; the other folder was left alone.`);
    const client = new OridagClient(args.flags.socket ?? paths.socket);
    const json = !!args.flags.json;
    const context: CommandContext = {
      cmd, rest, flags: args.flags, io, json, client, paths,
      print: (human, data) => io.out(json && data !== undefined ? JSON.stringify(data, null, 2) : human),
      need(count, usage) {
        if (rest.length < count) throw new Exit(EXIT.usage, `usage: oridag ${usage}`);
      },
    };
    switch (cmd) {
      case "daemon": return await daemon.foreground(context);
      case "start": return await daemon.start(context);
      case "stop": return await daemon.stop(context);
      case "status": return await daemon.status(context);
      case "doctor": return await daemon.doctor(context);
      case "settings": return await daemon.settings(context);
      case "service": return await daemon.service(context);
      case "ui": return await daemon.ui(context);
      case "validate": return await workflows.validate(context);
      case "apply": return await workflows.apply(context);
      case "workflows": case "wf": case "ls": return await workflows.list(context);
      case "export": return await workflows.exportWorkflow(context);
      case "delete": return await workflows.deleteWorkflow(context);
      case "enable": case "disable": return await workflows.setEnabled(context);
      case "schedules": return await workflows.schedules(context);
      case "run": return await runs.start(context);
      case "runs": return await runs.list(context);
      case "show": return await runs.show(context);
      case "cancel": case "pause": case "resume": return await runs.control(context);
      case "retry": return await runs.retry(context);
      case "task": return await runs.task(context);
      case "logs": return await runs.logs(context);
      case "inbox": case "interventions": return await runs.inbox(context);
      case "approve": case "deny": case "answer": case "check": return await runs.respond(context);
      default:
        io.err(`unknown command '${cmd}'. Run 'oridag help'.`);
        return EXIT.usage;
    }
  } catch (e) {
    if (e instanceof Exit) { if (e.message) io.err(e.message); return e.code; }
    if (e instanceof ClientError) {
      io.err(c.red(`error: ${e.message}`));
      if (e.code === "unavailable") { io.err(c.dim("Start it with `oridag start` (or install the service: `oridag service install`).")); return EXIT.unavailable; }
      return e.status === 404 ? EXIT.notFound : e.status === 409 ? EXIT.conflict : e.status === 422 || e.status === 400 ? EXIT.invalid : EXIT.error;
    }
    io.err(c.red(`error: ${(e as Error).message}`));
    return EXIT.error;
  }
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked || process.argv[1]?.endsWith("/oridag")) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
