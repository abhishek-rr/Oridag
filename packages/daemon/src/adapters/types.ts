import type { HarnessId } from "@oridag/schema";

export interface InterventionAsk {
  kind: "approval" | "question";
  title: string;
  /** Free-form detail shown to the user (tool name, command, diff...). */
  detail?: Record<string, unknown>;
  /** For approvals: option ids the harness offered. */
  options?: { id: string; label: string; kind?: "allow" | "deny" }[];
}

export interface InterventionAnswer {
  decision: "allow" | "deny" | "answer" | "cancel";
  optionId?: string;
  text?: string;
}

export interface AttemptEvent {
  kind: "message" | "tool" | "status" | "stderr" | "session";
  text: string;
  data?: Record<string, unknown>;
}

export interface AdapterContext {
  attemptId: string;
  attemptNumber: number;
  nonce: string;
  prompt: string;
  cwd: string;
  taskDir: string;
  model?: string;
  trust: "trusted" | "ask";
  timeoutMs: number;
  /** Previous session to continue (e.g. after an intervention restart); adapters may ignore. */
  resumeSessionRef?: string;
  logFile: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onEvent(ev: AttemptEvent): void;
  /** Called once the process is spawned, so the daemon can fence it. */
  onSpawn(pid: number): void;
  /** Called when the harness exposes a resumable session id. */
  onSession(ref: string): void;
  ask(q: InterventionAsk): Promise<InterventionAnswer>;
}

export interface AttemptResult {
  ok: boolean;
  exitCode: number | null;
  errorCode?: string;
  error?: string;
  sessionRef?: string;
}

export interface Detection {
  harness: HarnessId;
  available: boolean;
  path?: string;
  version?: string;
  problem?: string;
  hint?: string;
  /** Whether the CLI has a usable login. Absent when the harness isn't installed or can't be checked. */
  auth?: AuthStatus;
  /** How to sign in: the terminal command, and whether Oridag can run it for the user (POST /v1/harnesses/:id/login). */
  login?: { command: string; inApp: boolean };
}

export interface AuthStatus {
  state: "signed_in" | "signed_out" | "unknown";
  /** Short, non-secret description: "Claude account", "API key", "ChatGPT"... */
  method?: string;
  /** Why the state is unknown, for display. */
  detail?: string;
}

/** A login command Oridag can run on the user's behalf. */
export interface LoginCommand {
  bin: string;
  args: string[];
  /** The same command, as the user would type it in a terminal. */
  command: string;
  /** False when the CLI needs a real terminal (menus, prompts): Oridag only shows the command. */
  inApp: boolean;
  env?: Record<string, string>;
}

export interface Adapter {
  id: HarnessId;
  label: string;
  supportsAsk: boolean;
  detect(): Promise<Detection>;
  /** The CLI's own sign-in command, if it has one. Oridag never sees the credentials: the CLI stores them. */
  login?(): LoginCommand | null;
  run(ctx: AdapterContext): Promise<AttemptResult>;
  /** Shell command the user can paste to open the session natively. */
  nativeCommand(sessionRef: string, cwd: string): string | null;
}
