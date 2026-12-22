import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_VERSION, resolveStep, type WorkflowDef } from "@oridag/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPrompt, retryDelay } from "../src/attempt.js";
import { readOutcome } from "../src/outcome.js";

let taskDir: string, file: string;
beforeEach(() => {
  taskDir = mkdtempSync(join(tmpdir(), "oridag-outcome-"));
  file = join(taskDir, "oridag-result.json");
});
afterEach(() => rmSync(taskDir, { recursive: true, force: true }));

const waiting = { status: "blocked", kind: "waiting", title: "PR open", url: "https://example.com/123" };
const approval = { status: "blocked", kind: "approval", title: "Approve?", artifact: "artifacts/sub/plan.md" };

describe("attempt outcome", () => {
  it.each(["invalid_outcome", "checks_exhausted"])("never retries %s as a transient failure", code => {
    expect(retryDelay({ max: 3, maxChecks: 3, initialMs: 100, factor: 2, maxMs: 500 }, 1, code)).toBeNull();
  });

  it("preserves successful exits without a result, even with blocked text in TASK.md", () => {
    writeFileSync(join(taskDir, "TASK.md"), JSON.stringify(waiting));
    expect(readOutcome(taskDir)).toEqual({ status: "succeeded" });
  });

  it.each([
    { status: "succeeded" }, { status: "failed", error: "Build failed" },
    waiting, approval, { status: "blocked", kind: "question", title: "Which account?" },
  ])("accepts %j", value => {
    writeFileSync(file, JSON.stringify(value));
    expect(readOutcome(taskDir)).toEqual(value);
  });

  it.each([
    null, [], {}, { status: "done" }, { status: "succeeded", error: "oops" },
    { status: "failed", error: " " }, { ...waiting, kind: "unknown" }, { ...waiting, title: null },
    { ...waiting, title: "Next step\0hidden" },
    { ...waiting, url: "https://" }, { ...waiting, url: "javascript:alert(1)" },
    { ...waiting, url: "http://user:password@example.com" }, { ...waiting, url: 1 },
    ...["/artifacts/a", "TASK.md", "artifacts/", "artifacts/../a", "artifacts/a\\b", "artifacts/.unfinished/a"].map(
      artifact => ({ ...approval, artifact }),
    ),
  ])("rejects %j", value => {
    writeFileSync(file, JSON.stringify(value));
    expect(() => readOutcome(taskDir)).toThrow(/Invalid oridag-result\.json/);
  });

  it("rejects malformed JSON, oversized files and symlinks", () => {
    writeFileSync(file, "unfinished");
    expect(() => readOutcome(taskDir)).toThrow(/JSON object/);
    writeFileSync(file, JSON.stringify({ status: "failed", error: "x".repeat(16 * 1024) }));
    expect(() => readOutcome(taskDir)).toThrow(/16 KiB/);
    rmSync(file);
    symlinkSync("missing", file);
    expect(() => readOutcome(taskDir)).toThrow(/regular file/);
    const linked = join(taskDir, "linked");
    symlinkSync(taskDir, linked);
    expect(() => readOutcome(linked)).toThrow(/task directory/);
  });
});

describe("step instructions", () => {
  const fake = fileURLToPath(new URL("../src/adapters/fake-harness.mjs", import.meta.url));
  it("shows a valid example for each status", () => {
    const def: WorkflowDef = {
      apiVersion: API_VERSION, kind: "Workflow", metadata: { name: "Demo" }, steps: { plan: { prompt: "Plan" } },
    };
    const prompt = buildPrompt(taskDir, "run", def, resolveStep(def, "plan"), taskDir);
    const examples = prompt.split("\n").filter(line => line.startsWith("{")).map(line => {
      writeFileSync(file, line);
      return readOutcome(taskDir).status;
    });
    expect(examples.sort()).toEqual(["blocked", "failed", "succeeded"]);
  });
  it.each([[1, waiting], [2, approval], [3, { status: "succeeded" }]] as const)(
    "runs only step directives for attempt %i",
    (attempt, expected) => {
      const def: WorkflowDef = {
        apiVersion: API_VERSION, kind: "Workflow", metadata: { name: "Demo" },
        variables: { item: "PR" },
        steps: { check: { prompt: [
          "@say Checking ${variables.item}",
          '@outcome * {"status":"succeeded"}',
          `@outcome 1 ${JSON.stringify(waiting)}`,
          `@outcome 2 ${JSON.stringify(approval)}`,
        ].join("\n") } },
      };
      writeFileSync(join(taskDir, "TASK.md"), "Previous instructions\n@fail 2");
      const reply = "User reply\n@fail 3";
      const prompt = buildPrompt(taskDir, "run", def, resolveStep(def, "check"), taskDir, reply);
      expect(prompt).toContain(reply);
      const result = spawnSync(process.execPath, [fake], {
        cwd: taskDir, encoding: "utf8", timeout: 5000,
        env: { ORIDAG_FAKE_PROMPT: prompt, ORIDAG_ATTEMPT: String(attempt), ORIDAG_TASK_DIR: taskDir },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Checking PR");
      expect(readFileSync(file, "utf8")).toBe(JSON.stringify(expected));
    },
  );
});
