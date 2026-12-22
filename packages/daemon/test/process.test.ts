import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, describe, expect, it } from "vitest";
import { defaultAdapters, setHarnessPaths } from "../src/adapters/index.js";
import { processStart, spawnHarness, stopRecoveredProcess } from "../src/adapters/proc.js";

const cwd = mkdtempSync(join(tmpdir(), "oridag-process-"));
const command = { bin: process.execPath, args: ["-e", "console.log('done')"], cwd, env: {} };
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("harness process ownership", () => {
  it("resolves executable paths per daemon, including live changes", () => {
    const first = { codex: "/first/codex" };
    const a = defaultAdapters(() => first);
    const b = defaultAdapters(() => ({ codex: "/second/codex" }));
    expect(a.codex.login?.()?.bin).toBe("/first/codex");
    first.codex = "/new/codex";
    expect(b.codex.login?.()?.bin).toBe("/second/codex");
    expect(a.codex.login?.()?.bin).toBe("/new/codex");
    try {
      setHarnessPaths({ codex: "/standalone/codex" });
      expect(defaultAdapters().codex.login?.()?.bin).toBe("/standalone/codex");
      expect(a.codex.login?.()?.bin).toBe("/new/codex");
    } finally { setHarnessPaths({}); }
  });

  it("flushes the log before reporting a failed spawn", async () => {
    const logFile = join(cwd, "missing.log");
    const child = spawnHarness({ ...command, bin: join(cwd, "missing"), logFile });
    expect(await child.exited).toMatchObject({ code: 127, error: expect.any(Error) });
    expect(readFileSync(logFile, "utf8")).toContain("spawn error");
  });

  it("reports stream errors without taking down the daemon", async () => {
    const child = spawnHarness({ ...command, logFile: cwd });
    expect((await child.exited).error?.message).toMatch(/EISDIR/);
  });

  it("turns a throwing output callback into an attempt failure", async () => {
    const child = spawnHarness({ ...command, onStdoutLine: () => { throw new Error("invalid event"); } });
    expect((await child.exited).error?.message).toBe("invalid event");
  });

  it("bounds unterminated messages", async () => {
    const child = spawnHarness({ ...command, args: ["-e", "process.stdout.write('a'.repeat(5 * 1024 * 1024))"], onStdoutLine: () => {} });
    expect((await child.exited).error?.message).toMatch(/line too long/i);
  });

  it("does not launch a canceled attempt", () => {
    expect(() => spawnHarness({ ...command, signal: AbortSignal.abort() })).toThrow();
  });

  it("stops TERM-ignoring descendants even when the leader exits first", async () => {
    const marker = join(cwd, "late-write");
    const script = `
      process.on("SIGTERM", () => {});
      process.send("ready");
      setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, "late"), 350);
    `;
    const leader = `
      const child = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(script)}],
        {stdio: ["ignore", "ignore", "ignore", "ipc"]});
      child.on("message", () => console.log("ready"));
    `;
    const harness = spawnHarness({ ...command, args: ["-e", leader] });
    try {
      await once(harness.child.stdout!, "data", { signal: AbortSignal.timeout(5000) });
    } finally {
      await harness.kill();
    }
    await delay(400);
    expect(existsSync(marker)).toBe(false);
  });

  it("identifies the old process before terminating its group and waits for actual exit", async () => {
    const child = spawnHarness({ ...command, args: ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"] });
    try {
      await once(child.child.stdout!, "data");
      const pid = child.child.pid!;
      const started = await processStart(pid);
      expect(started).toBeTruthy();
      expect(await stopRecoveredProcess(null, null)).toBe("uncertain");
      expect(await stopRecoveredProcess(pid, null)).toBe("uncertain");
      expect(await stopRecoveredProcess(pid, "another process")).toBe("uncertain");
      expect(process.kill(pid, 0)).toBe(true);
      expect(await stopRecoveredProcess(pid, started)).toBe("killed");
      expect(() => process.kill(-pid, 0)).toThrow();
      expect((await child.exited).signal).toBe("SIGKILL");
      expect(await stopRecoveredProcess(pid, started)).toBe("gone");
    } finally {
      await child.kill();
    }
  });
});

it("denies pending MCP requests when the relay socket closes cleanly", async () => {
  const socketPath = join(cwd, "r.sock");
  const server = createServer((client) => client.once("data", () => client.end()));
  server.listen(socketPath);
  await once(server, "listening");
  const bin = fileURLToPath(new URL("../src/adapters/approval-relay.mjs", import.meta.url));
  const relay = spawnHarness({ ...command, args: [bin], env: { ORIDAG_RELAY_SOCKET: socketPath } });
  try {
    const response = once(relay.child.stdout!, "data", { signal: AbortSignal.timeout(3000) });
    relay.write("null\n");
    relay.write(JSON.stringify({ id: 42, method: "tools/call", params: { name: "approve", arguments: { tool_name: "Bash" } } }) + "\n");
    const [chunk] = await response;
    const reply = JSON.parse(chunk.toString());
    expect(reply.id).toBe(42);
    expect(JSON.parse(reply.result.content[0].text).behavior).toBe("deny");
  } finally {
    server.close();
    await relay.kill();
  }
});
