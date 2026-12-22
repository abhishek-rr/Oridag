import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterContext, AttemptResult } from "./types.js";
import { isRecord, parseJson } from "./json.js";
import { selfNodeEnv, spawnHarness } from "./proc.js";

const SCRIPT = fileURLToPath(new URL("./fake-harness.mjs", import.meta.url));
const LOGIN = fileURLToPath(new URL("./fake-login.mjs", import.meta.url));
/** Tests sign the fake harness out by creating this file; its login removes it. */
const signedOut = () => { const f = process.env.ORIDAG_FAKE_SIGNED_OUT_FILE; return !!f && existsSync(f); };

/** Test harness: a real child process driven by @directives in the prompt. */
export const fakeAdapter: Adapter = {
  id: "fake",
  label: "Fake (testing)",
  supportsAsk: true,
  async detect() {
    return {
      harness: "fake", available: true, path: process.execPath, version: "fake 1.0",
      auth: signedOut() ? { state: "signed_out" } : { state: "signed_in", method: "test account" },
      login: { command: "fake-harness login", inApp: true },
    };
  },
  login() {
    return { bin: process.execPath, args: [LOGIN], command: "fake-harness login", inApp: true, env: selfNodeEnv() };
  },
  async run(ctx: AdapterContext): Promise<AttemptResult> {
    if (signedOut()) return { ok: false, exitCode: 1, errorCode: "auth_required", error: "Fake harness isn't signed in. Sign in again, then retry the step." };
    let session: string | undefined;
    const p = spawnHarness({
      signal: ctx.signal, onSpawn: ctx.onSpawn,
      bin: process.execPath,
      args: [SCRIPT],
      cwd: ctx.cwd,
      env: { ...ctx.env, ...selfNodeEnv(), ORIDAG_FAKE_PROMPT: ctx.prompt },
      logFile: ctx.logFile,
      onStdoutLine: async (l) => {
        const m = parseJson(l);
        if (m === undefined) { ctx.onEvent({ kind: "message", text: l }); return; }
        if (!isRecord(m)) return;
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
    const { code, signal, error } = await p.exited;
    if (error) return { ok: false, exitCode: code, errorCode: "harness_io", error: error.message };
    if (code === 0) return { ok: true, exitCode: 0, sessionRef: session };
    return {
      ok: false, exitCode: code, sessionRef: session,
      errorCode: signal ? "killed" : code === 3 ? "permission_denied" : "exit_nonzero",
      error: signal ? `terminated by ${signal}` : `exited with code ${code}`,
    };
  },
  nativeCommand() { return null; },
};
