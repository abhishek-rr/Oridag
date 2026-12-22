import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Adapter, AdapterContext, AttemptResult, AuthStatus } from "./types.js";
import { execStatus, execVersion, selfNodeEnv, spawnHarness, which, shq, readLines, type Spawned } from "./proc.js";
import { isRecord, parseJson, stringValue } from "./json.js";

export { shq };

const RELAY = fileURLToPath(new URL("./approval-relay.mjs", import.meta.url));
/** What `claude` prints when its login is missing, expired or revoked. */
export const CLAUDE_AUTH_RE = /(invalid api key|run \/login|not logged in|authentication_error|failed to authenticate|oauth (token|session) (has )?(expired|been revoked)|could not be refreshed|claude auth login|invalid bearer token)/i;
const CREDIT_RE = /credit balance is too low/i;
export const CLAUDE_SIGN_IN_ERROR = "Claude Code isn't signed in: its saved login on this computer expired or was removed. Sign in again (Settings → Harnesses, or run `claude auth login` in a terminal), then retry the step.";

/** Read `claude auth status` (JSON by default). Older CLIs without the command come back as unknown. */
export function parseClaudeAuth(code: number | null, stdout: string): AuthStatus {
  const j = parseJson(stdout);
  if (!isRecord(j) || typeof j.loggedIn !== "boolean") return { state: "unknown", detail: code === null ? "`claude auth status` did not answer" : "this Claude Code version can't report its sign-in; update it to check" };
  if (!j.loggedIn) return { state: "signed_out" };
  const provider = stringValue(j.apiProvider) ?? "";
  const method = /bedrock/i.test(provider) ? "Amazon Bedrock" : /vertex/i.test(provider) ? "Google Vertex AI" : /foundry/i.test(provider) ? "Microsoft Foundry"
    : /api.?key/i.test(stringValue(j.authMethod) ?? "") ? "API key" : "Claude account";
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
  return typeof pick === "string" && pick ? `${name}: ${pick.slice(0, 300)}` : name;
}

function handleApprovals(socket: Socket, ctx: AdapterContext) {
  readLines(socket, async (line) => {
    const msg = parseJson(line);
    if (!isRecord(msg) || typeof msg.id !== "number") { socket.destroy(); return; }
    const { id, tool_name: tool, input = {} } = msg;
    const deny = () => { if (socket.writable) socket.write(JSON.stringify({ id, behavior: "deny" }) + "\n"); };
    if (typeof tool !== "string" || !tool || !isRecord(input) || ctx.signal.aborted) return deny();
    try {
      ctx.onEvent({ kind: "status", text: `Claude asks to use ${tool}` });
      const answer = await ctx.ask({
        kind: "approval", title: `Allow ${describeTool(tool, input)}?`,
        detail: { tool, input },
        options: [{ id: "allow", label: "Allow", kind: "allow" }, { id: "deny", label: "Deny", kind: "deny" }],
      });
      const behavior = answer.decision === "allow" && !ctx.signal.aborted ? "allow" : "deny";
      if (socket.writable) socket.write(JSON.stringify({ id, behavior, message: answer.text }) + "\n");
    } catch { deny(); }
  }, () => socket.destroy());
}

function claudeEvents(ctx: AdapterContext, sessionId: string) {
  let result: { is_error: boolean; subtype?: string; result?: string } | undefined;
  let authProblem = false;
  let noCredit = false;

  function onStdoutLine(line: string) {
    const msg = parseJson(line);
    if (msg === undefined) {
      if (line.trim()) ctx.onEvent({ kind: "message", text: line });
      if (CLAUDE_AUTH_RE.test(line)) authProblem = true;
      return;
    }
    if (!isRecord(msg)) return;
    if (msg.type === "assistant" && isRecord(msg.message) && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          ctx.onEvent({ kind: "message", text: block.text });
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          const input = isRecord(block.input) ? block.input : {};
          ctx.onEvent({ kind: "tool", text: describeTool(block.name, input), data: { name: block.name } });
        }
      }
    } else if (msg.type === "result" && typeof msg.is_error === "boolean") {
      result = { is_error: msg.is_error, subtype: stringValue(msg.subtype), result: stringValue(msg.result) };
      if (result.is_error && CLAUDE_AUTH_RE.test(result.result ?? "")) authProblem = true;
      if (result.is_error && CREDIT_RE.test(result.result ?? "")) noCredit = true;
    } else if (msg.type === "system" && msg.subtype === "init") {
      ctx.onEvent({ kind: "status", text: `Session ${stringValue(msg.session_id) ?? sessionId} (${stringValue(msg.model) ?? "default model"})` });
    }
  }
  function onStderrLine(line: string) {
    if (CLAUDE_AUTH_RE.test(line)) authProblem = true;
    if (line.trim()) ctx.onEvent({ kind: "stderr", text: line });
  }
  function finish({ code, signal, error }: Awaited<Spawned["exited"]>): AttemptResult {
    if (error) return { ok: false, exitCode: code, sessionRef: sessionId, errorCode: "harness_io", error: error.message };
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
  }
  return { onStdoutLine, onStderrLine, finish };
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
      const clients = new Set<Socket>();
      const relay = createServer((socket) => {
        clients.add(socket);
        socket.once("close", () => clients.delete(socket));
        handleApprovals(socket, ctx);
      });
      let proc: Spawned | undefined;
      let relayError: Error | undefined;
      try {
        relay.listen(sock);
        await once(relay, "listening");
        relay.on("error", (error) => {
          relayError = error;
          void proc?.kill();
        });
        const mcpConfig = join(dir, "mcp.json");
        writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { oridag: { command: process.execPath, args: [RELAY], env: { ...selfNodeEnv(), ORIDAG_RELAY_SOCKET: sock } } } }));
        const events = claudeEvents(ctx, sessionId);
        proc = spawnHarness({
          bin: p, args: claudeArgs(ctx, sessionId, mcpConfig), cwd: ctx.cwd, logFile: ctx.logFile,
          signal: ctx.signal, onSpawn: ctx.onSpawn,
          env: { ...ctx.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(ctx.timeoutMs) },
          onStdoutLine: events.onStdoutLine, onStderrLine: events.onStderrLine,
        });
        proc.child.stdin?.end(ctx.prompt);
        const exit = await proc.exited;
        if (relayError) throw relayError;
        return events.finish(exit);
      } catch (error) {
        await proc?.kill();
        return {
          ok: false, exitCode: null, sessionRef: sessionId, errorCode: ctx.signal.aborted ? "canceled" : "harness_io",
          error: error instanceof Error ? error.message : "Claude launch failed",
        };
      } finally {
        relay.close();
        for (const client of clients) client.destroy();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    nativeCommand(ref, cwd) { return `cd ${shq(cwd)} && claude --resume ${shq(ref)}`; },
  };
}
