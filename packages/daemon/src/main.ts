#!/usr/bin/env node
import { startDaemon, AlreadyRunningError } from "./daemon.js";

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
