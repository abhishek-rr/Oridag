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
}

export interface Adapter {
  id: HarnessId;
  label: string;
  supportsAsk: boolean;
  detect(): Promise<Detection>;
  run(ctx: AdapterContext): Promise<AttemptResult>;
  /** Shell command the user can paste to open the session natively. */
  nativeCommand(sessionRef: string, cwd: string): string | null;
}
