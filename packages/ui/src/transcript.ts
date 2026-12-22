export interface TranscriptLine {
  ts: number;
  kind: string;
  text: string;
  position?: number;
}

const MAX_LINES = 5000;

export function appendOutput(lines: TranscriptLine[], line: TranscriptLine) {
  // A history response can overtake a line still in the event stream.
  if (line.position !== undefined && line.position <= (lines.at(-1)?.position ?? 0)) return lines;
  return [...lines.slice(1 - MAX_LINES), line];
}

/** Reconcile one attempt only. Older daemons supplied timestamps without positions. */
export function mergeTranscript(history: TranscriptLine[], live: TranscriptLine[]) {
  const last = history.at(-1);
  if (!last) return live;
  const newer = live.filter(line => {
    if (line.position !== undefined && last.position !== undefined) return line.position > last.position;
    return line.ts > last.ts || (line.ts === last.ts && !history.some(
      old => old.ts === line.ts && old.kind === line.kind && old.text === line.text));
  });
  return history.concat(newer).slice(-MAX_LINES);
}
