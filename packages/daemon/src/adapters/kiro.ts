import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter, AdapterContext, AttemptResult, AuthStatus } from "./types.js";
import { execStatus, execVersion, spawnHarness, which } from "./proc.js";
import { shq } from "./claude.js";

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g;
const AUTH_RE = /(not logged in|kiro-cli login|authentication|unauthorized)/i;

export function kiroArgs(ctx: Pick<AdapterContext, "model" | "prompt">): string[] {
  const args = ["chat", "--no-interactive", "--trust-all-tools"];
  if (ctx.model) args.push("--model", ctx.model);
  args.push(ctx.prompt);
  return args;
}

function sessionsDir() { return join(homedir(), ".kiro", "sessions", "cli"); }
function snapshot(): Map<string, number> {
  const d = sessionsDir();
  const m = new Map<string, number>();
  if (!existsSync(d)) return m;
  for (const f of readdirSync(d)) { try { m.set(f, statSync(join(d, f)).mtimeMs); } catch { /* raced */ } }
  return m;
}
/** The session this attempt created: a new entry, else the one touched since launch. */
export function diffSessions(before: Map<string, number>, after: Map<string, number>): string | undefined {
  const fresh = [...after.keys()].filter((k) => !before.has(k));
  const touched = [...after.entries()].filter(([k, t]) => before.has(k) && t > before.get(k)!).map(([k]) => k);
  const pick = fresh.length === 1 ? fresh[0] : fresh.length === 0 && touched.length === 1 ? touched[0] : undefined;
  return pick?.replace(/\.(json|jsonl|db)$/, "");
}

export const KIRO_SIGN_IN_ERROR = "Kiro isn't signed in on this computer. Run `kiro-cli login` in a terminal, then retry the step.";

/** Read `kiro-cli whoami`: exit 0 when signed in. The account itself isn't kept. */
export function parseKiroAuth(code: number | null, out: string): AuthStatus {
  const t = out.replace(ANSI, "");
  if (code === 0) return { state: "signed_in", method: /builder id/i.test(t) ? "Builder ID" : /identity center|idc/i.test(t) ? "IAM Identity Center" : undefined };
  if (/not logged in|not signed in|kiro-cli login|login required/i.test(t)) return { state: "signed_out" };
  return { state: "unknown", detail: code === null ? "`kiro-cli whoami` did not answer" : "this Kiro CLI version can't report its sign-in" };
}

export function kiroAdapter(binOverride?: () => string | undefined): Adapter {
  const bin = () => binOverride?.() || which("kiro-cli");
  return {
    id: "kiro",
    label: "Kiro",
    supportsAsk: false,
    async detect() {
      const p = bin();
      if (!p) return { harness: "kiro", available: false, problem: "kiro-cli not found on PATH", hint: "Install Kiro CLI from kiro.dev and sign in with `kiro-cli login`." };
      const v = await execVersion(p);
      if (!v) return { harness: "kiro", available: false, path: p, problem: "kiro-cli --version failed" };
      const st = await execStatus(p, ["whoami"]);
      // `kiro-cli login` asks which kind of account to use, so it runs in a terminal rather than in Oridag.
      return { harness: "kiro", available: true, path: p, version: v, auth: parseKiroAuth(st.code, st.stdout + "\n" + st.stderr), login: { command: "kiro-cli login", inApp: false } };
    },
    login() {
      const p = bin();
      return p ? { bin: p, args: ["login"], command: "kiro-cli login", inApp: false } : null;
    },
    async run(ctx: AdapterContext): Promise<AttemptResult> {
      const p = bin();
      if (!p) return { ok: false, exitCode: null, errorCode: "harness_missing", error: "kiro-cli not found on PATH" };
      const before = snapshot();
      let auth = false;
      const proc = spawnHarness({
        bin: p, args: kiroArgs(ctx), cwd: ctx.cwd, logFile: ctx.logFile, stdin: "ignore",
        env: { ...ctx.env, KIRO_CHAT_LOG_FILE: ctx.logFile.replace(/\.log$/, ".kiro.log"), NO_COLOR: "1" },
        onStdoutLine: (l) => { const t = l.replace(ANSI, ""); if (t.trim()) ctx.onEvent({ kind: "message", text: t }); if (AUTH_RE.test(t)) auth = true; },
        onStderrLine: (l) => { const t = l.replace(ANSI, ""); if (AUTH_RE.test(t)) auth = true; if (t.trim()) ctx.onEvent({ kind: "stderr", text: t }); },
      });
      if (proc.child.pid) ctx.onSpawn(proc.child.pid);
      const onAbort = () => void proc.kill();
      ctx.signal.addEventListener("abort", onAbort);
      const { code, signal } = await proc.exited;
      ctx.signal.removeEventListener("abort", onAbort);
      const session = diffSessions(before, snapshot());
      if (session) ctx.onSession(session);
      if (code === 0) return { ok: true, exitCode: 0, sessionRef: session };
      if (auth) return { ok: false, exitCode: code, sessionRef: session, errorCode: "auth_required", error: KIRO_SIGN_IN_ERROR };
      return { ok: false, exitCode: code, sessionRef: session, errorCode: signal ? "killed" : "exit_nonzero", error: signal ? `terminated by ${signal}` : `kiro-cli exited with code ${code}` };
    },
    nativeCommand(ref, cwd) { return `cd ${shq(cwd)} && kiro-cli chat --resume-id ${ref}`; },
  };
}
