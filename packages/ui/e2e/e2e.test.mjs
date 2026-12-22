// End-to-end UI test: real daemon (fake harness) + local UI server + headless Chromium.
// Run: node --test packages/ui/e2e/e2e.test.mjs   (after pnpm build)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { startDaemon } from "../../daemon/dist/index.js";
import { startUiServer } from "../../cli/dist/ui-server.js";

let d, ui, browser, page, dir, project;
const errors = [];
const dialogs = [];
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
  page.on("dialog", (dlg) => { dialogs.push(dlg.message()); void dlg.accept(); });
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

test("editor: canvas first, step settings in a side pane, no YAML", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("[data-testid=new-workflow]");
  // Only the canvas: a Start node, an "add a step" placeholder, no YAML and no side pane.
  await page.waitForSelector("[data-testid=start-node]");
  assert.equal(await page.locator("textarea[data-testid=yaml]").count(), 0);
  assert.equal(await page.locator("[data-testid=side-pane]").count(), 0);
  assert.equal(await page.locator("text=does not exist").count(), 0);
  // A project folder is optional, so nothing asks for one; the only problem is that there are no steps yet.
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')");
  assert.equal(await page.locator("text=project folder").count(), 0);
  assert.equal(await page.locator("[data-testid=save]").isDisabled(), true);

  // First step: click the placeholder, fill in the form.
  await page.click("[data-testid=add-first-step]");
  await page.waitForSelector("[data-testid=side-pane]");
  await page.fill("[data-testid=step-name]", "Research");
  await page.fill("[data-testid=step-prompt]", "@say researching ${inputs.topic}\n@append ### research\\nfound 3 options");
  await page.waitForSelector(".node[data-step=research] .n-name:has-text('Research')");

  // Second step, added after the selected one.
  await page.click("[data-testid=add-step]");
  await page.waitForSelector(".node[data-step=research]"); // the ID follows the name once you leave the field
  await page.fill("[data-testid=step-name]", "Decide");
  await page.press("[data-testid=step-name]", "Enter");
  await page.waitForSelector(".node[data-step=decide]");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')"); // Decide's prompt
  await page.click("[data-testid=validity]");
  assert.match(await page.locator("[data-testid=problems]").innerText(), /Decide\s*Write a prompt/);
  await page.locator("[data-testid=problems] .problem", { hasText: "Decide" }).click();
  await page.fill("[data-testid=step-prompt]", "@ask Write decision.md?\n@write artifacts/decision.md # Decision\\nPick option 2\n@append ### decide\\nchose option 2");
  // "Runs after" mirrors the canvas edge; the reverse edge would be a loop, so it is disabled.
  await page.locator("[data-testid=deps] label", { hasText: "Research" }).locator("input").isChecked().then((v) => assert.equal(v, true));
  await page.click(".node[data-step=research]");
  assert.equal(await page.locator("[data-testid=deps] label", { hasText: "Decide" }).locator("input").isDisabled(), true);

  // Run input, declared on the Start node.
  await page.click("[data-testid=start-node]");
  await page.click("[data-testid=add-input]");
  const nameInput = page.locator("[data-testid=input-name-input]");
  await nameInput.fill("topic");
  await nameInput.press("Enter");
  await page.waitForSelector("[data-testid=start-node]:has-text('1 input')");

  // Workflow settings: name, folder, agent.
  await page.click("[data-testid=workflow-settings]");
  await page.fill("[data-testid=wf-name]", "Research");
  await page.fill("[data-testid=wf-folder]", project + "-missing");
  await page.waitForSelector(".field-warn:has-text('does not exist')"); // a real typo is flagged on the field
  await page.fill("[data-testid=wf-folder]", project);
  await page.selectOption("[data-testid=wf-harness]", "fake");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('Ready')");

  // Undo and redo with the keyboard (focus off the form).
  await page.click(".react-flow__pane");
  await page.waitForSelector(".node[data-step=research] .n-meta:has-text('Test harness')");
  await page.keyboard.press("Control+z");
  await page.waitForSelector(".node[data-step=research] .n-meta:has-text('Claude Code')");
  await page.keyboard.press("Control+Shift+z");
  await page.waitForSelector(".node[data-step=research] .n-meta:has-text('Test harness')");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('Ready')");

  await page.click("[data-testid=save]");
  await page.waitForSelector("text=revision 1");
  const wf = d.engine.listWorkflows().find((w) => w.name === "Research");
  assert.deepEqual(wf.definition.steps.decide.dependsOn, ["research"]);
  assert.equal(wf.definition.defaults.harness, "fake");
  assert.equal(wf.definition.triggers[0].inputs.topic.required, true);

  // Delete a connection by selecting it; save; put it back with undo.
  await page.click(".react-flow__edge[data-id='research->decide']", { force: true });
  await page.waitForSelector(".edge-hint");
  await page.keyboard.press("Delete");
  await page.waitForSelector("[data-testid=start-node]"); // still rendered
  assert.equal(await page.locator(".react-flow__edge[data-id='research->decide']").count(), 0);
  await page.keyboard.press("Control+z");
  await page.waitForSelector(".react-flow__edge[data-id='research->decide']", { state: "attached" });
  assert.equal(await page.locator("[data-testid=save]").isDisabled(), true); // back to the saved state
});

test("export and import YAML from the menus", async () => {
  const wf = d.engine.listWorkflows().find((w) => w.name === "Research");
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${wf.id}`);
  await page.click("[data-testid=more]");
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click("[data-testid=export]")]);
  assert.equal(dl.suggestedFilename(), "research.yaml");
  const text = await (await import("node:fs/promises")).readFile(await dl.path(), "utf8");
  assert.match(text, /apiVersion: oridag\.dev\/v1alpha1/);
  assert.match(text, /decide:/);

  await page.click("a.nav:has-text('Workflows')");
  await page.setInputFiles("[data-testid=import-file]", { name: "broken.yaml", mimeType: "text/yaml", buffer: Buffer.from("apiVersion: oridag.dev/v1alpha1\nkind: Workflow\nmetadata: { name: Broken }\nsteps:\n  a: { prompt: hi, dependsOn: [b] }\n") });
  await page.waitForSelector(".modal:has-text('unknown step')");
  await page.click(".modal button:has-text('Close')");
  await page.setInputFiles("[data-testid=import-file]", { name: "copy.yaml", mimeType: "text/yaml", buffer: Buffer.from(text.replace(/name: Research/, "name: Imported copy")) });
  await page.waitForSelector(".title-input[value='Imported copy']");
  await page.waitForSelector(".node[data-step=decide]");
  assert.equal(await page.locator("[data-testid=side-pane]").count(), 0);
  await page.click("[data-testid=more]");
  await page.click(".popover button:has-text('Delete workflow')");
  await page.waitForSelector("text=Research");
});

test("leaving an untouched new workflow doesn't ask about unsaved changes", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("[data-testid=new-workflow]");
  await page.waitForSelector("[data-testid=start-node]");
  await page.waitForTimeout(400);
  const before = dialogs.length;
  await page.click("a.nav:has-text('Runs')");
  await page.waitForSelector(".page-head h1:has-text('Runs')");
  assert.equal(dialogs.length, before);
});

test("a workflow with no project folder runs in its own workspace", async () => {
  const w = d.engine.createWorkflow({ yaml: YAML("Scratch").replace(/  workingDirectory: .*\n/, "").replace(/triggers:[\s\S]*?steps:/, "steps:").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@cwrite notes.md # hi"\n`) }).workflow;
  const r = d.engine.startRun(w.id, {}).run;
  await page.goto(`${ui.url.split("?")[0]}#/runs/${r.id}/only`);
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
  await page.click(".tabs button:has-text('Overview')");
  await page.waitForSelector(".kv:has-text(\"This run's workspace\")");
  assert.equal(existsSync(join(d.engine.workspace(r.id), "notes.md")), true);
});

test("run with inputs, approve, see the Task, edit it", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click(`[data-testid=run-${d.engine.listWorkflows().find((w) => w.name === "Research").id}]`);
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

test("a signed-out harness: Settings warns, the failed run explains, sign in from Oridag and retry", async () => {
  const marker = join(dir, "fake-signed-out");
  process.env.ORIDAG_FAKE_SIGNED_OUT_FILE = marker;
  writeFileSync(marker, "");
  try {
    await page.reload();
    await page.waitForSelector("[data-testid=nav-warn]");
    await page.click("a.nav:has-text('Settings')");
    await page.waitForSelector("[data-testid=signin-notice-fake]:has-text(\"Test harness isn't signed in\")");
    await page.waitForSelector("[data-testid=harness-fake]:has-text('Not signed in')");

    const w = d.engine.createWorkflow({ yaml: YAML("Needs login").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@say hi"\n`).replace(/triggers:[\s\S]*?steps:/, "steps:") }).workflow;
    const r = d.engine.startRun(w.id, {}).run;
    await page.goto(`${ui.url.split("?")[0]}#/runs/${r.id}`);
    await page.waitForSelector(".run-head .pill:has-text('Failed')", { timeout: 10000 });
    // A clear notice with a way out, not the raw error in red.
    await page.waitForSelector("[data-testid=run-signin]:has-text(\"Test harness isn't signed in\")");
    assert.equal(await page.locator(".canvas .banner.red").count(), 0);

    await page.click("[data-testid=run-signin] [data-testid=signin-open]");
    await page.waitForSelector("[data-testid=signin-waiting]");
    assert.equal(await page.getAttribute("[data-testid=signin-url]", "href"), "https://login.example.invalid/oauth/authorize?state=test");
    await page.fill("[data-testid=signin-code]", "ok");
    await page.press("[data-testid=signin-code]", "Enter");
    await page.waitForSelector("[data-testid=signin-ok]");
    assert.equal(existsSync(marker), false);
    await page.click("[data-testid=signin-done]:has-text('Retry')");
    await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
    await page.waitForSelector("[data-testid=nav-warn]", { state: "detached" });
  } finally { delete process.env.ORIDAG_FAKE_SIGNED_OUT_FILE; }
});

test("Task edit keeps the draft and requires review if another writer saved", async () => {
  const { id } = d.engine.listRuns({ status: "succeeded" })[0];
  await page.goto(`${ui.url.split("?")[0]}#/runs/${id}`);
  await page.click(".tab-body button:has-text('Edit')");
  const draft = page.locator(".tab-body textarea");
  await draft.fill("Unpublished draft");
  const taskUrl = `/v1/runs/${id}/task`;
  const original = d.engine.tasks.read(id);
  const updated = await page.request.put(new URL(taskUrl, ui.url).href, { data: { content: "New notes", version: original.version } });
  assert.equal(updated.status(), 200);
  await page.getByTestId("task-conflict").getByText("New notes").waitFor({ timeout: 5000 });
  assert.equal(await draft.inputValue(), "Unpublished draft");
  const save = page.locator(".tab-body button:has-text('Save')");
  assert.equal(await save.isDisabled(), true);
  await draft.fill("New notes and draft");
  await page.getByTestId("task-conflict").getByRole("button", { name: "I reviewed the latest version" }).click();
  await save.click();
  await page.waitForSelector(".md:has-text('New notes and draft')");
  assert.equal(d.engine.tasks.read(id).content, "New notes and draft");
});

test("a lost response retries the same request and reviewed revision", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Retry submission").replace(/triggers:[\s\S]*/, 'steps:\n  step: { prompt: "@say done" }') });
  const url = `**/v1/workflows/${workflow.id}/runs`;
  const submissions = [];
  await page.route(url, async route => {
    submissions.push(route.request().postDataJSON());
    if (submissions.length === 1) {
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  try {
    await page.click("a.nav:has-text('Workflows')");
    await page.getByTestId(`run-${workflow.id}`).click();
    await page.getByTestId("start-run").click();
    await page.waitForSelector("[data-testid=start-run]:has-text('Retry')", { timeout: 5000 });
    await page.getByTestId("start-run").click();
    await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
    assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 1);
    assert.equal(submissions[0].expectedRevisionId, workflow.revision.id);
    assert.ok(submissions[0].requestId);
    assert.deepEqual(submissions[1], submissions[0]);
  } finally { await page.unroute(url); }
});

test("a changed revision and a legacy daemon cannot launch an unreviewed workflow", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Version check") });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.locator(".editor-head").getByRole("button", { name: "Run", exact: true }).click();
  await page.fill("#in-topic", "first");
  d.engine.updateWorkflow(workflow.id, { yaml: YAML("Version check changed") });
  await page.waitForSelector(".title-input[value='Version check changed']");
  await page.getByTestId("start-run").click();
  await page.waitForSelector(".modal:has-text('changed')", { timeout: 5000 });
  assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 0);
  await page.locator(".modal").getByText("Cancel").click();
  await page.route("**/v1/health", route => route.fulfill({ json: { ok: true } }));
  try {
    await page.locator(".editor-head").getByRole("button", { name: "Run", exact: true }).click();
    await page.fill("#in-topic", "second");
    await page.getByTestId("start-run").click();
    await page.waitForSelector(".modal:has-text('restart')", { timeout: 5000 });
    assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 0);
    await page.locator(".modal").getByText("Cancel").click();
  } finally { await page.unroute("**/v1/health"); }
});

test("invalid or pending validation never exports an earlier draft", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Validation") });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']");
  const path = "**/v1/workflows/validate";
  const slowResponse = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  await page.route(path, async route => {
    const response = await route.fetch();
    delayed.resolve();
    await slowResponse.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByTestId("title-input").fill("Stale");
  await delayed.promise;
  await page.getByTestId("more").click();
  const exportButton = page.getByTestId("export");
  assert.equal(await exportButton.isDisabled(), true);
  await page.getByTestId("title-input").fill("");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')");
  assert.equal(await exportButton.isDisabled(), true);
  const complete = page.waitForResponse(path);
  slowResponse.resolve();
  await complete;
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')", { timeout: 3000 });
  assert.equal(await exportButton.isDisabled(), true);
  await page.getByTestId("title-input").fill("Validation");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('Ready')");
  assert.equal(await exportButton.isDisabled(), false);
});

test("the editor preserves detached bindings and explicit zero retries", async () => {
  const { workflow } = d.engine.createWorkflow({ definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Repair graph" },
    defaults: { harness: "fake", retry: { max: 15 } },
    steps: {
      plan: { prompt: "plan", outputs: { plan: { file: "artifacts/plan.md" } } },
      build: { prompt: "build", dependsOn: ["plan"], inputs: { notes: { from: "plan.plan" } } },
    },
  } });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.click(".node[data-step=build]");
  const plan = page.getByTestId("deps").getByRole("checkbox", { name: "plan" });
  await plan.uncheck();
  await page.waitForSelector(".uses:has-text('plan.plan') .field-err");
  assert.equal(await page.getByTestId("save").isDisabled(), true);
  await plan.check();
  await page.waitForSelector(".uses:has-text('artifacts/plan.md')");
  const limits = page.getByTestId("exec");
  await limits.getByRole("button").click();
  await limits.getByPlaceholder("15", { exact: true }).fill("0");
  assert.equal(await limits.getByPlaceholder("1", { exact: true }).count(), 1);
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 2");
  const saved = d.engine.getWorkflow(workflow.id).definition;
  assert.equal(saved.steps.build.retry.max, 0);
  assert.equal(saved.steps.build.inputs.notes.from, "plan.plan");
});

test("no console errors", () => { assert.deepEqual(errors, []); });
