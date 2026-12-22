import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { AttemptEvent } from "./adapters/types.js";
import type { EventLog } from "./events.js";

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, /\b(github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(AKIA[0-9A-Z]{16})\b/g, /\b(xox[abprs]-[A-Za-z0-9-]{10,})/g, /\b(AIza[0-9A-Za-z_-]{30,})/g,
  /(Bearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
/** Mask token-like strings before they are written to transcripts. */
export function redact(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (_match, a, b) => (b !== undefined && typeof b === "string" && a.startsWith("Bearer") ? `${a}[redacted]` : "[redacted]"));
  return out;
}

const eventsPath = (log: string) => log.replace(/\.log$/, ".events.jsonl");

export function createRecorder(events: EventLog, logFile: string, runId: string, stepId: string, attemptId: string) {
  let position = 0;
  let warned = false;
  return (event: AttemptEvent) => {
    const text = redact(event.text.length > 20_000 ? event.text.slice(0, 20_000) + "…" : event.text);
    const line = { ...event, text, ts: Date.now(), position: ++position };
    try { appendFileSync(eventsPath(logFile), JSON.stringify(line) + "\n"); }
    catch (error) {
      if (!warned) console.error("[oridagd] cannot record transcript", error);
      warned = true;
    }
    events.emitEphemeral("attempt.output", { runId, stepId, attemptId, event: line }, runId);
  };
}

export function readLogTail(path: string, bytes: number): string {
  if (!existsSync(path)) return "";
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const count = readSync(fd, buffer, 0, length, size - length);
    let start = 0;
    while (start < count && (buffer[start] & 0xc0) === 0x80) start++;
    return buffer.toString("utf8", start, count);
  } finally {
    closeSync(fd);
  }
}

/** Walk backwards in chunks so reading the last 5,000 lines doesn't load an entire run. */
export function readTranscript(logFile: string) {
  const file = eventsPath(logFile);
  if (!existsSync(file)) return [];
  const fd = openSync(file, "r");
  try {
    let offset = fstatSync(fd).size;
    const chunks: Buffer[] = [];
    let lines = 0;
    while (offset && lines <= 5000) {
      const size = Math.min(64 * 1024, offset);
      offset -= size;
      const buffer = Buffer.alloc(size);
      const chunk = buffer.subarray(0, readSync(fd, buffer, 0, size, offset));
      chunks.push(chunk);
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++;
    }
    return Buffer.concat(chunks.reverse()).toString("utf8").split("\n").filter(Boolean).slice(-5000).map(line => {
      try { return JSON.parse(line); } catch { return { kind: "message", text: line }; }
    });
  } finally {
    closeSync(fd);
  }
}
