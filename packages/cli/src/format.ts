import { stripVTControlCharacters as strip } from "node:util";

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (a: number, b: number) => (s: string) => (tty ? `\x1b[${a}m${s}\x1b[${b}m` : s);
export const c = { bold: wrap(1, 22), dim: wrap(2, 22), red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };

export function statusIcon(s: string): string {
  switch (s) {
    case "succeeded": return c.green("✓");
    case "failed": case "failed_inputs": return c.red("✗");
    case "blocked": return c.dim("⊘");
    case "canceled": case "canceling": return c.dim("■");
    case "running": case "launching": return c.cyan("●");
    case "awaiting_intervention": case "interrupted": return c.yellow("?");
    case "paused": return c.yellow("‖");
    case "retry_wait": return c.yellow("↻");
    default: return c.dim("○");
  }
}

export function table(head: string[], rows: string[][]): string {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => strip(r[i] ?? "").length)));
  const line = (r: string[]) => r.map((x, i) => (i === r.length - 1 ? x : x + " ".repeat(w[i] - strip(x).length))).join("  ").trimEnd();
  return [c.dim(line(head)), ...rows.map(line)].join("\n");
}

export function fmtDur(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtAgo(ts: number): string {
  const d = Date.now() - ts;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return new Date(ts).toLocaleDateString();
}
