import type { Spawned } from "./proc.js";
import { isRecord, parseJson, stringValue } from "./json.js";

interface Handlers {
  onRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Minimal JSON-RPC 2.0 over newline-delimited stdio, enough for an ACP v1 client. */
export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  closed = false;

  constructor(private proc: Spawned, private handlers: Handlers) {
    proc.exited.then(({ error }) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(error ?? new Error("agent process exited"));
      this.pending.clear();
    });
  }

  handleLine(line: string) {
    const msg = parseJson(line);
    if (!isRecord(msg)) return;
    const { id, method, params } = msg;
    if (typeof method === "string") {
      if (id === undefined) this.handlers.onNotification(method, params);
      else if (typeof id === "number" || typeof id === "string") return this.reply(id, method, params);
      return;
    }

    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (isRecord(msg.error)) {
      const { message, code, data } = msg.error;
      pending.reject(Object.assign(new Error(stringValue(message) ?? "agent error"), { code, data }));
    } else if (method === undefined && msg.error == null && "result" in msg) {
      pending.resolve(msg.result);
    } else {
      pending.reject(new Error("Malformed JSON-RPC response"));
    }
  }

  private async reply(id: string | number, method: string, params: unknown) {
    try {
      const result = await this.handlers.onRequest(method, params);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (e) {
      const code = isRecord(e) && typeof e.code === "number" ? e.code : -32603;
      this.send({ jsonrpc: "2.0", id, error: { code, message: e instanceof Error ? e.message : "error" } });
    }
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new Error("agent process exited"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try { this.send({ jsonrpc: "2.0", id, method, params }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  notify(method: string, params: unknown) { this.send({ jsonrpc: "2.0", method, params }); }
  private send(m: unknown) { if (!this.closed) this.proc.write(JSON.stringify(m) + "\n"); }
}
