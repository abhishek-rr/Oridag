import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, delimiter, join } from "node:path";
import { createInterface } from "node:readline";

export interface Spawned {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  write(s: string): void;
  kill(): Promise<void>;
}

/** Find an executable on PATH (plus common install dirs a launchd/systemd PATH lacks). */
export function which(cmd: string, extraDirs: string[] = []): string | null {
  if (cmd.includes("/")) return existsSync(cmd) ? cmd : null;
  const home = process.env.HOME ?? "";
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter),
    ...extraDirs,
    join(home, ".local", "bin"), join(home, ".npm-global", "bin"), join(home, ".bun", "bin"),
    "/opt/homebrew/bin", "/usr/local/bin", join(home, ".claude", "local"),
  ];
  for (const d of dirs) {
    if (!d) continue;
    const p = join(d, cmd);
    try { if (statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

export function execVersion(bin: string, args = ["--version"], timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err && !stdout) return resolve(null);
      resolve((stdout || stderr).trim().split("\n")[0] || null);
    });
  });
}

/**
 * Spawn in its own process group so cancel kills the whole tree. stdout/stderr are tee'd
 * to the attempt log; onLine gets complete stdout lines.
 */
export function spawnHarness(opts: {
  bin: string; args: string[]; cwd: string; env: Record<string, string>; logFile: string;
  onStdoutLine?: (l: string) => void; onStderrLine?: (l: string) => void; stdin?: "pipe" | "ignore";
}): Spawned {
  mkdirSync(dirname(opts.logFile), { recursive: true });
  const log = createWriteStream(opts.logFile, { flags: "a" });
  const child = spawn(opts.bin, opts.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    detached: true,
    stdio: [opts.stdin ?? "pipe", "pipe", "pipe"],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    let done = false;
    child.on("error", (e) => {
      log.write(`[oridag] spawn error: ${e.message}\n`);
      if (!done) { done = true; resolve({ code: 127, signal: null }); }
    });
    child.on("close", (code, signal) => {
      if (!done) { done = true; log.end(); resolve({ code, signal }); }
    });
  });
  if (child.stdout) {
    child.stdout.on("data", (b) => log.write(b));
    createInterface({ input: child.stdout }).on("line", (l) => opts.onStdoutLine?.(l));
  }
  if (child.stderr) {
    child.stderr.on("data", (b) => log.write(b));
    createInterface({ input: child.stderr }).on("line", (l) => opts.onStderrLine?.(l));
  }
  child.stdin?.on("error", () => {});
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    killGroup(child.pid, "SIGTERM");
    const t = setTimeout(() => child.pid && killGroup(child.pid, "SIGKILL"), 5000);
    await exited;
    clearTimeout(t);
  };
  return {
    child, exited, kill,
    write: (s) => { if (child.stdin && !child.stdin.destroyed) child.stdin.write(s); },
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
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], (err, out) => resolve(err ? null : out.trim() || null));
  });
}

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}
