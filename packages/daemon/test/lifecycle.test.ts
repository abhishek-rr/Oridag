import { existsSync, mkdirSync, renameSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { startDaemon, AlreadyRunningError } from "../src/daemon.js";
import { openDb, tx } from "../src/db.js";
import { EventLog } from "../src/events.js";
import { env, runTo, waitFor, wf, type Env } from "./helpers.js";

it("never publishes rolled back events, including nested writes on different connections", () => {
  const first = openDb(":memory:");
  const second = openDb(":memory:");
  try {
    const log = new EventLog(first);
    const seen: string[] = [];
    log.on("event", event => seen.push(event.type));
    expect(() => tx(first, () => {
      tx(first, () => log.emitEvent("rolled_back"));
      expect(() => tx(second, () => {
        new EventLog(second).emitEvent("independent");
        throw Error("second");
      })).toThrow("second");
      throw Error("first");
    })).toThrow("first");
    tx(first, () => log.emitEvent("committed"));
    expect(seen).toEqual(["committed"]);
    expect(new EventLog(second).latest()).toBe(0);
  } finally {
    first.close();
    second.close();
  }
});

describe("daemon ownership and transitions", () => {
  let e: Env;
  beforeEach(async () => { e = await env({ safeMode: true }); });
  afterEach(async () => { await e.close(); });

  async function create(steps = "  a: { prompt: hi }\n") {
    return (await e.c.post("/v1/workflows", { yaml: wf(e.project, steps) })).workflow;
  }

  it("migrates v2 once without rewriting prior runs or their tasks", async () => {
    const workflow = await create();
    const { run } = await e.c.post(`/v1/workflows/${workflow.id}/runs`);
    const url = `/v1/runs/${run.id}`;
    const task = await e.c.get(url + "/task");
    await e.c.post(url + "/pause");
    e.d.db.exec(`
      CREATE TABLE task_versions (run_id TEXT, seq INTEGER, sha TEXT);
      ALTER TABLE step_runs DROP COLUMN task_checkpoint;
      DROP INDEX one_open_block;
      DROP INDEX block_history;
      ALTER TABLE interventions DROP COLUMN durable;
      DROP INDEX attempts_step;
      DROP INDEX interventions_run;
      ALTER TABLE schedule_state DROP COLUMN pending_at;
      ALTER TABLE runs DROP COLUMN defaults_json;
      PRAGMA user_version=2;
    `);
    for (let i = 0; i < 2; i++) {
      await e.restart();
      expect(await e.c.get(url)).toMatchObject({ revisionId: run.revisionId, status: "paused" });
      expect(await e.c.get(url + "/task")).toEqual(task);
      expect(e.d.db.prepare("SELECT name FROM sqlite_master WHERE name='task_versions'").get()).toBeUndefined();
      expect(e.d.db.prepare("SELECT defaults_json FROM runs").get()).toMatchObject({ defaults_json: null });
    }
  });

  it("rejects malformed settings and request fields before changing state", async () => {
    const settings = await e.c.get("/v1/settings");
    for (const patch of [[], null, { defaults: null }, { defaults: [] }, { defaults: { workingDirectory: 42 } },
      { harnessPaths: [] }, { defaults: { timeout: {} } }, { logRetentionDays: "one" }]) {
      await expect(e.c.put("/v1/settings", patch)).rejects.toMatchObject({ status: 422 });
    }
    expect(await e.c.get("/v1/settings")).toEqual(settings);
    await expect(e.c.get("/v1/runs?limit=NaN")).rejects.toMatchObject({ status: 400 });
    const workflow = await create();
    const url = `/v1/workflows/${workflow.id}/runs`;
    await expect(e.c.post(url, [])).rejects.toMatchObject({ status: 422 });
    await expect(e.c.post(url, { requestId: 123 })).rejects.toMatchObject({ status: 422 });
    expect(await e.c.get("/v1/runs")).toHaveLength(0);
    const { run } = await e.c.post(url);
    const task = `/v1/runs/${run.id}/task`;
    await expect(e.c.put(task, { content: "wrong", version: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(e.c.put(task, { content: "wrong" }, { "if-match": "bad" })).rejects.toMatchObject({ status: 400 });
  });

  it("excludes a second daemon even on a different socket", async () => {
    const second = startDaemon({ dataDir: e.d.paths.dataDir, socket: join(e.dir, "two.sock"), quiet: true });
    const failure = await second.then(d => d.stop(), error => error);
    expect(failure).toBeInstanceOf(AlreadyRunningError);
  });

  it("resumes an interrupted parent with waiting descendants and preserves holds", async () => {
    const w = await create("  a: { prompt: hi }\n  b: { prompt: hi, dependsOn: [a] }\n");
    const { run } = await e.c.post('/v1/workflows/' + w.id + '/runs');
    const url = '/v1/runs/' + run.id;
    await e.c.post(url + "/steps/b/hold");
    e.d.db.prepare("UPDATE step_runs SET status='interrupted' WHERE id=?").run(run.steps[0].id);
    e.d.engine.tick();
    expect((await e.c.get(url)).status).toBe("interrupted");
    await e.c.post(url + "/resume");
    expect((await e.c.get(url)).steps[1].held).toBe(true);
    await e.c.post(url + "/steps/b/release");
    await e.c.post("/v1/safe-mode/exit");
    expect((await runTo(e.c, run.id)).status).toBe("succeeded");
  });

  it("filters on the status a client sees", async () => {
    const w = await create();
    const { run } = await e.c.post('/v1/workflows/' + w.id + '/runs');
    await e.c.post('/v1/runs/' + run.id + '/pause');
    expect(await e.c.get("/v1/runs?status=paused")).toMatchObject([{ id: run.id }]);
    expect(await e.c.get("/v1/runs?status=running")).toEqual([]);
  });

  it("releases capacity if creating a private Task fails", async () => {
    const w = await create();
    vi.spyOn(e.d.engine.tasks, "prepareAttempt").mockImplementationOnce(() => { throw Error("setup failed"); });
    const url = '/v1/workflows/' + w.id + '/runs';
    const first = await e.c.post(url);
    await e.c.post("/v1/safe-mode/exit");
    const failed = await runTo(e.c, first.run.id, ["failed"], 1500);
    expect(failed.steps[0].error).toContain("setup failed");
    expect(e.d.engine.activeCount()).toBe(0);
    expect((await runTo(e.c, (await e.c.post(url)).run.id)).status).toBe("succeeded");
  });

  it("checks the reviewed revision but reconciles an earlier accepted request first", async () => {
    const w = await create();
    const url = '/v1/workflows/' + w.id;
    const body = { expectedRevisionId: w.revision.id, requestId: "submission" };
    const { run } = await e.c.post(url + "/runs", body);
    await e.c.put(url, { yaml: wf(e.project, "  a: { prompt: changed }\n") });
    expect((await e.c.post(url + "/runs", body)).run.id).toBe(run.id);
    await expect(e.c.post(url + "/runs", { ...body, requestId: "new" })).rejects.toMatchObject({ status: 409 });
  });

  it("freezes inherited defaults for dispatch, history and retry across restart", async () => {
    await e.c.put("/v1/settings", { defaults: { harness: "fake", workingDirectory: e.project } });
    const yaml = 'apiVersion: oridag.dev/v1alpha1\nkind: Workflow\nmetadata: {name: defaults}\nsteps:\n  do: {prompt: "@failuntil 2"}';
    const { workflow } = await e.c.post("/v1/workflows", { yaml });
    const { run } = await e.c.post('/v1/workflows/' + workflow.id + '/runs');
    await e.c.put("/v1/settings", { defaults: { harness: "fake", workingDirectory: join(e.dir, "missing") } });
    await e.restart({ safeMode: false });
    const failed = await runTo(e.c, run.id);
    expect(failed.steps[0].workingDirectory).toBe(e.project);
    await e.c.post('/v1/runs/' + run.id + '/steps/do/retry');
    expect((await runTo(e.c, run.id)).status).toBe("succeeded");
  });

  it("does not admit a run when Task seeding fails", async () => {
    const w = await create();
    vi.spyOn(e.d.engine.tasks, "seed").mockImplementationOnce(() => { throw Error("no space"); });
    expect(() => e.d.engine.startRun(w.id)).toThrow("no space");
    expect(e.d.engine.listRuns()).toEqual([]);
  });

  it("keeps a damaged private Task for manual recovery without blocking startup", async () => {
    const workflow = await create("  a: { prompt: hi, idempotent: true }\n");
    const { run } = e.d.engine.startRun(workflow.id);
    const work = e.d.engine.tasks.prepareAttempt(run.id, "broken");
    renameSync(join(work, "TASK.md"), join(work, "backup"));
    mkdirSync(join(work, "TASK.md"));
    e.d.db.prepare(`INSERT INTO attempts(id,step_run_id,run_id,n,status,epoch,nonce,pid,pid_start,started_at)
      VALUES ('broken',?,?,1,'running',1,'nonce',99999999,'gone',1)`).run(run.steps[0].id, run.id);
    e.d.db.exec("UPDATE step_runs SET status='running',attempt_count=1");
    await e.restart();
    const result = await e.c.get(`/v1/runs/${run.id}`);
    expect(result.status).toBe("interrupted");
    expect(result.steps[0].error).toContain("private Task");
    expect(existsSync(join(work, "backup"))).toBe(true);
  });

  it.each(["intervention_canceled", "intervention_timeout"])("preserves %s after a crash during termination", async code => {
    const workflow = await create("  a: { prompt: hi, idempotent: true }\n");
    const { run } = e.d.engine.startRun(workflow.id);
    e.d.db.prepare(`INSERT INTO attempts(id,step_run_id,run_id,n,status,epoch,nonce,pid,pid_start,started_at,error_code)
      VALUES ('pending',?,?,1,'waiting',1,'nonce',99999999,'gone',1,?)`).run(run.steps[0].id, run.id, code);
    e.d.db.exec("UPDATE step_runs SET status='awaiting_intervention',attempt_count=1");
    await e.restart();
    const result = await e.c.get(`/v1/runs/${run.id}`);
    expect(result.steps[0]).toMatchObject({
      status: code === "intervention_canceled" ? "canceled" : "failed", attemptCount: 1,
    });
  });

  it("requires restart if the daemon cannot persist a terminal result", async () => {
    const workflow = await create();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      e.d.db.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE OF ended_at ON attempts
        BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      e.d.engine.startRun(workflow.id);
      await e.c.post("/v1/safe-mode/exit");
      await waitFor(async () => (await e.c.get("/v1/health")).restartRequired);
      expect(e.d.engine.activeCount()).toBe(0);
      await expect(e.c.post("/v1/safe-mode/exit")).rejects.toMatchObject({ status: 409 });
      e.d.db.exec("DROP TRIGGER reject_completion");
      await e.restart();
      expect((await e.c.get("/v1/health")).restartRequired).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it("rejects a late approval and cancels only the waiting step", async () => {
    const workflow = await create('  a: { prompt: "@ask continue?", onInterventionTimeout: cancel }\n  b: { prompt: "@say sibling" }\n');
    const { run } = e.d.engine.startRun(workflow.id);
    await e.c.post("/v1/safe-mode/exit");
    const question = await waitFor(async () => (await e.c.get("/v1/interventions?status=open"))[0]);
    e.d.db.exec("UPDATE interventions SET expires_at=1");
    await expect(e.c.post(`/v1/interventions/${question.id}/respond`, { decision: "allow" })).rejects.toMatchObject({ status: 409 });
    const result = await runTo(e.c, run.id);
    expect(result.steps).toMatchObject([{ status: "canceled" }, { status: "succeeded" }]);
    expect(result.interventions[0].status).toBe("expired");
  });

  it("enforces failure on expiry even when an adapter treats denial as success", async () => {
    const w = await create('  a: { prompt: "@question hello", interventionTimeout: 50ms }\n');
    const { run } = await e.c.post('/v1/workflows/' + w.id + '/runs');
    await e.c.post("/v1/safe-mode/exit");
    const result = await runTo(e.c, run.id);
    expect(result.steps[0]).toMatchObject({ status: "failed", errorCode: "intervention_timeout" });
  });

  it("restores a deleted workflow with its revision history and schedules off", async () => {
    const yaml = wf(e.project, "  a: { prompt: hello }\n").replace("metadata:", "metadata:\n  id: wf_Example");
    await e.c.post("/v1/workflows", { yaml });
    await e.c.del("/v1/workflows/wf_Example");
    const { workflow } = await e.c.post("/v1/workflows", {
      yaml: yaml + 'triggers: [{id: daily, type: schedule, cron: "0 0 * * *", timezone: UTC}]',
    });
    expect(workflow).toMatchObject({ enabled: false, revision: { seq: 2 } });
  });
});

it("refuses to mutate a newer database", async () => {
  const e = await env();
  try {
    e.d.db.exec("PRAGMA user_version=1000");
    await e.d.stop();
    const result = await startDaemon({ dataDir: e.d.paths.dataDir, quiet: true }).then(d => d.stop(), error => error);
    expect(String(result)).toContain("newer version");
  } finally { await e.close(); }
});
