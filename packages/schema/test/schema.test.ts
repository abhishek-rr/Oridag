import { describe, expect, it } from "vitest";
import {
  parseWorkflowYaml, stringifyWorkflow, semanticallyEqual, validateWorkflow, parseDuration, resolveStep,
  renderTemplate, validateCron, findCycle, ulid, contentHash, type WorkflowDef,
} from "../src/index.js";

const GOOD = `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: Design then implement
defaults:
  harness: claude-code
  workingDirectory: /tmp/project
  retry: { max: 1, backoff: { initial: 5s } }
variables: { ticket: ENG-123 }
triggers:
  - id: manual
    type: manual
  - id: nightly
    type: schedule
    cron: "0 2 * * 1-5"
    timezone: Europe/Berlin
steps:
  design:
    prompt: Write a design for \${variables.ticket}
    outputs:
      doc: { file: artifacts/design.md, required: true }
  implement:
    harness: codex
    dependsOn: [design]
    inputs:
      doc: { from: design.doc }
    prompt: Implement it.
  review:
    harness: kiro
    dependsOn: [implement]
    prompt: Review.
`;

describe("YAML parsing and validation", () => {
  it("accepts a valid workflow", () => {
    const r = parseWorkflowYaml(GOOD);
    expect(r.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(r.workflow?.metadata.name).toBe("Design then implement");
    expect(Object.keys(r.workflow!.steps)).toEqual(["design", "implement", "review"]);
  });

  it("round-trips workflow variables and includes them in the revision identity", () => {
    const workflow = parseWorkflowYaml(GOOD.replace("ticket: ENG-123", "ticket: ENG-123, retry: 0, review: false")).workflow!;
    expect(workflow.variables).toEqual({ ticket: "ENG-123", retry: 0, review: false });
    expect(parseWorkflowYaml(stringifyWorkflow(workflow)).workflow?.variables).toEqual(workflow.variables);
    expect(contentHash(workflow)).not.toBe(contentHash({ ...workflow, variables: { ...workflow.variables, ticket: "ENG-124" } }));
    expect(contentHash({ ...workflow, variables: {} })).toBe(contentHash({ ...workflow, variables: undefined }));
  });

  it("rejects malformed workflow variables at their source", () => {
    const workflow = parseWorkflowYaml(GOOD).workflow!;
    expect(validateWorkflow({ ...workflow, variables: [] })).toContainEqual(expect.objectContaining({ code: "variables" }));
    const diagnostics = validateWorkflow({ ...workflow, variables: { "bad.name": "x", issue: {}, list: [], invalid: Infinity } });
    expect(diagnostics.map(d => d.path)).toEqual(["bad.name", "issue", "list", "invalid"].map(key => ["variables", key]));
  });

  it("reports syntax errors with line and column", () => {
    const r = parseWorkflowYaml("apiVersion: oridag.dev/v1alpha1\nkind: [unclosed\n");
    expect(r.workflow).toBeUndefined();
    expect(r.diagnostics[0].code).toBe("yaml_syntax");
    expect(r.diagnostics[0].line).toBeGreaterThan(0);
  });

  it("reports unknown fields with a suggestion and location", () => {
    const r = parseWorkflowYaml(GOOD.replace("    prompt: Review.", "    promt: Review."));
    const d = r.diagnostics.find((x) => x.code === "unknown_field");
    expect(d?.message).toContain("did you mean 'prompt'");
    expect(GOOD.split("\n")[d!.line! - 1].trim()).toBe("prompt: Review.");
    expect(r.diagnostics.some((x) => x.code === "prompt")).toBe(true);
  });

  it("detects missing step references with suggestions", () => {
    const r = parseWorkflowYaml(GOOD.replace("dependsOn: [design]", "dependsOn: [desing]"));
    const d = r.diagnostics.find((x) => x.code === "unknown_step");
    expect(d?.message).toContain("did you mean 'design'");
    expect(GOOD.split("\n")[d!.line! - 1].trim()).toBe("dependsOn: [design]");
  });

  it("detects cycles and shows the path", () => {
    const r = parseWorkflowYaml(GOOD.replace("  design:\n    prompt", "  design:\n    dependsOn: [review]\n    prompt"));
    const d = r.diagnostics.find((x) => x.code === "cycle");
    expect(d?.message).toMatch(/design → implement → review → design|review → design/);
  });

  it("rejects input bindings that are not upstream or not declared", () => {
    const bad = GOOD.replace("      doc: { from: design.doc }", "      doc: { from: design.nope }");
    expect(parseWorkflowYaml(bad).diagnostics.some((d) => d.message.includes("declares no output 'nope'"))).toBe(true);
    const notUp = GOOD.replace("    harness: kiro\n    dependsOn: [implement]", "    harness: kiro\n    inputs: { x: { from: design.doc } }");
    expect(parseWorkflowYaml(notUp).diagnostics.some((d) => d.code === "input_not_upstream")).toBe(true);
  });

  it("rejects root and home working directories and relative paths", () => {
    const base = parseWorkflowYaml(GOOD).workflow!;
    const w = structuredClone(base);
    w.defaults!.workingDirectory = "/";
    expect(validateWorkflow(w).some((d) => d.code === "working_dir_root")).toBe(true);
    w.defaults!.workingDirectory = "/home/alice/";
    expect(validateWorkflow(w, { homeDir: "/home/alice" }).some((d) => d.code === "working_dir_home")).toBe(true);
    w.defaults!.workingDirectory = "relative/dir";
    expect(validateWorkflow(w).some((d) => d.code === "working_dir")).toBe(true);
  });

  it("rejects webhook triggers, bad cron and bad timezone", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    const ww = structuredClone(w) as unknown as { triggers: unknown[] };
    ww.triggers = [{ id: "h", type: "webhook" }];
    expect(validateWorkflow(ww).some((d) => d.message.includes("not available yet"))).toBe(true);
    ww.triggers = [{ id: "s", type: "schedule", cron: "61 * * * *", timezone: "Mars/Olympus" }];
    const ds = validateWorkflow(ww);
    expect(ds.some((d) => d.code === "cron")).toBe(true);
    expect(ds.some((d) => d.code === "timezone")).toBe(true);
  });

  it("rejects trust ask on kiro and output paths escaping the task folder", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    const w2 = structuredClone(w);
    w2.steps.review.trust = "ask";
    expect(validateWorkflow(w2).some((d) => d.code === "trust_unsupported")).toBe(true);
    w2.steps.design.outputs = { doc: { file: "../etc/passwd" } };
    expect(validateWorkflow(w2).some((d) => d.code === "output_file")).toBe(true);
  });

  it("handles empty documents and non-objects", () => {
    expect(parseWorkflowYaml("").diagnostics[0].code).toBe("empty");
    expect(parseWorkflowYaml("- a\n- b").diagnostics[0].code).toBe("not_object");
  });

  it("rejects duplicate keys", () => {
    const r = parseWorkflowYaml("apiVersion: a\napiVersion: b\n");
    expect(r.diagnostics[0].code).toBe("yaml_syntax");
  });
});

describe("round trip", () => {
  it("export → import is semantically identical", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    const y = stringifyWorkflow(w);
    const back = parseWorkflowYaml(y).workflow!;
    expect(semanticallyEqual(w, back)).toBe(true);
    expect(stringifyWorkflow(back)).toBe(y);
  });

  it("multi-line prompts survive", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    w.steps.design.prompt = "line 1\n  indented: yes\n# not a comment\n'quotes' \"double\"";
    const back = parseWorkflowYaml(stringifyWorkflow(w)).workflow!;
    expect(back.steps.design.prompt).toBe(w.steps.design.prompt);
  });

  it("content hash ignores layout and key order", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    const w2: WorkflowDef = { ...structuredClone(w), "x-oridag-layout": { design: { x: 1, y: 2 } } };
    expect(contentHash(w)).toBe(contentHash(w2));
  });
});

describe("helpers", () => {
  it("parses durations", () => {
    expect(parseDuration("45m")).toBe(2_700_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("10")).toBeNull();
    expect(parseDuration("5x")).toBeNull();
    expect(parseDuration("")).toBeNull();
  });

  it("resolves settings with precedence step > workflow > global", () => {
    const w = parseWorkflowYaml(GOOD).workflow!;
    const r = resolveStep(w, "implement", { timeout: "10m" });
    expect(r.harness).toBe("codex");
    expect(r.workingDirectory).toBe("/tmp/project");
    expect(r.timeoutMs).toBe(600_000);
    expect(r.retry.max).toBe(1);
    expect(r.retry.initialMs).toBe(5000);
    expect(r.concurrency).toBe(1);
    expect(r.trust).toBe("trusted");
  });

  it("rejects retired run references in prompts and task titles", () => {
    const result = parseWorkflowYaml(GOOD.replace("variables.ticket", "inputs.ticket") + "taskTitle: Plan ${ inputs.ticket }\n");
    expect(result.workflow).toBeUndefined();
    expect(result.diagnostics.map(d => d.path.join("."))).toEqual(["taskTitle", "steps.design.prompt"]);
  });

  it("expands workflow variables and the run ID once, leaving unknown refs literal", () => {
    const variables = { ticket: "${run.id}", retries: 0, enabled: false, text: "" };
    const prompt = "${variables.ticket} ${run.id} ${variables.retries} ${variables.enabled} [${variables.text}] ${variables.unknown}";
    expect(renderTemplate(prompt, { variables, run: { id: "r1" } })).toBe("${run.id} r1 0 false [] ${variables.unknown}");
  });

  it("validates cron", () => {
    expect(validateCron("*/15 9-17 * * 1-5")).toBeNull();
    expect(validateCron("0 0 * *")).toMatch(/5 fields/);
    expect(validateCron("0 25 * * *")).toMatch(/out of range/);
    expect(validateCron("0 5-1 * * *")).toMatch(/reversed/);
    expect(validateCron("*/0 * * * *")).toMatch(/at least 1/);
  });

  it("finds cycles", () => {
    expect(findCycle({ a: { dependsOn: ["b"] }, b: { dependsOn: ["a"] } })).not.toBeNull();
    expect(findCycle({ a: {}, b: { dependsOn: ["a"] } })).toBeNull();
  });

  it("ulids are sortable and unique", () => {
    const ids = Array.from({ length: 1000 }, () => ulid());
    expect(new Set(ids).size).toBe(1000);
    expect([...ids].sort()).toEqual(ids);
  });
});
