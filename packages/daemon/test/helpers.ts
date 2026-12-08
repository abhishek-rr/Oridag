import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type DaemonHandle, type DaemonOptions } from "../src/daemon.js";
import { OridagClient } from "../src/client.js";

export interface Env { d: DaemonHandle; c: OridagClient; dir: string; project: string; restart(o?: DaemonOptions): Promise<void>; close(): Promise<void> }

export async function env(o: DaemonOptions = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "od-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  const start = (x: DaemonOptions = {}) => startDaemon({ dataDir: join(dir, "data"), quiet: true, scheduleIntervalMs: 200, ...o, ...x });
  const e: Env = {
    d: await start(), c: undefined as unknown as OridagClient, dir, project,
    async restart(x) { await e.d.stop(); e.d = await start(x); e.c = new OridagClient(e.d.paths.socket); },
    async close() { await e.d.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
  e.c = new OridagClient(e.d.paths.socket);
  return e;
}

export function wf(project: string, steps: string, extra = ""): string {
  return `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: Test flow
defaults:
  harness: fake
  workingDirectory: ${project}
${extra}steps:
${steps}`;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 15000, label = "condition"): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${(last as Error).message}` : ""}`);
}

export async function runTo(c: OridagClient, runId: string, statuses = ["succeeded", "failed", "canceled", "interrupted"], ms = 15000) {
  return waitFor(async () => { const r = await c.get(`/v1/runs/${runId}`); return statuses.includes(r.status) ? r : undefined; }, ms, `run ${runId} in ${statuses}`);
}
