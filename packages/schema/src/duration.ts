const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// Larger delays overflow Node's timer range and can fire almost immediately.
export const MAX_TIMER_MS = 2_147_483_647;

/** Parse "90s", "45m", "2h", "1d", "1h30m", "500ms". Returns null when invalid. */
export function parseDuration(input: unknown): number | null {
  if (typeof input === "number") return input >= 0 && input <= MAX_TIMER_MS ? Math.round(input) : null;
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!s) return null;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gy;
  let total = 0;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    total += parseFloat(m[1]) * UNITS[m[2]];
    consumed = re.lastIndex;
  }
  if (consumed !== s.length || consumed === 0 || total > MAX_TIMER_MS) return null;
  return Math.round(total);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}
