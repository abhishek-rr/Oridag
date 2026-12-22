#!/usr/bin/env node
// Minimal stdio MCP server exposing one tool, "approve", for `claude --permission-prompt-tool`.
// Each call is forwarded to the Oridag attempt over a private Unix socket and answered by the user.
import { connect } from "node:net";
import { createInterface } from "node:readline";

const sockPath = process.env.ORIDAG_RELAY_SOCKET;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let sock, nextId = 1;
const waiting = new Map();
const unavailable = { behavior: "deny", message: "Oridag is unavailable" };

function ensure() {
  if (sock) return sock;
  const client = connect(sockPath);
  sock = client;
  function disconnect() {
    if (sock !== client) return;
    sock = undefined;
    client.destroy();
    for (const resolve of waiting.values()) resolve(unavailable);
    waiting.clear();
  }
  client.on("error", disconnect);
  client.on("close", disconnect);
  const replies = createInterface({ input: client, crlfDelay: Infinity });
  replies.on("error", disconnect);
  replies.on("line", (line) => {
    let reply;
    try { reply = JSON.parse(line); } catch { return disconnect(); }
    if (typeof reply?.id !== "number") return disconnect();
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  return client;
}

function ask({ tool_name, input = {} }) {
  if (!sockPath || typeof tool_name !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return unavailable;
  const id = nextId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    try { ensure().write(JSON.stringify({ id, tool_name, input }) + "\n"); }
    catch { waiting.delete(id); resolve(unavailable); }
  });
}

const requests = createInterface({ input: process.stdin });
requests.on("close", () => sock?.destroy());
requests.on("line", async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg.method !== "string" || !["number", "string"].includes(typeof msg.id)) return;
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
    const r = msg.params?.name === "approve" ? await ask(args) : unavailable;
    const out = r.behavior === "allow" ? { behavior: "allow", updatedInput: args.input ?? {} } : { behavior: "deny", message: r.message || "Denied in Oridag" };
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(out) }] } });
  } else if (msg.id !== undefined && msg.method) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
});
