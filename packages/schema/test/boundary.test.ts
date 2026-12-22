import { describe, expect, it } from "vitest";
import { parseWorkflow, parseDuration, parseWorkflowYaml, resolveStep, stringifyWorkflow, validateInputs, validateWorkflow } from "../src/index.js";

const definition = {
  apiVersion: "oridag.dev/v1alpha1",
  kind: "Workflow",
  metadata: { name: "Example" },
  steps: { write: { prompt: "Prepare the report." } },
};

describe("workflow input boundaries", () => {
  it.each(["null", "[2]", "{}", "false", "30d", ".inf", ".nan"])("reports a located duration error for %s", (timeout) => {
    const yaml = `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: { name: Example }
steps:
  write:
    prompt: Prepare the report.
    timeout: ${timeout}
`;
    const result = parseWorkflowYaml(yaml);
    expect(result.workflow).toBeUndefined();
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: "duration", line: 7, col: 5 })]);
  });

  it("accepts numeric milliseconds, explicit zero retries and a zero backoff", () => {
    const result = parseWorkflowYaml(JSON.stringify({
      ...definition, defaults: { timeout: 1500, retry: { max: 0, backoff: { initial: 0 } } },
    }));
    expect(result.diagnostics).toEqual([]);
    expect(result.workflow?.defaults).toEqual({ timeout: "1500ms", retry: { max: 0, backoff: { initial: "0ms" } } });
    const roundTrip = parseWorkflowYaml(stringifyWorkflow(result.workflow!));
    expect(resolveStep(roundTrip.workflow!, "write")).toMatchObject({ timeoutMs: 1500, retry: { max: 0, initialMs: 0 } });
    expect(parseDuration(2_147_483_647)).toBe(2_147_483_647);
    expect(parseDuration(2_147_483_648)).toBeNull();
  });

  it("parses JSON and YAML through the same validation and normalization path", () => {
    const input = { ...definition, defaults: { timeout: 1234 }, steps: { write: { prompt: "Write", idleTimeout: 200 } } };
    const json = parseWorkflow(input);
    expect(json.workflow).toEqual(parseWorkflowYaml(JSON.stringify(input)).workflow);
    expect(json.workflow?.steps.write.idleTimeout).toBe("200ms");
    expect(input.steps.write.idleTimeout).toBe(200);

    const invalid = { ...definition, defaults: { timeout: null } };
    const result = parseWorkflow(invalid);
    expect(result.workflow).toBeUndefined();
    expect(parseWorkflowYaml(JSON.stringify(invalid)).diagnostics).toMatchObject(result.diagnostics);
  });

  it("collects malformed scalar fields with all their paths", () => {
    const diagnostics = validateWorkflow({
      ...definition,
      metadata: { name: "Report", description: 1, annotations: { team: [1] } },
      defaults: { retry: { max: 3, backoff: { factor: NaN, max: null } } },
      triggers: [
        { id: "manual", type: "manual", inputs: {
          amount: { type: "number", default: "ten", required: "false" },
          note: { default: "toolong", maxLength: 3 },
          flag: { type: "boolean", default: 1, description: false, maxLength: -1 },
        } },
        { id: "nightly", type: "schedule", cron: "0 2 * * *", timezone: "UTC", enabled: "false", inputs: { count: Infinity, tag: [] } },
      ],
      steps: {
        write: { prompt: "Write", outputs: { file: { file: "artifacts/report", required: "false" } } },
        read: { prompt: "Read", dependsOn: ["write"], inputs: { source: { from: "write.file", required: 1 } } },
      },
      "x-oridag-layout": { write: { x: "42", y: Infinity }, read: null },
    });
    expect(diagnostics.map((issue) => issue.path.join(".")).sort()).toEqual([
      "metadata.description", "metadata.annotations.team", "defaults.retry.backoff.factor", "defaults.retry.backoff.max",
      "triggers.0.inputs.amount.default", "triggers.0.inputs.amount.required", "triggers.0.inputs.note.default",
      "triggers.0.inputs.flag.default", "triggers.0.inputs.flag.description", "triggers.0.inputs.flag.maxLength",
      "triggers.1.enabled", "triggers.1.inputs.count", "triggers.1.inputs.tag",
      "steps.write.outputs.file.required", "steps.read.inputs.source.required",
      "x-oridag-layout.write.x", "x-oridag-layout.write.y", "x-oridag-layout.read",
    ].sort());
  });

  it("does not treat inherited keys as declared bindings or input values", () => {
    const invalid = validateWorkflow({ ...definition, steps: {
      write: { prompt: "Write", outputs: {} },
      read: { prompt: "Read", dependsOn: ["write"], inputs: { source: { from: "write.constructor" } } },
    } });
    expect(invalid.map((issue) => issue.code)).toContain("input_binding");
    const input = validateInputs({ id: "m", type: "manual", inputs: { constructor: { required: true } } }, {});
    expect(input.errors).toEqual([{ name: "constructor", message: "required" }]);
  });

  it("rejects wrong JSON shapes and accepts CLI scalars", () => {
    const trigger = { id: "m", type: "manual" as const, inputs: { amount: { type: "number" as const }, note: {} } };
    for (const value of [null, {}, [], NaN, Infinity]) {
      const result = validateInputs(trigger, { amount: value, note: value });
      expect(result.errors.map((issue) => issue.name)).toEqual(["amount", "note"]);
    }
    expect(validateInputs(trigger, { amount: "2.5", note: "abc" }).values).toEqual({ amount: 2.5, note: "abc" });
  });
});
