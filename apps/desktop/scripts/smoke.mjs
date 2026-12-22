// Run after staging, from a graphical session. Only the disposable daemon is stopped.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { _electron } from "playwright";
import { OridagClient } from "@oridag/daemon/client";

const staged = fileURLToPath(new URL("../build/app", import.meta.url));
const cli = fileURLToPath(new URL("../../../packages/cli/dist/main.js", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "ode-"));
const socket = join(home, "test.sock");
const client = new OridagClient(socket);
const env = { ...process.env, ORIDAG_HOME: home, ORIDAG_SOCKET: socket, ORIDAG_SHOW_FAKE: "1", SHELL: "/bin/sh" };
delete env.ELECTRON_RUN_AS_NODE;
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { env, timeout: 20000, encoding: "utf8" }));
let app;

async function open() {
  app = await _electron.launch({ executablePath: electron, args: [`--user-data-dir=${join(home, "profile")}`, staged], env, timeout: 20000 });
  const page = await app.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(10000);
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  return page;
}

try {
  const page = await open();
  const { pid } = await client.get("/v1/health");
  assert.equal(await page.evaluate(async () => (await (await fetch("/v1/health")).json()).pid), pid);
  assert.equal(await page.evaluate(async () => (await fetch("/%FF")).status), 400);
  // Exercise the sandboxed preload and main-process IPC without opening a modal.
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async (_win, options) => ({ canceled: false, filePaths: [options.defaultPath === folder ? folder : "unexpected"] });
  }, home);
  assert.equal(await page.evaluate(folder => window.oridagDesktop.chooseFolder(folder), home), home);
  const file = join(home, "smoke.yaml");
  writeFileSync(file, `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: {name: Desktop smoke}
defaults: {harness: fake}
steps:
  design:
    prompt: "@write artifacts/design.md design"
    outputs: {plan: {file: artifacts/design.md}}
  implement:
    dependsOn: [design]
    inputs: {plan: {from: design.plan}}
    prompt: "@append implemented"
  docs:
    dependsOn: [design]
    prompt: "@append documented"
  review:
    dependsOn: [implement, docs]
    prompt: "@say reviewed"
`);
  const workflow = command("apply", "-f", file);
  const run = command("run", workflow.id, "--wait");
  assert.equal(run.status, "succeeded");
  const task = await client.get(`/v1/runs/${run.id}/task`);
  assert.match(task.content, /implemented/);
  assert.match(task.content, /documented/);
  await page.getByText("4 of 4 steps done", { exact: false }).waitFor();
  await app.close();
  app = undefined;
  assert.equal((await client.get("/v1/health")).pid, pid);
  const reopened = await open();
  await reopened.getByText("Desktop smoke", { exact: true }).waitFor();
  assert.equal((await client.get("/v1/health")).pid, pid);
  console.log("Staged desktop, IPC, CLI, fake pipeline, live update and daemon reuse passed");
} catch (error) {
  const log = join(home, "logs", "daemon.log");
  if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-1500));
  throw error;
} finally {
  await app?.close().catch(() => {});
  await client.post("/v1/shutdown").catch(() => {});
  for (let i = 0; i < 100 && existsSync(socket); i++) await delay(100);
  if (!existsSync(socket)) rmSync(home, { recursive: true, force: true });
  else console.warn("Check the disposable daemon in", home);
}
