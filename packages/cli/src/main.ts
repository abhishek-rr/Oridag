#!/usr/bin/env node
import { readFileSync, existsSync, openSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWorkflowYaml, formatDiagnostic, hasErrors, setYamlValue, type Diagnostic } from "@oridag/schema";
import { OridagClient, ClientError, pathsFor, lastLegacyMove, legacyDataDir, startDaemon, AlreadyRunningError, installService, uninstallService, serviceFile, lingerEnabled } from "@oridag/daemon";
import { startUiServer } from "./ui-server.js";
import { c, fmtAgo, fmtDur, statusIcon, table } from "./format.js";

export const EXIT = { ok: 0, error: 1, usage: 2, invalid: 3, notFound: 4, conflict: 5, unavailable: 6, runFailed: 7, alreadyRunning: 75 } as const;

class Exit extends Error { constructor(public code: number, msg?: string) { super(msg); } }

interface Args { _: string[]; flags: Record<string, string | boolean | string[]> }
export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  const multi = new Set(["input", "i"]);
  const bool = new Set(["json", "wait", "w", "follow", "f", "help", "h", "yes", "dry-run", "no-open", "safe-mode", "all"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--") || (a.startsWith("-") && a.length === 2 && isNaN(Number(a)))) {
      let [k, v] = a.replace(/^--?/, "").split(/=(.*)/s, 2) as [string, string | undefined];
      if (v === undefined && !bool.has(k)) {
        v = argv[i + 1];
        if (v === undefined) throw new Exit(EXIT.usage, `--${k} needs a value`);
        i++;
      }
      const val: string | boolean = v ?? true;
      if (multi.has(k)) out.flags[k] = [...((out.flags[k] as string[]) ?? []), String(val)];
      else out.flags[k] = val;
    } else out._.push(a);
  }
  return out;
}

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
  run <workflow> [-i key=value]... [--request-id ID] [--wait]
  runs [--workflow W] [--status S] [--limit N]
  show <run>                Show a run and its steps
  cancel|pause|resume <run>
  retry <run> <step>        Re-run a failed step (and what it blocked)
  task <run>                Print the run's TASK.md
  logs <run> [step] [-f]    Show a step's transcript (default: latest step)

Interventions
  inbox                     List open approvals and questions
  approve <id> | deny <id> | answer <id> <text>

Global options: --json, --socket PATH, --data-dir PATH
Exit codes: 0 ok, 1 error, 2 usage, 3 invalid, 4 not found, 5 conflict, 6 daemon unavailable, 7 run did not succeed, 75 already running`;

export async function main(argv: string[], io: { out: (s: string) => void; err: (s: string) => void } = { out: (s) => console.log(s), err: (s) => console.error(s) }): Promise<number> {
  let args: Args;
  try { args = parseArgs(argv); } catch (e) { io.err((e as Error).message); return EXIT.usage; }
  const [cmd, ...rest] = args._;
  const json = !!args.flags.json;
  const dataDir = args.flags["data-dir"] as string | undefined;
  const paths = pathsFor(dataDir);
  const moved = lastLegacyMove();
  if (moved.status === "moved") io.err(`Moved Oridag's data from ${moved.from} to ${moved.to}`);
  if (moved.status === "conflict") io.err(`${c.yellow("!")} Oridag data exists in both ${moved.from} and ${moved.to}. Using ${moved.to}; the other folder was left alone.`);
  const socket = (args.flags.socket as string | undefined) ?? paths.socket;
  const client = new OridagClient(socket);
  const print = (human: string, data?: unknown) => io.out(json && data !== undefined ? JSON.stringify(data, null, 2) : human);
  const need = (n: number, usage: string) => { if (rest.length < n) throw new Exit(EXIT.usage, `usage: oridag ${usage}`); };

  const resolveWorkflow = async (ref: string) => {
    const all = await client.get<any[]>("/v1/workflows");
    const exact = all.find((w) => w.id === ref) ?? all.find((w) => w.name.toLowerCase() === ref.toLowerCase());
    if (exact) return exact;
    const pre = all.filter((w) => w.id.startsWith(ref) || w.name.toLowerCase().startsWith(ref.toLowerCase()));
    if (pre.length === 1) return pre[0];
    if (pre.length > 1) throw new Exit(EXIT.usage, `'${ref}' matches several workflows: ${pre.map((w) => w.name).join(", ")}`);
    throw new Exit(EXIT.notFound, `no workflow '${ref}'`);
  };
  const resolveRun = async (ref: string) => {
    if (ref === "last" || ref === "latest") {
      const r = await client.get<any[]>("/v1/runs?limit=1");
      if (!r.length) throw new Exit(EXIT.notFound, "no runs yet");
      return r[0].id as string;
    }
    if (ref.startsWith("run_")) return ref;
    const r = await client.get<any[]>("/v1/runs?limit=500");
    const m = r.filter((x) => x.id.endsWith(ref) || x.id.toLowerCase().includes(ref.toLowerCase()));
    if (m.length === 1) return m[0].id as string;
    throw new Exit(m.length ? EXIT.usage : EXIT.notFound, m.length ? `'${ref}' matches several runs` : `no run '${ref}'`);
  };

  try {
    switch (cmd) {
      case undefined: case "help": case "--help":
        io.out(HELP); return 0;

      case "daemon": {
        try {
          const d = await startDaemon({ dataDir, socket, safeMode: args.flags["safe-mode"] ? true : undefined });
          const stop = () => void d.stop().then(() => process.exit(0));
          process.on("SIGTERM", stop); process.on("SIGINT", stop);
          await new Promise(() => {});
        } catch (e) {
          if (e instanceof AlreadyRunningError) { io.err(e.message); return EXIT.alreadyRunning; }
          throw e;
        }
        return 0;
      }

      case "start": {
        try { const h = await client.get("/v1/health"); print(`oridagd already running (pid ${h.pid})`, h); return 0; } catch { /* start it */ }
        const main = fileURLToPath(new URL("../../daemon/dist/main.js", import.meta.url));
        if (!existsSync(main)) throw new Exit(EXIT.error, `daemon entry not found at ${main}; run pnpm build`);
        mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
        const log = openSync(join(paths.logsDir, "daemon.log"), "a", 0o600);
        const child = spawn(process.execPath, [main, "--data-dir", paths.dataDir, ...(args.flags.socket ? ["--socket", socket] : [])], { detached: true, stdio: ["ignore", log, log] });
        child.unref();
        for (let i = 0; i < 100; i++) {
          await new Promise((r) => setTimeout(r, 100));
          try { const h = await client.get("/v1/health"); print(`oridagd started (pid ${h.pid})${h.safeMode ? c.yellow(" — safe mode") : ""}`, h); return 0; } catch { /* wait */ }
        }
        throw new Exit(EXIT.unavailable, `daemon did not start; see ${join(paths.logsDir, "daemon.log")}`);
      }

      case "stop": {
        await client.post("/v1/shutdown");
        for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 100)); try { await client.get("/v1/health"); } catch { print("oridagd stopped", { stopped: true }); return 0; } }
        throw new Exit(EXIT.error, "daemon did not stop in time");
      }

      case "status": {
        const h = await client.get("/v1/health");
        const runs = await client.get<any[]>("/v1/runs?status=active");
        const inbox = await client.get<any[]>("/v1/interventions?status=open");
        print([
          `${c.green("●")} oridagd ${h.version} · pid ${h.pid} · up ${fmtDur(Date.now() - h.startedAt)}${h.safeMode ? c.yellow(" · SAFE MODE (no runs start; `oridag status --json` / UI to exit)") : ""}`,
          `  ${runs.length} active run(s), ${h.activeAttempts} step(s) running, ${inbox.length} waiting for you`,
          `  socket ${socket}`,
        ].join("\n"), { ...h, activeRuns: runs.length, openInterventions: inbox.length });
        return 0;
      }

      case "doctor": {
        const d = await client.get<any[]>("/v1/harnesses");
        const signin = (x: any) => !x.available || !x.auth ? "" :
          x.auth.state === "signed_in" ? `\n    ${c.dim(`signed in${x.auth.method ? ` (${x.auth.method})` : ""}`)}` :
          x.auth.state === "signed_out" ? `\n    ${c.yellow("! not signed in")} — run ${c.bold(x.login?.command ?? "its login command")} to sign in` :
          `\n    ${c.dim(`sign-in not checked: ${x.auth.detail ?? "unknown"}`)}`;
        const mark = (x: any) => !x.available ? c.red("✗") : x.auth?.state === "signed_out" ? c.yellow("!") : c.green("✓");
        print(d.map((x) => `${mark(x)} ${x.harness.padEnd(12)} ${x.available ? `${x.version ?? ""}  ${c.dim(x.path ?? "")}${signin(x)}` : `${x.problem}${x.hint ? `\n    ${c.dim(x.hint)}` : ""}`}`).join("\n"), d);
        if (!json) io.out(c.dim(`data         ${paths.dataDir}`));
        // A service installed before the data folder moved still names the old folder in its config.
        try {
          if (readFileSync(serviceFile(), "utf8").includes(legacyDataDir()))
            io.err(`${c.yellow("!")} The background service still uses the old data folder. Run ${c.bold("oridag service install")} again.`);
        } catch { /* no service installed */ }
        return d.some((x) => x.available && x.auth?.state !== "signed_out") ? 0 : EXIT.error;
      }

      case "settings": {
        const sub = rest[0];
        const cur = await client.get<Record<string, any>>("/v1/settings");
        if (!sub || sub === "get") {
          const keys = flatten(cur);
          const pick = rest[1];
          if (pick) { if (!(pick in keys)) throw new Exit(EXIT.notFound, `no setting ${pick} (set: ${Object.keys(keys).join(", ")})`); print(String(keys[pick]), { [pick]: keys[pick] }); return 0; }
          const shownKeys = [...new Set([...SETTING_KEYS, ...Object.keys(keys)])];
          print(table(["KEY", "VALUE"], shownKeys.map((k) => [k, k in keys ? String(keys[k]) : c.dim("not set")])) +
            (cur.defaults?.workingDirectory ? "" : `\n${c.dim("No default project folder: steps without one work in a fresh folder for each run.")}`), cur);
          return 0;
        }
        const key = rest[1];
        if ((sub !== "set" && sub !== "unset") || !key || (sub === "set" && rest[2] === undefined)) throw new Exit(EXIT.usage, `usage: oridag settings set <key> <value> | unset <key>\nkeys: ${SETTING_KEYS.join(", ")}, harnessPaths.<harness>`);
        if (!SETTING_KEYS.includes(key) && !/^harnessPaths\.[a-z-]+$/.test(key)) throw new Exit(EXIT.usage, `unknown setting ${key}\nkeys: ${SETTING_KEYS.join(", ")}, harnessPaths.<harness>`);
        const parts = key.split(".");
        if (sub === "unset" && parts.length === 1) throw new Exit(EXIT.usage, `${key} can't be unset; set a value instead`);
        let value: unknown = rest.slice(2).join(" ");
        if (sub === "set" && ["maxConcurrent", "perHarness"].includes(key)) value = Number(value);
        if (sub === "set" && (key === "defaults.workingDirectory" || key.startsWith("harnessPaths."))) value = resolve(String(value));
        const next = structuredClone(cur);
        let o = next;
        for (const k of parts.slice(0, -1)) o = o[k] ??= {};
        if (sub === "unset") delete o[parts[parts.length - 1]]; else o[parts[parts.length - 1]] = value;
        const saved = await client.put<Record<string, any>>("/v1/settings", next);
        const after = flatten(saved)[key];
        print(sub === "unset" ? `Unset ${key}` : `${key} = ${after}`, saved);
        if (key === "defaults.workingDirectory" && sub === "set" && !existsSync(String(after))) io.err(`${c.yellow("!")} ${after} does not exist on this machine`);
        return 0;
      }

      case "service": {
        const sub = rest[0];
        const daemonMain = fileURLToPath(new URL("../../daemon/dist/main.js", import.meta.url));
        const spec = { node: process.execPath, script: daemonMain, dataDir: paths.dataDir, path: process.env.PATH ?? "/usr/bin:/bin" };
        if (sub === "print") { io.out(installService(spec, { dryRun: true }).content); return 0; }
        if (sub === "install") {
          const r = installService(spec);
          const linger = lingerEnabled();
          print(r.activated ? `Installed and started: ${r.file}` : `Wrote ${r.file}; activate it with ${process.platform === "darwin" ? "launchctl bootstrap" : "systemctl --user enable --now oridag.service"}`, { ...r, linger });
          if (linger === false && !json) io.err(`${c.yellow("!")} systemd stops your services when you log out, so Oridag would stop when this session ends.\n  To keep it running (on a server, for example): ${c.bold(`sudo loginctl enable-linger ${process.env.USER ?? "$USER"}`)}`);
          return 0;
        }
        if (sub === "uninstall") { const r = uninstallService(); print(r.removed ? `Removed ${r.file}` : `Not installed (${serviceFile()})`, r); return 0; }
        throw new Exit(EXIT.usage, "usage: oridag service install|uninstall|print");
      }

      case "ui": {
        await client.get("/v1/health");
        const port = args.flags.port ? Number(args.flags.port) : 0;
        const srv = await startUiServer({ socket, port });
        io.out(`Oridag UI: ${srv.url}\n(Ctrl-C to stop)`);
        if (!args.flags["no-open"]) {
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          try { spawn(opener, [srv.url], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* headless */ }
        }
        await new Promise(() => {});
        return 0;
      }

      case "validate": {
        need(1, "validate <file>");
        const file = resolve(rest[0]);
        if (!existsSync(file)) throw new Exit(EXIT.notFound, `no such file: ${rest[0]}`);
        const r = parseWorkflowYaml(readFileSync(file, "utf8"));
        printDiagnostics(io, rest[0], r.diagnostics, json);
        if (hasErrors(r.diagnostics)) return EXIT.invalid;
        if (!json) io.out(c.green(`✓ ${rest[0]} is valid`) + c.dim(` (${Object.keys(r.workflow!.steps).length} step${Object.keys(r.workflow!.steps).length === 1 ? "" : "s"})`));
        return 0;
      }

      case "apply": {
        const f = typeof args.flags.file === "string" ? args.flags.file : rest[0];
        if (!f || typeof f !== "string") throw new Exit(EXIT.usage, "usage: oridag apply -f <file>");
        if (!existsSync(f)) throw new Exit(EXIT.notFound, `no such file: ${f}`);
        let yaml = readFileSync(f, "utf8");
        if (args.flags.dir !== undefined) {
          if (typeof args.flags.dir !== "string" || !args.flags.dir) throw new Exit(EXIT.usage, "usage: oridag apply -f <file> --dir <project folder>");
          const dir = resolve(args.flags.dir);
          if (!existsSync(dir)) throw new Exit(EXIT.notFound, `no such folder: ${dir}`);
          try { yaml = setYamlValue(yaml, ["defaults", "workingDirectory"], dir); } catch { /* not YAML; the parse below reports it */ }
        }
        const local = parseWorkflowYaml(yaml);
        if (hasErrors(local.diagnostics)) { printDiagnostics(io, f, local.diagnostics, json); return EXIT.invalid; }
        const def = local.workflow!;
        const all = await client.get<any[]>("/v1/workflows");
        const existing = all.find((w) => (def.metadata.id && w.id === def.metadata.id) || (!def.metadata.id && w.name === def.metadata.name));
        try {
          const r = existing
            ? await client.put(`/v1/workflows/${existing.id}`, { yaml }, { "if-match": existing.revision.id })
            : await client.post("/v1/workflows", { yaml });
          const changed = !existing || existing.revision.id !== r.workflow.revision.id;
          print(`${existing ? (changed ? "Updated" : "Unchanged") : "Created"} ${r.workflow.name} (${r.workflow.id}) · revision ${r.workflow.revision.seq}`, r.workflow);
          printDiagnostics(io, f, r.diagnostics, false, true);
        } catch (e) {
          if (e instanceof ClientError && e.status === 422 && Array.isArray(e.details)) { printDiagnostics(io, f, e.details as Diagnostic[], json); return EXIT.invalid; }
          throw e;
        }
        return 0;
      }

      case "workflows": case "wf": case "ls": {
        const all = await client.get<any[]>("/v1/workflows");
        if (!all.length && !json) { io.out(c.dim("No workflows yet. Create one with `oridag apply -f workflow.yaml`.")); return 0; }
        print(table(["NAME", "ID", "STEPS", "LAST RUN", ""], all.map((w) => [
          w.name, c.dim(w.id), String(Object.keys(w.definition?.steps ?? {}).length),
          w.lastRun ? `${statusIcon(w.lastRun.status)} ${w.lastRun.status} ${c.dim(fmtAgo(w.lastRun.createdAt))}` : c.dim("never"),
          w.enabled ? "" : c.dim("disabled"),
        ])), all);
        return 0;
      }

      case "export": { need(1, "export <workflow>"); const w = await resolveWorkflow(rest[0]); const full = await client.get(`/v1/workflows/${w.id}`); io.out(json ? JSON.stringify(full.definition, null, 2) : full.yaml.trimEnd()); return 0; }
      case "delete": { need(1, "delete <workflow>"); const w = await resolveWorkflow(rest[0]); await client.del(`/v1/workflows/${w.id}`); print(`Deleted ${w.name}`, { deleted: w.id }); return 0; }
      case "enable": case "disable": { need(1, `${cmd} <workflow>`); const w = await resolveWorkflow(rest[0]); await client.post(`/v1/workflows/${w.id}/${cmd}`); print(`${cmd === "enable" ? "Enabled" : "Disabled"} ${w.name}`, { id: w.id, enabled: cmd === "enable" }); return 0; }

      case "schedules": {
        const s = await client.get<any[]>("/v1/schedules");
        if (!s.length && !json) { io.out(c.dim("No schedule triggers.")); return 0; }
        print(table(["WORKFLOW", "TRIGGER", "CRON", "TIMEZONE", "NEXT"], s.map((x) => [x.workflowName, x.triggerId, x.cron, x.timezone, x.nextRunAt ? new Date(x.nextRunAt).toLocaleString() : c.dim("off")])), s);
        return 0;
      }

      case "run": {
        need(1, "run <workflow> [-i key=value]");
        const w = await resolveWorkflow(rest[0]);
        const inputs: Record<string, string> = {};
        for (const kv of [...((args.flags.input as string[]) ?? []), ...((args.flags.i as string[]) ?? [])]) {
          const i = kv.indexOf("=");
          if (i < 1) throw new Exit(EXIT.usage, `input must be key=value: ${kv}`);
          inputs[kv.slice(0, i)] = kv.slice(i + 1);
        }
        let r;
        try { r = await client.post(`/v1/workflows/${w.id}/runs`, { inputs, requestId: args.flags["request-id"], triggerId: args.flags.trigger }); }
        catch (e) { if (e instanceof ClientError && e.code === "invalid_inputs") throw new Exit(EXIT.invalid, e.message); throw e; }
        if (!json || !(args.flags.wait || args.flags.w)) print(`${r.deduped ? "Existing run" : "Started"} ${r.run.id} · ${w.name}`, r);
        if (!(args.flags.wait || args.flags.w)) return 0;
        const final = await waitRun(client, r.run.id, json ? () => {} : (s) => io.out(s));
        if (json) io.out(JSON.stringify(final, null, 2));
        return final.status === "succeeded" ? 0 : EXIT.runFailed;
      }

      case "runs": {
        const qs = new URLSearchParams();
        if (args.flags.workflow) qs.set("workflowId", (await resolveWorkflow(String(args.flags.workflow))).id);
        if (args.flags.status) qs.set("status", String(args.flags.status));
        qs.set("limit", String(args.flags.limit ?? 20));
        const runs = await client.get<any[]>(`/v1/runs?${qs}`);
        if (!runs.length && !json) { io.out(c.dim("No runs.")); return 0; }
        print(table(["RUN", "WORKFLOW", "STATUS", "STARTED", "DURATION", "TRIGGER"], runs.map((r) => [
          r.id, r.workflowName, `${statusIcon(r.status)} ${r.status}${r.openInterventions ? c.yellow(` (${r.openInterventions} waiting)`) : ""}`,
          fmtAgo(r.createdAt), fmtDur((r.endedAt ?? Date.now()) - r.createdAt), r.triggerType,
        ])), runs);
        return 0;
      }

      case "show": {
        need(1, "show <run>");
        const r = await client.get(`/v1/runs/${await resolveRun(rest[0])}`);
        if (json) { io.out(JSON.stringify(r, null, 2)); return 0; }
        io.out(`${statusIcon(r.status)} ${c.bold(r.workflowName)} ${c.dim(r.id)}\n  ${r.status} · started ${fmtAgo(r.createdAt)} · ${fmtDur((r.endedAt ?? Date.now()) - r.createdAt)}${r.error ? `\n  ${c.red(r.error)}` : ""}`);
        io.out(table(["STEP", "HARNESS", "STATUS", "ATTEMPTS", "DURATION", ""], r.steps.map((s: any) => [
          s.name, s.harness, `${statusIcon(s.status)} ${s.status}${s.held ? c.yellow(" (held)") : ""}`, String(s.attemptCount),
          s.startedAt ? fmtDur((s.endedAt ?? Date.now()) - s.startedAt) : "", s.error ? c.dim(s.error.slice(0, 60)) : (s.nativeCommand ? c.dim(s.nativeCommand) : ""),
        ])));
        return 0;
      }

      case "cancel": case "pause": case "resume": {
        need(1, `${cmd} <run>`);
        const r = await client.post(`/v1/runs/${await resolveRun(rest[0])}/${cmd}`);
        print(`${r.id}: ${r.status}`, r);
        return 0;
      }

      case "retry": {
        need(2, "retry <run> <step>");
        const r = await client.post(`/v1/runs/${await resolveRun(rest[0])}/steps/${encodeURIComponent(rest[1])}/retry`);
        print(`Retrying ${rest[1]} in ${r.id}`, r);
        return 0;
      }

      case "task": {
        need(1, "task <run>");
        const t = await client.get(`/v1/runs/${await resolveRun(rest[0])}/task`);
        io.out(json ? JSON.stringify(t, null, 2) : t.content.trimEnd());
        return 0;
      }

      case "logs": {
        need(1, "logs <run> [step]");
        const runId = await resolveRun(rest[0]);
        const r = await client.get(`/v1/runs/${runId}`);
        const steps = r.steps.filter((s: any) => s.attempts.length);
        const step = rest[1] ? r.steps.find((s: any) => s.stepId === rest[1]) : steps.sort((a: any, b: any) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
        if (!step) throw new Exit(EXIT.notFound, rest[1] ? `no step '${rest[1]}'` : "no step has run yet");
        const att = step.attempts[step.attempts.length - 1];
        if (!att) { io.out(c.dim("This step has not started.")); return 0; }
        const evs = await client.get<any[]>(`/v1/attempts/${att.id}/events`);
        const line = (ev: any) => (json ? JSON.stringify(ev) : fmtEvent(ev));
        for (const ev of evs) io.out(line(ev));
        if (args.flags.follow || args.flags.f) {
          await new Promise<void>((res) => {
            const stop = client.events((e) => {
              if (e.event === "attempt.output" && e.data.data.attemptId === att.id) io.out(line(e.data.data.event));
              if (e.event === "attempt.updated" && e.data.data.attemptId === att.id && !["launching", "running"].includes(String(e.data.data.status))) { stop(); res(); }
            }, { runId });
          });
        }
        return 0;
      }

      case "inbox": case "interventions": {
        const list = await client.get<any[]>("/v1/interventions?status=open");
        if (!list.length && !json) { io.out(c.dim("Nothing is waiting for you.")); return 0; }
        print(list.map((i) => `${c.yellow("?")} ${c.bold(i.title)}\n  ${c.dim(`${i.id} · ${i.workflowName} › ${i.stepId} · ${fmtAgo(i.createdAt)}`)}\n  ${i.kind === "question" ? `oridag answer ${i.id} "<text>"` : `oridag approve ${i.id}   |   oridag deny ${i.id}`}`).join("\n\n"), list);
        return 0;
      }

      case "approve": case "deny": case "answer": {
        need(cmd === "answer" ? 2 : 1, cmd === "answer" ? "answer <id> <text>" : `${cmd} <id>`);
        const body = cmd === "answer" ? { decision: "answer", text: rest.slice(1).join(" ") } : { decision: cmd === "approve" ? "allow" : "deny", text: args.flags.message };
        const r = await client.post(`/v1/interventions/${rest[0]}/respond`, body);
        print(`${cmd === "approve" ? "Approved" : cmd === "deny" ? "Denied" : "Answered"}: ${r.title}`, r);
        return 0;
      }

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

const SETTING_KEYS = ["defaults.workingDirectory", "defaults.harness", "defaults.timeout", "defaults.idleTimeout", "defaults.interventionTimeout", "maxConcurrent", "perHarness"];

/** Settings as dotted keys, for display. */
function flatten(o: Record<string, any>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatten(v, `${prefix}${k}.`));
    else if (v !== undefined) out[prefix + k] = v;
  }
  return out;
}

function printDiagnostics(io: { out: (s: string) => void; err: (s: string) => void }, file: string, ds: Diagnostic[], json: boolean, warningsOnly = false) {
  if (json) { io.out(JSON.stringify({ diagnostics: ds }, null, 2)); return; }
  for (const d of ds) {
    if (warningsOnly && d.severity === "error") continue;
    io.err(`${file}:${formatDiagnostic(d).replace(/^(error|warning)/, (s) => (s === "error" ? c.red(s) : c.yellow(s)))}`);
  }
}

function fmtEvent(ev: any): string {
  const t = c.dim(new Date(ev.ts).toLocaleTimeString());
  switch (ev.kind) {
    case "tool": return `${t} ${c.cyan("⚙")} ${ev.text}`;
    case "status": return `${t} ${c.dim("·")} ${c.dim(ev.text)}`;
    case "stderr": return `${t} ${c.red("!")} ${c.dim(ev.text)}`;
    default: return `${t}   ${ev.text}`;
  }
}

async function waitRun(client: OridagClient, runId: string, log: (s: string) => void) {
  const seen = new Map<string, string>();
  for (;;) {
    const r = await client.get(`/v1/runs/${runId}`);
    for (const s of r.steps) {
      if (seen.get(s.stepId) !== s.status) {
        seen.set(s.stepId, s.status);
        if (s.status !== "waiting_deps") log(`  ${statusIcon(s.status)} ${s.name}: ${s.status}${s.error ? c.dim(` — ${s.error}`) : ""}`);
      }
    }
    if (["succeeded", "failed", "canceled", "interrupted"].includes(r.status)) {
      log(`${statusIcon(r.status)} run ${r.status}${r.error ? `: ${r.error}` : ""}`);
      return r;
    }
    if (r.openInterventions) {
      const key = `iv${r.openInterventions}`;
      if (!seen.has(key)) { seen.set(key, "1"); log(c.yellow(`  ? waiting for you — run 'oridag inbox'`)); }
    }
    await new Promise((res) => setTimeout(res, 500));
  }
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked || process.argv[1]?.endsWith("/oridag")) {
  main(process.argv.slice(2)).then((code) => { if (code !== 0 || !["daemon", "ui"].includes(process.argv[2])) process.exit(code); });
}
void dirname;
