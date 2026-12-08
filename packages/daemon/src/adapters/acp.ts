import type { Spawned } from "./proc.js";

/** Minimal JSON-RPC 2.0 over newline-delimited stdio, enough for an ACP v1 client. */
export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  closed = false;
  constructor(private proc: Spawned, private handlers: {
    onRequest(method: string, params: any): Promise<any>;
    onNotification(method: string, params: any): void;
  }) {
    proc.exited.then(() => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error("agent process exited"));
      this.pending.clear();
    });
  }

  handleLine(line: string) {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message ?? "error"), { code: m.error.code, data: m.error.data }));
      else p.resolve(m.result);
    } else if (m.id !== undefined && m.method) {
      this.handlers.onRequest(m.method, m.params).then(
        (result) => this.send({ jsonrpc: "2.0", id: m.id, result }),
        (e: any) => this.send({ jsonrpc: "2.0", id: m.id, error: { code: e?.code ?? -32603, message: e?.message ?? "error" } }),
      );
    } else if (m.method) {
      this.handlers.onNotification(m.method, m.params);
    }
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error("agent process exited"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) { this.send({ jsonrpc: "2.0", method, params }); }
  private send(m: unknown) { this.proc.write(JSON.stringify(m) + "\n"); }
}
