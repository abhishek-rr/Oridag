import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { env, wf, runTo, waitFor, type Env } from "./helpers.js";
import { claudeArgs } from "../src/adapters/claude.js";
import { kiroArgs, diffSessions } from "../src/adapters/kiro.js";

const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));
let e: Env;
const origHome = process.env.HOME;
beforeAll(async () => {
  process.env.HOME = mkdtempSync(join(tmpdir(), "oh-"));
  e = await env();
  await e.c.put("/v1/settings", { harnessPaths: { "claude-code": join(FIX, "claude"), codex: join(FIX, "codex"), "codex-acp": join(FIX, "codex-acp"), kiro: join(FIX, "kiro-cli") } });
});
afterAll(async () => { await e.close(); process.env.HOME = origHome; });

const make = async (harness: string, prompt: string, extra = "") =>
  (await e.c.post("/v1/workflows", { yaml: wf(e.project, `  s:\n    harness: ${harness}\n    prompt: "${prompt}"\n${extra}`).replace("Test flow", `${harness} ${Math.random()}`) })).workflow;
const run = async (wfId: string) => (await e.c.post(`/v1/workflows/${wfId}/runs`, {})).run;

it.each(["claude-code", "codex", "kiro"])("continues a trusted %s step after a prompt-driven question", async harness => {
  const { id } = await run((await make(harness, "ASK_ONCE")).id);
  const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open&runId=${id}`))[0]);
  expect(iv).toMatchObject({ kind: "question", payload: { durable: true } });
  await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "answer", text: "weekly" });
  expect((await runTo(e.c, id)).steps[0]).toMatchObject({ status: "succeeded", attemptCount: 2 });
});

describe("argument building", () => {
  it("claude uses bypassPermissions plus the approval relay, and default mode for trust: ask", () => {
    const a = claudeArgs({ taskDir: "/t", trust: "trusted" }, "sid", "/m.json");
    expect(a).toEqual(expect.arrayContaining(["-p", "--session-id", "sid", "--permission-mode", "bypassPermissions", "--permission-prompt-tool", "mcp__oridag__approve", "--add-dir", "/t"]));
    expect(claudeArgs({ taskDir: "/t", trust: "ask", model: "m" }, "s", "/m")).toEqual(expect.arrayContaining(["default", "--model", "m"]));
  });
  it("kiro runs non-interactive with --trust-all-tools", () => {
    expect(kiroArgs({ prompt: "do it" })).toEqual(["chat", "--no-interactive", "--trust-all-tools", "do it"]);
  });
  it("finds the kiro session by diffing the sessions folder", () => {
    expect(diffSessions(new Map([["a.json", 1]]), new Map([["a.json", 1], ["b.json", 2]]))).toBe("b");
    expect(diffSessions(new Map([["a.json", 1]]), new Map([["a.json", 5]]))).toBe("a");
    expect(diffSessions(new Map(), new Map([["a.json", 1], ["b.json", 1]]))).toBeUndefined();
  });
});

describe("harness detection", () => {
  it("reports versions for configured CLIs", async () => {
    const d = await e.c.get("/v1/harnesses");
    const by = Object.fromEntries(d.map((x: any) => [x.harness, x]));
    expect(by["claude-code"]).toMatchObject({ available: true, version: expect.stringContaining("9.9.9") });
    expect(by.codex).toMatchObject({ available: true });
    expect(by.kiro).toMatchObject({ available: true, version: "kiro-cli 1.2.3" });
  });

  it("reports whether each CLI is signed in, and how to sign in", async () => {
    const by = async () => Object.fromEntries((await e.c.get("/v1/harnesses")).map((x: any) => [x.harness, x]));
    let d = await by();
    expect(d["claude-code"]).toMatchObject({ auth: { state: "signed_in", method: "Claude account" }, login: { command: "claude auth login", inApp: true } });
    expect(d.codex).toMatchObject({ auth: { state: "signed_in", method: "ChatGPT" }, login: { command: "codex login", inApp: true } });
    expect(d.kiro).toMatchObject({ auth: { state: "signed_in", method: "Builder ID" }, login: { command: "kiro-cli login", inApp: false } });
    const marker = join(process.env.HOME!, ".fake-signed-out");
    writeFileSync(marker, "");
    try {
      d = await by();
      for (const h of ["claude-code", "codex", "kiro"]) expect(d[h], h).toMatchObject({ available: true, auth: { state: "signed_out" } });
    } finally { rmSync(marker); }
  });
});

describe("claude adapter", () => {
  it("runs, records the session and a native resume command, and merges TASK.md", async () => {
    const r = await runTo(e.c, (await run((await make("claude-code", "hello")).id)).id);
    expect(r.status).toBe("succeeded");
    const s = r.steps[0];
    expect(s.sessionRef).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.nativeCommand).toBe(`cd ${e.project} && claude --resume ${s.sessionRef}`);
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("mode=bypassPermissions decision=none");
    const evs = await e.c.get(`/v1/attempts/${s.attempts[0].id}/events`);
    expect(evs.map((x: any) => x.text)).toEqual(expect.arrayContaining(["decision=none", "Edit: src/x.ts"]));
  });

  it("routes a permission request through the relay to an intervention (allow)", async () => {
    const r0 = await run((await make("claude-code", "NEEDS_APPROVAL")).id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open&runId=${r0.id}`))[0]);
    expect(iv.title).toContain("Bash: rm -rf dist");
    await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "allow" });
    const r = await runTo(e.c, r0.id);
    expect(r.status).toBe("succeeded");
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("decision=allow");
  });

  it("deny reaches the CLI and the step fails", async () => {
    const r0 = await run((await make("claude-code", "NEEDS_APPROVAL")).id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open&runId=${r0.id}`))[0]);
    await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "deny" });
    const r = await runTo(e.c, r0.id);
    expect(r.status).toBe("failed");
    expect(r.steps[0].error).toContain("user denied");
  });

  it("maps a missing sign-in to auth_required without retrying", async () => {
    const r = await runTo(e.c, (await run((await make("claude-code", "NOT_LOGGED_IN", "    retry: { max: 2 }\n")).id)).id);
    expect(r.steps[0].errorCode).toBe("auth_required");
    expect(r.steps[0].attemptCount).toBe(1);
  });

  it("explains an expired login instead of passing the raw error on", async () => {
    const r = await runTo(e.c, (await run((await make("claude-code", "OAUTH_EXPIRED", "    retry: { max: 2 }\n")).id)).id);
    expect(r.steps[0]).toMatchObject({ errorCode: "auth_required", attemptCount: 1 });
    expect(r.error).toContain("Claude Code isn't signed in");
    expect(r.error).toContain("claude auth login");
  });

  it("does not retry when the account is out of credit", async () => {
    const r = await runTo(e.c, (await run((await make("claude-code", "NO_CREDIT", "    retry: { max: 2 }\n")).id)).id);
    expect(r.steps[0]).toMatchObject({ errorCode: "out_of_credit", attemptCount: 1 });
  });
});

describe("codex adapter (ACP)", () => {
  it("runs in agent-full-access mode with CODEX_PATH set", async () => {
    const r = await runTo(e.c, (await run((await make("codex", "hello")).id)).id);
    expect(r.status).toBe("succeeded");
    expect(r.steps[0].sessionRef).toBe("thread-123");
    expect(r.steps[0].nativeCommand).toContain("codex resume thread-123");
    const evs = await e.c.get(`/v1/attempts/${r.steps[0].attempts[0].id}/events`);
    expect(evs.map((x: any) => x.text)).toEqual(expect.arrayContaining(["mode=agent-full-access codex=set", "Run npm test"]));
    expect((await e.c.get(`/v1/runs/${r.id}/task`)).content).toContain("codex was here");
  });

  it("turns session/request_permission into an intervention", async () => {
    const r0 = await run((await make("codex", "NEEDS_APPROVAL")).id);
    const iv = await waitFor(async () => (await e.c.get(`/v1/interventions?status=open&runId=${r0.id}`))[0]);
    expect(iv.payload.options.map((o: any) => o.id)).toEqual(["a1", "r1"]);
    await e.c.post(`/v1/interventions/${iv.id}/respond`, { decision: "allow" });
    const r = await runTo(e.c, r0.id);
    expect(r.status).toBe("succeeded");
    const evs = await e.c.get(`/v1/attempts/${r.steps[0].attempts[0].id}/events`);
    expect(evs.some((x: any) => x.text === "outcome=a1")).toBe(true);
  });

  it("cancels via session/cancel", async () => {
    const r0 = await run((await make("codex", "HANG")).id);
    await waitFor(async () => (await e.c.get(`/v1/runs/${r0.id}`)).steps[0].sessionRef);
    await e.c.post(`/v1/runs/${r0.id}/cancel`);
    expect((await runTo(e.c, r0.id)).status).toBe("canceled");
  });
});

describe("kiro adapter", () => {
  it("runs, strips ANSI, and finds the session id", async () => {
    const r = await runTo(e.c, (await run((await make("kiro", "hello")).id)).id);
    expect(r.status).toBe("succeeded");
    expect(r.steps[0].sessionRef).toMatch(/^kiro-\d+$/);
    expect(r.steps[0].nativeCommand).toContain("kiro-cli chat --resume-id");
    const evs = await e.c.get(`/v1/attempts/${r.steps[0].attempts[0].id}/events`);
    expect(evs.some((x: any) => x.text === "> working")).toBe(true);
  });

  it("reports sign-in problems", async () => {
    const r = await runTo(e.c, (await run((await make("kiro", "NOT_LOGGED_IN")).id)).id);
    expect(r.steps[0].errorCode).toBe("auth_required");
  });

  it("rejects trust: ask for kiro at validation time", async () => {
    await expect(make("kiro", "x", "    trust: ask\n")).rejects.toMatchObject({ status: 422 });
  });
});

describe("harness environment", () => {
  it("puts the harness's own folder first on PATH and never passes ELECTRON_RUN_AS_NODE on", async () => {
    const { harnessPath, selfNodeEnv } = await import("../src/adapters/proc.js");
    const p = harnessPath("/opt/nvm/versions/node/v22/bin/claude").split(":");
    expect(p[0]).toBe("/opt/nvm/versions/node/v22/bin");
    expect(p).toContain("/opt/homebrew/bin");
    expect(new Set(p).size).toBe(p.length);
    // Plain Node: no flag. (Under Electron the daemon adds it only for its own helper scripts.)
    expect(selfNodeEnv()).toEqual({});
  });
});

it.each(["claude-code", "codex"])("ignores malformed optional %s events without losing the final result", async (harness) => {
  const workflow = await make(harness, "MALFORMED_EVENTS");
  const result = await runTo(e.c, (await run(workflow.id)).id);
  expect(result.status).toBe("succeeded");
});

it.each([["claude-code", "no_result"], ["codex", "agent_error"]])("fails a malformed %s result", async (harness, errorCode) => {
  const workflow = await make(harness, "MALFORMED_RESULT");
  const result = await runTo(e.c, (await run(workflow.id)).id);
  expect(result.steps[0]).toMatchObject({ status: "failed", errorCode });
});
