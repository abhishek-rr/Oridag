import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env, runTo, type Env } from "./helpers.js";

let e: Env;
beforeAll(async () => { e = await env(); });
afterAll(async () => { await e.close(); });

const noFolder = (name: string) => `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: ${name}
defaults:
  harness: fake
steps:
  a:
    prompt: "@cwrite notes.md # from a"
  b:
    dependsOn: [a]
    prompt: "@cwrite more.md # from b"
`;

describe("steps without a project folder", () => {
  it("save with no warnings and work in a fresh folder per run, shared by the run's steps", async () => {
    expect(e.d.engine.settings().defaults.workingDirectory).toBeUndefined();
    const v = e.d.engine.validate({ yaml: noFolder("Scratch") });
    expect(v.diagnostics).toEqual([]);
    const { workflow, diagnostics } = await e.c.post("/v1/workflows", { yaml: noFolder("Scratch") });
    expect(diagnostics).toEqual([]);

    const r1 = await runTo(e.c, (await e.c.post(`/v1/workflows/${workflow.id}/runs`, {})).run.id);
    expect(r1.status).toBe("succeeded");
    const ws = e.d.engine.workspace(r1.id);
    expect(ws).toBe(join(e.d.paths.workspacesDir, r1.id));
    expect(readFileSync(join(ws, "notes.md"), "utf8")).toContain("from a");
    expect(existsSync(join(ws, "more.md"))).toBe(true);
    expect(r1.steps[0]).toMatchObject({ workingDirectory: ws, inWorkspace: true });

    // The agent is told where it is, and the transcript says so too.
    const events = await e.c.get(`/v1/attempts/${r1.steps[0].attempts[0].id}/events`);
    expect(JSON.stringify(events)).toContain("this run's workspace");

    const r2 = await runTo(e.c, (await e.c.post(`/v1/workflows/${workflow.id}/runs`, {})).run.id);
    expect(e.d.engine.workspace(r2.id)).not.toBe(ws);
    expect(existsSync(join(e.d.engine.workspace(r2.id), "notes.md"))).toBe(true);
  });

  it("a project folder, when set, is used as before", async () => {
    const { workflow } = await e.c.post("/v1/workflows", { yaml: noFolder("Project").replace("  harness: fake\n", `  harness: fake\n  workingDirectory: ${e.project}\n`) });
    const r = await runTo(e.c, (await e.c.post(`/v1/workflows/${workflow.id}/runs`, {})).run.id);
    expect(r.status).toBe("succeeded");
    expect(r.steps[0]).toMatchObject({ workingDirectory: e.project, inWorkspace: false });
    expect(existsSync(join(e.project, "notes.md"))).toBe(true);
    expect(existsSync(e.d.engine.workspace(r.id))).toBe(false);
  });

  it("warns on save when a project folder doesn't exist on this machine", async () => {
    const yaml = noFolder("Elsewhere").replace("  harness: fake\n", "  harness: fake\n  workingDirectory: /Users/someone/code/app\n");
    const { workflow, diagnostics } = await e.c.post("/v1/workflows", { yaml });
    expect(diagnostics).toEqual([expect.objectContaining({ severity: "warning", code: "working_dir_missing", message: expect.stringContaining("/Users/someone/code/app does not exist on this machine") })]);
    const upd = await e.c.put(`/v1/workflows/${workflow.id}`, { yaml: yaml.replace("# from b", "# from b again") });
    expect(upd.diagnostics.map((d: any) => d.code)).toEqual(["working_dir_missing"]);
  });
});
