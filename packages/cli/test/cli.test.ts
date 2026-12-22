import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { startDaemon, type DaemonHandle } from "@oridag/daemon";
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
triggers:
  - id: manual
    type: manual
    inputs:
      who: { required: true }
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
    for (const args of [["run", "W", "--wiat"], ["apply", "-f"], ["logs", "last", "--wait"], ["run", "W", "-i"]]) {
      expect((await run(...args)).code).toBe(EXIT.usage);
    }
  });

  it("handles repeated inputs, = syntax and booleans", () => {
    const a = parseArgs(["run", "x", "-i", "a=1", "--input=b=2", "--wait", "--json"]);
    expect(a._).toEqual(["run", "x"]);
    expect(a.flags.input).toEqual(["a=1", "b=2"]);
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
    writeFileSync(f, yaml("Greeter", "  hello:\n    prompt: \"@say hi ${inputs.who}\\n@append greeted ${inputs.who}\"\n"));
    expect((await run("apply", "-f", f)).out).toContain("Created Greeter");
    expect((await run("apply", "-f", f)).out).toContain("Unchanged");
    writeFileSync(f, yaml("Greeter", "  hello:\n    prompt: \"@say hello ${inputs.who}\\n@append greeted ${inputs.who}\"\n"));
    expect((await run("apply", "-f", f)).out).toContain("revision 2");
    expect((await run("workflows")).out).toContain("Greeter");
    expect((await run("export", "greeter")).out).toContain("@say hello");
  });

  it("run --wait succeeds with exit 0; missing input exits 3", async () => {
    expect((await run("run", "Greeter")).code).toBe(EXIT.invalid);
    const r = await run("run", "Greeter", "-i", "who=Ada", "--wait");
    expect(r.code).toBe(0);
    expect(r.out).toContain("run succeeded");
    expect((await run("task", "last")).out).toContain("greeted Ada");
    expect((await run("logs", "last")).out).toContain("hello Ada");
    expect((await run("runs")).out).toContain("Greeter");
    expect((await run("show", "last")).out).toContain("hello");
  });

  it("respects mixed input order and aliases and prints one JSON result per invocation", async () => {
    const started = await run("--json", "run", "Greeter", "-i", "who=old", "--input=who=Ada=2", "-w");
    expect(started.code).toBe(0);
    const result = JSON.parse(started.out);
    expect(result.inputs).toEqual({ who: "Ada=2" });
    expect(result.requestId).toBeTruthy();
    expect(result.status).toBe("succeeded");
    const again = await run("run", "Greeter", "--request-id", result.requestId, "-i", "who=Ada=2", "--json");
    expect(JSON.parse(again.out).run.id).toBe(result.id);
    expect(JSON.parse((await run("ls", "--json")).out)[0].name).toBe("Greeter");
    expect((await run("wf")).out).toContain("Greeter");
  });

  it("logs follows an active attempt once through completion and exits for ended attempts", async () => {
    const f = join(dir, "follow.yaml");
    writeFileSync(f, yaml("Follow", '  hello:\n    prompt: "@say one\\n@sleep 300ms\\n@say two"\n'));
    await run("apply", "-f", f);
    const { run: { id } } = JSON.parse((await run("run", "Follow", "-i", "who=Ada", "--json")).out);
    for (let i = 0; i < 100 && !d.engine.getRun(id).steps[0].attempts.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const followed = await run("logs", id, "-f", "--json");
    const completed = await run("logs", id, "--follow", "--json");
    expect(followed.code).toBe(0);
    expect(followed.out.split("\n").map(line => JSON.parse(line).text).slice(-3)).toEqual(["one", "two", "Finished"]);
    expect(completed.out).toEqual(followed.out);
  }, 5000);

  it("run --wait on a failing workflow exits 7", async () => {
    const f = join(dir, "fail.yaml");
    writeFileSync(f, yaml("Failer", "  a:\n    prompt: \"@fail\"\n"));
    await run("apply", "-f", f);
    const r = await run("run", "Failer", "-i", "who=x", "--wait");
    expect(r.code).toBe(EXIT.runFailed);
  });

  it("inbox / approve round trip", async () => {
    const f = join(dir, "ask.yaml");
    writeFileSync(f, yaml("Asker", "  a:\n    prompt: \"@ask Deploy?\"\n"));
    await run("apply", "-f", f);
    await run("run", "Asker", "-i", "who=x");
    let id = "";
    for (let i = 0; i < 100 && !id; i++) { const r = await run("inbox", "--json"); try { id = JSON.parse(r.out)[0]?.id ?? ""; } catch { /* empty */ } if (!id) await new Promise((x) => setTimeout(x, 50)); }
    expect(id).toMatch(/^int_/);
    expect((await run("approve", id)).out).toContain("Approved");
    expect((await run("approve", id)).code).toBe(EXIT.conflict);
  });

  it("not found and usage errors use the documented exit codes", async () => {
    expect((await run("show", "run_nope")).code).toBe(EXIT.notFound);
    expect((await run("export", "zzz")).code).toBe(EXIT.notFound);
    expect((await run("frobnicate")).code).toBe(EXIT.usage);
    expect((await run("retry", "x")).code).toBe(EXIT.usage);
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
