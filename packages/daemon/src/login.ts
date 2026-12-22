import { stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import type { Adapter } from "./adapters/index.js";
import { spawnHarness, type Spawned } from "./adapters/proc.js";
import { ApiError, badRequest, conflict, notFound } from "./errors.js";

/**
 * Runs a harness CLI's own sign-in command (`claude auth login`, `codex login`) for the user. The CLI opens
 * the browser and listens on its own localhost callback; it stores the credentials itself, so Oridag never
 * sees a token. Oridag relays the sign-in URL (for when no browser opens), passes a pasted code to the CLI's
 * stdin when the CLI asks for one, and reports how it ended. Nothing it prints is written to disk.
 */
export interface LoginState {
  harness: string;
  status: "idle" | "running" | "succeeded" | "failed" | "canceled";
  command?: string;
  /** The sign-in page the CLI printed, to open by hand if no browser appeared. */
  url?: string;
  /** The CLI offered to take a code pasted from the browser. */
  acceptsCode?: boolean;
  /** Why it failed, from the CLI's last line of output. */
  message?: string;
  startedAt?: number;
  endedAt?: number;
}

const URL_RE = /https?:\/\/[^\s"'<>()]+/g;
const LOCAL = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i;
const CODE_PROMPT = /paste (the )?(authorization )?code|enter (the )?(authorization )?code/i;

/** The first sign-in URL in a line of output, skipping the CLI's own localhost callback. */
export function pickLoginUrl(line: string): string | undefined {
  for (const m of stripVTControlCharacters(line).matchAll(URL_RE)) {
    try { if (!LOCAL.test(new URL(m[0]).hostname)) return m[0].replace(/[.,;:]+$/, ""); } catch { /* not a URL */ }
  }
  return undefined;
}

interface Session { state: LoginState; proc?: Spawned; timer?: NodeJS.Timeout; canceled?: boolean }

export class LoginManager {
  private sessions = new Map<string, Session>();

  constructor(
    private adapters: Record<string, Adapter>,
    private onChange: (s: LoginState) => void,
    private timeoutMs = 10 * 60_000,
  ) {}

  get(harness: string): LoginState {
    this.adapter(harness);
    return { ...(this.sessions.get(harness)?.state ?? { harness, status: "idle" }) };
  }

  start(harness: string): LoginState {
    const a = this.adapter(harness);
    const cur = this.sessions.get(harness);
    if (cur?.state.status === "running") return { ...cur.state };
    const cmd = a.login?.();
    if (!cmd) throw new ApiError(409, "login_unavailable", `${a.label} isn't installed, or has no sign-in command.`);
    if (!cmd.inApp) throw new ApiError(409, "login_needs_terminal", `Run \`${cmd.command}\` in a terminal to sign in to ${a.label}.`, { command: cmd.command });

    const s: Session = { state: { harness, status: "running", command: cmd.command, startedAt: Date.now() } };
    const tail: string[] = [];
    const onLine = (raw: string) => {
      const l = stripVTControlCharacters(raw).trim();
      if (!l) return;
      const url = pickLoginUrl(l);
      if (url && !s.state.url) { s.state.url = url; this.changed(s); }
      else if (!url) { tail.push(l); if (tail.length > 5) tail.shift(); }
    };
    s.proc = spawnHarness({ bin: cmd.bin, args: cmd.args, cwd: homedir(), env: cmd.env ?? {}, onStdoutLine: onLine, onStderrLine: onLine });
    this.sessions.set(harness, s);
    // A prompt can span chunks and has no final newline. Never mix output streams.
    for (const stream of [s.proc.child.stdout, s.proc.child.stderr]) {
      let suffix = "";
      stream?.on("data", (chunk: Buffer) => {
        if (s.state.acceptsCode) return;
        const text = stripVTControlCharacters(suffix + chunk.toString("utf8"));
        suffix = text.slice(-128);
        if (CODE_PROMPT.test(text)) { s.state.acceptsCode = true; this.changed(s); }
      });
    }
    s.timer = setTimeout(() => { s.state.message = "Timed out waiting for the sign-in to finish."; s.canceled = true; void s.proc?.kill(); }, this.timeoutMs);
    void s.proc.exited.then(({ code, error }) => {
      clearTimeout(s.timer);
      const ok = code === 0 && !s.canceled && !error;
      s.state.status = ok ? "succeeded" : s.canceled && !s.state.message ? "canceled" : "failed";
      if (!ok && s.state.status === "failed" && !s.state.message) {
        const last = [...tail].reverse().find((l) => !CODE_PROMPT.test(l) && !/^opening browser/i.test(l));
        s.state.message = code === 127 ? `Couldn't start \`${cmd.command}\`.` : last ?? `\`${cmd.command}\` exited with code ${code}.`;
      }
      s.state.endedAt = Date.now();
      s.proc = undefined;
      this.changed(s);
    });
    this.changed(s);
    return { ...s.state };
  }

  /** Pass a code from the browser to the CLI. The code is not stored or logged. */
  sendCode(harness: string, code: unknown) {
    this.adapter(harness);
    const s = this.sessions.get(harness);
    if (!s || s.state.status !== "running" || !s.proc) throw conflict("No sign-in is in progress.");
    if (typeof code !== "string" || !code.trim() || code.length > 4096 || /[\r\n]/.test(code.trim())) throw badRequest("code must be one line of text");
    s.proc.write(code.trim() + "\n");
    return { ...s.state };
  }

  async cancel(harness: string): Promise<LoginState> {
    this.adapter(harness);
    const s = this.sessions.get(harness);
    if (s?.proc) { s.canceled = true; await s.proc.kill(); }
    return this.get(harness);
  }

  async stopAll() {
    await Promise.all([...this.sessions.values()].map(async (s) => { if (s.proc) { s.canceled = true; await s.proc.kill(); } }));
  }

  private adapter(harness: string): Adapter {
    const a = this.adapters[harness];
    if (!a) throw notFound(`harness ${harness}`);
    return a;
  }

  private changed(s: Session) { this.onChange({ ...s.state }); }
}
