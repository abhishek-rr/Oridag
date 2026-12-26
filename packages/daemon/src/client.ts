import { request } from "node:http";

/**
 * The daemon may answer (e.g. 413) and close before a large body is fully written; Node then detaches the
 * socket from the request, so the leftover write's EPIPE would surface as an uncaught exception. Catch it on
 * the socket, once per socket: keep-alive reuses sockets across requests.
 */
const guarded = new WeakSet<object>();
function guardSocket(s: import("node:net").Socket) {
  if (guarded.has(s)) return;
  guarded.add(s);
  s.on("error", () => { /* reported through the request, or already answered */ });
}

export class ClientError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

export interface SseEvent { id?: number; event: string; data: { seq: number; type: string; runId?: string; data: Record<string, unknown>; ts: number } }

/** Typed client for the daemon's Unix-socket API. */
export class OridagClient {
  constructor(public socket: string) {}

  req<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const runRequest = method === "POST" && /^\/v1\/workflows\/[^/]+\/runs$/.test(path)
      && body && typeof body === "object" && "requestId" in body && typeof body.requestId === "string" && body.requestId;
    return this.send<T>(method, path, data, headers, method === "GET" || runRequest ? 3 : 0);
  }

  // No response does not mean a mutation failed. Only reads and runs with a
  // deduplication key may retry. Other writes get a fresh socket.
  private send<T>(method: string, path: string, data: string | undefined, headers: Record<string, string>, retries: number): Promise<T> {
    return new Promise((resolve, reject) => {
      let answered = false;
      const length = data ? Buffer.byteLength(data) : 0;
      const waitForContinue = length > 16 * 1024;
      const r = request({
        socketPath: this.socket, path, method, agent: retries ? undefined : false,
        headers: {
          // On macOS, Node 22 can close a Unix socket before a large write
          // finishes with Connection: close. agent: false still prevents reuse.
          ...(!retries && data ? { connection: "keep-alive" } : {}),
          ...headers,
          ...(data ? { "content-type": "application/json", "content-length": length } : {}),
          ...(waitForContinue ? { expect: "100-continue" } : {}),
        },
      }, res => {
        answered = true;
        const chunks: Buffer[] = [];
        res.on("error", error => reject(new ClientError(0, "unavailable", error.message)));
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          try { parsed = text ? JSON.parse(text) : undefined; } catch { /* raw */ }
          if ((res.statusCode ?? 500) >= 400) {
            const err = (parsed as { error?: { code: string; message: string; details?: unknown } })?.error;
            reject(new ClientError(res.statusCode ?? 500, err?.code ?? "error", err?.message ?? text, err?.details));
          } else resolve(parsed as T);
        });
      });
      r.once("error", (e: NodeJS.ErrnoException) => {
        if (answered) return; // The response stream owns completion from here.
        if (retries > 0 && r.reusedSocket && (e.code === "ECONNRESET" || e.code === "EPIPE")) {
          this.send<T>(method, path, data, headers, retries - 1).then(resolve, reject);
          return;
        }
        reject(new ClientError(0, "unavailable", e.code === "ENOENT" || e.code === "ECONNREFUSED" ? "oridagd is not running" : e.message));
      });
      r.on("socket", guardSocket);
      // Let the daemon accept a large upload before writing it to the socket.
      if (waitForContinue) {
        r.once("continue", () => r.end(data));
        r.flushHeaders();
      } else r.end(data);
    });
  }

  get<T = any>(path: string) { return this.req<T>("GET", path); }
  post<T = any>(path: string, body?: unknown) { return this.req<T>("POST", path, body ?? {}); }
  put<T = any>(path: string, body: unknown, headers?: Record<string, string>) { return this.req<T>("PUT", path, body, headers); }
  del<T = any>(path: string) { return this.req<T>("DELETE", path); }

  /** Subscribe to events. Returns a stop function. */
  events(onEvent: (e: SseEvent) => void, opts: { since?: number; runId?: string; onOpen?: () => void; onError?: (e: Error) => void } = {}): () => void {
    const qs = new URLSearchParams();
    if (opts.since !== undefined) qs.set("since", String(opts.since));
    if (opts.runId) qs.set("runId", opts.runId);
    let buf = "";
    let stopped = false;
    const fail = (error: Error) => {
      if (stopped) return;
      stopped = true;
      r.destroy();
      opts.onError?.(error);
    };
    const r = request({ socketPath: this.socket, path: `/v1/events?${qs}`, method: "GET" }, (res) => {
      if (res.statusCode !== 200) { fail(new ClientError(res.statusCode ?? 0, "sse", `events: HTTP ${res.statusCode}`)); res.resume(); return; }
      res.on("error", fail);
      res.on("close", () => fail(new ClientError(0, "unavailable", "event stream closed")));
      opts.onOpen?.();
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let id: number | undefined, event = "message", data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) id = Number(line.slice(4));
            else if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (!data || stopped) continue;
          let parsed: SseEvent["data"];
          try { parsed = JSON.parse(data); }
          catch { return fail(new Error("Invalid daemon event")); }
          onEvent({ id, event, data: parsed });
        }
      });
    });
    r.on("error", fail);
    r.end();
    return () => { stopped = true; r.destroy(); };
  }
}
