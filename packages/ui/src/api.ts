import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) { super(message); }
}

const base = (globalThis as { ORIDAG_API_BASE?: string }).ORIDAG_API_BASE ?? "";

export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(base + path, {
      method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "unavailable", "Can't reach Oridag. Is the daemon running?");
  }
  const text = await res.text();
  let data: any = text;
  try { data = text ? JSON.parse(text) : undefined; } catch { /* plain text */ }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? "error", e?.message ?? (typeof data === "string" ? data : `HTTP ${res.status}`), e?.details);
  }
  return data as T;
}
export const get = <T = any>(p: string) => api<T>("GET", p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>("POST", p, b);
export const put = <T = any>(p: string, b: unknown, h?: Record<string, string>) => api<T>("PUT", p, b, h);
export const del = <T = any>(p: string) => api<T>("DELETE", p);

// ───────── live events ─────────
export interface LiveEvent { seq: number; type: string; runId?: string; data: Record<string, any>; ts: number }
type Listener = (e: LiveEvent) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;
let connected = false;
const connListeners = new Set<() => void>();
const setConnected = (v: boolean) => { if (connected !== v) { connected = v; connListeners.forEach((l) => l()); } };

function ensureSource() {
  if (source || typeof EventSource === "undefined") return;
  source = new EventSource(base + "/v1/events");
  const types = ["run.created", "run.updated", "step.updated", "attempt.updated", "attempt.output", "intervention.created",
    "intervention.updated", "task.updated", "workflow.updated", "workflow.deleted", "settings.updated", "daemon.updated", "schedule.skipped", "harness.login", "harness.updated"];
  const handle = (ev: MessageEvent) => { try { const e = JSON.parse(ev.data) as LiveEvent; listeners.forEach((l) => l(e)); } catch { /* ignore */ } };
  for (const t of types) source.addEventListener(t, handle as EventListener);
  source.onopen = () => { setConnected(true); listeners.forEach((l) => l({ seq: 0, type: "reconnected", data: {}, ts: Date.now() })); };
  source.onerror = () => {
    setConnected(false);
    // A 410 (cursor too old) or a dead daemon closes the stream; start a fresh one.
    if (source?.readyState === EventSource.CLOSED) { source = null; setTimeout(ensureSource, 2000); }
  };
}

export function onEvent(l: Listener): () => void {
  ensureSource();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useConnected() {
  ensureSource();
  return useSyncExternalStore((cb) => { connListeners.add(cb); return () => connListeners.delete(cb); }, () => connected);
}

/** Fetch a resource and refetch when a matching live event arrives. */
export function useResource<T>(path: string | null, refreshOn?: (e: LiveEvent) => boolean) {
  const [state, setState] = useState<{ data?: T; error?: ApiError; loading: boolean }>({ loading: !!path });
  const pathRef = useRef(path);
  pathRef.current = path;
  const timer = useRef<number | undefined>(undefined);
  const load = useCallback(async () => {
    const p = pathRef.current;
    if (!p) return;
    try {
      const data = await get<T>(p);
      if (pathRef.current === p) setState({ data, loading: false });
    } catch (e) {
      if (pathRef.current === p) setState((s) => ({ data: s.data, error: e as ApiError, loading: false }));
    }
  }, []);
  useEffect(() => { setState({ loading: !!path }); void load(); }, [path, load]);
  const refreshRef = useRef(refreshOn);
  refreshRef.current = refreshOn;
  useEffect(() => {
    if (!path) return;
    return onEvent((e) => {
      if (e.type === "reconnected" || refreshRef.current?.(e)) {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(load, 120);
      }
    });
  }, [path, load]);
  return { ...state, reload: load, setData: (d: T) => setState({ data: d, loading: false }) };
}

// ───────── types (subset of the daemon's responses) ─────────
export interface StepView {
  id: string; stepId: string; name: string; status: string; held: boolean; harness: string; attemptCount: number;
  nextRetryAt: number | null; error: string | null; errorCode: string | null; sessionRef: string | null; nativeCommand: string | null;
  workingDirectory: string | null; inWorkspace: boolean;
  outputs: Record<string, { file: string; digest: string | null }> | null; startedAt: number | null; endedAt: number | null;
  dependsOn: string[]; attempts: { id: string; n: number; status: string; error: string | null; startedAt: number; endedAt: number | null }[];
}
export interface Intervention {
  id: string; runId: string; stepId: string; kind: "approval" | "question"; status: string; title: string; workflowName: string;
  payload: { detail?: Record<string, any>; options?: { id: string; label: string; kind?: string }[] }; createdAt: number; expiresAt: number | null;
}
export interface RunSummary {
  id: string; workflowId: string; workflowName: string; status: string; triggerType: string; triggerId: string; inputs: Record<string, any>;
  error: string | null; createdAt: number; startedAt: number | null; endedAt: number | null; stepCounts: Record<string, number>; openInterventions: number; paused: boolean;
}
export interface RunView extends RunSummary { definition: any; steps: StepView[]; interventions: Intervention[]; taskVersion: number }
export interface WorkflowView {
  id: string; name: string; enabled: boolean; createdAt: number; updatedAt: number; revision: { id: string; seq: number } | null;
  yaml?: string; definition: any; lastRun: RunSummary | null; activeRuns: number;
}
