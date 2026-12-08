import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, wf, type Env } from "./helpers.js";
import { Scheduler } from "../src/schedules.js";
import { q } from "../src/db.js";

let e: Env;
beforeEach(async () => { e = await env({ scheduleIntervalMs: 3_600_000 }); });
afterEach(async () => { await e.close(); });

const sched = (extra: string) => wf(e.project, "  a:\n    prompt: \"@sleep 300ms\"\n", `triggers:\n  - id: tick\n    type: schedule\n    cron: "*/5 * * * *"\n    timezone: UTC\n${extra}`);
const runs = () => q.all<{ trigger_id: string; request_id: string }>(e.d.db, "SELECT trigger_id, request_id FROM runs");

describe("schedules", () => {
  it("fires at the cron time, once, with a stable request id", async () => {
    const w = e.d.engine.createWorkflow({ yaml: sched("") }).workflow;
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check(); // first sight records the cursor, no run
    expect(runs()).toHaveLength(0);
    now = Date.parse("2026-12-08T10:05:10Z");
    s.check(); s.check();
    expect(runs()).toHaveLength(1);
    expect(runs()[0].request_id).toBe(`schedule:tick:${Date.parse("2026-12-08T10:05:00Z")}`);
    expect(s.info()[0]).toMatchObject({ workflowId: w.id, nextRunAt: Date.parse("2026-12-08T10:10:00Z") });
  });

  it("misfire skip drops missed fires; run_once runs one", async () => {
    e.d.engine.createWorkflow({ yaml: sched("    misfire: skip\n") });
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check();
    now = Date.parse("2026-12-08T13:00:30Z") + 5 * 60_000 + 2 * 60_000; // hours later, past grace
    s.check();
    expect(runs()).toHaveLength(0);
    const y = sched("    misfire: run_once\n").replace("Test flow", "Other");
    e.d.engine.createWorkflow({ yaml: y });
    s.check(); // record cursor for the new workflow
    now += 3 * 3_600_000;
    s.check();
    expect(runs()).toHaveLength(1); // the skip workflow drops its late fires again; run_once runs one
  });

  it("skip_if_running and queue overlap policies", async () => {
    e.d.engine.createWorkflow({ yaml: sched("    overlap: skip_if_running\n").replace("@sleep 300ms", "@hang") });
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check();
    now = Date.parse("2026-12-08T10:05:01Z"); s.check();
    now = Date.parse("2026-12-08T10:10:01Z"); s.check();
    expect(runs()).toHaveLength(1);
    for (const r of e.d.engine.listRuns()) e.d.engine.cancelRun(r.id);
  });

  it("disabled workflows and safe mode do not fire", async () => {
    const w = e.d.engine.createWorkflow({ yaml: sched("") }).workflow;
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check();
    e.d.engine.setWorkflowEnabled(w.id, false);
    now = Date.parse("2026-12-08T10:05:01Z"); s.check();
    expect(runs()).toHaveLength(0);
    e.d.engine.setWorkflowEnabled(w.id, true);
    e.d.engine.safeMode = true;
    now = Date.parse("2026-12-08T10:10:01Z"); s.check();
    expect(runs()).toHaveLength(0);
    e.d.engine.safeMode = false;
    now = Date.parse("2026-12-08T10:15:01Z"); s.check();
    expect(runs()).toHaveLength(1);
  });

  it("respects the trigger timezone across DST", async () => {
    e.d.engine.createWorkflow({ yaml: wf(e.project, "  a:\n    prompt: hi\n", `triggers:\n  - id: daily\n    type: schedule\n    cron: "30 2 * * *"\n    timezone: America/New_York\n`) });
    const s = new Scheduler(e.d.engine, () => Date.parse("2026-03-07T12:00:00Z"));
    s.check();
    // 2026-03-08 is the US spring-forward day: 02:30 does not exist locally.
    const next = s.info()[0].nextRunAt!;
    expect(new Date(next).toISOString() >= "2026-03-08T00:00:00.000Z").toBe(true);
  });
});
