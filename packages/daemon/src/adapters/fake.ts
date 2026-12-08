import { fileURLToPath } from "node:url";
import type { Adapter, AdapterContext, AttemptResult } from "./types.js";
import { selfNodeEnv, spawnHarness } from "./proc.js";

const SCRIPT = fileURLToPath(new URL("./fake-harness.mjs", import.meta.url));

/** Test harness: a real child process driven by @directives in the prompt. */
export const fakeAdapter: Adapter = {
  id: "fake",
  label: "Fake (testing)",
  supportsAsk: true,
  async detect() {
    return { harness: "fake", available: true, path: process.execPath, version: "fake 1.0" };
  },
  async run(ctx: AdapterContext): Promise<AttemptResult> {
    let session: string | undefined;
    const p = spawnHarness({
      bin: process.execPath,
      args: [SCRIPT],
      cwd: ctx.cwd,
      env: { ...ctx.env, ...selfNodeEnv(), ORIDAG_FAKE_PROMPT: ctx.prompt },
      logFile: ctx.logFile,
      onStdoutLine: async (l) => {
        let m: { type: string; [k: string]: unknown };
        try { m = JSON.parse(l); } catch { ctx.onEvent({ kind: "message", text: l }); return; }
        if (m.type === "message") ctx.onEvent({ kind: "message", text: String(m.text) });
        else if (m.type === "tool") ctx.onEvent({ kind: "tool", text: String(m.text) });
        else if (m.type === "session") { session = String(m.id); ctx.onSession(session); }
        else if (m.type === "ask") {
          const a = await ctx.ask({
            kind: m.kind === "question" ? "question" : "approval",
            title: String(m.title),
            options: m.kind === "question" ? undefined : [{ id: "allow", label: "Allow", kind: "allow" }, { id: "deny", label: "Deny", kind: "deny" }],
          });
          p.write(JSON.stringify({ id: m.id, ...a }) + "\n");
        }
      },
      onStderrLine: (l) => ctx.onEvent({ kind: "stderr", text: l }),
    });
    if (p.child.pid) ctx.onSpawn(p.child.pid);
    const onAbort = () => void p.kill();
    ctx.signal.addEventListener("abort", onAbort);
    const { code, signal } = await p.exited;
    ctx.signal.removeEventListener("abort", onAbort);
    if (code === 0) return { ok: true, exitCode: 0, sessionRef: session };
    return {
      ok: false, exitCode: code, sessionRef: session,
      errorCode: signal ? "killed" : code === 3 ? "permission_denied" : "exit_nonzero",
      error: signal ? `terminated by ${signal}` : `exited with code ${code}`,
    };
  },
  nativeCommand() { return null; },
};
