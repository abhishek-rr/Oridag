import { parseArgs as parseNodeArgs } from "node:util";

const globals = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  socket: { type: "string" },
  "data-dir": { type: "string" },
} as const;

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;

export function parseArgs(argv: string[]) {
  // Locate the command after any global flags. The second, strict pass handles
  // command-specific aliases (notably -f) and validates every supplied option.
  const { positionals: [command] } = parseNodeArgs({
    args: argv, options: globals, strict: false, allowPositionals: true,
  });
  const options = {
    ...globals,
    ...(command === "daemon" && { "safe-mode": flag }),
    ...(command === "ui" && { port: text, "no-open": flag }),
    ...(command === "apply" && { file: { ...text, short: "f" }, dir: text }),
    ...(command === "run" && {
      input: { ...text, short: "i", multiple: true as const },
      wait: { ...flag, short: "w" },
      trigger: text,
      "request-id": text,
    }),
    ...(command === "runs" && { workflow: text, status: text, limit: text }),
    ...(command === "logs" && { follow: { ...flag, short: "f" } }),
    ...((command === "approve" || command === "deny") && { message: text }),
  };
  // Node infers optional option definitions as string | boolean, even for arrays.
  const { positionals, values } = parseNodeArgs({ args: argv, options: options as Required<typeof options>, allowPositionals: true });
  return { _: positionals, flags: values };
}

export const EXIT = { ok: 0, error: 1, usage: 2, invalid: 3, notFound: 4, conflict: 5, unavailable: 6, runFailed: 7, alreadyRunning: 75 } as const;
export class Exit extends Error {
  constructor(public code: number, message: string) { super(message); }
}

export interface IO {
  out(text: string): void;
  err(text: string): void;
}

export interface CommandContext {
  cmd: string;
  rest: string[];
  flags: ReturnType<typeof parseArgs>["flags"];
  io: IO;
  json: boolean;
  print(human: string, data?: unknown): void;
  need(count: number, usage: string): void;
  client: import("@oridag/daemon").OridagClient;
  paths: import("@oridag/daemon").Paths;
}
