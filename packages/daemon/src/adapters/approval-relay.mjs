#!/usr/bin/env node
// Minimal stdio MCP server exposing one tool, "approve", for `claude --permission-prompt-tool`.
// Each call is forwarded to the Oridag attempt over a private Unix socket and answered by the user.
import { connect } from "node:net";
import { createInterface } from "node:readline";

const sockPath = process.env.ORIDAG_RELAY_SOCKET;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let sock, buf = "", nextId = 1;
const waiting = new Map();
function ensure() {
  if (sock) return sock;
  sock = connect(sockPath);
  sock.setEncoding("utf8");
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {}
    }
  });
  sock.on("error", () => { for (const w of waiting.values()) w({ behavior: "deny", message: "Oridag is unavailable" }); waiting.clear(); sock = undefined; });
  return sock;
}
const ask = (payload) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  ensure().write(JSON.stringify({ id, ...payload }) + "\n");
});

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oridag", version: "0.1.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{
      name: "approve",
      description: "Ask the Oridag user to approve a tool call.",
      inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name"] },
    }] } });
  } else if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {};
    const r = await ask({ tool_name: args.tool_name, input: args.input ?? {} });
    const out = r.behavior === "allow" ? { behavior: "allow", updatedInput: args.input ?? {} } : { behavior: "deny", message: r.message || "Denied in Oridag" };
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
  } else if (msg.id !== undefined && msg.method) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
