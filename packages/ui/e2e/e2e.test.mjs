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
variables:
  topic: ENG-123
steps:
  research:
    prompt: "@say researching \${variables.topic}\\n@append ### research\\\\nfound 3 options"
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

test("editor: workflow defaults beside the canvas, then step details on selection", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("[data-testid=new-workflow]");
  await page.getByTestId("add-first-step").waitFor();
  assert.equal(await page.locator(".react-flow__node, .react-flow__edge").count(), 0);
  assert.equal(await page.locator("textarea[data-testid=yaml]").count(), 0);
  await page.getByTestId("wf-name").waitFor();
  assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).count(), 0);
  assert.match(await page.getByTestId("side-pane").innerText(), /Claude Code · Skip approvals · 60m/);
  assert.match(await page.getByTestId("schedules").innerText(), /Manual/);
  assert.equal(await page.locator("text=does not exist").count(), 0);
  // An empty project folder is valid. Only the missing step needs attention.
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')");
  assert.equal(await page.getByTestId("wf-folder").inputValue(), "");
  assert.equal(await page.locator("[data-testid=save]").isDisabled(), true);

  // First step: click the placeholder, fill in the form.
  await page.click("[data-testid=add-first-step]");
  await page.waitForSelector("[data-testid=side-pane]");
  await page.fill("[data-testid=step-name]", "Research");
  await page.fill("[data-testid=step-prompt]", "@say researching ${variables.topic}\n@append ### research\\nfound 3 options");
  await page.waitForSelector(".node[data-step=research] .n-name:has-text('Research')");

  assert.equal(await page.locator(".react-flow__node").count(), 1);
  assert.equal(await page.locator(".react-flow__edge").count(), 0);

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
  await page.fill("[data-testid=step-prompt]", "@ask Write decision.md?\n@write artifacts/decision.md # Decision\\nPick option 2\n@append ### decide\\nchose option 2 for ${variables.topic}");
  // "Runs after" mirrors the canvas edge; the reverse edge would be a loop, so it is disabled.
  await page.locator("[data-testid=deps] label", { hasText: "Research" }).locator("input").isChecked().then((v) => assert.equal(v, true));
  await page.click(".node[data-step=research]");
  assert.equal(await page.locator("[data-testid=deps] label", { hasText: "Decide" }).locator("input").isDisabled(), true);

  // Workflow variables are shared by every run.
  await page.getByRole("button", { name: "Workflow", exact: true }).click();
  await page.getByRole("button", { name: /Variables/ }).click();
  await page.getByTestId("add-variable").click();
  await page.getByTestId("variable-name-variable").fill("topic");
  await page.getByTestId("variable-name-variable").press("Enter");
  await page.getByTestId("variable-value-topic").fill("ENG-123");
  assert.equal(await page.getByText("Run inputs", { exact: true }).count(), 0);
  const schedules = page.getByTestId("schedules").getByRole("button", { name: /Schedules/ });
  await schedules.click();
  await page.getByTestId("add-schedule").click();
  await schedules.click();
  assert.match(await schedules.innerText(), /Off · Weekdays at 09:00/);
  await schedules.click();
  await page.getByText("Remove schedule").click();

  await page.click(".node[data-step=research]");
  const prompt = page.getByTestId("step-prompt");
  const instructions = (await prompt.inputValue()) + " for ";
  await prompt.fill(instructions);
  await page.getByRole("button", { name: "variables.topic" }).click();
  assert.equal(await prompt.inputValue(), instructions + "${variables.topic}");

  await page.locator(".react-flow__pane").click({ position: { x: 50, y: 175 } });
  await page.fill("[data-testid=wf-name]", "Research");
  await page.fill("[data-testid=wf-folder]", project + "-missing");
  await page.waitForSelector(".field-warn:has-text('does not exist')"); // a real typo is flagged on the field
  await page.fill("[data-testid=wf-folder]", project);
  await page.getByRole("button", { name: /Step defaults/ }).click();
  await page.selectOption("[data-testid=wf-harness]", "fake");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('Ready')");

  // Undo and redo with the keyboard (focus off the form).
  await page.locator(".react-flow__pane").click({ position: { x: 50, y: 175 } });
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
  assert.deepEqual(wf.definition.variables, { topic: "ENG-123" });

  // Delete a connection by selecting it; save; put it back with undo.
  await page.click(".react-flow__edge[data-id='research->decide']", { force: true });
  await page.waitForSelector(".edge-hint");
  await page.keyboard.press("Delete");
  await page.locator(".react-flow__edge").waitFor({ state: "detached" });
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
  assert.match(text, /variables:\s+topic: ENG-123/);

  await page.click("a.nav:has-text('Workflows')");
  await page.setInputFiles("[data-testid=import-file]", { name: "broken.yaml", mimeType: "text/yaml", buffer: Buffer.from("apiVersion: oridag.dev/v1alpha1\nkind: Workflow\nmetadata: { name: Broken }\nsteps:\n  a: { prompt: hi, dependsOn: [b] }\n") });
  await page.waitForSelector(".modal:has-text('unknown step')");
  await page.click(".modal button:has-text('Close')");
  await page.setInputFiles("[data-testid=import-file]", { name: "copy.yaml", mimeType: "text/yaml", buffer: Buffer.from(text.replace(/name: Research/, "name: Imported copy")) });
  await page.waitForSelector(".title-input[value='Imported copy']");
  await page.waitForSelector(".node[data-step=decide]");
  assert.equal(await page.getByTestId("wf-name").inputValue(), "Imported copy");
  await page.click("[data-testid=more]");
  await page.click(".popover button:has-text('Delete workflow')");
  await page.waitForSelector("text=Research");
});

test("leaving an untouched new workflow doesn't ask about unsaved changes", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click("[data-testid=new-workflow]");
  await page.getByTestId("add-first-step").waitFor();
  await page.waitForTimeout(400);
  const before = dialogs.length;
  await page.click("a.nav:has-text('Runs')");
  await page.waitForSelector(".page-head h1:has-text('Runs')");
  assert.equal(dialogs.length, before);
});

test("a workflow with no project folder runs in its own workspace", async () => {
  const w = d.engine.createWorkflow({ yaml: YAML("Scratch").replace(/  workingDirectory: .*\n/, "").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@cwrite notes.md # hi"\n`) }).workflow;
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${w.id}`);
  await page.getByTestId(`run-${w.id}`).click();
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
  const runs = d.engine.listRuns({ workflowId: w.id });
  assert.equal(runs.length, 1);
  await page.reload();
  await page.locator(".node[data-step=only]").click();
  await page.click(".tabs button:has-text('Overview')");
  await page.waitForSelector(".kv:has-text(\"This run's workspace\")");
  assert.equal(existsSync(join(d.engine.workspace(runs[0].id), "notes.md")), true);
});

test("run details keep the ID out of the header and task, with copy actions in the menu and Overview", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Run details").replace(/steps:[\s\S]*/, 'steps:\n  only:\n    prompt: "@say done"\n') });
  const { run } = d.engine.startRun(workflow.id, {});
  await page.goto(`${ui.url.split("?")[0]}#/runs/${run.id}`);
  await page.getByRole("heading", { name: "Log", exact: true }).waitFor();
  assert.equal(await page.locator(".run-head").getByText(workflow.name, { exact: true }).count(), 1);
  assert.ok(!(await page.locator(".run-head").innerText()).includes(run.id));
  assert.equal(await page.locator(".md").innerText(), "Log");
  // Record writes in this page without changing the system clipboard.
  await page.evaluate(() => {
    window.copies = [];
    navigator.clipboard.writeText = async text => { window.copies.push(text); };
  });
  await page.getByTitle("Run actions").click();
  await page.getByText("Copy run ID").waitFor();
  assert.equal(await page.getByText("Open run folder").count(), 0);
  await page.keyboard.press("Escape");
  await page.getByText("Copy run ID").waitFor({ state: "hidden" });
  await page.getByTitle("Run actions").click();
  await page.getByRole("button", { name: "Copy run ID" }).click();
  await page.getByRole("button", { name: "Overview" }).click();
  await page.locator(".kv").getByText(run.id, { exact: true }).waitFor();
  await page.getByTitle("Copy run ID").click();
  assert.deepEqual(await page.evaluate(() => window.copies), [run.id, run.id]);
  await page.reload();
  await page.getByTitle("Open workflow").click();
  await page.locator(".title-input[value='Run details']").waitFor();
});

test("one click runs the saved workflow with variables, then approve and edit the Task", async () => {
  await page.click("a.nav:has-text('Workflows')");
  await page.click(`[data-testid=run-${d.engine.listWorkflows().find((w) => w.name === "Research").id}]`);
  await page.waitForSelector("[data-testid=intervention]:has-text('Write decision.md?')");
  await page.waitForSelector("a.nav .badge:has-text('1')");
  await page.click("[data-testid=intervention] button:has-text('Allow')");
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 15000 });
  await page.waitForSelector(".md:has-text('chose option 2')");
  const md = await page.locator(".md").innerText();
  assert.doesNotMatch(md, /## Inputs/);
  assert.match(md, /found 3 options for ENG-123/);
  assert.match(md, /chose option 2 for ENG-123/);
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
  await page.waitForSelector(".transcript:has-text('researching ENG-123')");
});

test("failed step can be retried from the inspector", async () => {
  const w = d.engine.createWorkflow({ yaml: YAML("Flaky").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@failuntil 2"\n  after:\n    dependsOn: [only]\n    prompt: "@say after"\n`) }).workflow;
  const r = d.engine.startRun(w.id, {}).run;
  await page.goto(`${ui.url.split("?")[0]}#/runs/${r.id}/only`);
  await page.waitForSelector(".run-head .pill:has-text('Failed')", { timeout: 10000 });
  await page.waitForSelector(".node[data-step=after]:has-text('Skipped')");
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

    const w = d.engine.createWorkflow({ yaml: YAML("Needs login").replace(/steps:[\s\S]*/, `steps:\n  only:\n    prompt: "@say hi"\n`) }).workflow;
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
  const updated = await page.request.put(new URL(taskUrl, ui.url).href, { data: { content: "New notes" } });
  assert.equal(updated.status(), 200);
  await page.getByTestId("task-conflict").getByText("New notes").waitFor({ timeout: 5000 });
  assert.equal(await draft.inputValue(), "Unpublished draft");
  const save = page.locator(".tab-body button:has-text('Save')");
  assert.equal(await save.isDisabled(), true);
  await draft.fill("New notes and draft");
  await page.getByTestId("task-conflict").getByRole("button", { name: "I reviewed the changes" }).click();
  await save.click();
  await page.waitForSelector(".md:has-text('New notes and draft')");
  assert.equal(d.engine.tasks.read(id).content, "New notes and draft");
  await page.reload();
  await page.waitForSelector(".md:has-text('New notes and draft')");
  assert.equal(await page.locator(".tab-body select").count(), 0);
  assert.equal(await page.locator(".tab-body").getByText(/^v\d+$/).count(), 0);
});

test("a lost response retries the same request and reviewed revision", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Retry submission").replace(/steps:[\s\S]*/, 'steps:\n  step: { prompt: "@say done" }') });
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
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.waitForSelector(".run-head .pill:has-text('Succeeded')", { timeout: 10000 });
    assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 1);
    assert.equal(submissions[0].expectedRevisionId, workflow.revision.id);
    assert.ok(submissions[0].requestId);
    assert.ok(!("inputs" in submissions[0]));
    assert.deepEqual(submissions[1], submissions[0]);
  } finally { await page.unroute(url); }
});

test("a changed revision and a legacy daemon cannot launch an unreviewed workflow", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Version check") });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.route(`**/v1/workflows/${workflow.id}/runs`, async route => {
    d.engine.updateWorkflow(workflow.id, { yaml: YAML("Version check changed") });
    await route.continue();
  }, { times: 1 });
  await page.locator(".editor-head").getByRole("button", { name: "Run", exact: true }).click();
  await page.waitForSelector(".modal:has-text('changed')", { timeout: 5000 });
  assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 0);
  await page.locator(".modal").getByText("Close").click();
  await page.route("**/v1/health", route => route.fulfill({ json: { ok: true } }));
  try {
    await page.locator(".editor-head").getByRole("button", { name: "Run", exact: true }).click();
    await page.waitForSelector(".modal:has-text('restart')", { timeout: 5000 });
    assert.equal(d.engine.listRuns({ workflowId: workflow.id }).length, 0);
    await page.locator(".modal").getByText("Close").click();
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
  await page.getByTestId("more").click();
  assert.equal(await exportButton.isDisabled(), true);
  const complete = page.waitForResponse(path);
  slowResponse.resolve();
  await complete;
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('1 to fix')", { timeout: 3000 });
  assert.equal(await exportButton.isDisabled(), true);
  await page.getByTestId("title-input").fill("Validation");
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']:has-text('Ready')");
  await page.getByTestId("more").click();
  assert.equal(await exportButton.isDisabled(), false);
});

test("first focus selects a name for replacement and a second click places the caret", async () => {
  await page.goto(`${ui.url.split("?")[0]}#/workflows/new`);
  await page.getByTestId("add-first-step").click();
  const name = page.getByTestId("step-name");
  const selection = field => field.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd));
  await name.click();
  assert.equal(await selection(name), "Step 1");
  await page.keyboard.type("Research");
  assert.equal(await name.inputValue(), "Research");
  await name.click();
  assert.equal(await selection(name), "");
  await page.getByTestId("step-prompt").fill("Keep the prompt");
  await name.click();
  assert.equal(await selection(name), "Research");
  await page.getByTestId("step-prompt").click();
  assert.equal(await selection(page.getByTestId("step-prompt")), "");
  const title = page.getByTestId("title-input");
  await title.click();
  assert.equal(await selection(title), "Untitled workflow");
  await page.keyboard.type("Reading list");
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 1");
  const saved = d.engine.listWorkflows().find(w => w.name === "Reading list");
  assert.equal(saved.definition.steps.research.name, "Research");
});

test("editor shortcuts respect fields and dialogs, and Escape dismisses one layer", async () => {
  await page.goto(`${ui.url.split("?")[0]}#/workflows/new`);
  await page.getByTestId("add-first-step").waitFor();
  const cards = page.locator(".node[data-step]");
  await page.keyboard.press("a");
  assert.equal(await cards.count(), 0);
  await page.keyboard.press("Shift+KeyN");
  await page.getByTestId("step-prompt").click();
  await page.keyboard.press("Shift+KeyN");
  assert.equal(await page.getByTestId("step-prompt").inputValue(), "N");
  assert.equal(await cards.count(), 1);
  await page.getByTestId("more").click();
  await page.getByText("Keyboard shortcuts", { exact: true }).click();
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await help.waitFor();
  await page.keyboard.press("Backspace");
  assert.equal(await cards.count(), 1);
  await page.keyboard.press("n");
  assert.equal(await cards.count(), 1);
  await page.keyboard.press("Escape");
  await help.waitFor({ state: "detached" });
  assert.equal(await page.getByTestId("side-pane").count(), 1);
  await page.keyboard.press("n");
  await page.locator(".react-flow__edge").waitFor({ state: "attached" });
  assert.equal(await cards.count(), 2);
  await page.keyboard.press("Backspace");
  assert.equal(await cards.count(), 1);
  await page.keyboard.press("Control+z");
  assert.equal(await cards.count(), 2);
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await cards.count(), 1);
  // Undo the delete, second step, prompt edit and first step.
  for (let i = 0; i < 4; i++) await page.keyboard.press("Control+z");
  await page.getByTestId("add-first-step").waitFor();
});

test("canvas menu adds an independent step at the pointer and opens settings", async () => {
  await page.goto(`${ui.url.split("?")[0]}#/workflows/new`);
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']");
  const pane = page.locator(".react-flow__pane");
  const position = { x: 250, y: 210 };
  const box = await pane.boundingBox();
  await pane.click({ button: "right", position });
  await page.getByRole("menuitem", { name: "Add step here" }).click();
  // React Flow positions a card by its center after measuring it.
  await page.locator(".node.selected").waitFor();
  const first = await page.locator(".node.selected").boundingBox();
  assert.ok(Math.abs(first.x + first.width / 2 - box.x - position.x) < 2);
  assert.ok(Math.abs(first.y + first.height / 2 - box.y - position.y) < 2, JSON.stringify({ first, box, position }));
  await pane.click({ button: "right", position: { x: 260, y: 450 } });
  await page.getByRole("menuitem", { name: "Add step here" }).click();
  assert.equal(await page.locator(".node[data-step]").count(), 2);
  assert.equal(await page.locator(".react-flow__edge").count(), 0);
  await pane.click({ button: "right", position: { x: 60, y: 320 } });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.getByTestId("wf-name").waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await page.getByTestId("add-first-step").waitFor();
});

test("right-click actions target the clicked step or connection and undo as one edit", async () => {
  const { workflow } = d.engine.createWorkflow({ definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Step actions" },
    defaults: { harness: "fake" },
    steps: {
      plan: { prompt: "Write", outputs: { notes: { file: "artifacts/notes" } } },
      build: { prompt: "Implement", dependsOn: ["plan"], inputs: { notes: { from: "plan.notes" } }, retry: { max: 3 } },
    },
  } });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  const action = async (target, name) => {
    await target.click({ button: "right", force: target === edge });
    await page.getByRole("menuitem", { name, exact: true }).click();
  };
  const plan = page.locator(".node[data-step=plan]");
  const build = page.locator(".node[data-step=build]");
  const edge = page.locator(".react-flow__edge[data-id='plan->build']");
  await action(edge, "Remove connection");
  assert.equal(await edge.count(), 0);
  await page.keyboard.press("Control+z");
  await edge.waitFor({ state: "attached" });
  await action(plan, "Edit step");
  assert.equal(await page.getByTestId("step-prompt").inputValue(), "Write");
  await action(build, "Add step after");
  await page.locator(".react-flow__edge[data-id='build->step']").waitFor({ state: "attached" });
  await page.keyboard.press("Control+z");
  await page.keyboard.press("f");
  await action(build, "Delete step");
  assert.equal(await build.count(), 0);
  assert.equal(await edge.count(), 0);
  await page.keyboard.press("Control+z");
  await edge.waitFor({ state: "attached" });
  await action(build, "Duplicate step");
  assert.equal(await page.getByTestId("step-prompt").inputValue(), "Implement");
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 2");
  const saved = d.engine.getWorkflow(workflow.id).definition.steps;
  assert.deepEqual(saved["build-copy"], { name: "build (copy)", prompt: "Implement", retry: { max: 3 } });
  assert.equal(saved.build.inputs.notes.from, "plan.notes");
});

test("dragging near a saved row straightens the connector and survives reload", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Align steps") + `
x-oridag-layout:
  research: { x: 0, y: 52 }
  decide: { x: 260, y: 152 }
` });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']");
  const centerY = box => box.y + box.height / 2;
  const first = page.locator(".node[data-step=research]");
  const second = page.locator(".node[data-step=decide]");
  const edge = page.locator(".react-flow__edge-path");
  const start = await second.boundingBox();
  const x = start.x + start.width / 2;
  await page.mouse.move(x, centerY(start));
  await page.mouse.down();
  await page.mouse.move(x, centerY(start) - 2);
  await page.mouse.move(x, centerY(await first.boundingBox()) + 2, { steps: 12 });
  await page.mouse.up();
  const checkRow = async () => {
    assert.equal(centerY(await second.boundingBox()), centerY(await first.boundingBox()));
    assert.ok(await edge.evaluate(path => path.getBBox().height < 0.01));
  };
  await checkRow();
  await page.getByTestId("save").click();
  await page.waitForSelector(".crumbs .tag", { state: "detached" });
  await page.reload();
  await page.waitForSelector("[data-testid=validity][data-uptodate='1']");
  await checkRow();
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
  assert.equal(await limits.getByPlaceholder("1", { exact: true }).count(), 1);
  await page.getByRole("button", { name: /Advanced/ }).click();
  await page.getByPlaceholder("15", { exact: true }).fill("0");
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 2");
  const saved = d.engine.getWorkflow(workflow.id).definition;
  assert.equal(saved.steps.build.retry.max, 0);
  assert.equal(saved.steps.build.inputs.notes.from, "plan.plan");
});

test("one retry policy controls failures and waiting checks", async () => {
  const { workflow } = d.engine.createWorkflow({ definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Polling" },
    defaults: { harness: "fake" }, steps: { watch: { prompt: "watch" } },
  } });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  await page.click(".node[data-step=watch]");
  await page.getByRole("button", { name: /Advanced/ }).click();
  await page.getByText(/Waiting steps check up to 10 times/).waitFor();
  const field = (label) => page.locator(".field", { has: page.getByText(label, { exact: true }) }).locator("input");
  await field("Maximum retries").fill("4");
  assert.equal(await field("First delay").getAttribute("placeholder"), "30s");
  assert.equal(await field("Maximum delay").getAttribute("placeholder"), "10m");
  await field("First delay").fill("2m");
  await field("Delay multiplier").fill("1.5");
  await field("Maximum delay").fill("1h");
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 2");
  assert.deepEqual(d.engine.getWorkflow(workflow.id).definition.steps.watch.retry,
    { max: 4, backoff: { initial: "2m", factor: 1.5, max: "1h" } });
});

test("Inbox and run detail resolve durable requests and retain history after reload", async () => {
  const block = (kind, title, extra) => `@outcome 1 ${JSON.stringify({ status: "blocked", kind, title, ...extra })}`;
  const { workflow } = d.engine.createWorkflow({ definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Ship" },
    defaults: { harness: "fake" },
    steps: {
      review: { prompt: `@write artifacts/plan.md Draft plan\n${block("approval", "Review plan", { artifact: "artifacts/plan.md" })}` },
      clarify: { dependsOn: ["review"], prompt: block("question", "Which region?") },
      publish: { dependsOn: ["clarify"], prompt: block("approval", "Ready to publish?") },
      watch: { prompt: block("waiting", "PR open", { url: "https://example.com/123" }) },
    },
  } });
  const { id } = d.engine.startRun(workflow.id, {}).run;
  await page.goto(`${ui.url.split("?")[0]}#/inbox`);
  const card = title => page.getByTestId("inbox-card").filter({ hasText: title });
  const waiting = card("PR open");
  const review = card("Review plan");
  await waiting.getByText(/Next check/).waitFor();
  await review.waitFor();
  assert.match(await page.getByTestId("inbox-card").first().innerText(), /Review plan/);
  const badge = page.locator("a.nav:has-text('Inbox') .badge");
  assert.equal(await badge.textContent(), "1");
  assert.equal(await waiting.getByRole("link", { name: /Open link/ }).getAttribute("href"), "https://example.com/123");
  assert.deepEqual(await waiting.getByRole("button").allTextContents(), ["Check now"]);
  const preview = page.waitForResponse("**/v1/interventions/*/artifact");
  await review.getByRole("button", { name: "artifacts/plan.md" }).click();
  assert.equal((await preview).status(), 200);
  await page.getByRole("dialog").getByText("Draft plan").waitFor();
  await page.getByRole("button", { name: "Close" }).click();
  await review.getByRole("button", { name: "Request changes" }).click();
  const submit = page.getByRole("button", { name: "Submit" });
  assert.equal(await submit.isDisabled(), true);
  await review.getByRole("textbox").fill("Include a rollback");
  await submit.click();
  // Requesting changes cannot silently approve the next draft.
  await review.getByRole("button", { name: "Approve" }).click();
  const question = card("Which region?");
  await question.getByRole("textbox").fill("West");
  await submit.click();
  await card("Ready to publish?").getByRole("link").click();
  await page.waitForURL(`**/#/runs/${id}/publish`);
  await page.waitForSelector(".node[data-step=publish]:has-text('Blocked')");
  await page.getByRole("button", { name: "Approve" }).click();
  await badge.waitFor({ state: "detached" });
  await page.waitForSelector(".node[data-step=publish]:has-text('Succeeded')");
  await page.waitForSelector(".run-head .pill:has-text('Running')");
  await page.getByRole("button", { name: "Check now" }).click();
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')");
  await page.goto(`${ui.url.split("?")[0]}#/runs/${id}`);
  await page.reload();
  await page.getByRole("button", { name: "Overview" }).click();
  const history = page.locator(".request-history");
  await history.filter({ hasText: "Changes requested · Include a rollback" }).waitFor();
  await history.filter({ hasText: "Answered · West" }).waitFor();
  assert.equal(await history.filter({ hasText: "Approved" }).count(), 2);
  await history.filter({ hasText: "Check requested" }).waitFor();
  assert.equal(await page.getByTestId("intervention").count(), 0);
});

async function dragDivider(dx, dy = 0) {
  const divider = page.getByRole("separator");
  await divider.hover();
  const { x, y, width, height } = await divider.boundingBox();
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy, { steps: 5 });
  await page.mouse.up();
}

test("steps inherit workflow changes and reset individual overrides", async () => {
  const { workflow } = d.engine.createWorkflow({ definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Inheritance" },
    defaults: { harness: "fake", timeout: "25m", trust: "ask" },
    steps: { build: { prompt: "Build it", timeout: "10m", model: "custom" } },
  } });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  const panel = page.getByTestId("side-pane");
  const step = page.locator(".node[data-step=build]");
  const limits = page.getByTestId("exec");
  await panel.getByText("Test harness · Ask first · 25m").waitFor();
  await step.click();
  await limits.getByText("Test harness · From workflow · Ask first · 10m limit").click();
  await limits.getByRole("button", { name: "Reset Time limit to inherited value" }).click();
  await limits.getByPlaceholder("25m").waitFor();
  await limits.getByRole("button", { name: "Skip approvals" }).click();
  await limits.getByRole("button", { name: "Reset Tool permissions to inherited value" }).click();
  assert.equal(await limits.locator(".seg .on").innerText(), "Ask first");
  await page.keyboard.press("Control+z");
  assert.equal(await limits.locator(".seg .on").innerText(), "Skip approvals");
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await limits.locator(".seg .on").innerText(), "Ask first");
  await panel.getByRole("button", { name: "Close inspector" }).click();
  assert.ok(await panel.isHidden());
  await step.click();
  await limits.getByPlaceholder("25m").waitFor();
  await page.keyboard.press("Escape");
  await panel.getByRole("button", { name: /Step defaults/ }).click();
  await panel.locator('input[value="25m"]').fill("40m");
  await page.keyboard.press("Escape");
  assert.ok(await panel.isHidden());
  await step.click();
  await limits.getByRole("button", { name: /Agent and limits/ }).click();
  await limits.getByPlaceholder("40m").waitFor();
  await page.getByTestId("save").click();
  await page.waitForSelector("text=revision 2");
  const saved = d.engine.getWorkflow(workflow.id).definition;
  assert.equal(saved.defaults.timeout, "40m");
  assert.deepEqual(saved.steps.build, { prompt: "Build it", model: "custom" });
});

test("the editor shares a width across steps and settings and restores it after collapse and reload", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Inspector sizing") });
  await page.goto(`${ui.url.split("?")[0]}#/workflows/${workflow.id}`);
  const step = page.locator(".node[data-step=research]");
  const panel = page.getByTestId("side-pane");
  await step.click();
  await panel.waitFor();
  assert.equal((await panel.boundingBox()).width, 420);
  await dragDivider(-80);
  assert.equal((await panel.boundingBox()).width, 500);
  await dragDivider(260);
  assert.ok(await panel.isHidden());
  await step.click();
  assert.equal((await panel.boundingBox()).width, 500);
  await page.reload();
  await page.getByTestId("wf-name").waitFor();
  assert.equal((await panel.boundingBox()).width, 500);
  await page.getByRole("separator").dblclick();
  assert.ok(await panel.isHidden());
  await page.getByTitle("Show inspector").click();
  await page.getByTestId("wf-name").waitFor();
  await dragDivider(-400);
  const available = (await page.locator(".wf-editor").boundingBox()).width;
  assert.equal((await panel.boundingBox()).width, Math.floor(available * 0.65));
  assert.equal(await page.getByTestId("save").isDisabled(), true);
});

test("run inspector keeps drafts and tabs, with separate stacked and side-by-side sizes", async () => {
  const { workflow } = d.engine.createWorkflow({ yaml: YAML("Run inspector").replace(/  decide:[\s\S]*/, "") });
  const { run } = d.engine.startRun(workflow.id, {});
  await page.goto(`${ui.url.split("?")[0]}#/runs/${run.id}`);
  await page.waitForSelector(".run-head .pill:has-text('Succeeded')");
  const panel = page.locator("aside");
  const divider = page.getByRole("separator");
  assert.equal((await panel.boundingBox()).width, 440);
  await divider.press("ArrowLeft");
  const width = (await panel.boundingBox()).width;
  assert.ok(width > 440);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const draft = page.getByLabel("Task draft");
  await draft.fill("Unsaved draft");
  await divider.press("Enter");
  assert.ok(await panel.isHidden());
  await page.keyboard.press("Enter");
  assert.equal(await draft.inputValue(), "Unsaved draft");
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 900, height: 620 });
  await page.locator('[role=separator][aria-orientation=horizontal]').waitFor();
  const height = (await panel.boundingBox()).height;
  await dragDivider(0, 60);
  assert.equal((await panel.boundingBox()).height, height - 60);
  await page.setViewportSize(viewport);
  await page.reload();
  await divider.waitFor();
  assert.equal((await panel.boundingBox()).width, width);
  await page.getByRole("button", { name: "Overview" }).click();
  await page.getByTitle("Hide inspector").click();
  await page.getByTitle("Show inspector").click();
  await panel.getByText(run.id).waitFor();
  await page.getByTitle("Hide run details").click();
  await page.locator(".node[data-step=research]").click();
  await page.locator(".transcript").waitFor();
  await dragDivider(width - 320);
  assert.equal((await panel.boundingBox()).width, 320);
  assert.ok(await page.locator(".tab-body").evaluate(el => el.scrollWidth === el.clientWidth));
});

test("no console errors", () => { assert.deepEqual(errors, []); });
