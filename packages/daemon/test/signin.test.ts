import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, wf, runTo, waitFor, type Env } from "./helpers.js";
import { CLAUDE_AUTH_RE, parseClaudeAuth } from "../src/adapters/claude.js";
import { parseCodexAuth } from "../src/adapters/codex.js";
import { parseKiroAuth } from "../src/adapters/kiro.js";
import { baseEnv, isSessionVar } from "../src/adapters/proc.js";
import { LoginManager, pickLoginUrl } from "../src/login.js";
import type { Adapter } from "../src/adapters/types.js";

describe("reading a CLI's sign-in status", () => {
  it("claude auth status", () => {
    expect(parseClaudeAuth(0, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }))).toEqual({ state: "signed_in", method: "Claude account" });
    expect(parseClaudeAuth(0, JSON.stringify({ loggedIn: true, authMethod: "api_key" }))).toMatchObject({ method: "API key" });
    expect(parseClaudeAuth(0, JSON.stringify({ loggedIn: true, apiProvider: "bedrock" }))).toMatchObject({ method: "Amazon Bedrock" });
    expect(parseClaudeAuth(1, JSON.stringify({ loggedIn: false }))).toEqual({ state: "signed_out" });
    // An old CLI without `auth status`, or one that hangs: we don't know, and say so.
    expect(parseClaudeAuth(1, "error: unknown command 'auth'")).toMatchObject({ state: "unknown" });
    expect(parseClaudeAuth(null, "")).toMatchObject({ state: "unknown", detail: expect.stringContaining("did not answer") });
  });

  it("codex login status and kiro-cli whoami, without keeping account details", () => {
    expect(parseCodexAuth(0, "Logged in using an API key - sk-proj-***abcd")).toEqual({ state: "signed_in", method: "API key" });
    expect(parseCodexAuth(0, "Logged in using ChatGPT")).toEqual({ state: "signed_in", method: "ChatGPT" });
    expect(parseCodexAuth(1, "Not logged in")).toEqual({ state: "signed_out" });
    expect(parseCodexAuth(2, "error: unrecognized subcommand 'status'")).toMatchObject({ state: "unknown" });
    expect(parseKiroAuth(0, "Logged in with Builder ID\nEmail: someone@example.com")).toEqual({ state: "signed_in", method: "Builder ID" });
    expect(parseKiroAuth(1, "\x1b[31merror\x1b[0m: Not logged in")).toEqual({ state: "signed_out" });
    expect(parseKiroAuth(null, "")).toMatchObject({ state: "unknown" });
  });

  it("recognizes the messages claude prints when its login is gone", () => {
    for (const m of [
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      "Invalid API key · Please run /login",
      "OAuth token has expired. Please obtain a new token or refresh your existing token.",
      "OAuth token has been revoked",
      "Not logged in · Please run /login",
    ]) expect(CLAUDE_AUTH_RE.test(m), m).toBe(true);
    for (const m of ["Credit balance is too low", "Tests passed", "API Error: 529 overloaded"]) expect(CLAUDE_AUTH_RE.test(m), m).toBe(false);
  });

  it("picks the sign-in page, not the CLI's localhost callback", () => {
    expect(pickLoginUrl("Starting local login server on http://localhost:1455.")).toBeUndefined();
    expect(pickLoginUrl("https://auth.openai.com/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1455")).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(pickLoginUrl("\x1b[4mhttps://claude.ai/oauth/authorize?code=true\x1b[0m.")).toBe("https://claude.ai/oauth/authorize?code=true");
    expect(pickLoginUrl("Opening browser to sign in…")).toBeUndefined();
  });
});

describe("harness environment", () => {
  it("drops variables inherited from a Claude Code session and keeps the user's own settings", () => {
    for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", "CLAUDE_CODE_SESSION_ID", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_SSE_PORT"])
      expect(isSessionVar(k), k).toBe(true);
    for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "PATH"])
      expect(isSessionVar(k), k).toBe(false);
    process.env.CLAUDE_CODE_ENTRYPOINT = "claude-desktop";
    process.env.CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH = "1";
    process.env.CLAUDE_CODE_USE_VERTEX = "1";
    try {
      const b = baseEnv();
      expect(b.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(b.CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH).toBeUndefined();
      expect(b.CLAUDE_CODE_USE_VERTEX).toBe("1");
    } finally {
      delete process.env.CLAUDE_CODE_ENTRYPOINT; delete process.env.CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH; delete process.env.CLAUDE_CODE_USE_VERTEX;
    }
  });
});

describe("signing in from Oridag", () => {
  let e: Env;
  let marker: string;
  const signOut = () => writeFileSync(marker, "");
  const fake = async () => (await e.c.get("/v1/harnesses")).find((h: any) => h.harness === "fake");
  beforeAll(async () => {
    e = await env();
    marker = join(e.dir, "fake-signed-out");
    process.env.ORIDAG_FAKE_SIGNED_OUT_FILE = marker;
    process.env.ORIDAG_SHOW_FAKE = "1";
  });
  afterAll(async () => { delete process.env.ORIDAG_FAKE_SIGNED_OUT_FILE; delete process.env.ORIDAG_SHOW_FAKE; delete process.env.ORIDAG_FAKE_LOGIN_AUTO_MS; await e.close(); });

  it("a run fails with auth_required, is not retried, and a code sign-in lets the retry succeed", async () => {
    signOut();
    expect(await fake()).toMatchObject({ available: true, auth: { state: "signed_out" }, login: { inApp: true } });
    const { workflow } = await e.c.post("/v1/workflows", { yaml: wf(e.project, `  s:\n    prompt: hi\n    retry: { max: 3 }\n`) });
    const r = await runTo(e.c, (await e.c.post(`/v1/workflows/${workflow.id}/runs`, {})).run.id);
    expect(r.status).toBe("failed");
    expect(r.steps[0]).toMatchObject({ errorCode: "auth_required", attemptCount: 1 });
    expect(r.error).toContain("isn't signed in");

    const started = await e.c.post("/v1/harnesses/fake/login");
    expect(started).toMatchObject({ harness: "fake", status: "running", command: "fake-harness login" });
    // Starting again while one is running joins it rather than starting a second.
    expect((await e.c.post("/v1/harnesses/fake/login")).startedAt).toBe(started.startedAt);
    const waiting = await waitFor(async () => { const s = await e.c.get("/v1/harnesses/fake/login"); return s.url && s.acceptsCode ? s : undefined; }, 5000, "sign-in URL");
    expect(waiting.url).toBe("https://login.example.invalid/oauth/authorize?state=test");
    const sent = await e.c.post("/v1/harnesses/fake/login/code", { code: " ok " });
    expect(JSON.stringify(sent)).not.toContain("ok\""); // the code is never echoed back
    await waitFor(async () => (await e.c.get("/v1/harnesses/fake/login")).status === "succeeded", 5000, "sign-in");
    expect(existsSync(marker)).toBe(false);
    expect((await fake()).auth.state).toBe("signed_in");

    await e.c.post(`/v1/runs/${r.id}/steps/s/retry`);
    const r2 = await runTo(e.c, r.id, ["succeeded"]);
    expect(r2.steps[0].status).toBe("succeeded");
  });

  it("finishes on its own when the browser completes the sign-in", async () => {
    signOut();
    process.env.ORIDAG_FAKE_LOGIN_AUTO_MS = "200";
    try {
      await e.c.post("/v1/harnesses/fake/login");
      await waitFor(async () => (await e.c.get("/v1/harnesses/fake/login")).status === "succeeded", 5000, "sign-in");
    } finally { delete process.env.ORIDAG_FAKE_LOGIN_AUTO_MS; }
  });

  it("reports a failed sign-in with the CLI's own reason, and can be canceled", async () => {
    signOut();
    await e.c.post("/v1/harnesses/fake/login");
    await waitFor(async () => (await e.c.get("/v1/harnesses/fake/login")).acceptsCode, 5000, "code prompt");
    await e.c.post("/v1/harnesses/fake/login/code", { code: "wrong" });
    const failed = await waitFor(async () => { const s = await e.c.get("/v1/harnesses/fake/login"); return s.status === "failed" ? s : undefined; }, 5000, "failure");
    expect(failed.message).toBe("Invalid code. Run the login again.");
    await expect(e.c.post("/v1/harnesses/fake/login/code", { code: "ok" })).rejects.toMatchObject({ status: 409 });

    await e.c.post("/v1/harnesses/fake/login");
    await expect(e.c.post("/v1/harnesses/fake/login/code", { code: "a\nb" })).rejects.toMatchObject({ status: 400 });
    expect((await e.c.del("/v1/harnesses/fake/login")).status).toBe("canceled");
    expect(existsSync(marker)).toBe(true);
    await expect(e.c.post("/v1/harnesses/nope/login")).rejects.toMatchObject({ status: 404 });
  });
});

describe("login manager", () => {
  it("sends CLIs that need a terminal back to the terminal, with the command", () => {
    const kiroLike = { id: "kiro", label: "Kiro", login: () => ({ bin: "/bin/true", args: [], command: "kiro-cli login", inApp: false }) } as unknown as Adapter;
    const m = new LoginManager({ kiro: kiroLike }, () => {});
    expect(() => m.start("kiro")).toThrow(expect.objectContaining({ status: 409, code: "login_needs_terminal", details: { command: "kiro-cli login" } }));
    const missing = new LoginManager({ x: { id: "x", label: "X", login: () => null } as unknown as Adapter }, () => {});
    expect(() => missing.start("x")).toThrow(expect.objectContaining({ code: "login_unavailable" }));
  });

  it("gives up after its time limit", async () => {
    const hang = { id: "h", label: "H", login: () => ({ bin: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], command: "h login", inApp: true }) } as unknown as Adapter;
    const m = new LoginManager({ h: hang }, () => {}, 300);
    m.start("h");
    const s = await waitFor(() => { const x = m.get("h"); return x.status !== "running" ? x : undefined; }, 8000, "timeout");
    expect(s).toMatchObject({ status: "failed", message: expect.stringContaining("Timed out") });
  });
});

it("recognizes a code prompt split between chunks without a final newline", async () => {
  const script = "process.stderr.write('Paste the auth'); setTimeout(() => process.stderr.write('orization code'), 100); setInterval(() => {}, 1000)";
  const adapter = { login: () => ({ bin: process.execPath, args: ["-e", script], command: "test login", inApp: true }) } as Adapter;
  const manager = new LoginManager({ test: adapter }, () => {});
  try {
    manager.start("test");
    await waitFor(() => manager.get("test").acceptsCode, 2000, "split code prompt");
  } finally {
    await manager.stopAll();
  }
});
