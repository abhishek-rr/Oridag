import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterContext, AttemptResult, AuthStatus } from "./types.js";
import { execStatus, execVersion, selfNodeEnv, spawnHarness, which } from "./proc.js";

const RELAY = fileURLToPath(new URL("./approval-relay.mjs", import.meta.url));
/** What `claude` prints when its login is missing, expired or revoked. */
export const CLAUDE_AUTH_RE = /(invalid api key|run \/login|not logged in|authentication_error|failed to authenticate|oauth (token|session) (has )?(expired|been revoked)|could not be refreshed|claude auth login|invalid bearer token)/i;
const CREDIT_RE = /credit balance is too low/i;
export const CLAUDE_SIGN_IN_ERROR = "Claude Code isn't signed in: its saved login on this computer expired or was removed. Sign in again (Settings → Harnesses, or run `claude auth login` in a terminal), then retry the step.";

/** Read `claude auth status` (JSON by default). Older CLIs without the command come back as unknown. */
export function parseClaudeAuth(code: number | null, stdout: string): AuthStatus {
  let j: { loggedIn?: boolean; authMethod?: string; apiProvider?: string } | undefined;
  try { j = JSON.parse(stdout); } catch { /* not JSON */ }
  if (!j || typeof j.loggedIn !== "boolean") return { state: "unknown", detail: code === null ? "`claude auth status` did not answer" : "this Claude Code version can't report its sign-in; update it to check" };
  if (!j.loggedIn) return { state: "signed_out" };
  const provider = String(j.apiProvider ?? "");
  const method = /bedrock/i.test(provider) ? "Amazon Bedrock" : /vertex/i.test(provider) ? "Google Vertex AI" : /foundry/i.test(provider) ? "Microsoft Foundry"
    : /api.?key/i.test(String(j.authMethod)) ? "API key" : "Claude account";
  return { state: "signed_in", method };
}

export function claudeArgs(ctx: Pick<AdapterContext, "model" | "taskDir" | "trust">, sessionId: string, mcpConfig: string): string[] {
  const args = [
    "-p", "--input-format", "text", "--output-format", "stream-json", "--verbose",
    "--session-id", sessionId,
    "--permission-mode", ctx.trust === "ask" ? "default" : "bypassPermissions",
    "--setting-sources", "user,project,local",
    "--permission-prompt-tool", "mcp__oridag__approve",
    "--mcp-config", mcpConfig,
    "--add-dir", ctx.taskDir,
  ];
  // With trust: ask, still let the agent read and write its own task folder without prompting.
  if (ctx.trust === "ask") args.push("--allowedTools", ...["Read", "Edit", "Write"].map((t) => `${t}(/${ctx.taskDir}/**)`));
  if (ctx.model) args.push("--model", ctx.model);
  return args;
}

/** Summarize a tool_use block for the transcript. */
function describeTool(name: string, input: Record<string, unknown>): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description;
  return pick ? `${name}: ${String(pick).slice(0, 300)}` : name;
}

export function claudeAdapter(binOverride?: () => string | undefined): Adapter {
  const bin = () => binOverride?.() || which("claude");
  return {
    id: "claude-code",
    label: "Claude Code",
    supportsAsk: true,
    async detect() {
      const p = bin();
      if (!p) return { harness: "claude-code", available: false, problem: "claude not found on PATH", hint: "Install Claude Code (npm i -g @anthropic-ai/claude-code) and sign in by running `claude` once." };
      const v = await execVersion(p);
      if (!v) return { harness: "claude-code", available: false, path: p, problem: "claude --version failed" };
      const st = await execStatus(p, ["auth", "status", "--json"]);
      return { harness: "claude-code", available: true, path: p, version: v, auth: parseClaudeAuth(st.code, st.stdout), login: { command: "claude auth login", inApp: true } };
    },
    login() {
      const p = bin();
      return p ? { bin: p, args: ["auth", "login"], command: "claude auth login", inApp: true } : null;
    },
    async run(ctx: AdapterContext): Promise<AttemptResult> {
      const p = bin();
      if (!p) return { ok: false, exitCode: null, errorCode: "harness_missing", error: "claude not found on PATH" };
      const sessionId = randomUUID();
      ctx.onSession(sessionId);
      // Private socket for the approval relay. Short tmp path keeps under the sun_path limit.
      const dir = mkdtempSync(join(tmpdir(), "orid-"));
      const sock = join(dir, "r.sock");
      let relay: Server | undefined;
      relay = createServer((c) => {
        c.setEncoding("utf8");
        let buf = "";
        c.on("data", async (d: string) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            let m: { id: number; tool_name: string; input: Record<string, unknown> };
            try { m = JSON.parse(line); } catch { continue; }
            ctx.onEvent({ kind: "status", text: `Claude asks to use ${m.tool_name}` });
            const a = await ctx.ask({
              kind: "approval", title: `Allow ${describeTool(m.tool_name, m.input ?? {})}?`,
              detail: { tool: m.tool_name, input: m.input },
              options: [{ id: "allow", label: "Allow", kind: "allow" }, { id: "deny", label: "Deny", kind: "deny" }],
            });
            c.write(JSON.stringify({ id: m.id, behavior: a.decision === "allow" ? "allow" : "deny", message: a.text }) + "\n");
          }
        });
        c.on("error", () => {});
      });
      await new Promise<void>((r) => relay!.listen(sock, () => r()));
      const mcpConfig = join(dir, "mcp.json");
      writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { oridag: { command: process.execPath, args: [RELAY], env: { ...selfNodeEnv(), ORIDAG_RELAY_SOCKET: sock } } } }));

      let result: { is_error?: boolean; subtype?: string; result?: string } | undefined;
      let authProblem = false;
      let noCredit = false;
      const proc = spawnHarness({
        bin: p, args: claudeArgs(ctx, sessionId, mcpConfig), cwd: ctx.cwd, logFile: ctx.logFile,
        env: { ...ctx.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(ctx.timeoutMs) },
        onStdoutLine: (l) => {
          let m: any;
          try { m = JSON.parse(l); } catch { if (l.trim()) ctx.onEvent({ kind: "message", text: l }); if (CLAUDE_AUTH_RE.test(l)) authProblem = true; return; }
          if (m.type === "assistant") {
            for (const c of m.message?.content ?? []) {
              if (c.type === "text" && c.text?.trim()) ctx.onEvent({ kind: "message", text: c.text });
              else if (c.type === "tool_use") ctx.onEvent({ kind: "tool", text: describeTool(c.name, c.input ?? {}), data: { name: c.name } });
            }
          } else if (m.type === "result") {
            result = m;
            if (m.is_error && CLAUDE_AUTH_RE.test(String(m.result ?? ""))) authProblem = true;
            if (m.is_error && CREDIT_RE.test(String(m.result ?? ""))) noCredit = true;
          } else if (m.type === "system" && m.subtype === "init") {
            ctx.onEvent({ kind: "status", text: `Session ${m.session_id ?? sessionId} (${m.model ?? "default model"})` });
          }
        },
        onStderrLine: (l) => { if (CLAUDE_AUTH_RE.test(l)) authProblem = true; if (l.trim()) ctx.onEvent({ kind: "stderr", text: l }); },
      });
      if (proc.child.pid) ctx.onSpawn(proc.child.pid);
      proc.write(ctx.prompt);
      proc.child.stdin?.end();
      const onAbort = () => void proc.kill();
      ctx.signal.addEventListener("abort", onAbort);
      const { code, signal } = await proc.exited;
      ctx.signal.removeEventListener("abort", onAbort);
      relay.close();
      rmSync(dir, { recursive: true, force: true });
      if (authProblem && !(code === 0 && result && !result.is_error)) return { ok: false, exitCode: code, sessionRef: sessionId, errorCode: "auth_required", error: CLAUDE_SIGN_IN_ERROR };
      if (noCredit) return { ok: false, exitCode: code, sessionRef: sessionId, errorCode: "out_of_credit", error: "Your Anthropic account is out of credit. Add credit or switch accounts, then retry the step." };
      if (code === 0 && result && !result.is_error) return { ok: true, exitCode: 0, sessionRef: sessionId };
      if (/rate.?limit|429|overloaded|529/i.test(String(result?.result ?? ""))) return { ok: false, exitCode: code, sessionRef: sessionId, errorCode: "rate_limited", error: String(result?.result).slice(0, 500) };
      if (code === 0 && !result) return { ok: false, exitCode: 0, sessionRef: sessionId, errorCode: "no_result", error: "claude exited without a result" };
      return {
        ok: false, exitCode: code, sessionRef: sessionId,
        errorCode: signal ? "killed" : result?.subtype ?? "exit_nonzero",
        error: signal ? `terminated by ${signal}` : (result?.result ? String(result.result).slice(0, 500) : `claude exited with code ${code}`),
      };
    },
    nativeCommand(ref, cwd) { return `cd ${shq(cwd)} && claude --resume ${ref}`; },
  };
}

export const shq = (s: string) => (/^[A-Za-z0-9_\/.@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
