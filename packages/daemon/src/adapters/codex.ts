import type { Adapter, AdapterContext, AttemptResult, AuthStatus } from "./types.js";
import { execStatus, execVersion, spawnHarness, which, shq } from "./proc.js";
import { JsonRpcPeer } from "./acp.js";
import { isRecord, stringValue } from "./json.js";

export const CODEX_ACP_PACKAGE = "@agentclientprotocol/codex-acp";

/** How to launch the ACP agent: an explicit path, codex-acp on PATH, or npx as a fallback. */
export function codexAcpCommand(override?: string): { bin: string; args: string[] } | null {
  if (override) return { bin: override, args: [] };
  const direct = which("codex-acp");
  if (direct) return { bin: direct, args: [] };
  const npx = which("npx");
  return npx ? { bin: npx, args: ["-y", CODEX_ACP_PACKAGE] } : null;
}

export const CODEX_SIGN_IN_ERROR = "Codex isn't signed in on this computer. Sign in (Settings → Harnesses, or run `codex login` in a terminal), then retry the step.";

/** Read `codex login status`: exit 0 when signed in. Its output can include a masked API key, so only the method is kept. */
export function parseCodexAuth(code: number | null, out: string): AuthStatus {
  if (code === 0) return { state: "signed_in", method: /chatgpt/i.test(out) ? "ChatGPT" : /api key/i.test(out) ? "API key" : undefined };
  if (/not logged in|no credentials|codex login/i.test(out)) return { state: "signed_out" };
  return { state: "unknown", detail: code === null ? "`codex login status` did not answer" : "this Codex version can't report its sign-in" };
}

interface PermissionOption { optionId: string; name: string; kind: string }

function isOption(value: unknown): value is PermissionOption {
  return isRecord(value) && typeof value.optionId === "string" && !!value.optionId &&
    typeof value.name === "string" && typeof value.kind === "string" && /^(allow|reject)_(once|always)$/.test(value.kind);
}

async function requestPermission(ctx: AdapterContext, params: unknown) {
  const cancel = { outcome: { outcome: "cancelled" } };
  if (!isRecord(params) || !Array.isArray(params.options)) return cancel;
  const options = params.options.filter(isOption);
  if (!options.length || new Set(options.map((o) => o.optionId)).size !== options.length) return cancel;
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const answer = await ctx.ask({
    kind: "approval", title: stringValue(toolCall.title) ? `Allow: ${toolCall.title}?` : "Codex asks for permission",
    detail: { toolCall },
    options: options.map((o) => ({ id: o.optionId, label: o.name, kind: o.kind.startsWith("allow") ? "allow" : "deny" })),
  });
  if (answer.decision !== "allow" && answer.decision !== "deny") return cancel;
  const want = answer.decision === "allow" ? "allow" : "reject";
  const matching = options.filter((o) => o.kind.startsWith(want));
  const chosen = answer.optionId !== undefined
    ? matching.find((o) => o.optionId === answer.optionId)
    : matching.find((o) => o.kind === `${want}_once`) ?? matching[0];
  return chosen ? { outcome: { outcome: "selected", optionId: chosen.optionId } } : cancel;
}

function sessionEvents(ctx: AdapterContext) {
  let text = "";
  function flush() {
    const message = text.trim();
    text = "";
    if (message) ctx.onEvent({ kind: "message", text: message });
  }
  function onNotification(method: string, params: unknown) {
    if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return;
    const u = params.update;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (isRecord(u.content) && u.content.type === "text" && typeof u.content.text === "string") {
          text += u.content.text;
          if (text.includes("\n\n")) flush();
        }
        break;
      case "tool_call":
        flush();
        ctx.onEvent({ kind: "tool", text: stringValue(u.title) ?? stringValue(u.kind) ?? "tool call", data: { status: stringValue(u.status) } });
        break;
      case "tool_call_update":
        if (u.status === "failed") ctx.onEvent({ kind: "tool", text: `${stringValue(u.title) ?? "tool"} failed` });
        break;
      case "plan": {
        if (!Array.isArray(u.entries)) return;
        const entries = u.entries.filter(isRecord).map((entry) => stringValue(entry.content)).filter(Boolean);
        if (!entries.length) return;
        flush();
        ctx.onEvent({ kind: "status", text: "Plan: " + entries.join(" · ") });
        break;
      }
    }
  }
  async function onRequest(method: string, params: unknown) {
    if (method !== "session/request_permission") throw Object.assign(new Error(`unsupported: ${method}`), { code: -32601 });
    flush();
    return requestPermission(ctx, params);
  }
  return { flush, onNotification, onRequest };
}

export function codexAdapter(paths: () => { codex?: string; acp?: string } = () => ({})): Adapter {
  return {
    id: "codex",
    label: "Codex",
    supportsAsk: true,
    async detect() {
      const codex = paths().codex || which("codex");
      if (!codex) return { harness: "codex", available: false, problem: "codex not found on PATH", hint: "Install Codex (npm i -g @openai/codex) and sign in with `codex login`." };
      const v = await execVersion(codex);
      const acp = codexAcpCommand(paths().acp);
      if (!acp) return { harness: "codex", available: false, path: codex, version: v ?? undefined, problem: "codex-acp not found and npx is unavailable", hint: `npm i -g ${CODEX_ACP_PACKAGE}` };
      const st = await execStatus(codex, ["login", "status"]);
      return { harness: "codex", available: true, path: codex, version: v ?? undefined, auth: parseCodexAuth(st.code, st.stdout + "\n" + st.stderr), login: { command: "codex login", inApp: true } };
    },
    login() {
      const codex = paths().codex || which("codex");
      return codex ? { bin: codex, args: ["login"], command: "codex login", inApp: true } : null;
    },
    async run(ctx: AdapterContext): Promise<AttemptResult> {
      const codex = paths().codex || which("codex");
      const acp = codexAcpCommand(paths().acp);
      if (!codex || !acp) return { ok: false, exitCode: null, errorCode: "harness_missing", error: !codex ? "codex not found on PATH" : "codex-acp not available" };
      let sessionId: string | undefined;
      const events = sessionEvents(ctx);
      ctx.signal.throwIfAborted();
      const stderrTail: string[] = [];
      const proc = spawnHarness({
        bin: acp.bin, onSpawn: ctx.onSpawn, args: acp.args, cwd: ctx.cwd, logFile: ctx.logFile,
        env: { ...ctx.env, CODEX_PATH: codex, ...(ctx.trust === "trusted" ? { INITIAL_AGENT_MODE: "agent-full-access" } : {}) },
        onStdoutLine: (l) => peer.handleLine(l),
        onStderrLine: (l) => { stderrTail.push(l); if (stderrTail.length > 20) stderrTail.shift(); },
      });
      const peer = new JsonRpcPeer(proc, events);
      let cancelTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        if (!sessionId) return void proc.kill();
        peer.notify("session/cancel", { sessionId });
        cancelTimer = setTimeout(() => void proc.kill(), 1500);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal.aborted) onAbort();
      let stopReason: string;
      try {
        await peer.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "oridag", version: "0.1.0" } });
        const s = await peer.request("session/new", { cwd: ctx.cwd, mcpServers: [] });
        if (!isRecord(s) || typeof s.sessionId !== "string" || !s.sessionId) throw new Error("Invalid ACP session id");
        sessionId = s.sessionId;
        ctx.onSession(sessionId);
        if (ctx.model) await peer.request("session/set_model", { sessionId, modelId: ctx.model }).catch(() => ctx.onEvent({ kind: "status", text: `model ${ctx.model} not applied` }));
        ctx.signal.throwIfAborted();
        const r = await peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: ctx.prompt }] });
        if (!isRecord(r) || typeof r.stopReason !== "string" || !r.stopReason) throw new Error("Invalid ACP stop reason");
        stopReason = r.stopReason;
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Codex agent error";
        const auth = (isRecord(e) && e.code === -32000) || /auth/i.test(msg);
        return {
          ok: false, exitCode: proc.child.exitCode, sessionRef: sessionId,
          errorCode: auth ? "auth_required" : ctx.signal.aborted ? "canceled" : "agent_error",
          error: auth ? CODEX_SIGN_IN_ERROR : `${msg}${stderrTail.length ? ` — ${stderrTail.slice(-3).join(" | ")}` : ""}`,
        };
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        clearTimeout(cancelTimer);
        await proc.kill();
        events.flush();
      }
      const { error, code } = await proc.exited;
      if (error) return { ok: false, exitCode: code, sessionRef: sessionId, errorCode: "harness_io", error: error.message };
      if (stopReason === "end_turn") return { ok: true, exitCode: 0, sessionRef: sessionId };
      return { ok: false, exitCode: 0, sessionRef: sessionId, errorCode: stopReason === "cancelled" ? "canceled" : stopReason, error: `Codex stopped: ${stopReason}` };
    },
    nativeCommand(ref, cwd) { return `cd ${shq(cwd)} && codex resume ${shq(ref)}`; },
  };
}
