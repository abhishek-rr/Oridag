import type { OridagClient } from "@oridag/daemon";
import type { RunView } from "@oridag/schema";
import { Exit, EXIT } from "./args.js";
import { c } from "./format.js";

interface Line { ts: number; kind: string; text: string; position?: number }

function formatLine(line: Line): string {
  const time = c.dim(new Date(line.ts).toLocaleTimeString());
  switch (line.kind) {
    case "tool": return `${time} ${c.cyan("⚙")} ${line.text}`;
    case "status": return `${time} ${c.dim("·")} ${c.dim(line.text)}`;
    case "stderr": return `${time} ${c.red("!")} ${c.dim(line.text)}`;
    default: return `${time}   ${line.text}`;
  }
}

const active = (status: string) => ["launching", "running", "waiting"].includes(status);

export async function showLogs(
  client: OridagClient, runId: string, stepId: string | undefined, follow: boolean,
  json: boolean, output: (text: string) => void,
) {
  const readSteps = async () => (await client.get<RunView>(`/v1/runs/${runId}`)).steps;
  const steps = await readSteps();
  const step = stepId ? steps.find(step => step.stepId === stepId) :
    steps.filter(step => step.attempts.length).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
  if (!step) throw new Exit(EXIT.notFound, stepId ? `no step '${stepId}'` : "no step has run yet");
  const attempt = step.attempts.at(-1);
  if (!attempt) { output(c.dim("This step has not started.")); return; }

  const history = () => client.get<Line[]>(`/v1/attempts/${attempt.id}/events`);
  // HTTP can overtake live events even after the initial buffer has drained.
  let lastPosition = 0;
  function print(line: Line) {
    if (line.position !== undefined) {
      if (line.position <= lastPosition) return;
      lastPosition = line.position;
    }
    output(json ? JSON.stringify(line) : formatLine(line));
  }
  if (!follow || !active(attempt.status)) {
    (await history()).forEach(print);
    return;
  }

  // Attach first. Only the initial history request overlaps live output.
  // A completed attempt can race the subscription, so recheck after it opens.
  let finish!: (error?: Error) => void;
  const finished = new Promise<Error | undefined>(resolve => { finish = resolve; });
  let stop: (() => void) | undefined;
  let buffered: Line[] | undefined = [];
  const opened = new Promise<void>((resolve, reject) => {
    stop = client.events(({ event, data }) => {
      if (data.data.attemptId !== attempt.id) return;
      if (event === "attempt.output") {
        const line = data.data.event as Line;
        if (buffered) buffered.push(line);
        else print(line);
      }
      if (event === "attempt.updated" && !active(String(data.data.status))) finish();
    }, {
      runId,
      onOpen: resolve,
      onError: error => { reject(error); finish(error); },
    });
  });
  try {
    await opened;
    const current = (await readSteps()).find(s => s.stepId === step.stepId)?.attempts.find(a => a.id === attempt.id);
    const lines = await history();
    lines.forEach(print);
    for (const line of buffered) {
      // Older daemons have no position. Match the overlap by timestamp and contents.
      const duplicate = line.position === undefined &&
        lines.some(previous => previous.ts === line.ts && previous.kind === line.kind && previous.text === line.text);
      if (!duplicate) print(line);
    }
    buffered = undefined;
    if (current && active(current.status)) {
      const error = await finished;
      if (error) throw error;
    }
  } finally {
    stop?.();
  }
}
