/** Provider data is untrusted, even when it is syntactically valid JSON. */
export function parseJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
