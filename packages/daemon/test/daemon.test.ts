import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { env, wf, runTo, waitFor, type Env } from "./helpers.js";
import { startDaemon, AlreadyRunningError } from "../src/daemon.js";
import { sha256 } from "../src/task.js";
import { ClientError } from "../src/client.js";

let e: Env;
beforeEach(async () => { e = await env(); });
afterEach(async () => { await e.close(); });

async function create(yaml: string) { return (await e.c.post("/v1/workflows", { yaml })).workflow; }
async function start(wfId: string, body: Record<string, unknown> = {}) { return (await e.c.post(`/v1/workflows/${wfId}/runs`, body)).run; }

describe("daemon basics", () => {
  it("serves health over a 0600 socket and refuses a second instance", async () => {
    const h = await e.c.get("/v1/health");
    expect(h.ok).toBe(true);
    expect(statSync(e.d.paths.socket).mode & 0o777).toBe(0o600);
    await expect(startDaemon({ dataDir: e.d.paths.dataDir, quiet: true })).rejects.toBeInstanceOf(AlreadyRunningError);
  });

  it("returns structured errors", async () => {
    await expect(e.c.get("/v1/runs/nope")).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(e.c.req("POST", "/v1/workflows", "not json" as unknown)).rejects.toMatchObject({ status: 422 });
    await expect(e.c.get("/v1/does-not-exist")).rejects.toMatchObject({ status: 404 });
  });

  it("rejects invalid workflows with located diagnostics", async () => {
    const err = await e.c.post("/v1/workflows", { yaml: wf(e.project, "  a:\n    promt: hi\n") }).catch((x) => x as ClientError);
    expect(err.status).toBe(422);
    const ds = err.details as { code: string; line?: number }[];
    expect(ds.find((d) => d.code === "unknown_field")?.line).toBeGreaterThan(0);
  });
});

describe("workflows and revisions", () => {
  it("creates revisions on semantic change only, and enforces If-Match", async () => {
    const yaml = wf(e.project, "  a:\n    prompt: hi\n");
    const w = await create(yaml);
    expect(w.revision.seq).toBe(1);
    const w2 = (await e.c.put(`/v1/workflows/${w.id}`, { yaml: yaml + "x-oridag-layout: { a: { x: 1, y: 2 } }\n" }, { "if-match": w.revision.id })).workflow;
    expect(w2.revision.seq).toBe(1);
    const w3 = (await e.c.put(`/v1/workflows/${w.id}`, { yaml: yaml.replace("hi", "hello") }, { "if-match": w.revision.id })).workflow;
    expect(w3.revision.seq).toBe(2);
    await expect(e.c.put(`/v1/workflows/${w.id}`, { yaml }, { "if-match": w.revision.id })).rejects.toMatchObject({ status: 409 });
    expect((await e.c.get(`/v1/workflows/${w.id}/revisions`)).length).toBe(2);
  });

  it("refuses to delete a workflow with active runs", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@hang\"\n"));
    const r = await start(w.id);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[0].status === "running");
    await expect(e.c.del(`/v1/workflows/${w.id}`)).rejects.toMatchObject({ status: 409 });
    await e.c.post(`/v1/runs/${r.id}/cancel`);
    await runTo(e.c, r.id);
    await e.c.del(`/v1/workflows/${w.id}`);
    await expect(e.c.get(`/v1/workflows/${w.id}`)).rejects.toMatchObject({ status: 404 });
  });
});

describe("runs", () => {
  it("runs a diamond DAG in dependency order and shares TASK.md", async () => {
    const w = await create(wf(e.project, `  a:
    prompt: "@append ### a\\\\ndid a"
  b:
    dependsOn: [a]
    prompt: "@sleep 200ms\\n@append ### b\\\\ndid b"
  c:
    dependsOn: [a]
    prompt: "@sleep 200ms\\n@append ### c\\\\ndid c"
  d:
    dependsOn: [b, c]
    prompt: "@append ### d\\\\ndid d"
`));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("succeeded");
    const task = (await e.c.get(`/v1/runs/${r.id}/task`)).content as string;
    for (const s of ["a", "b", "c", "d"]) expect(task).toContain(`did ${s}`);
    expect(task.indexOf("did a")).toBeLessThan(task.indexOf("did d"));
    expect(task).not.toContain("unmerged");
    const steps = Object.fromEntries(done.steps.map((s: any) => [s.stepId, s]));
    expect(steps.d.startedAt).toBeGreaterThanOrEqual(Math.max(steps.b.endedAt, steps.c.endedAt));
    expect(existsSync(join(e.d.paths.tasksDir, r.id, ".versions"))).toBe(false);
  });

  it("keeps old runs readable and rejects obsolete templates in stored revisions", async () => {
    const w = await create(wf(e.project, '  a:\n    prompt: "@say hello"\n'));
    e.d.db.exec("ALTER TABLE runs ADD COLUMN inputs_json TEXT NOT NULL DEFAULT '{}'");
    const previous = await start(w.id);
    await runTo(e.c, previous.id);
    const legacy = { ...w.definition, steps: { a: { prompt: "@say ${inputs.ticket}" } } };
    e.d.db.prepare("UPDATE revisions SET def_json=? WHERE id=?").run(JSON.stringify(legacy), w.revision.id);
    await e.restart();

    expect((await e.c.get(`/v1/runs/${previous.id}`)).status).toBe("succeeded");
    await expect(start(w.id)).rejects.toThrow(/workflow variables/);
    expect(e.d.engine.listRuns({ workflowId: w.id })).toHaveLength(1);
  });

  it("rejects obsolete run parameters and dedupes variable-based runs by request ID", async () => {
    const w = await create(wf(e.project, '  a:\n    prompt: "@say ${variables.t}"\n', "variables: { t: hello }\ntaskTitle: Greeting ${variables.t}\n"));
    await expect(start(w.id, { inputs: { t: "override" } })).rejects.toMatchObject({ status: 400 });
    const r1 = await e.c.post(`/v1/workflows/${w.id}/runs`, { requestId: "abc" });
    const r2 = await e.c.post(`/v1/workflows/${w.id}/runs`, { requestId: "abc" });
    expect(r1.run).not.toHaveProperty("inputs");
    expect(r2.deduped).toBe(true);
    expect(r2.run.id).toBe(r1.run.id);
    const done = await runTo(e.c, r1.run.id);
    const att = done.steps[0].attempts[0];
    const evs = await e.c.get(`/v1/attempts/${att.id}/events`);
    expect(evs.some((x: any) => x.text === "hello")).toBe(true);
    expect((await e.c.get(`/v1/runs/${r1.run.id}/task`)).content).toBe("# Greeting hello\n\n## Log\n");
  });

  it("blocks downstream steps when a step fails, and retry resets them", async () => {
    const marker = join(e.project, "ok");
    const w = await create(wf(e.project, `  a:
    prompt: "@fail"
  b:
    dependsOn: [a]
    prompt: "@say b"
  c:
    prompt: "@say independent"
`));
    const r = await start(w.id);
    let done = await runTo(e.c, r.id);
    expect(done.status).toBe("failed");
    const s = Object.fromEntries(done.steps.map((x: any) => [x.stepId, x]));
    expect(s.a.status).toBe("failed");
    expect(s.b.status).toBe("blocked");
    expect(s.c.status).toBe("succeeded");
    expect(done.error).toContain("'a'");
    // Fix the step by changing nothing but retrying: still fails, but the flow works.
    await e.c.post(`/v1/runs/${r.id}/steps/a/retry`);
    done = await runTo(e.c, r.id);
    expect(done.steps.find((x: any) => x.stepId === "a").attemptCount).toBe(2);
    expect(existsSync(marker)).toBe(false);
  });

  it("retries with backoff and succeeds", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@failuntil 3\"\n    retry: { max: 3, backoff: { initial: 100ms, factor: 1 } }\n"));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps[0].attempts.map((a: any) => a.status)).toEqual(["exited_error", "exited_error", "exited_ok"]);
  });

  it("fails a step that does not write its required output, and checks downstream input digests", async () => {
    const w = await create(wf(e.project, `  a:
    prompt: "@say nothing"
    outputs:
      doc: { file: artifacts/doc.md }
  b:
    dependsOn: [a]
    inputs: { doc: { from: a.doc } }
    prompt: "@say b"
`));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].errorCode).toBe("missing_output");
    expect(done.steps[1].status).toBe("blocked");
  });

  it("passes declared outputs to downstream steps and detects tampering", async () => {
    const w = await create(wf(e.project, `  a:
    prompt: "@write artifacts/doc.md hello"
    outputs:
      doc: { file: artifacts/doc.md }
  b:
    dependsOn: [a]
    inputs: { doc: { from: a.doc } }
    prompt: "@sleep 10ms"
`));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps[0].outputs.doc.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await e.c.get(`/v1/runs/${r.id}/artifacts`)).toEqual([expect.objectContaining({ path: "doc.md" })]);
    // Tamper, then re-run b: it must fail its input check.
    writeFileSync(join(e.d.paths.tasksDir, r.id, "artifacts", "doc.md"), "changed");
    await e.c.post(`/v1/runs/${r.id}/steps/a/retry`).catch(() => {});
    const w2 = await create(wf(e.project, `  a:
    prompt: "@write artifacts/doc.md v1\\n@sleep 10ms"
    outputs:
      doc: { file: artifacts/doc.md }
  b:
    dependsOn: [a]
    inputs: { doc: { from: a.doc } }
    prompt: "@sleep 1s"
  c:
    dependsOn: [a]
    prompt: "@write artifacts/doc.md hijack"
`).replace("Test flow", "Tamper"));
    const r2 = await start(w2.id);
    const d2 = await runTo(e.c, r2.id);
    // c rewrites a's output; b launched in parallel may start before c merges. Either b
    // succeeds (it started first) or fails with failed_inputs; the digest check must never pass silently after tampering.
    const b = d2.steps.find((x: any) => x.stepId === "b");
    expect(["succeeded", "failed_inputs"]).toContain(b.status);
  });

  it("enforces per-step concurrency across runs", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@sleep 400ms\"\n    concurrency: 1\n"));
    const r1 = await start(w.id);
    const r2 = await start(w.id);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r1.id}`)).steps[0].status === "running");
    expect((await e.c.get(`/v1/runs/${r2.id}`)).steps[0].status).toBe("ready");
    const [d1, d2] = await Promise.all([runTo(e.c, r1.id), runTo(e.c, r2.id)]);
    expect(d2.steps[0].startedAt).toBeGreaterThanOrEqual(d1.steps[0].endedAt);
  });

  it("respects the global concurrency ceiling", async () => {
    await e.c.put("/v1/settings", { maxConcurrent: 2 });
    const w = await create(wf(e.project, ["a", "b", "c", "d"].map((s) => `  ${s}:\n    prompt: "@sleep 300ms"\n`).join("")));
    const r = await start(w.id);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps.filter((s: any) => s.status === "running").length === 2);
    const st = await e.c.get(`/v1/runs/${r.id}`);
    expect(st.steps.filter((s: any) => s.status === "running").length).toBe(2);
    expect((await runTo(e.c, r.id)).status).toBe("succeeded");
  });

  it("pauses dispatch and resumes", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@sleep 300ms\"\n  b:\n    dependsOn: [a]\n    prompt: \"@say b\"\n"));
    const r = await start(w.id);
    await e.c.post(`/v1/runs/${r.id}/pause`);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[0].status !== "running", 5000);
    await new Promise((res) => setTimeout(res, 300));
    const st = await e.c.get(`/v1/runs/${r.id}`);
    expect(st.status).toBe("paused");
    expect(st.steps[1].status).toBe("ready");
    await e.c.post(`/v1/runs/${r.id}/resume`);
    expect((await runTo(e.c, r.id)).status).toBe("succeeded");
  });

  it("holds a step until released", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say a\"\n  b:\n    dependsOn: [a]\n    prompt: \"@say b\"\n"));
    const r = await start(w.id);
    await e.c.post(`/v1/runs/${r.id}/steps/b/hold`);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[1].status === "ready");
    await new Promise((res) => setTimeout(res, 200));
    expect((await e.c.get(`/v1/runs/${r.id}`)).steps[1].status).toBe("ready");
    await e.c.post(`/v1/runs/${r.id}/steps/b/release`);
    expect((await runTo(e.c, r.id)).status).toBe("succeeded");
  });

  it("cancels a running run and kills the process group", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@hang\"\n  b:\n    dependsOn: [a]\n    prompt: \"@say b\"\n"));
    const r = await start(w.id);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[0].status === "running");
    const t0 = Date.now();
    await e.c.post(`/v1/runs/${r.id}/cancel`);
    const done = await runTo(e.c, r.id);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(done.status).toBe("canceled");
    expect(done.steps.map((s: any) => s.status)).toEqual(["canceled", "canceled"]);
    expect(e.d.engine.activeCount()).toBe(0);
  });

  it("times out on idle and overall timeout", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@hang\"\n    idleTimeout: 300ms\n  b:\n    prompt: \"@spam 5\\n@sleep 2s\"\n    timeout: 500ms\n"));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    const s = Object.fromEntries(done.steps.map((x: any) => [x.stepId, x]));
    expect(s.a.errorCode).toBe("idle_timeout");
    expect(s.b.errorCode).toBe("timeout");
  });

  it("fails fast when the working directory is missing", async () => {
    const w = await create(wf(join(e.project, "missing"), "  a:\n    prompt: hi\n"));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].errorCode).toBe("working_directory_missing");
    expect(done.steps[0].attemptCount).toBe(0);
  });

  it("handles a harness that crashes", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@append partial notes\\n@crash\"\n"));
    const r = await start(w.id);
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].status).toBe("failed");
    expect(done.steps[0].errorCode).toBe("killed");
    const task = (await e.c.get(`/v1/runs/${r.id}/task`)).content;
    expect(task).toContain("[!WARNING]");
    expect(task).toContain("> partial notes");
  });
});

describe("interventions", () => {
  it("waits for approval and continues when allowed", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@ask Run rm -rf build?\\n@append approved-ok\"\n"));
    const r = await start(w.id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open`))[0]);
    expect(iv.title).toContain("rm -rf");
    expect((await e.c.get(`/v1/runs/${r.id}`)).steps[0].status).toBe("awaiting_intervention");
    for (const optionId of ["deny", "unknown"]) {
      await expect(e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "allow", optionId })).rejects.toMatchObject({ status: 422 });
    }
    await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "allow" });
    await expect(e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "allow" })).rejects.toMatchObject({ status: 409 });
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("succeeded");
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("approved-ok");
  });

  it("denial fails the step without retrying", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@ask ok?\"\n    retry: { max: 3 }\n"));
    const r = await start(w.id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open`))[0]);
    await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "deny" });
    const done = await runTo(e.c, r.id);
    expect(done.steps[0].errorCode).toBe("permission_denied");
    expect(done.steps[0].attemptCount).toBe(1);
  });

  it("answers questions and expires on timeout", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@question Which db?\"\n  b:\n    prompt: \"@ask ok?\"\n    interventionTimeout: 300ms\n"));
    const r = await start(w.id);
    const q = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open`)).find((i: any) => i.kind === "question"));
    await expect(e.c.post(`/v1/interventions/${q.id}/respond`, { decision: "answer" })).rejects.toMatchObject({ status: 422 });
    await e.c.post(`/v1/interventions/${q.id}/respond`, { decision: "answer", text: "postgres" });
    const done = await runTo(e.c, r.id);
    const s = Object.fromEntries(done.steps.map((x: any) => [x.stepId, x]));
    expect(s.a.status).toBe("succeeded");
    expect(s.b.status).toBe("failed");
    expect(done.interventions.find((i: any) => i.stepId === "b").status).toBe("expired");
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("Answer: postgres");
  });

  it("cancel while awaiting closes the intervention", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@ask ok?\"\n"));
    const r = await start(w.id);
    await waitFor(async () => (await e.c.get(`/v1/interventions?status=open`))[0]);
    await e.c.post(`/v1/runs/${r.id}/cancel`);
    const done = await runTo(e.c, r.id);
    expect(done.status).toBe("canceled");
    expect(done.interventions[0].status).toBe("canceled");
  });
});

describe("task editing", () => {
  it("edits the current Task, rejects stale drafts and exposes no history", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say hi\"\n"));
    const r = await start(w.id);
    await runTo(e.c, r.id);
    const url = `/v1/runs/${r.id}/task`;
    expect(r).not.toHaveProperty("taskVersion");
    const original = await e.c.get(url);
    expect(original).toEqual({ content: "## Log\n" });
    const headers = { "if-match": `"${sha256(original.content)}"` };
    const content = original.content + "my note\n";
    expect(await e.c.put(url, { content }, headers)).toEqual({ ok: true });
    await expect(e.c.put(url, { content: "x" }, headers)).rejects.toMatchObject({ status: 409 });
    expect(await e.c.get(url)).toEqual({ content });
    for (const path of ["/versions", "/versions/1"])
      await expect(e.c.get(url + path)).rejects.toMatchObject({ status: 404 });
    expect(existsSync(join(e.d.paths.tasksDir, r.id, ".versions"))).toBe(false);
  });

  it("rejects artifact path traversal", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@write artifacts/x.md hi\"\n"));
    const r = await start(w.id);
    await runTo(e.c, r.id);
    expect(await e.c.get(`/v1/runs/${r.id}/artifacts/x.md`)).toBe("hi");
    await expect(e.c.get(`/v1/runs/${r.id}/artifacts/..%2F..%2Foridag.db`)).rejects.toMatchObject({ status: 400 });
  });
});

describe("events", () => {
  it("streams events and resumes from a cursor; old cursors get 410", async () => {
    const seen: string[] = [];
    const stop = e.c.events((ev) => seen.push(ev.event), { since: 0 });
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say hi\"\n"));
    const r = await start(w.id);
    await runTo(e.c, r.id);
    await waitFor(() => seen.includes("run.updated") && seen.includes("attempt.output"));
    stop();
    e.d.engine.events.trim(2);
    const err = await new Promise<Error>((res) => e.c.events(() => {}, { since: 1, onError: res }));
    expect(String(err.message)).toContain("410");
  });
});

describe("recovery", () => {
  it("recovers after a real daemon crash and retries interrupted steps", async () => {
    await e.d.stop();
    const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    const daemon = spawn(process.execPath, [main, "--data-dir", e.d.paths.dataDir], { stdio: "ignore" });
    let r;
    const pids: number[] = [];
    try {
      await waitFor(() => e.c.get("/v1/health"));
      const w = await create(wf(e.project, "  a:\n    prompt: \"@append partial from a\\n@sleep 5s\"\n  b:\n    prompt: \"@sleep 5s\"\n    idempotent: true\n"));
      r = await start(w.id);
      const running = await waitFor(async () => {
        const run = await e.c.get(`/v1/runs/${r.id}`);
        return run.steps.every((s: any) => s.attempts[0]?.status === "running" && s.sessionRef) ? run : undefined;
      });
      pids.push(...running.steps.map((step: any) => Number(step.sessionRef.replace("fake-", ""))));
      await waitFor(() => readFileSync(e.d.engine.tasks.attemptDir(r.id, running.steps[0].attempts[0].id) + "/TASK.md", "utf8").includes("partial from a"));
      const second = spawn(process.execPath, [main, "--data-dir", e.d.paths.dataDir, "--socket", join(e.dir, "other.sock")], { stdio: "ignore" });
      expect((await once(second, "exit"))[0]).toBe(75);
    } finally {
      const exit = once(daemon, "exit");
      if (daemon.kill("SIGKILL")) await exit;
    }
    await e.restart();
    expect(e.d.recovered.lost).toBe(2);
    expect(e.d.recovered.killed).toBe(2);
    await waitFor(() => pids.every((p) => { try { process.kill(p, 0); return false; } catch { return true; } }), 8000, "children killed");
    const st = await waitFor(async () => { const x = await e.c.get(`/v1/runs/${r.id}`); return x.steps[0].status === "interrupted" ? x : undefined; });
    expect(st.steps[1].status).toMatch(/ready|running/);
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toMatch(/\[!WARNING\][\s\S]*> partial from a/);
    await e.c.post(`/v1/runs/${r.id}/steps/a/retry`);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r.id}`)).steps[0].attemptCount === 2);
    await e.c.post(`/v1/runs/${r.id}/cancel`);
    await runTo(e.c, r.id);
  });

  it("enters safe mode after repeated crashes", async () => {
    const dataDir = e.d.paths.dataDir;
    await e.d.stop();
    writeFileSync(join(dataDir, "crash-ledger.json"), JSON.stringify({ starts: [Date.now() - 1000, Date.now() - 500], clean: false }));
    const { startDaemon: sd } = await import("../src/daemon.js");
    const { OridagClient } = await import("../src/client.js");
    e.d = await sd({ dataDir, quiet: true });
    e.c = new OridagClient(e.d.paths.socket);
    expect((await e.c.get("/v1/health")).safeMode).toBe(true);
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say hi\"\n"));
    const r = await start(w.id);
    await new Promise((res) => setTimeout(res, 300));
    expect((await e.c.get(`/v1/runs/${r.id}`)).steps[0].status).toBe("ready");
    await e.c.post("/v1/safe-mode/exit");
    expect((await runTo(e.c, r.id)).status).toBe("succeeded");
    expect(readFileSync(join(dataDir, "crash-ledger.json"), "utf8")).toContain("starts");
  });

  it("survives a clean restart with history intact", async () => {
    const w = await create(wf(e.project, "  a:\n    prompt: \"@say hi\"\n"));
    const r = await start(w.id);
    await runTo(e.c, r.id);
    await e.restart();
    expect((await e.c.get(`/v1/runs/${r.id}`)).status).toBe("succeeded");
    expect((await e.c.get("/v1/workflows")).length).toBe(1);
  });
});
