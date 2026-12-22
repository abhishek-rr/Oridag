// Exercise the README command without inheriting a developer's home, pnpm or daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const root = dirname(import.meta.dirname);
const installer = join(root, "install.sh");
const readme = readFileSync(join(root, "README.md"), "utf8");
const [installCommand] = readme.match(/^.*curl .*\/install\.sh.*$/m) ?? [];
const published = process.env.ORIDAG_TEST_PUBLIC === "1";
const run = promisify(execFile);

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "oi-"));
  const home = join(dir, "test user");
  const tools = join(dir, "tools");
  const bin = join(home, ".local/bin");
  const command = join(bin, "oridag");
  const env = {
    HOME: home, SHELL: "/bin/bash", PATH: `${tools}:/usr/bin:/bin`,
    ORIDAG_HOME: join(dir, "data"), ORIDAG_SHOW_FAKE: "1", TMPDIR: dir,
  };
  const options = { env, cwd: home, encoding: "utf8" };
  t.after(() => {
    if (existsSync(join(env.ORIDAG_HOME, "oridagd.sock"))) execFileSync(command, ["stop"], options);
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(tools);
  mkdirSync(home);
  symlinkSync(process.execPath, join(tools, "node"));
  symlinkSync(execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim(), join(tools, "npm"));
  return { home, bin, command, options };
}

// Change only the two origins. curl, the request paths, redirects, pipe, extraction and build are real.
async function serveCheckout(t) {
  const archive = execFileSync("tar", ["-czf", "-", "--exclude=node_modules", "--exclude=dist",
    "-C", dirname(root), ...["install.sh", "scripts", ".agents/skills/oridag-workflow", "packages", "pnpm-lock.yaml", "pnpm-workspace.yaml",
      "package.json", "tsconfig.base.json", "LICENSE"].map(file => join(basename(root), file))]);
  const scriptPath = "/abhishek-rr/Oridag/main/install.sh";
  const archivePath = "/abhishek-rr/Oridag/tar.gz/refs/heads/main";
  const routes = new Map();
  const server = createServer((req, res) => {
    if (req.url === archivePath) return res.writeHead(302, { location: "/source.tgz" }).end();
    if (!routes.has(req.url)) return res.writeHead(404).end();
    res.end(routes.get(req.url));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.ok(installCommand.includes("https://raw.githubusercontent.com" + scriptPath));
  const script = readFileSync(installer, "utf8");
  assert.ok(script.includes("https://codeload.github.com" + archivePath));
  const command = installCommand.replace("https://raw.githubusercontent.com", origin);
  return {
    command,
    serveScript: () => routes.set(scriptPath, script.replace("https://codeload.github.com", origin)),
    serveArchive: (body = archive) => routes.set("/source.tgz", body),
  };
}

test("failed downloads report failure and leave no partial install", async t => {
  const { options, command } = sandbox(t);
  const site = await serveCheckout(t);
  const attempt = () => run("sh", ["-c", site.command], options);
  await assert.rejects(attempt, { stderr: /404/ });
  site.serveScript();
  await assert.rejects(attempt, { stderr: /404/ });
  site.serveArchive("truncated archive");
  await assert.rejects(attempt);
  assert.equal(existsSync(command), false);
  assert.equal(readdirSync(options.env.TMPDIR).some(name => name.startsWith("oridag.")), false);
});

test(published ? "install from public GitHub main" : "install from README with curl and upgrade from a checkout", async t => {
  const { home, bin, command, options } = sandbox(t);
  let line = installCommand;
  if (!published) {
    const site = await serveCheckout(t);
    site.serveScript();
    site.serveArchive();
    line = site.command;
  }
  const result = await run("sh", ["-c", line], options);
  assert.match(result.stdout, /Installed /);
  const bashrc = readFileSync(join(home, ".bashrc"), "utf8");
  assert.equal(execFileSync("bash", ["-c", '. ~/.profile && . ~/.bashrc && command -v oridag'], options).trim(), command);
  const stopped = spawnSync(command, ["status"], options);
  assert.equal(stopped.status, 6);
  assert.equal(stopped.stdout, "");
  assert.match(stopped.stderr, /oridag start/);
  const skill = join(home, ".local/lib/oridag/skills/oridag-workflow");
  const instructions = readFileSync(join(skill, "SKILL.md"), "utf8");
  const example = instructions.match(/```yaml\n([\s\S]+?)```/)?.[1];
  assert.ok(example, "Expected a starter workflow in the skill");
  writeFileSync(join(home, "starter.yaml"), example);
  for (const file of ["starter.yaml", join(skill, "references/workflow.yaml")]) {
    execFileSync(command, ["validate", file], options);
  }
  const cli = (...args) => JSON.parse(execFileSync(command, [...args, "--json"], options));
  const { pid } = cli("start");
  assert.equal(cli("status").pid, pid);
  writeFileSync(join(home, "test.yaml"), `apiVersion: oridag.dev/v1alpha1
kind: Workflow
metadata: {name: Installed}
defaults: {harness: fake}
steps:
  check:
    prompt: "@say hello"
`);
  const workflow = cli("apply", "-f", "test.yaml");
  assert.equal(cli("run", workflow.id, "--wait").status, "succeeded");
  assert.ok(existsSync(join(home, ".local/lib/oridag/packages/ui/dist/index.html")));

  if (!published) {
    // A failed build must leave the working command and its daemon alone.
    writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failed = spawnSync(installer, [], { ...options, env: { ...options.env, PATH: `${bin}:${options.env.PATH}` } });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /installation failed/);
    assert.equal(cli("status").pid, pid);
    rmSync(join(bin, "npm"));

    execFileSync(installer, [], options);
    assert.equal(readFileSync(join(home, ".bashrc"), "utf8"), bashrc);
    assert.equal(cli("status").pid, pid);
    cli("stop");
    cli("start");
    assert.equal(cli("run", workflow.id, "--wait").status, "succeeded");
  }
  cli("stop");
});

test("a local install preserves an unrelated command", t => {
  const { bin, command, options } = sandbox(t);
  mkdirSync(bin, { recursive: true });
  writeFileSync(command, "unrelated");
  const collision = spawnSync(installer, [], options);
  assert.equal(collision.status, 1);
  assert.match(collision.stderr, /Refusing to replace/);
  assert.equal(readFileSync(command, "utf8"), "unrelated");
});
