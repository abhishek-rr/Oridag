import { useEffect, useState, type ReactNode } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Icon } from "../icons";

const STATUS: Record<string, { label: string; tone: string }> = {
  running: { label: "Running", tone: "blue" }, launching: { label: "Starting", tone: "blue" },
  succeeded: { label: "Succeeded", tone: "green" }, exited_ok: { label: "Succeeded", tone: "green" },
  failed: { label: "Failed", tone: "red" }, exited_error: { label: "Failed", tone: "red" },
  canceled: { label: "Canceled", tone: "" }, canceling: { label: "Canceling", tone: "" }, blocked: { label: "Blocked", tone: "amber" },
  pending: { label: "Pending", tone: "" }, skipped: { label: "Skipped", tone: "" }, paused: { label: "Paused", tone: "amber" },
  awaiting_intervention: { label: "Needs you", tone: "amber" }, interrupted: { label: "Interrupted", tone: "amber" },
  suspended: { label: "Suspended", tone: "amber" }, lost: { label: "Lost", tone: "amber" }, waiting: { label: "Needs you", tone: "amber" },
  open: { label: "Open", tone: "amber" }, resolved: { label: "Resolved", tone: "green" }, expired: { label: "Expired", tone: "red" }, orphaned: { label: "Orphaned", tone: "" },
};
export const statusLabel = (s: string) => STATUS[s]?.label ?? s;

export function StatusPill({ status, held }: { status: string; held?: boolean }) {
  const s = STATUS[status] ?? { label: status, tone: "" };
  return <span className={`pill ${s.tone}`} data-status={status}><span className="d" />{s.label}{held ? " · held" : ""}</span>;
}

export const HARNESS_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", kiro: "Kiro", fake: "Test harness" };

export function fmtDur(ms: number): string {
  if (!isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtAgo(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = Date.now() - ts;
  if (d < 45_000) return "just now";
  if (d < 3_600_000) return `${Math.round(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Re-render every second while something is live (durations). */
export function useTicker(active: boolean) {
  const [, set] = useState(0);
  useEffect(() => { if (!active) return; const t = setInterval(() => set((x) => x + 1), 1000); return () => clearInterval(t); }, [active]);
}

marked.setOptions({ gfm: true, breaks: false });
export function Markdown({ text }: { text: string }) {
  // GitHub-style callouts → plain blockquotes with a bold label.
  const src = text.replace(/^> \[!(WARNING|NOTE|TIP|IMPORTANT|CAUTION)\]\s*$/gm, (_, k: string) => `> **${k[0] + k.slice(1).toLowerCase()}**`);
  const html = DOMPurify.sanitize(marked.parse(src, { async: false }) as string, { FORBID_TAGS: ["style", "form", "input"], FORBID_ATTR: ["style"] });
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Modal({ title, onClose, children, footer, width }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number }) {
  useEffect(() => { const f = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f); }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label={title} style={width ? { width: `min(${width}px, calc(100vw - 32px))` } : undefined}>
        <div className="modal-head"><h2>{title}</h2><div className="spacer" /><button className="btn ghost icon" onClick={onClose} aria-label="Close"><Icon name="x" /></button></div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

// ── toasts ──
type Toast = { id: number; text: string; err?: boolean };
let toastSet: ((f: (t: Toast[]) => Toast[]) => void) | null = null;
export function toast(text: string, err = false) {
  const id = Math.random();
  toastSet?.((t) => [...t, { id, text, err }]);
  setTimeout(() => toastSet?.((t) => t.filter((x) => x.id !== id)), err ? 6000 : 3000);
}
export const toastError = (e: unknown) => toast((e as Error)?.message ?? String(e), true);
export function Toasts() {
  const [items, set] = useState<Toast[]>([]);
  useEffect(() => { toastSet = set; return () => { toastSet = null; }; }, []);
  return <div className="toasts" role="status">{items.map((t) => <div key={t.id} className={`toast ${t.err ? "err" : ""}`}>{t.text}</div>)}</div>;
}

export async function copyText(text: string, message = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast("Copy failed", true);
  }
}

export function CopyCommand({ cmd }: { cmd: string }) {
  return (
    <div className="cmd"><Icon name="terminal" size={14} /><span title={cmd}>{cmd}</span>
      <button className="btn ghost sm icon" title="Copy" onClick={() => copyText(cmd)}><Icon name="copy" size={14} /></button>
    </div>
  );
}

export function Empty({ icon, art, title, children }: { icon?: string; art?: ReactNode; title: string; children?: ReactNode }) {
  return <div className="empty">{art ? <div className="logo-wrap">{art}</div> : <div className="icon-wrap"><Icon name={icon ?? "file"} size={20} /></div>}<h3>{title}</h3><div>{children}</div></div>;
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return <div className="list">{Array.from({ length: rows }, (_, i) => <div key={i} className="row"><div className="skeleton" style={{ width: `${40 + ((i * 17) % 40)}%` }} /></div>)}</div>;
}
