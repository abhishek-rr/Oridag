// End-to-end UI test: real daemon (fake harness) + local UI server + headless Chromium.
// Run: node --test packages/ui/e2e/e2e.test.mjs   (after pnpm build)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startDaemon } from "../../daemon/dist/index.js";
import { startUiServer } from "../../cli/dist/ui-server.js";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = require("/opt/node22/lib/node_modules/playwright")); }

let d, ui, browser, page, dir, project;
const errors = [];
before(async () => {
  process.env.ORIDAG_SHOW_FAKE = "1";
  dir = mkdtempSync(join(tmpdir(), "oe-"));
  project = join(dir, "proj"); mkdirSync(project);
  d = await startDaemon({ dataDir: join(dir, "data"), quiet: true });
  ui = await startUiServer({ socket: d.paths.socket, distDir: new URL("../dist/", import.meta.url).pathname });
  browser = await chromium.launch();
  page = await (await browser.newContext({ viewport: { width: 1360, height: 860 } })).newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  page.on("dialog", (dlg) => dlg.accept());
  await page.goto(ui.url);
});
after(async () => { await browser?.close(); await ui?.close(); await d?.stop(); rmSync(dir, { recursive: true, force: true }); });

const YAML = (name) => `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: ${name}
defaults:
  harness: fake
  workingDirectory: ${project}
triggers:
  - id: manual
    type: manual
    inputs:
      topic: { required: true }
steps:
  research:
    prompt: "@say researching \${inputs.topic}\\n@append ### research\\\\nfound 3 options"
  decide:
    dependsOn: [research]
    prompt: "@ask Write decision.md?\\n@write artifacts/decision.md # Decision\\\\nPick option 2\\n@append ### decide\\\\nchose option 2"
`;

test("empty states render", async () => {
  await page.waitForSelector("text=No runs yet");
  await page.click("a.nav:has-text('Workflows')");
  await page.waitForSelector("text=Create your first workflow");
  await page.click("a.nav:has-text('Inbox')");
  await page.waitForSelector("text=Nothing needs you");
});

test("editor validates live and creates a workflow", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("[data-testid=new-workflow]");
  const area = page.locator("[data-testid=yaml]");
  await area.fill(YAML("Research").replace("dependsOn: [research]", "dependsOn: [reserch]"));
  await page.waitForSelector("[data-testid=validity]:has-text('1 error')");
  assert.match(await page.locator("[data-testid=diagnostics]").innerText(), /did you mean 'research'/);
  assert.equal(await page.locator("[data-testid=save]").isDisabled(), true);
  await area.fill(YAML("Research"));
  await page.waitForSelector("[data-testid=validity]:has-text('Valid')");
  await page.waitForSelector(".node[data-step=decide]");
  await page.click("[data-testid=save]");
  await page.waitForSelector("text=Revision 1");
});

test("run with inputs, approve, see the Task, edit it", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("button:has-text('Run')");
  await page.click("[data-testid=start-run]");
  await page.waitForSelector("text=required"); // missing input reported inline
  await page.fill("#in-topic", "databases");
  await page.click("[data-testid=start-run]");
  await page.waitForSelector("[data-testid=intervention]:has-text('Write decision.md?')");
  await page.waitForSelector("a.nav .badge:has-text('1')");
  await page.click("[data-testid=intervention] button:has-text('Allow')");
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 15000 });
  await page.waitForSelector(".md:has-text('chose option 2')");
  const md = await page.locator(".md").innerText();
  assert.match(md, /found 3 options/);
  assert.match(md, /topic: databases/);
  // Artifacts
  await page.click(".tabs button:has-text('Artifacts')");
  await page.click("text=decision.md");
  await page.waitForSelector(".md h1:has-text('Decision')");
  // Edit TASK.md
  await page.click(".tabs button:has-text('Task')");
  await page.click("button:has-text('Edit')");
  const ta = page.locator(".tab-body textarea");
  await ta.fill((await ta.inputValue()) + "\n\nReviewed by a human.\n");
  await page.click(".tab-body button:has-text('Save')");
  await page.waitForSelector(".md:has-text('Reviewed by a human.')");
  // Step transcript
  await page.click(".node[data-step=research]");
  await page.waitForSelector(".transcript:has-text('researching databases')");
});

test("failed step can be retried from the inspector", async () => {
  const w = d.engine.createWorkflow({ yaml: YAML("Flaky").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@failuntil 2"\n`).replace(/triggers:[\s\S]*?steps:/, "steps:") }).workflow;
  const r = d.engine.startRun(w.id, {}).run;
  await page.goto(`${ui.url.split("?")[0]}#/runs/${r.id}/only`);
  await page.waitForSelector(".run-head .pill:has-text('Failed')", { timeout: 10000 });
  await page.click("button:has-text('Retry')");
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
  await page.waitForSelector(".seg button:has-text('#2')");
});

test("settings rejects bad values and saves good ones", async () => {
  await page.click("a.nav:has-text('Settings')");
  await page.waitForSelector("text=Test harness");
  await page.fill("input[placeholder='60m']", "ten minutes");
  await page.click("[data-testid=save-settings]");
  await page.waitForSelector(".toast.err:has-text('duration')");
  await page.fill("input[placeholder='60m']", "10m");
  await page.click("[data-testid=save-settings]");
  await page.waitForSelector(".toast:has-text('Settings saved')");
  assert.equal(d.engine.settings().defaults.timeout, "10m");
});

test("no console errors", () => { assert.deepEqual(errors, []); });
