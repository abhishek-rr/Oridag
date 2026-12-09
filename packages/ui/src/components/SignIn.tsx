import { useEffect, useRef, useState } from "react";
import { ApiError, del, get, onEvent, post, useResource } from "../api";
import { Icon } from "../icons";
import { CopyCommand, HARNESS_LABEL, Modal } from "./ui";

/** The same commands the daemon reports, for when it can't be asked. */
export const LOGIN_COMMAND: Record<string, string> = { "claude-code": "claude auth login", codex: "codex login", kiro: "kiro-cli login" };

export interface Detection {
  harness: string; available: boolean; version?: string; path?: string; problem?: string; hint?: string;
  auth?: { state: "signed_in" | "signed_out" | "unknown"; method?: string; detail?: string };
  login?: { command: string; inApp: boolean };
}

/** Installed harnesses whose CLI reports no login. Re-checked when a sign-in finishes. */
export function useHarnesses() {
  return useResource<Detection[]>("/v1/harnesses", (e) => e.type === "harness.updated" || e.type === "settings.updated");
}
export const signedOut = (list: Detection[] | undefined) => (list ?? []).filter((h) => h.available && h.auth?.state === "signed_out");

interface LoginState { harness: string; status: "idle" | "running" | "succeeded" | "failed" | "canceled"; command?: string; url?: string; acceptsCode?: boolean; message?: string }

/**
 * Sign a harness in. Oridag runs the CLI's own login command (`claude auth login`): the CLI opens the
 * browser and stores the login itself. CLIs that need a terminal get the command to copy instead.
 */
export function SignInDialog({ harness, onClose, onDone, doneLabel = "Done" }: {
  harness: string; onClose: () => void; onDone?: () => void; doneLabel?: string;
}) {
  const label = HARNESS_LABEL[harness] ?? harness;
  const [st, setSt] = useState<LoginState | null>(null);
  const [terminal, setTerminal] = useState<{ command: string; note?: string } | null>(null);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const started = useRef(false);

  const start = async () => {
    setTerminal(null); setSt(null); setCode("");
    try { setSt(await post<LoginState>(`/v1/harnesses/${harness}/login`)); }
    catch (e) {
      const err = e as ApiError;
      setTerminal({ command: err.details?.command ?? LOGIN_COMMAND[harness] ?? "", note: err.code === "login_needs_terminal" ? undefined : err.message });
    }
  };
  useEffect(() => { if (!started.current) { started.current = true; void start(); } }, []);
  useEffect(() => {
    const off = onEvent((e) => { if (e.type === "harness.login" && e.data.harness === harness) setSt(e.data as LoginState); });
    // Login updates are live-only events; a slow poll covers a dropped connection.
    const t = window.setInterval(async () => {
      try { const s = await get<LoginState>(`/v1/harnesses/${harness}/login`); if (s.status !== "idle") setSt(s); } catch { /* daemon away */ }
    }, 2000);
    return () => { off(); window.clearInterval(t); };
  }, [harness]);

  const running = st?.status === "running";
  const close = async () => { if (running) { try { await del(`/v1/harnesses/${harness}/login`); } catch { /* already over */ } } onClose(); };
  const finish = () => { onDone?.(); onClose(); };
  const sendCode = async () => {
    setSending(true);
    try { setSt(await post<LoginState>(`/v1/harnesses/${harness}/login/code`, { code })); setCode(""); }
    catch (e) { setSt((s) => s && { ...s, message: (e as Error).message }); }
    finally { setSending(false); }
  };
  const command = st?.command ?? terminal?.command ?? LOGIN_COMMAND[harness] ?? "";

  let body: React.ReactNode;
  let footer: React.ReactNode;
  if (terminal) {
    body = <>
      {terminal.note
        ? <div className="banner amber"><Icon name="alert" /><div className="grow">{terminal.note}</div></div>
        : <p style={{ marginTop: 0 }}>{label} signs in from a terminal. Run this, follow its prompts, then come back here.</p>}
      {terminal.command && <CopyCommand cmd={terminal.command} />}
    </>;
    footer = <><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={finish} data-testid="signin-done">I've signed in{onDone && doneLabel !== "Done" ? ` · ${doneLabel}` : ""}</button></>;
  } else if (!st || running) {
    body = <div data-testid="signin-waiting">
      <div className="h-stack" style={{ gap: 10, marginBottom: 10 }}><span className="spinner" /><strong>{st ? `Finish signing in to ${label} in your browser.` : `Starting ${label} sign-in…`}</strong></div>
      {st && <p className="muted" style={{ marginTop: 0 }}>
        A browser window should have opened. {st.url ? <>If it didn't, <a className="link-btn" href={st.url} target="_blank" rel="noreferrer" data-testid="signin-url">open the sign-in page</a>.</> : "This window updates by itself when you're done."}
      </p>}
      {st?.acceptsCode && <div className="field" style={{ marginTop: 12 }}>
        <label>If the page shows a code, paste it here</label>
        <div className="h-stack">
          <input className="input mono" style={{ flex: 1 }} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false}
            onKeyDown={(e) => { if (e.key === "Enter" && code.trim()) void sendCode(); }} data-testid="signin-code" />
          <button className="btn" disabled={!code.trim() || sending} onClick={sendCode}>Submit</button>
        </div>
      </div>}
      {st?.message && <div className="error-box">{st.message}</div>}
      <p className="muted" style={{ fontSize: 12, marginBottom: 0 }}>Oridag is running <span className="mono">{command}</span> for you. {label} keeps the login itself; Oridag never sees it.</p>
    </div>;
    footer = <button className="btn" onClick={close}>Cancel</button>;
  } else if (st.status === "succeeded") {
    body = <div className="h-stack" style={{ gap: 10 }} data-testid="signin-ok"><span style={{ color: "var(--green)" }}><Icon name="check" size={18} /></span><strong>Signed in to {label}.</strong></div>;
    footer = <button className="btn primary" onClick={finish} data-testid="signin-done">{doneLabel}</button>;
  } else {
    body = <>
      <div className="banner red"><Icon name="alert" /><div className="grow">{st.status === "canceled" ? "Sign-in was canceled." : <>Sign-in didn't finish{st.message ? <>: {st.message}</> : "."}</>}</div></div>
      <p style={{ marginBottom: 6 }}>You can also sign in from a terminal:</p>
      {command && <CopyCommand cmd={command} />}
    </>;
    footer = <><button className="btn" onClick={onClose}>Close</button><button className="btn" onClick={finish}>I signed in from a terminal</button><button className="btn primary" onClick={start}>Try again</button></>;
  }
  return <Modal title={`Sign in to ${label}`} onClose={close} footer={footer} width={520}>{body}</Modal>;
}

/** One-line explanation plus a Sign in button, for a harness that isn't signed in. */
export function SignInNotice({ harness, children, onDone, doneLabel, testId }: {
  harness: string; children: React.ReactNode; onDone?: () => void; doneLabel?: string; testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="banner amber" data-testid={testId ?? "signin-notice"}>
      <Icon name="alert" /><div className="grow">{children}</div>
      <button className="btn sm primary" onClick={() => setOpen(true)} data-testid="signin-open">Sign in</button>
      {open && <SignInDialog harness={harness} onClose={() => setOpen(false)} onDone={onDone} doneLabel={doneLabel} />}
    </div>
  );
}
