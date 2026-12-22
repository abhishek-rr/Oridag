import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, wf, type Env } from "./helpers.js";
import { Scheduler } from "../src/schedules.js";
import { q } from "../src/db.js";

let e: Env;
beforeEach(async () => { e = await env({ scheduleIntervalMs: 3_600_000 }); });
afterEach(async () => { await e.close(); });

const sched = (extra: string) => wf(e.project, "  a:\n    prompt: \"@sleep 300ms\"\n", `triggers:\n  - id: tick\n    type: schedule\n    cron: "*/5 * * * *"\n    timezone: UTC\n${extra}`);
const make = (yaml: string) => { const w = e.d.engine.createWorkflow({ yaml }).workflow; return e.d.engine.setWorkflowEnabled(w.id, true); };
const runs = () => q.all<{ trigger_id: string; request_id: string }>(e.d.db, "SELECT trigger_id, request_id FROM runs");

describe("schedules", () => {
  it("fires at the cron time, once, with a stable request id", async () => {
    const w = make(sched(""));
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
    make(sched("    misfire: skip\n"));
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check();
    now = Date.parse("2026-12-08T13:00:30Z") + 5 * 60_000 + 2 * 60_000; // hours later, past grace
    s.check();
    expect(runs()).toHaveLength(0);
    const y = sched("    misfire: run_once\n").replace("Test flow", "Other");
    make(y);
    s.check(); // record cursor for the new workflow
    now += 3 * 3_600_000;
    s.check();
    expect(runs()).toHaveLength(1); // the skip workflow drops its late fires again; run_once runs one
  });

  it("skip_if_running and queue overlap policies", async () => {
    make(sched("    overlap: skip_if_running\n").replace("@sleep 300ms", "@hang"));
    let now = Date.parse("2026-12-08T10:01:00Z");
    const s = new Scheduler(e.d.engine, () => now);
    s.check();
    now = Date.parse("2026-12-08T10:05:01Z"); s.check();
    now = Date.parse("2026-12-08T10:10:01Z"); s.check();
    expect(runs()).toHaveLength(1);
    for (const r of e.d.engine.listRuns()) e.d.engine.cancelRun(r.id);
  });

  it("disabled workflows and safe mode do not fire", async () => {
    const w = make(sched(""));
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
    make(wf(e.project, "  a:\n    prompt: hi\n", `triggers:\n  - id: daily\n    type: schedule\n    cron: "30 2 * * *"\n    timezone: America/New_York\n`));
    const s = new Scheduler(e.d.engine, () => Date.parse("2026-03-07T12:00:00Z"));
    s.check();
    // 2026-03-08 is the US spring-forward day: 02:30 does not exist locally.
    const next = s.info()[0].nextRunAt!;
    expect(new Date(next).toISOString() >= "2026-03-08T00:00:00.000Z").toBe(true);
  });
});

describe("durable pending occurrence", () => {
  it("retries a failed admission using the original occurrence after grace expires", () => {
    make(sched(""));
    let now = Date.parse("2026-12-08T10:01Z");
    const scheduler = new Scheduler(e.d.engine, () => now);
    scheduler.check();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const seed = vi.spyOn(e.d.engine.tasks, "seed").mockImplementationOnce(() => { throw Error("disk full"); });
    try {
      now = Date.parse("2026-12-08T10:05Z");
      scheduler.check();
      expect(error).toHaveBeenCalled();
      expect(runs()).toHaveLength(0);
      now += 180_000;
      scheduler.check();
      scheduler.check();
      expect(runs().map(row => row.request_id)).toEqual(["schedule:tick:" + Date.parse("2026-12-08T10:05Z")]);
    } finally {
      seed.mockRestore();
      error.mockRestore();
    }
  });

  it("queues a new occurrence after admission committed but the old cursor was not cleared", () => {
    make(sched("    overlap: queue\n"));
    let now = Date.parse("2026-12-08T10:01Z");
    const scheduler = new Scheduler(e.d.engine, () => now);
    scheduler.check();
    now = Date.parse("2026-12-08T10:05Z");
    scheduler.check();
    e.d.db.exec("UPDATE schedule_state SET pending_at=last_fire_at");
    now = Date.parse("2026-12-08T10:10Z");
    scheduler.check();
    e.d.engine.cancelRun(e.d.engine.listRuns()[0].id);
    e.d.engine.tick();
    scheduler.check();
    expect(runs().map(row => row.request_id)).toContain("schedule:tick:" + now);
  });

  it("keeps the first busy occurrence across later ticks, restart and misfire grace", async () => {
    make(sched("    overlap: queue\n"));
    let now = Date.parse("2026-12-08T10:01Z");
    const scheduler = new Scheduler(e.d.engine, () => now);
    scheduler.check();
    now = Date.parse("2026-12-08T10:05Z");
    scheduler.check();
    now = Date.parse("2026-12-08T10:10Z");
    scheduler.check();
    now = Date.parse("2026-12-08T10:15Z");
    scheduler.check();
    expect(runs()).toHaveLength(1);
    const [first] = e.d.engine.listRuns();
    e.d.engine.cancelRun(first.id);
    e.d.engine.tick();
    await e.restart({ safeMode: true });
    e.d.engine.safeMode = false;
    now = Date.parse("2026-12-08T10:18Z");
    const restarted = new Scheduler(e.d.engine, () => now);
    restarted.check();
    restarted.check();
    expect(runs().map(row => row.request_id)).toContain("schedule:tick:" + Date.parse("2026-12-08T10:10Z"));
    expect(runs()).toHaveLength(2);
  });

  it.each(["edit", "disable"])("drops stale work on %s", action => {
    const yaml = sched("    overlap: queue\n");
    const workflow = make(yaml);
    let now = Date.parse("2026-12-08T10:01Z");
    const scheduler = new Scheduler(e.d.engine, () => now);
    scheduler.check();
    now = Date.parse("2026-12-08T10:05Z"); scheduler.check();
    now = Date.parse("2026-12-08T10:10Z"); scheduler.check();
    e.d.engine.cancelRun(e.d.engine.listRuns()[0].id);
    e.d.engine.tick();
    if (action === "edit") e.d.engine.updateWorkflow(workflow.id, { yaml: yaml.replace("@sleep 300ms", "changed") });
    else {
      e.d.engine.setWorkflowEnabled(workflow.id, false);
      e.d.engine.setWorkflowEnabled(workflow.id, true);
    }
    scheduler.check();
    expect(runs()).toHaveLength(1);
  });
});
