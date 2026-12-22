import { describe, expect, it } from "vitest";
import { cleanDef, describeCron, nextStepId, removeStep, renameStep, renameVariable, setDependency, slug, upstreamOf, wouldCycle, type Def } from "../src/editor/model";

const def = (): Def => ({
  apiVersion: "oridag.dev/v1alpha1", kind: "Workflow", metadata: { name: "W" },
  steps: {
    plan: { prompt: "p", outputs: { plan: { file: "artifacts/plan.md" } } },
    build: { prompt: "b", dependsOn: ["plan"], inputs: { plan: { from: "plan.plan" } } },
    review: { prompt: "r", dependsOn: ["build"] },
  },
  "x-oridag-layout": { plan: { x: 0, y: 0 }, build: { x: 270, y: 0 }, review: { x: 540, y: 0 } },
});

describe("editor model", () => {
  it("renames a step and every reference to it", () => {
    const d = renameStep(def(), "plan", "design");
    expect(Object.keys(d.steps)).toEqual(["design", "build", "review"]);
    expect(d.steps.build.dependsOn).toEqual(["design"]);
    expect(d.steps.build.inputs!.plan.from).toBe("design.plan");
    expect(d["x-oridag-layout"]!.design).toEqual({ x: 0, y: 0 });
    expect(d["x-oridag-layout"]!.plan).toBeUndefined();
    // refuses to clobber an existing step
    expect(renameStep(def(), "plan", "build")).toEqual(def());
  });

  it("removes a step with its edges, bindings and position", () => {
    const d = removeStep(def(), "plan");
    expect(d.steps.plan).toBeUndefined();
    expect(d.steps.build.dependsOn).toEqual([]);
    expect(d.steps.build.inputs).toEqual({});
    expect(d["x-oridag-layout"]!.plan).toBeUndefined();
  });

  it("keeps input bindings when disconnecting an edge so the user can repair them", () => {
    const original = def();
    original.steps.review.inputs = { notes: { from: "plan.plan" } };
    const detached = setDependency(original, "plan", "build", false);
    expect(detached.steps.build.dependsOn).toEqual([]);
    expect(detached.steps.build.inputs).toEqual(original.steps.build.inputs);
    expect(detached.steps.review.inputs).toEqual(original.steps.review.inputs);
    expect(setDependency(detached, "plan", "build", true)).toEqual(original);
    expect(setDependency(original, "review", "plan", true)).toBe(original);
    expect(setDependency(original, "plan", "build", true)).toBe(original);
  });

  it("renames only the workflow variable and preserves empty values", () => {
    const original = def();
    original.variables = { ticket: "ENG-123", note: "" };
    original.taskTitle = "Plan ${ variables.ticket }";
    original.steps.plan.prompt = "${variables.ticket} ${variables.ticketSuffix} ${run.id}";
    original.steps.build.prompt = "Build ${variables.ticket}";
    const renamed = cleanDef(renameVariable(original, "ticket", "issue"));
    expect(renamed.variables).toEqual({ issue: "ENG-123", note: "" });
    expect(renamed.taskTitle).toBe("Plan ${variables.issue}");
    expect(renamed.steps.plan.prompt).toBe("${variables.issue} ${variables.ticketSuffix} ${run.id}");
    expect(renamed.steps.build.prompt).toBe("Build ${variables.issue}");
    expect(renameVariable(original, "ticket", "note")).toBe(original);
  });

  it("detects cycles and upstream steps", () => {
    const d = def();
    expect([...upstreamOf(d.steps, "review")].sort()).toEqual(["build", "plan"]);
    expect(wouldCycle(d.steps, "review", "plan")).toBe(true); // plan after review would loop
    expect(wouldCycle(d.steps, "plan", "review")).toBe(false);
    expect(wouldCycle(d.steps, "plan", "plan")).toBe(true);
  });

  it("cleanDef drops blank fields so they inherit, but keeps blank steps for validation", () => {
    const d = def();
    d.defaults = { workingDirectory: "", timeout: undefined };
    d.steps.review = { prompt: "", dependsOn: [], name: "", outputs: {}, retry: undefined };
    const c = cleanDef(d);
    expect(c.defaults).toBeUndefined();
    expect(c.steps.review).toEqual({ prompt: "" });
    expect(c.steps.build.inputs).toEqual({ plan: { from: "plan.plan" } });
  });

  it("makes ids from names", () => {
    expect(slug("Write the Docs!")).toBe("write-the-docs");
    expect(slug("123 go")).toBe("go");
    expect(slug("Ünïcode café")).toBe("unicode-cafe");
    expect(nextStepId(def().steps, "plan")).toBe("plan-2");
    expect(nextStepId(def().steps, "Docs")).toBe("docs");
    expect(nextStepId({}, "!!!")).toBe("step");
  });

  it("describes common schedules in words", () => {
    expect(describeCron("0 9 * * 1-5")).toBe("Weekdays at 09:00");
    expect(describeCron("30 2 * * *")).toBe("Every day at 02:30");
    expect(describeCron("0 * * * *")).toBe("Every hour");
    expect(describeCron("0 9 * * 1")).toBe("Mondays at 09:00");
    expect(describeCron("*/5 * * * *")).toBe("*/5 * * * *");
  });
});
