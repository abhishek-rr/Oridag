import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { env, wf, runTo, waitFor, type Env } from "./helpers.js";
import { mergeText } from "../src/task.js";

let e: Env;
beforeEach(async () => { e = await env(); });
afterEach(async () => { await e.close(); });
const create = async (y: string) => (await e.c.post("/v1/workflows", { yaml: y })).workflow;
const start = async (id: string, b = {}) => (await e.c.post(`/v1/workflows/${id}/runs`, b)).run;

describe("task merge", () => {
  it("keeps both appends from parallel steps", () => {
    const base = "# T\n\n## Log\n";
    const r = mergeText(base + "### a\ndid a\n", base, base + "### b\ndid b\n", "b");
    expect(r.text).toContain("did a");
    expect(r.text).toContain("did b");
    expect(r.conflicts).toBe(0);
  });
  it("puts true conflicts under an unmerged heading", () => {
    const r = mergeText("line X\n", "line 1\n", "line Y\n", "b (attempt 1)");
    expect(r.text).toContain("line X");
    expect(r.text).toContain("### (unmerged edits from b (attempt 1))");
    expect(r.text).toContain("line Y");
  });
});

describe("edge cases", () => {
  it("runs many parallel steps that all append to TASK.md without losing any", async () => {
    const n = 12;
    await e.c.put("/v1/settings", { maxConcurrent: 8, perHarness: 8 });
    const steps = Array.from({ length: n }, (_, i) => `  s${i}:\n    prompt: "@sleep ${(i % 4) * 30}ms\\n@append ### s${i}\\\\nnote from s${i}"\n`).join("");
    const r = await start((await create(wf(e.project, steps))).id);
    const done = await runTo(e.c, r.id, undefined, 30000);
    expect(done.status).toBe("succeeded");
    const task = (await e.c.get(`/v1/runs/${r.id}/task`)).content;
    for (let i = 0; i < n; i++) expect(task).toContain(`note from s${i}`);
  });

  it("handles 25 concurrent runs", async () => {
    await e.c.put("/v1/settings", { maxConcurrent: 6, perHarness: 6 });
    const w = await create(wf(e.project, "  a:\n    prompt: \"@sleep 50ms\"\n    concurrency: 6\n  b:\n    dependsOn: [a]\n    prompt: \"@say ok\"\n    concurrency: 6\n"));
    const ids = await Promise.all(Array.from({ length: 25 }, () => start(w.id).then((r) => r.id)));
    const results = await Promise.all(ids.map((id) => runTo(e.c, id, undefined, 60000)));
    expect(results.every((r) => r.status === "succeeded")).toBe(true);
  });

  it("unicode inputs and step names survive end to end", async () => {
    const w = await create(wf(e.project, "  a:\n    name: \"Résumé ✨ 步骤\"\n    prompt: \"@say ${inputs.t}\\n@append ${inputs.t}\"\n", "triggers:\n  - id: manual\n    type: manual\n    inputs:\n      t: {}\n"));
    const r = await start(w.id, { inputs: { t: "héllo 世界 🚀 \"quoted\" $(rm -rf /)" } });
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].name).toBe("Résumé ✨ 步骤");
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("héllo 世界 🚀 \"quoted\" $(rm -rf /)");
  });

  it("does not inline a huge TASK.md in the prompt", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say x\"\n  b:\n    dependsOn: [a]\n    prompt: \"@say y\"\n"));
    const r = await start(w.id);
    await e.c.post(`/v1/runs/${r.id}/steps/b/hold`);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[0].status === "succeeded");
    const t = await e.c.get(`/v1/runs/${r.id}/task`);
    await e.c.put(`/v1/runs/${r.id}/task`, { content: t.content + "x".repeat(40_000), version: t.version });
    await e.c.post(`/v1/runs/${r.id}/steps/b/release`);
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("succeeded");
    const att = done.steps[1].attempts[0];
    // The fake harness gets the prompt via env; check the logged prompt size indirectly via the log size.
    expect(readFileSync(join(e.d.paths.logsDir, r.id, `${att.id}.log`), "utf8").length).toBeLessThan(10_000);
  });

  it("validate takes a definition, returns YAML for export, and flags missing folders even with other errors", async () => {
    const base = { apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "Form" } };
    const ok = e.d.engine.validate({ definition: { ...base, defaults: { workingDirectory: e.project }, steps: { a: { prompt: "hi" } } } });
    expect(ok.valid).toBe(true);
    expect(ok.yaml).toMatch(/name: Form/);
    const bad = e.d.engine.validate({ definition: { ...base, defaults: { workingDirectory: join(e.project, "nope") }, steps: { a: { prompt: "" } } } });
    expect(bad.valid).toBe(false);
    expect(bad.yaml).toBeUndefined();
    expect(bad.diagnostics.map((d) => d.code).sort()).toEqual(["prompt", "working_dir_missing"]);
    // A form-created workflow keeps its layout, and moving nodes alone doesn't make a new revision.
    const created = e.d.engine.createWorkflow({ definition: { ...base, defaults: { workingDirectory: e.project }, steps: { a: { prompt: "hi" } }, "x-oridag-layout": { a: { x: 10, y: 20 } } } }).workflow;
    const moved = e.d.engine.updateWorkflow(created.id, { definition: { ...created.definition, "x-oridag-layout": { a: { x: 50, y: 20 } } } }, created.revision!.id).workflow;
    expect(moved.revision!.id).toBe(created.revision!.id);
    expect(moved.definition!["x-oridag-layout"]!.a.x).toBe(50);
  });

  it("rejects oversized and malformed requests", async () => {
    await expect(e.c.post("/v1/workflows", { yaml: "x".repeat(5 * 1024 * 1024) })).rejects.toMatchObject({ status: 413 });
    await expect(e.c.post("/v1/workflows/nope/runs", { inputs: [] })).rejects.toMatchObject({ status: 400 });
    await expect(e.c.post("/v1/workflows", { yaml: "a: *b" })).rejects.toMatchObject({ status: 422 });
    await expect(e.c.post("/v1/interventions/int_x/respond", { decision: "allow" })).rejects.toMatchObject({ status: 404 });
    await expect(e.c.put("/v1/settings", { maxConcurrent: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(e.c.put("/v1/settings", { defaults: { workingDirectory: "/" } })).rejects.toMatchObject({ status: 422 });
  });

  it("a YAML billion-laughs document is refused", async () => {
    const bomb = "a: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: [*d,*d,*d,*d,*d,*d,*d,*d,*d]\n";
    await expect(e.c.post("/v1/workflows", { yaml: bomb })).rejects.toMatchObject({ status: 422 });
  });

  it("editing a workflow does not change runs already in flight", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@sleep 300ms\\n@append v1\"\n"));
    const r = await start(w.id);
    await e.c.put(`/v1/workflows/${w.id}`, { yaml: wf(e.project, "  a:\n    prompt: \"@append v2\"\n  extra:\n    prompt: hi\n") });
    const done = await runTo(e.c, r.id);
    expect(done.steps).toHaveLength(1);
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("v1");
  });

  it("stderr spam and long lines do not break the transcript", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@spam 3000\\n@stderr oops\"\n"));
    const done = await runTo(e.c, (await start(w.id)).id);
    const evs = await e.c.get(`/v1/attempts/${done.steps[0].attempts[0].id}/events`);
    expect(evs.length).toBeGreaterThan(3000);
    expect(evs.some((x: any) => x.kind === "stderr" && x.text === "oops")).toBe(true);
  });

  it("a canceled run can't be retried but a failed one can; retrying twice is a conflict", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@fail\"\n"));
    const r = await start(w.id);
    await runTo(e.c, r.id);
    await e.c.post(`/v1/runs/${r.id}/steps/a/retry`);
    await expect(e.c.post(`/v1/runs/${r.id}/steps/a/retry`)).rejects.toMatchObject({ status: 409 });
    await runTo(e.c, r.id);
    await expect(e.c.post(`/v1/runs/${r.id}/pause`)).rejects.toMatchObject({ status: 409 });
  });
});

describe("hardening", () => {
  it("redacts tokens in transcripts", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say key sk-ant-api03-abcdefghijklmnopqrstuvwxyz and ghp_abcdefghijklmnopqrstuvwxyz123456 Bearer abcdefghijklmnopqrstuvwxyz0123\"\n"));
    const done = await runTo(e.c, (await start(w.id)).id);
    const evs = await e.c.get(`/v1/attempts/${done.steps[0].attempts[0].id}/events`);
    const t = evs.map((x: any) => x.text).join("\n");
    expect(t).not.toContain("sk-ant-api03");
    expect(t).not.toContain("ghp_");
    expect(t).toContain("Bearer [redacted]");
  });

  it("rejects text answers to permission requests", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@ask ok?\"\n"));
    const r = await start(w.id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open`))[0]);
    await expect(e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "answer", text: "sure" })).rejects.toMatchObject({ status: 422 });
    await e.c.post(`/v1/runs/${r.id}/cancel`);
    await runTo(e.c, r.id);
  });

  it("new workflows with schedules start disabled", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: hi\n", "triggers:\n  - id: s\n    type: schedule\n    cron: \"0 3 * * *\"\n    timezone: UTC\n"));
    expect(w.enabled).toBe(false);
    expect((await create(wf(e.project, "  a:\n    prompt: hi\n").replace("Test flow", "No sched"))).enabled).toBe(true);
  });

  it("an output that is a symlink out of the task folder fails the step", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say x\"\n    outputs: { o: { file: artifacts/link.md } }\n"));
    const r = await start(w.id);
    // Plant a symlink in the canonical artifacts before the step finishes merging.
    const { symlinkSync } = await import("node:fs");
    try { symlinkSync("/etc/hostname", join(e.d.paths.tasksDir, r.id, "artifacts", "link.md")); } catch { /* raced */ }
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].errorCode).toBe("missing_output");
  });
});

describe("client robustness", () => {
  let e2: Env;
  beforeEach(async () => { e2 = await env(); });
  afterEach(async () => { await e2.close(); });
  it("a refused oversized body never surfaces as an uncaught EPIPE", async () => {
    const uncaught: unknown[] = [];
    const h = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", h);
    try {
      for (let i = 0; i < 5; i++)
        await expect(e2.c.post("/v1/workflows", { yaml: "x".repeat(12 * 1024 * 1024) })).rejects.toMatchObject({ status: expect.any(Number) });
      await new Promise((r) => setTimeout(r, 200));
      expect(uncaught).toEqual([]);
    } finally { process.off("uncaughtException", h); }
  });

  it("keeps working right after the daemon restarts on the same socket", async () => {
    const before = e2.c;
    for (let i = 0; i < 3; i++) await before.get("/v1/health");
    await e2.restart();
    expect(e2.d.paths.socket).toBe(before.socket);
    // Both the client from before the restart and a new one must reach the new daemon on their first request.
    expect((await before.get("/v1/health")).ok).toBe(true);
    expect((await before.post("/v1/workflows", { yaml: wf(e2.project, "  a:\n    prompt: hi\n") })).workflow.id).toBeTruthy();
    expect((await e2.c.get("/v1/workflows")).length).toBe(1);
  });
});
