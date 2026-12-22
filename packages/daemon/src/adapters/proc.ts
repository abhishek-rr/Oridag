import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable } from "node:stream";

interface ProcessExit { code: number | null; signal: NodeJS.Signals | null; error?: Error }

export interface Spawned {
  child: ChildProcess;
  exited: Promise<ProcessExit>;
  write(s: string): void;
  kill(): Promise<void>;
}

/** Find an executable on PATH (plus common install dirs a launchd/systemd PATH lacks). */
function commonBinDirs(): string[] {
  const home = process.env.HOME ?? "";
  return [
    join(home, ".local", "bin"), join(home, ".npm-global", "bin"), join(home, ".bun", "bin"),
    "/opt/homebrew/bin", "/usr/local/bin", join(home, ".claude", "local"), join(home, ".volta", "bin"),
  ];
}

/**
 * PATH for a harness process: its own folder first (a Node-based CLI installed with nvm sits next to the
 * `node` it needs), then the inherited PATH, then common install folders that a launchd/systemd service
 * or an app opened from the Finder doesn't have.
 */
export function harnessPath(bin: string): string {
  const parts = [bin.includes("/") ? dirname(bin) : "", ...(process.env.PATH ?? "").split(delimiter), ...commonBinDirs()];
  return [...new Set(parts.filter(Boolean))].join(delimiter);
}

export function which(cmd: string, extraDirs: string[] = []): string | null {
  if (cmd.includes("/")) return existsSync(cmd) ? cmd : null;
  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...extraDirs, ...commonBinDirs()];
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, cmd);
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

export function execVersion(bin: string, args = ["--version"], timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, env: { ...baseEnv(), PATH: harnessPath(bin) } }, (err, stdout, stderr) => {
      if (err && !stdout) return resolve(null);
      resolve((stdout || stderr).trim().split("\n")[0] || null);
    });
  });
}

/** Run a short status command. `code` is null when it couldn't run or timed out. Output is never logged. */
export function execStatus(bin: string, args: string[], timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, env: { ...baseEnv(), PATH: harnessPath(bin), NO_COLOR: "1" }, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: unknown; killed?: boolean }) | null;
      const code = !e ? 0 : typeof e.code === "number" && !e.killed ? e.code : null;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/**
 * Variables a Claude Code session (CLI, desktop app or SDK host) sets for the processes it starts. A daemon
 * started from inside such a session inherits them, and every `claude` it runs would then believe it is
 * a child of that session (for example, that its host refreshes the login for it). User-level settings
 * such as ANTHROPIC_API_KEY, CLAUDE_CODE_USE_BEDROCK or CLAUDE_CONFIG_DIR are kept.
 */
const SESSION_VARS = new Set([
  "CLAUDECODE", "CLAUDE_PID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_HOSTED_DESKTOP", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_TEE_SDK_STDOUT", "CLAUDE_CODE_INCLUDE_PARTIAL_MESSAGES", "CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_DIAGNOSTICS_FILE",
  "CLAUDE_AFTER_LAST_COMPACT",
]);
const SESSION_PREFIXES = ["CLAUDE_CODE_SESSION_", "CLAUDE_SESSION_", "CLAUDE_AGENT_SDK_", "CLAUDE_CODE_MESSAGING_", "CLAUDE_CODE_REMOTE", "CLAUDE_CODE_ARTIFACT_"];

export function isSessionVar(name: string): boolean {
  return SESSION_VARS.has(name) || SESSION_PREFIXES.some((p) => name.startsWith(p));
}

/** The daemon's environment without inherited session variables: the base for every harness process. */
export function baseEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !isSessionVar(k)));
}

/** Remove inherited session variables in place; returns the names removed. */
export function scrubInheritedEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed = Object.keys(env).filter(isSessionVar);
  for (const k of removed) delete env[k];
  return removed;
}

type LineHandler = (line: string) => void | Promise<void>;

/** readline decodes split UTF-8 and CRLF. Limit pending input before readline buffers it. */
export function readLines(input: Readable, onLine: LineHandler, onError: (error: Error) => void) {
  let pendingBytes = 0;
  input.on("error", onError);
  input.on("data", (chunk: Buffer) => {
    const newline = Math.max(chunk.lastIndexOf(10), chunk.lastIndexOf(13));
    pendingBytes = newline < 0 ? pendingBytes + chunk.length : chunk.length - newline - 1;
    if (pendingBytes > 4 * 1024 * 1024) input.destroy(new Error("Harness output line too long (4 MiB limit)"));
  });
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("error", () => lines.close()); // input error reported above
  lines.on("line", (line) => {
    try {
      const pending = onLine(line);
      if (pending) pending.catch(onError);
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Spawn a private process group. All paths, including spawn failure, finish at close. */
export function spawnHarness(opts: {
  bin: string; args: string[]; cwd: string; env: Record<string, string>; logFile?: string;
  onStdoutLine?: LineHandler; onStderrLine?: LineHandler; stdin?: "pipe" | "ignore";
  signal?: AbortSignal; onSpawn?: (pid: number) => void;
}): Spawned {
  opts.signal?.throwIfAborted();
  if (opts.logFile) mkdirSync(dirname(opts.logFile), { recursive: true });
  const child = spawn(opts.bin, opts.args, {
    cwd: opts.cwd,
    env: { ...baseEnv(), PATH: harnessPath(opts.bin), ...opts.env },
    detached: true,
    stdio: [opts.stdin ?? "pipe", "pipe", "pipe"],
  });

  let failure: Error | undefined;
  let closed = false;
  let escalation: NodeJS.Timeout | undefined;
  const terminate = () => {
    const pid = child.pid;
    if (!pid || closed || escalation) return;
    killGroup(pid, "SIGTERM");
    escalation = setTimeout(() => {
      try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ }
    }, 5000);
  };
  const fail = (error: Error) => {
    failure ??= error;
    terminate();
  };

  const log = opts.logFile ? createWriteStream(opts.logFile, { flags: "a" }) : undefined;
  log?.on("error", fail);
  const exited = new Promise<ProcessExit>((resolve) => {
    child.on("error", (error) => {
      log?.write(`[oridag] spawn error: ${error.message}\n`);
      fail(error);
    });
    child.once("close", async (code, signal) => {
      closed = true;
      clearTimeout(escalation);
      opts.signal?.removeEventListener("abort", terminate);
      // A child with redirected stdio may ignore TERM and outlive the group leader.
      // Once the leader exits, signal only its group. The PID itself may be reused.
      if (escalation && child.pid && isAlive(-child.pid)) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure ??= error as Error; }
        const deadline = Date.now() + 1000;
        while (isAlive(-child.pid) && Date.now() < deadline) await delay(25);
      }
      const finish = () => resolve({ code: child.pid ? code : 127, signal, error: failure });
      if (!log || log.closed) return finish();
      log.once("close", finish);
      log.end();
    });
  });

  function watch(stream: Readable | null, handler?: LineHandler) {
    if (!stream) return;
    if (log) stream.pipe(log, { end: false });
    if (handler) readLines(stream, handler, fail);
    else stream.on("error", fail).resume();
  }
  watch(child.stdout, opts.onStdoutLine);
  watch(child.stderr, opts.onStderrLine);
  child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") fail(error); // process exit reports early stdin close
  });
  opts.signal?.addEventListener("abort", terminate, { once: true });
  if (child.pid) {
    try { opts.onSpawn?.(child.pid); } catch (error) { fail(error as Error); }
  }
  return {
    child, exited,
    async kill() { terminate(); await exited; },
    write: (s) => { if (child.stdin?.writable) child.stdin.write(s); },
  };
}

export function killGroup(pid: number, sig: NodeJS.Signals) {
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* gone */ } }
}

/** A stable per-process start marker, so a recycled pid is never mistaken for our child. */
export function processStart(pid: number): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Promise.resolve(fields[19] ?? null);
    } catch { return Promise.resolve(null); }
  }
  return new Promise((resolve) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 2000 }, (err, out) => resolve(err ? null : out.trim() || null));
  });
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/**
 * A daemon restart loses the child handle. Signal only a verified group leader.
 * A leader that exits leaving live descendants cannot be re-identified for escalation.
 */
export async function stopRecoveredProcess(pid: number | null, start: string | null): Promise<"gone" | "killed" | "uncertain"> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !start) return "uncertain";
  const gone = () => !isAlive(-pid) && !isAlive(pid);
  if (gone()) return "gone";

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const marker = await processStart(pid);
    if (marker !== start) return gone() ? "gone" : "uncertain";
    try {
      process.kill(-pid, signal);
    } catch {
      return gone() ? "gone" : "uncertain";
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (gone()) return "killed";
      await delay(50);
    }
  }
  return gone() ? "killed" : "uncertain";
}

/**
 * Environment for running one of our own .mjs helpers with `process.execPath`. Inside the desktop app
 * that binary is Electron, which acts as Node only when ELECTRON_RUN_AS_NODE is set. The daemon removes
 * that variable from its own environment at startup (see main.ts), so harnesses and the tools agents
 * run never inherit it.
 */
export function selfNodeEnv(): Record<string, string> {
  return process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
}

export const shq = (s: string) => (/^[A-Za-z0-9_\/.@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
