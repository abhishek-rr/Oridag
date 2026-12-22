import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stepDisplayStatus, type Intervention, type RunView, type StepDef } from "@oridag/schema";
import { env, runTo, waitFor, type Env } from "./helpers.js";

let e: Env;
beforeEach(async () => { e = await env(); });
afterEach(async () => { vi.restoreAllMocks(); await e.close(); });

const wait = '{"status":"blocked","kind":"waiting","title":"PR open","url":"https://example.org/pr/1"}';
const question = '{"status":"blocked","kind":"question","title":"Which branch?"}';
const approval = '{"status":"blocked","kind":"approval","title":"Review plan","artifact":"artifacts/plan.md"}';

async function start(prompt: string, options: Partial<StepDef> = {}) {
  const { workflow } = await e.c.post("/v1/workflows", { definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Review" },
    defaults: { harness: "fake" },
    steps: { review: { prompt, ...options }, publish: { dependsOn: ["review"], prompt: "@append Published" } },
  } });
  return (await e.c.post(`/v1/workflows/${workflow.id}/runs`)).run.id as string;
}

async function open(runId: string) {
  return waitFor(async () => (await e.c.get<Intervention[]>(`/v1/interventions?runId=${runId}&status=open`))[0]);
}

function respond(item: Intervention, decision: string, text?: string) {
  return e.c.post(`/v1/interventions/${item.id}/respond`, { decision, text });
}

it("releases capacity, publishes progress, survives restart and feeds review decisions to a fresh attempt", async () => {
  const id = await start(`@write artifacts/plan.md draft
@outcome 1 ${approval}
@outcome 2 ${approval}
@outcome 3 ${question}`);
  const first = await open(id);
  expect(first).toMatchObject({ kind: "approval", payload: { durable: true, artifact: "artifacts/plan.md" }, expiresAt: null });
  expect(e.d.engine.activeCount()).toBe(0);
  expect(e.d.engine.getRun(id).steps.map(s => stepDisplayStatus(s.status))).toEqual(["blocked", "pending"]);
  await e.restart();
  expect((await open(id)).id).toBe(first.id);
  const spy = vi.spyOn(e.d.engine.adapters.fake, "run");
  await expect(respond(first, "deny", "   ")).rejects.toMatchObject({ status: 422 });
  await expect(respond(first, "check")).rejects.toMatchObject({ status: 422 });
  await respond(first, "deny", "Add a diagram");
  const second = await open(id);
  expect(second.id).not.toBe(first.id);
  await expect(respond(first, "allow")).rejects.toMatchObject({ status: 409 });
  await respond(second, "allow");
  const third = await open(id);
  expect(third.kind).toBe("question");
  await expect(respond(third, "allow")).rejects.toMatchObject({ status: 422 });
  await expect(respond(third, "answer", "")).rejects.toMatchObject({ status: 422 });
  await respond(third, "answer", "release");
  const done: RunView = await runTo(e.c, id);
  expect(done.status).toBe("succeeded");
  expect(done.steps.map(s => s.attemptCount)).toEqual([4, 1]);
  expect(done.interventions.map(i => i.status)).toEqual(["resolved", "resolved", "resolved"]);
  const prompts = spy.mock.calls.map(([ctx]) => ctx.prompt);
  expect(prompts[0]).toContain("Changes requested\nAdd a diagram");
  expect(prompts[1]).toContain("Review plan\nApproved");
  expect(prompts[2]).toContain("Which branch?\nAnswer\nrelease");
  const task = (await e.c.get(`/v1/runs/${id}/task`)).content;
  expect(task).toContain("Add a diagram");
  expect(task).toContain("Approved");
  expect(task).toContain("release");
  expect(task).toContain("Published");
});

it("counts only actionable requests, waits without polling a human, and wakes at most once", async () => {
  const id = await start(`@outcome 1 ${wait}`);
  const item = await open(id);
  expect(item.nextCheckAt! - item.createdAt).toBeCloseTo(300_000, -3);
  expect(e.d.engine.getRun(id).openInterventions).toBe(0);
  await expect(respond(item, "answer", "no")).rejects.toMatchObject({ status: 422 });
  await e.c.post(`/v1/runs/${id}/pause`);
  const replies = await Promise.allSettled([respond(item, "check"), respond(item, "check")]);
  expect(replies.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(e.d.engine.getRun(id).steps[0]).toMatchObject({ status: "ready", attemptCount: 1 });
  await e.restart();
  await e.c.post(`/v1/runs/${id}/resume`);
  const done: RunView = await runTo(e.c, id);
  expect(done.status).toBe("succeeded");
  expect(done.steps[0].attemptCount).toBe(2);
  expect(done.interventions).toHaveLength(1);
});

it("rechecks an open PR, addresses feedback once and releases the next step only after merge", async () => {
  const agent = e.d.engine.adapters.fake;
  const execute = agent.run.bind(agent);
  const observations = ["open", "feedback", "merged"];
  vi.spyOn(agent, "run").mockImplementation(async ctx => {
    if (ctx.env.ORIDAG_STEP_ID !== "review") return execute(ctx);
    const state = observations.shift();
    const update = state === "feedback" ? "@append Addressed comment 12" : "";
    const outcome = state === "merged" ? '{"status":"succeeded"}' : wait;
    return execute({ ...ctx, prompt: ctx.prompt + "\n" + update + "\n@outcome * " + outcome });
  });
  const id = await start("Monitor the PR", { retry: { max: 2, backoff: { initial: "50ms", factor: 2 } } });
  const result: RunView = await runTo(e.c, id);
  expect(result.status).toBe("succeeded");
  expect(result.steps.map(step => step.attemptCount)).toEqual([3, 1]);
  expect(result.interventions.map(item => item.response?.decision)).toEqual(["check", "check"]);
  const task = e.d.engine.tasks.read(id).content;
  expect(task.match(/Addressed comment 12/g)).toHaveLength(1);
  expect(task).toContain("Published");
});

it("persists external check times and wakes an overdue check after restart", async () => {
  const id = await start(`@outcome 1 ${wait}`);
  const first = await open(id);
  await e.restart();
  expect((await open(id)).nextCheckAt).toBe(first.nextCheckAt);
  e.d.db.exec("UPDATE step_runs SET next_retry_at=1 WHERE status='suspended'");
  await e.restart();
  const done: RunView = await runTo(e.c, id);
  expect(done.status).toBe("succeeded");
  expect(done.interventions[0].response?.decision).toBe("check");
  expect(done.steps[0].attemptCount).toBe(2);
});

it("shares the configured backoff and budget across failures and checks, excluding human answers", async () => {
  const id = await start(`@outcome * ${wait}
@outcome 1 ${question}
@outcome 2 {"status":"failed","error":"network"}`, { retry: { max: 2, backoff: { initial: "1s", factor: 3, max: "2s" } } });
  await respond(await open(id), "answer", "main");
  const item = await open(id);
  expect(item.nextCheckAt! - item.createdAt).toBeCloseTo(2000, -3);
  await respond(item, "check");
  const done: RunView = await runTo(e.c, id);
  expect(done.steps[0]).toMatchObject({ status: "failed", errorCode: "checks_exhausted", attemptCount: 4 });
  expect(stepDisplayStatus(done.steps[1].status)).toBe("skipped");
  expect(done.status).toBe("failed");
});

it("requires declared final outputs only when the step claims success", async () => {
  const id = await start(`@outcome 1 ${question}`, { outputs: { report: { file: "artifacts/report" } } });
  await respond(await open(id), "answer", "main");
  const done = await runTo(e.c, id);
  expect(done.steps[0]).toMatchObject({ status: "failed", errorCode: "missing_output", attemptCount: 2 });
});

it("rejects invalid outcomes even with retry enabled and does not run descendants", async () => {
  const id = await start('@outcome 1 {"status":"blocked"}', { retry: { max: 2 } });
  const done = await runTo(e.c, id);
  expect(done.steps[0]).toMatchObject({ status: "failed", errorCode: "invalid_outcome", attemptCount: 1 });
  expect(done.steps[1].attemptCount).toBe(0);
});

it("cancels a durable wait and rejects late check requests", async () => {
  const id = await start(`@outcome * ${wait}`);
  const item = await open(id);
  await e.c.post(`/v1/runs/${id}/cancel`);
  await expect(respond(item, "check")).rejects.toMatchObject({ status: 409 });
  const done = await runTo(e.c, id);
  expect(done.status).toBe("canceled");
  expect(done.interventions[0].status).toBe("canceled");
});

it("honors an explicit human response deadline even if the daemon was offline", async () => {
  await e.c.put("/v1/settings", { defaults: { interventionTimeout: "1h" } });
  const id = await start(`@outcome 1 ${question}`);
  const item = await open(id);
  expect(item.expiresAt).toBeGreaterThan(item.createdAt);
  e.d.db.exec("UPDATE interventions SET expires_at=1");
  await e.restart();
  const done = await runTo(e.c, id);
  expect(done.interventions[0].status).toBe("expired");
  expect(done.steps[0].errorCode).toBe("intervention_timeout");
});

it("pins the review to the submitted file and rejects stale approvals", async () => {
  const id = await start(`@write artifacts/plan.md first\n@outcome 1 ${approval}`);
  const item = await open(id);
  const url = `/v1/interventions/${item.id}/artifact`;
  expect(await e.c.get(url)).toBe("first");
  writeFileSync(e.d.engine.tasks.artifactPath(id, "plan.md"), "replacement");
  await expect(e.c.get(url)).rejects.toMatchObject({ status: 409 });
  await expect(respond(item, "allow")).rejects.toMatchObject({ status: 409 });
  expect((await open(id)).id).toBe(item.id);
  await respond(item, "deny", "Present the new draft");
  const renewed = await open(id);
  expect(renewed.kind).toBe("approval");
  await respond(renewed, "allow");
  expect((await runTo(e.c, id)).status).toBe("succeeded");
});

it("asks for a new approval before launching if the artifact changed while paused", async () => {
  const id = await start(`@write artifacts/plan.md draft\n@outcome 1 ${approval}`);
  const original = await open(id);
  await e.c.post(`/v1/runs/${id}/pause`);
  await respond(original, "allow");
  writeFileSync(e.d.engine.tasks.artifactPath(id, "plan.md"), "replacement");
  await e.c.post(`/v1/runs/${id}/resume`);
  const fresh = await open(id);
  expect(fresh.id).not.toBe(original.id);
  expect(e.d.engine.getRun(id).steps[0].attemptCount).toBe(1);
  expect(await e.c.get(`/v1/interventions/${fresh.id}/artifact`)).toBe("replacement");
  await e.c.post(`/v1/runs/${id}/cancel`);
});

it("stops publication if a second writer replaces a reviewed artifact during the next attempt", async () => {
  const id = await start(`@write artifacts/plan.md first\n@outcome 1 ${approval}`);
  const item = await open(id);
  const adapter = e.d.engine.adapters.fake;
  const execute = adapter.run.bind(adapter);
  vi.spyOn(adapter, "run").mockImplementationOnce(ctx => {
    writeFileSync(e.d.engine.tasks.artifactPath(id, "plan.md"), "new content");
    return execute(ctx);
  });
  await respond(item, "allow");
  const done = await runTo(e.c, id);
  expect(done.steps[0].errorCode).toBe("output_conflict");
  expect(done.steps[1].attemptCount).toBe(0);
});

it("never replays a previous approval after a later request was canceled", async () => {
  const id = await start(`@write artifacts/plan.md draft
@outcome 1 ${approval}
@outcome 2 ${approval.replace("Review plan", "Review updated plan")}`);
  await respond(await open(id), "allow");
  await open(id);
  await e.c.post(`/v1/runs/${id}/cancel`);
  await runTo(e.c, id);
  const spy = vi.spyOn(e.d.engine.adapters.fake, "run");
  await e.c.post(`/v1/runs/${id}/steps/review/retry`);
  const refreshed = await open(id);
  expect(refreshed.title).toBe("Review updated plan");
  await respond(refreshed, "allow");
  expect((await runTo(e.c, id)).status).toBe("succeeded");
  const resume = spy.mock.calls[0][0].prompt.split("</task-md>").at(-1);
  expect(resume).toContain("Review updated plan");
  expect(resume).not.toContain("Review plan\nApproved");
});

it.each(["reply", "retry"])("preserves a required TASK.md input after a %s", async action => {
  const { workflow } = await e.c.post("/v1/workflows", { definition: {
    apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Context" },
    defaults: { harness: "fake" },
    steps: {
      prep: { prompt: "@append Context", outputs: { notes: { file: "TASK.md" } } },
      review: { dependsOn: ["prep"], inputs: { notes: { from: "prep.notes" } },
        prompt: `@append Review started\n@outcome 1 ${question}` },
    },
  } });
  const { run } = await e.c.post(`/v1/workflows/${workflow.id}/runs`);
  const item = await open(run.id);
  if (action === "reply") {
    await respond(item, "answer", "release");
  } else {
    await e.c.post(`/v1/runs/${run.id}/cancel`);
    await runTo(e.c, run.id);
    await e.c.post(`/v1/runs/${run.id}/steps/review/retry`);
  }
  expect((await runTo(e.c, run.id)).status).toBe("succeeded");
});

it("rolls back both the decision and Task note when a transaction fails", async () => {
  const id = await start(`@outcome 1 ${question}`);
  const item = await open(id);
  const task = e.d.engine.tasks.read(id);
  e.d.db.exec(`CREATE TRIGGER simulate_failure BEFORE UPDATE ON step_runs
    WHEN OLD.status='suspended' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  expect(() => e.d.engine.respondIntervention(item.id, { decision: "answer", text: "rollback" })).toThrow("simulated failure");
  e.d.db.exec("DROP TRIGGER simulate_failure");
  expect(e.d.engine.tasks.read(id)).toEqual(task);
  expect((await open(id)).id).toBe(item.id);
  await respond(item, "answer", "release");
  expect((await runTo(e.c, id)).status).toBe("succeeded");
});

it("undoes an interrupted reply on restart only if the Inbox decision did not commit", async () => {
  const id = await start(`@outcome 1 ${question}`);
  const item = await open(id);
  const undo = join(e.d.paths.tasksDir, ".pending-feedback", item.id);
  const file = e.d.engine.tasks.file(id);
  const original = e.d.engine.tasks.read(id).content;
  writeFileSync(undo, original);
  writeFileSync(file, original + "interrupted reply");
  await e.restart();
  expect(e.d.engine.tasks.read(id).content).toBe(original);
  expect(existsSync(undo)).toBe(false);
  await respond(item, "answer", "release");
  await runTo(e.c, id);
  expect(existsSync(undo)).toBe(false);
  writeFileSync(undo, original);
  await e.restart();
  expect(e.d.engine.tasks.read(id).content).toContain("release");
  expect(existsSync(undo)).toBe(false);
});
