#!/usr/bin/env node
import { startDaemon, AlreadyRunningError } from "./daemon.js";
import { scrubInheritedEnv } from "./adapters/proc.js";

// The desktop app starts the daemon with ELECTRON_RUN_AS_NODE=1. Keep it out of every child process:
// an agent that runs an Electron-based tool (VS Code's `code`, for instance) must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;
// Likewise a daemon started from inside a Claude Code session (a terminal in the desktop app, an agent's shell)
// inherits that session's variables; a `claude` that sees them acts as that session's child, e.g. leaving
// its login refresh to a host that isn't there. Start every harness as if from a plain terminal.
const scrubbed = scrubInheritedEnv();
if (scrubbed.length) console.log(`[oridagd] ignoring ${scrubbed.length} variable(s) inherited from a Claude Code session`);

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

try {
  const d = await startDaemon({ dataDir: opt("--data-dir"), socket: opt("--socket"), safeMode: args.includes("--safe-mode") ? true : undefined });
  const shutdown = (sig: string) => { console.log(`[oridagd] ${sig}, stopping`); void d.stop().then(() => process.exit(0)); };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
} catch (e) {
  if (e instanceof AlreadyRunningError) { console.error(e.message); process.exit(75); }
  console.error("[oridagd] failed to start:", (e as Error).message);
  process.exit(1);
}
