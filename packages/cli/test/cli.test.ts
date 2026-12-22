import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startDaemon, type DaemonHandle } from "@oridag/daemon";
import type { Intervention } from "@oridag/schema";
import { main, parseArgs, EXIT } from "../src/main.js";
import { startUiServer } from "../src/ui-server.js";

let d: DaemonHandle, dir: string, project: string;
const run = async (...argv: string[]) => {
  const out: string[] = [], err: string[] = [];
  const code = await main([...argv, "--socket", d.paths.socket], { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
};
const yaml = (name: string, steps: string) => `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata:
  name: ${name}
defaults:
  harness: fake
  workingDirectory: ${project}
variables:
  who: Ada
steps:
${steps}`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "oc-"));
  project = join(dir, "p"); mkdirSync(project);
  d = await startDaemon({ dataDir: join(dir, "data"), quiet: true });
});
afterAll(async () => { await d.stop(); rmSync(dir, { recursive: true, force: true }); });

describe("arg parsing", () => {
  it("supports global options anywhere and gives -f the meaning of its command", () => {
    expect(parseArgs(["--socket", "/tmp/test", "apply", "-f", "plan.yaml", "--json"]).flags)
      .toMatchObject({ socket: "/tmp/test", file: "plan.yaml", json: true });
    expect(parseArgs(["logs", "last", "-f"]).flags.follow).toBe(true);
    expect(parseArgs(["answer", "id", "--", "--text", "more"])._).toEqual(["answer", "id", "--text", "more"]);
  });

  it("rejects typos, missing values and command-inappropriate flags", async () => {
    for (const args of [["run", "W", "--wiat"], ["apply", "-f"], ["logs", "last", "--wait"], ["run", "W", "-i", "who=Ada"], ["run", "W", "--input=who=Ada"]]) {
      expect((await run(...args)).code).toBe(EXIT.usage);
    }
  });

  it("handles = syntax and booleans", () => {
    const a = parseArgs(["run", "x", "--request-id=a=b", "--wait", "--json"]);
    expect(a._).toEqual(["run", "x"]);
    expect(a.flags["request-id"]).toBe("a=b");
    expect(a.flags.wait).toBe(true);
  });
});

describe("cli", () => {
  it("validate reports located errors with exit 3", async () => {
    const f = join(dir, "bad.yaml");
    writeFileSync(f, yaml("Bad", "  a:\n    promt: hi\n"));
    const r = await run("validate", f);
    expect(r.code).toBe(EXIT.invalid);
    expect(r.err).toMatch(/bad\.yaml:\d+:\d+ error/);
    expect((await run("validate", join(dir, "nope.yaml"))).code).toBe(EXIT.notFound);
  });

  it("apply creates, then reports unchanged, then updates", async () => {
    const f = join(dir, "good.yaml");
    writeFileSync(f, yaml("Greeter", "  hello:\n    prompt: \"@say hi ${variables.who}\\n@append greeted ${variables.who}\"\n"));
    expect((await run("apply", "-f", f)).out).toContain("Created Greeter");
    expect((await run("apply", "-f", f)).out).toContain("Unchanged");
    writeFileSync(f, yaml("Greeter", "  hello:\n    prompt: \"@say hello ${variables.who}\\n@append greeted ${variables.who}\"\n"));
    expect((await run("apply", "-f", f)).out).toContain("revision 2");
    expect((await run("workflows")).out).toContain("Greeter");
    expect((await run("export", "greeter")).out).toContain("@say hello");
  });

  it("run --wait uses saved workflow variables", async () => {
    const r = await run("run", "Greeter", "--wait");
    expect(r.code).toBe(0);
    expect(r.out).toContain("run succeeded");
    expect((await run("task", "last")).out).toContain("greeted Ada");
    expect((await run("logs", "last")).out).toContain("hello Ada");
    expect((await run("runs")).out).toContain("Greeter");
    expect((await run("show", "last")).out).toContain("hello");
  });

  it("prints one JSON result per invocation and supports aliases", async () => {
    const started = await run("--json", "run", "Greeter", "-w");
    expect(started.code).toBe(0);
    const result = JSON.parse(started.out);
    expect(result).not.toHaveProperty("inputs");
    expect(result.requestId).toBeTruthy();
    expect(result.status).toBe("succeeded");
    const again = await run("run", "Greeter", "--request-id", result.requestId, "--json");
    expect(JSON.parse(again.out).run.id).toBe(result.id);
    expect(JSON.parse((await run("ls", "--json")).out)[0].name).toBe("Greeter");
    expect((await run("wf")).out).toContain("Greeter");
  });

  it("logs follows an active attempt once through completion and exits for ended attempts", async () => {
    const f = join(dir, "follow.yaml");
    writeFileSync(f, yaml("Follow", '  hello:\n    prompt: "@say one\\n@sleep 300ms\\n@say two"\n'));
    await run("apply", "-f", f);
    const { run: { id } } = JSON.parse((await run("run", "Follow", "--json")).out);
    for (let i = 0; i < 100 && !d.engine.getRun(id).steps[0].attempts.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const followed = await run("logs", id, "-f", "--json");
    const completed = await run("logs", id, "--follow", "--json");
    expect(followed.code).toBe(0);
    expect(followed.out.split("\n").map(line => JSON.parse(line).text).slice(-3)).toEqual(["one", "two", "Finished"]);
    expect(completed.out).toEqual(followed.out);
  }, 5000);

  it("run --wait on a failing workflow exits 7", async () => {
    const f = join(dir, "fail.yaml");
    writeFileSync(f, yaml("Failer", '  a:\n    prompt: "@fail"\n  b:\n    dependsOn: [a]\n    prompt: report\n'));
    await run("apply", "-f", f);
    const r = await run("run", "Failer", "--wait");
    expect(r.code).toBe(EXIT.runFailed);
    expect(r.out).toContain("skipped");
    expect((await run("show", "last")).out).toContain("skipped");
    expect(JSON.parse((await run("show", "last", "--json")).out).steps[1].status).toBe("blocked");
  });

  async function openIntervention(name: string, prompt: string): Promise<Intervention> {
    const f = join(dir, `${name}.yaml`);
    writeFileSync(f, yaml(name, `  a:\n    prompt: ${JSON.stringify(prompt)}\n`));
    expect((await run("apply", "-f", f)).code).toBe(EXIT.ok);
    const { run: { id } } = JSON.parse((await run("run", name, "--json")).out);
    return vi.waitFor(async () => {
      const inbox: Intervention[] = JSON.parse((await run("inbox", "--json")).out);
      const item = inbox.find(item => item.runId === id);
      if (!item) throw new Error(`Missing intervention for ${id}`);
      return item;
    }, { timeout: 5000 });
  }

  it("preserves live permission decisions and labels the step blocked", async () => {
    const { id, runId } = await openIntervention("Asker", "@ask Deploy?");
    expect((await run("inbox")).out).toContain(`oridag deny ${id}`);
    expect((await run("show", runId)).out).toContain("blocked");
    expect((await run("approve", id)).out).toContain("Approved");
    expect((await run("approve", id)).code).toBe(EXIT.conflict);
  });

  it("explains automatic waits and offers an optional immediate check", async () => {
    const { id, runId } = await openIntervention("Monitor",
      '@outcome 1 {"status":"blocked","kind":"waiting","title":"PR open","url":"https://example.com/123"}');
    const inbox = (await run("inbox")).out;
    expect(inbox).toContain("No action needed");
    expect(inbox).toContain("Next check");
    expect(inbox).toContain("https://example.com/123");
    expect(inbox).toContain(`oridag check ${id}`);
    expect(inbox).not.toMatch(/approve|deny|answer/);
    expect((await run("status")).out).not.toContain("waiting for you");
    expect((await run("show", runId)).out).toContain("blocked");
    expect(JSON.parse((await run("show", runId, "--json")).out).steps[0].status).toBe("suspended");
    expect((await run("check", id)).out).toContain("Check requested");
    expect((await run("check", id)).code).toBe(EXIT.conflict);
    await expect.poll(() => d.engine.getRun(runId).status, { timeout: 5000 }).toBe("succeeded");
  });

  it("distinguishes requesting changes from denying permission and shows the feedback", async () => {
    const { id, runId } = await openIntervention("Review",
      '@outcome 1 {"status":"blocked","kind":"approval","title":"Review plan"}');
    expect((await run("inbox")).out).toContain(`oridag deny ${id} --message`);
    expect((await run("deny", id)).code).toBe(EXIT.invalid);
    expect((await run("deny", id, "--message", "Add examples")).out).toContain("Changes requested");
    expect((await run("show", runId)).out).toContain("Changes requested: Add examples");
  });

  it("retains answers in run details and preserves the raw JSON response", async () => {
    const { id, runId } = await openIntervention("Clarify",
      '@outcome 1 {"status":"blocked","kind":"question","title":"Which region?"}');
    expect((await run("inbox")).out).toContain(`oridag answer ${id}`);
    const answer = await run("answer", id, "West", "coast", "--json");
    expect(JSON.parse(answer.out).response).toMatchObject({ decision: "answer", text: "West coast" });
    expect((await run("show", runId)).out).toContain("Answered: West coast");
  });

  it("not found and usage errors use the documented exit codes", async () => {
    expect((await run("show", "run_nope")).code).toBe(EXIT.notFound);
    expect((await run("export", "zzz")).code).toBe(EXIT.notFound);
    expect((await run("frobnicate")).code).toBe(EXIT.usage);
    expect((await run("retry", "x")).code).toBe(EXIT.usage);
    expect((await run("check")).code).toBe(EXIT.usage);
  });

  it("reports an unavailable daemon with exit 6", async () => {
    const r = await main(["status", "--socket", join(dir, "none.sock")], { out: () => {}, err: () => {} });
    expect(r).toBe(EXIT.unavailable);
  });

  it("service print renders a unit for this platform", async () => {
    const r = await run("service", "print");
    expect(r.out).toMatch(process.platform === "darwin" ? /<plist/ : /\[Service\][\s\S]*RestartPreventExitStatus=75/);
  });
});

describe("moving workflows between machines", () => {
  it("apply --dir points the workflow at a folder on this machine and leaves the file alone", async () => {
    const f = join(dir, "from-laptop.yaml");
    const text = "# made on my laptop\n" + yaml("Moved", "  s:\n    prompt: \"@cwrite out.txt # here\"\n").replace(project, "/Users/someone/code/app");
    writeFileSync(f, text);
    const warned = await run("apply", "-f", f);
    expect(warned.code).toBe(0);
    expect(warned.err).toContain("/Users/someone/code/app does not exist on this machine");

    const r = await run("apply", "-f", f, "--dir", project, "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).definition.defaults.workingDirectory).toBe(project);
    expect(readFileSync(f, "utf8")).toBe(text);
    const exported = await run("export", "Moved");
    expect(exported.out).toContain("# made on my laptop");
    expect(exported.out).toContain(`workingDirectory: ${project}`);

    expect((await run("apply", "-f", f, "--dir", join(dir, "missing"))).code).toBe(EXIT.notFound);
  });

  it("settings shows, sets and unsets values", async () => {
    const shown = await run("settings");
    expect(shown.out).toMatch(/maxConcurrent\s+\d/);
    expect(shown.out).toContain("fresh folder for each run");

    expect((await run("settings", "set", "defaults.workingDirectory", project)).out).toBe(`defaults.workingDirectory = ${project}`);
    expect(d.engine.settings().defaults.workingDirectory).toBe(project);
    expect((await run("settings", "get", "defaults.workingDirectory")).out).toBe(project);
    expect((await run("settings", "set", "maxConcurrent", "3")).code).toBe(0);
    expect(d.engine.settings().maxConcurrent).toBe(3);
    expect((await run("settings", "set", "defaults.timeout", "45m")).code).toBe(0);

    expect((await run("settings", "unset", "defaults.workingDirectory")).code).toBe(0);
    expect(d.engine.settings().defaults.workingDirectory).toBeUndefined();
    expect(d.engine.settings().defaults.timeout).toBe("45m");

    expect((await run("settings", "set", "defaults.timeout", "soon")).code).not.toBe(0);
    expect((await run("settings", "set", "nope", "1")).code).toBe(EXIT.usage);
    expect((await run("settings", "unset", "maxConcurrent")).code).toBe(EXIT.usage);
    expect((await run("settings", "get", "nope")).code).toBe(EXIT.notFound);
  });
});

describe("ui server", () => {
  const get = (port: number, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((res, rej) => {
    const r = request({ host: "127.0.0.1", port, path, headers }, (m) => { let b = ""; m.on("data", (c) => (b += c)); m.on("end", () => res({ status: m.statusCode!, body: b, headers: m.headers })); });
    r.on("error", rej); r.end();
  });
  it("requires the token, checks Host, and proxies the API", async () => {
    const dist = join(dir, "dist"); mkdirSync(dist, { recursive: true }); writeFileSync(join(dist, "index.html"), "<html>ok</html>");
    const s = await startUiServer({ socket: d.paths.socket, distDir: dist });
    const host = `127.0.0.1:${s.port}`;
    expect((await get(s.port, "/v1/health", { host })).status).toBe(403);
    expect((await get(s.port, "/", { host: "evil.com" })).status).toBe(421);
    const login = await get(s.port, `/?token=${s.token}`, { host });
    expect(login.status).toBe(302);
    const cookie = String((login.headers["set-cookie"] as string[])[0]).split(";")[0];
    const h = await get(s.port, "/v1/health", { host, cookie });
    expect(JSON.parse(h.body).ok).toBe(true);
    expect((await get(s.port, "/runs/xyz", { host, cookie })).body).toContain("ok");
    expect((await get(s.port, "/?token=wrong", { host })).status).toBe(403);
    await s.close();
  });

  it("keeps proxying after the daemon restarts", async () => {
    const dist = join(dir, "dist"); mkdirSync(dist, { recursive: true }); writeFileSync(join(dist, "index.html"), "<html>ok</html>");
    const s = await startUiServer({ socket: d.paths.socket, distDir: dist });
    try {
      const host = `127.0.0.1:${s.port}`;
      const login = await get(s.port, `/?token=${s.token}`, { host });
      const cookie = String((login.headers["set-cookie"] as string[])[0]).split(";")[0];
      for (let i = 0; i < 3; i++) expect((await get(s.port, "/v1/health", { host, cookie })).status).toBe(200);
      const { dataDir } = d.paths;
      await d.stop();
      d = await startDaemon({ dataDir, quiet: true });
      const h = await get(s.port, "/v1/health", { host, cookie });
      expect(h.status).toBe(200);
      expect(JSON.parse(h.body).pid).toBe(process.pid);
    } finally { await s.close(); }
  });
});
