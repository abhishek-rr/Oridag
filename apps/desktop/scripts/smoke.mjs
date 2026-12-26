// Run after staging, from a graphical session. Only the disposable daemon is stopped.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright";
import { OridagClient } from "@oridag/daemon/client";

const packagedExecutable = process.argv[2];
const executablePath = packagedExecutable || (await import("electron")).default;
const staged = fileURLToPath(new URL("../build/app", import.meta.url));
const cli = fileURLToPath(new URL("../../../packages/cli/dist/main.js", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "ode-"));
const socket = join(home, "test.sock");
const client = new OridagClient(socket);
const env = { ...process.env, ORIDAG_HOME: home, ORIDAG_SOCKET: socket, ORIDAG_SHOW_FAKE: "1", ORIDAG_TEST_HIDDEN: "1", SHELL: "/bin/sh" };
delete env.ELECTRON_RUN_AS_NODE;
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { env, timeout: 20000, encoding: "utf8" }));
let app;
const errors = [];

// On Linux a child can keep a stdio pipe open after the Electron process
// exits. Wait for the process before restarting, then drain Playwright's
// close handlers once the detached daemon has stopped.
const closing = [];
async function closeWindow() {
  if (!app) return;
  const child = app.process();
  assert.equal(child.exitCode, null, "Desktop quit before the test requested it");
  const exited = once(child, "exit");
  closing.push(app.close());
  app = undefined;
  const [code, signal] = await exited;
  console.log("Desktop process exited", code, signal);
  assert.equal(code, 0);
}

async function open() {
  console.log("Launching", executablePath);
  const args = [`--user-data-dir=${join(home, "profile")}`];
  if (!packagedExecutable) args.push(staged);
  app = await _electron.launch({ executablePath, args, env, timeout: 20000 });
  if (packagedExecutable) assert.ok(await app.evaluate(({ app }) => app.isPackaged));
  const page = await app.firstWindow({ timeout: 20000 });
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => {
    if (message.type() !== "error") return;
    const { url } = message.location();
    // The malformed URL check below deliberately triggers a 400.
    if (url.endsWith("/%FF") && message.text().includes("400")) return;
    errors.push(`${url} ${message.text()}`);
  });
  page.setDefaultTimeout(10000);
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  const window = await app.browserWindow(page);
  assert.ok(await window.evaluate(w => !w.isVisible() && !w.isFocused()), "Test window must stay hidden");
  return page;
}

try {
  const page = await open();
  console.log("Runs page loaded in a hidden window");
  if (process.platform === "darwin") {
    const win = await app.browserWindow(page);
    assert.equal(await win.evaluate(w => w.getContentBounds().y - w.getBounds().y), 0);
    const controls = await page.evaluate(() => navigator.windowControlsOverlay.getTitlebarAreaRect().toJSON());
    const brand = await page.locator(".brand-mark").boundingBox();
    assert.ok(controls.x > 0 && controls.height > 0 && brand.y >= controls.y + controls.height, "Logo must sit below native traffic lights");
    assert.equal(await page.locator(".page-head").evaluate(el => getComputedStyle(el).appRegion), "drag");
    assert.equal(await page.locator(".page-head button").first().evaluate(el => getComputedStyle(el).appRegion), "no-drag");
  }
  await page.getByRole("link", { name: /^Settings/ }).click();
  const appearance = page.getByRole("group", { name: "Color theme" });
  await appearance.getByRole("button", { name: "Dark" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await page.reload();
  assert.equal(await appearance.getByRole("button", { name: "Dark" }).getAttribute("aria-pressed"), "true");
  await appearance.getByRole("button", { name: "Light" }).click();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await appearance.getByRole("button", { name: "System" }).click();
  await page.getByRole("link", { name: "Runs", exact: true }).click();
  await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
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
  const folder = join(home, "tasks", run.id);
  assert.equal(readFileSync(join(folder, "TASK.md"), "utf8"), task.content);
  assert.ok(task.content.startsWith("## Log\n"));
  assert.ok(!task.content.includes(run.id));
  await page.getByText("4 of 4 steps done", { exact: false }).click();
  if (process.platform === "darwin") {
    assert.equal(await page.locator(".run-head").evaluate(el => getComputedStyle(el).appRegion), "drag");
    assert.equal(await page.getByTitle("Open workflow").evaluate(el => getComputedStyle(el).appRegion), "no-drag");
  }
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const notes = task.content + "\nReady for review.\n";
  await page.getByLabel("Task draft").fill(notes);
  const divider = page.getByRole("separator");
  await divider.press("ArrowLeft");
  const inspectorWidth = (await page.locator("aside").boundingBox()).width;
  assert.ok(inspectorWidth > 440);
  await divider.dblclick();
  await page.getByTitle("Show inspector").click();
  assert.equal(await page.getByLabel("Task draft").inputValue(), notes);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.locator(".md").getByText("Ready for review.").waitFor();
  assert.deepEqual(command("task", run.id), { content: notes });
  // Observe the native request without launching the user's file manager.
  await app.evaluate(({ shell }) => {
    globalThis.openedFolders = [];
    shell.openPath = async path => { globalThis.openedFolders.push(path); return ""; };
  });
  assert.equal(await page.evaluate(() => window.oridagDesktop.openRunFolder("../logs")), false);
  await page.getByTitle("Run actions").click();
  await page.getByRole("button", { name: "Open run folder" }).click();
  await page.getByRole("button", { name: "Open run folder" }).waitFor({ state: "hidden" });
  assert.deepEqual(await app.evaluate(() => globalThis.openedFolders), [folder]);
  console.log("Task, artifacts and desktop actions verified. Restarting the app.");
  await closeWindow();
  assert.equal((await client.get("/v1/health")).pid, pid);
  const reopened = await open();
  await reopened.getByText("Desktop smoke", { exact: true }).click();
  await reopened.locator("aside").waitFor();
  assert.equal((await reopened.locator("aside").boundingBox()).width, inspectorWidth);
  assert.equal((await client.get("/v1/health")).pid, pid);
  await reopened.getByTitle("Open workflow").click();
  await reopened.getByTestId("wf-name").waitFor();
  await reopened.locator(".node[data-step=design]").click();
  await reopened.getByRole("button", { name: "Workflow", exact: true }).click();
  assert.equal(await reopened.getByTestId("wf-name").inputValue(), "Desktop smoke");
  // Submit through the CLI, review through Electron and confirm the decision in CLI history.
  writeFileSync(file, `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: {name: Desktop review}
defaults: {harness: fake}
steps:
  design:
    prompt: |
      @write artifacts/design.md Draft design
      @outcome 1 {"status":"blocked","kind":"approval","title":"Approve design?","artifact":"artifacts/design.md"}
`);
  const { run: review } = command("run", command("apply", "-f", file).id);
  await reopened.getByRole("link", { name: /Inbox/ }).click();
  const card = reopened.getByTestId("inbox-card");
  await card.getByText("Approve design?").waitFor();
  assert.equal(command("inbox")[0].runId, review.id);
  await card.getByRole("button", { name: "artifacts/design.md" }).click();
  await reopened.getByRole("dialog").getByText("Draft design").waitFor();
  await reopened.getByRole("button", { name: "Close" }).click();
  await card.getByRole("button", { name: "Approve" }).click();
  await reopened.getByText("Nothing needs you").waitFor();
  await reopened.getByRole("link", { name: "Runs" }).click();
  await reopened.getByText("1 of 1 steps done", { exact: false }).waitFor();
  const result = command("show", review.id);
  assert.equal(result.status, "succeeded");
  assert.equal(result.interventions[0].response.decision, "allow");
  assert.deepEqual(errors, []);
  console.log("Hidden desktop, IPC, CLI, Task edit, fake pipeline, Inbox review, live update and daemon reuse passed");
} catch (error) {
  const log = join(home, "logs", "daemon.log");
  if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-1500));
  throw error;
} finally {
  console.log("Closing the app and disposable daemon");
  await closeWindow().catch(error => { console.error(error); process.exitCode = 1; });
  await client.post("/v1/shutdown").catch(() => {});
  for (let i = 0; i < 100 && existsSync(socket); i++) await delay(100);
  await Promise.all(closing);
  if (!existsSync(socket)) rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  else console.warn("Check the disposable daemon in", home);
}
