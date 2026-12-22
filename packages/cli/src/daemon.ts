import { readFileSync, existsSync, openSync, closeSync, mkdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { HealthView, Intervention, SettingsView } from "@oridag/schema";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { legacyDataDir, startDaemon, AlreadyRunningError, installService, uninstallService, serviceFile, lingerEnabled, type Detection } from "@oridag/daemon";
import { startUiServer } from "./ui-server.js";
import { c, fmtDur, table } from "./format.js";
import { Exit, EXIT, type CommandContext } from "./args.js";

export async function foreground({ flags, io, client, paths }: CommandContext) {
  try {
    const daemon = await startDaemon({ dataDir: paths.dataDir, socket: client.socket, safeMode: flags["safe-mode"] ? true : undefined });
    const stop = () => void daemon.stop().then(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    await new Promise(() => {});
  } catch (e) {
    if (e instanceof AlreadyRunningError) { io.err(e.message); return EXIT.alreadyRunning; }
    throw e;
  }
  return 0;
}

export async function start({ flags, client, paths, print }: CommandContext) {
  try {
    const health = await client.get<HealthView>("/v1/health");
    print(`oridagd already running (pid ${health.pid})`, health);
    return EXIT.ok;
  } catch { /* Start the daemon below. */ }
  const main = fileURLToPath(new URL("../../daemon/dist/main.js", import.meta.url));
  if (!existsSync(main)) throw new Exit(EXIT.error, `daemon entry not found at ${main}; run pnpm build`);
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  const log = openSync(join(paths.logsDir, "daemon.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, [main, "--data-dir", paths.dataDir, ...(flags.socket ? ["--socket", flags.socket] : [])], {
      detached: true, stdio: ["ignore", log, log],
    });
    await once(child, "spawn");
    child.unref();
  } finally {
    closeSync(log);
  }
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      const health = await client.get<HealthView>("/v1/health");
      print(`oridagd started (pid ${health.pid})${health.safeMode ? c.yellow(" — safe mode") : ""}`, health);
      return EXIT.ok;
    } catch { /* Keep polling until ready. */ }
  }
  throw new Exit(EXIT.unavailable, `daemon did not start; see ${join(paths.logsDir, "daemon.log")}`);
}

export async function stop({ client, print }: CommandContext) {
  await client.post("/v1/shutdown");
  for (let i = 0; i < 100; i++) {
    await delay(100);
    try {
      await client.get("/v1/health");
    } catch {
      print("oridagd stopped", { stopped: true });
      return EXIT.ok;
    }
  }
  throw new Exit(EXIT.error, "daemon did not stop in time");
}

export async function status({ client, print }: CommandContext) {
  const health = await client.get<HealthView & { startedAt: number; activeAttempts: number }>("/v1/health");
  const runs = await client.get<unknown[]>("/v1/runs?status=active");
  const inbox = await client.get<Intervention[]>("/v1/interventions?status=open");
  const message = health.restartRequired ? "storage failure, restart required" : "steps paused, resume in Settings";
  const mode = health.safeMode ? c.yellow(` · SAFE MODE (${message})`) : "";
  print([
    `${c.green("●")} oridagd ${health.version} · pid ${health.pid} · up ${fmtDur(Date.now() - health.startedAt)}${mode}`,
    `  ${runs.length} active run(s), ${health.activeAttempts} step(s) running, ${inbox.length} in inbox`,
    `  socket ${client.socket}`,
  ].join("\n"), { ...health, activeRuns: runs.length, openInterventions: inbox.filter(item => item.kind !== "waiting").length });
  return 0;
}

export async function doctor({ io, json, client, paths, print }: CommandContext) {
  const detections = await client.get<Detection[]>("/v1/harnesses");
  const signin = (x: Detection) => !x.available || !x.auth ? "" :
    x.auth.state === "signed_in" ? `\n    ${c.dim(`signed in${x.auth.method ? ` (${x.auth.method})` : ""}`)}` :
    x.auth.state === "signed_out" ? `\n    ${c.yellow("! not signed in")} — run ${c.bold(x.login?.command ?? "its login command")} to sign in` :
    `\n    ${c.dim(`sign-in not checked: ${x.auth.detail ?? "unknown"}`)}`;
  const mark = (x: Detection) => !x.available ? c.red("✗") : x.auth?.state === "signed_out" ? c.yellow("!") : c.green("✓");
  print(detections.map((x) => `${mark(x)} ${x.harness.padEnd(12)} ${x.available ? `${x.version ?? ""}  ${c.dim(x.path ?? "")}${signin(x)}` : `${x.problem}${x.hint ? `\n    ${c.dim(x.hint)}` : ""}`}`).join("\n"), detections);
  if (!json) io.out(c.dim(`data         ${paths.dataDir}`));
  // A service installed before the data folder moved still names the old folder in its config.
  try {
    if (readFileSync(serviceFile(), "utf8").includes(legacyDataDir()))
      io.err(`${c.yellow("!")} The background service still uses the old data folder. Run ${c.bold("oridag service install")} again.`);
  } catch { /* no service installed */ }
  return detections.some((x) => x.available && x.auth?.state !== "signed_out") ? 0 : EXIT.error;
}

export async function settings({ rest, io, client, print }: CommandContext) {
  const sub = rest[0];
  const current = await client.get<SettingsView>("/v1/settings");
  if (!sub || sub === "get") {
    const keys = flatten(current);
    const pick = rest[1];
    if (pick) {
      if (!Object.hasOwn(keys, pick)) throw new Exit(EXIT.notFound, `no setting ${pick} (set: ${Object.keys(keys).join(", ")})`);
      print(String(keys[pick]), { [pick]: keys[pick] });
      return EXIT.ok;
    }
    const shownKeys = [...new Set([...SETTING_KEYS, ...Object.keys(keys)])];
    print(table(["KEY", "VALUE"], shownKeys.map((k) => [k, k in keys ? String(keys[k]) : c.dim("not set")])) +
      (current.defaults?.workingDirectory ? "" : `\n${c.dim("No default project folder: steps without one work in a fresh folder for each run.")}`), current);
    return 0;
  }
  const key = rest[1];
  if ((sub !== "set" && sub !== "unset") || !key || (sub === "set" && rest[2] === undefined)) throw new Exit(EXIT.usage, `usage: oridag settings set <key> <value> | unset <key>\nkeys: ${SETTING_KEYS.join(", ")}, harnessPaths.<harness>`);
  if (!SETTING_KEYS.includes(key) && !/^harnessPaths\.[a-z-]+$/.test(key)) throw new Exit(EXIT.usage, `unknown setting ${key}\nkeys: ${SETTING_KEYS.join(", ")}, harnessPaths.<harness>`);
  const [group, setting] = key.split(".");
  const raw = rest.slice(2).join(" ");
  let patch: object;
  if (group === "defaults" || group === "harnessPaths") {
    // The daemon replaces an entire supplied group. Preserve its other keys.
    const values: Record<string, unknown> = { ...current[group] };
    if (sub === "unset") delete values[setting];
    else values[setting] = group === "harnessPaths" || setting === "workingDirectory" ? resolve(raw) : raw;
    patch = { [group]: values };
  } else {
    if (sub === "unset") throw new Exit(EXIT.usage, `${key} can't be unset; set a value instead`);
    patch = { [key]: Number(raw) };
  }
  const saved = await client.put<SettingsView>("/v1/settings", patch);
  const after = flatten(saved)[key];
  print(sub === "unset" ? `Unset ${key}` : `${key} = ${after}`, saved);
  if (key === "defaults.workingDirectory" && sub === "set" && !existsSync(String(after))) io.err(`${c.yellow("!")} ${after} does not exist on this machine`);
  return 0;
}

export async function service({ rest, io, json, paths, print }: CommandContext) {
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

export async function ui({ flags, io, client }: CommandContext) {
  const port = Number(flags.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Exit(EXIT.usage, "--port must be between 0 and 65535");
  await client.get("/v1/health");
  const srv = await startUiServer({ socket: client.socket, port });
  io.out(`Oridag UI: ${srv.url}\n(Ctrl-C to stop)`);
  if (!flags["no-open"]) {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    try { spawn(opener, [srv.url], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch { /* headless */ }
  }
  await new Promise(() => {});
  return 0;
}

const SETTING_KEYS = ["defaults.workingDirectory", "defaults.harness", "defaults.timeout", "defaults.idleTimeout", "defaults.interventionTimeout", "maxConcurrent", "perHarness"];

/** Settings as dotted keys, for display. */
function flatten(settings: object, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(settings)) {
    if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, flatten(v, `${prefix}${k}.`));
    else if (v !== undefined) out[prefix + k] = v;
  }
  return out;
}
