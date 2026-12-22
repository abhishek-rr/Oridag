import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { readLogTail, readTranscript } from "../src/transcripts.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { expect, it } from "vitest";
import { OridagClient } from "../src/client.js";
import { env, wf } from "./helpers.js";

it("replays across retained pages, including pages excluded by a run filter", async () => {
  const e = await env();
  try {
    e.d.db.exec(`
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<10005)
      INSERT INTO events(type, run_id, data_json, ts)
        SELECT 'test', CASE WHEN n IN (1,10005) THEN 'target' ELSE 'other' END, '{}', n FROM seq;
    `);
    const ids: number[] = [];
    await new Promise<void>((resolve, reject) => {
      const stop = e.c.events(({ id }) => {
        if (id) ids.push(id);
        if (ids.length === 2) { stop(); resolve(); }
      }, { runId: "target", since: 0, onError: reject });
    });
    expect(ids[1] - ids[0]).toBe(10004);
    e.d.engine.events.trim(1);
    await expect(e.c.get("/v1/events?since=1")).rejects.toMatchObject({ status: 410 });
  } finally {
    await e.close();
  }
});

it("does not replay a mutation after losing the response, except keyed run submissions", async () => {
  const e = await env();
  const client = new OridagClient(join(e.dir, "test.sock"));
  const writes: unknown[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") { response.end("{}"); return; }
    let input = "";
    for await (const chunk of request) input += chunk;
    writes.push(JSON.parse(input));
    if (writes.length < 3) request.socket.destroy();
    else response.end('{"deduped":true}');
  });
  try {
    server.listen(client.socket);
    await once(server, "listening");
    await client.get("/warm");
    await expect(client.post("/v1/workflows", { yaml: "example" })).rejects.toMatchObject({ status: 0 });
    expect(writes).toHaveLength(1);
    await client.get("/warm");
    const body = { requestId: "stable" };
    expect(await client.post("/v1/workflows/w/runs", body)).toEqual({ deduped: true });
    expect(writes.slice(1)).toEqual([body, body]);
  } finally {
    server.close();
    server.closeAllConnections();
    await e.close();
  }
});

it("saves a large Task exactly once on a fresh connection", async () => {
  const e = await env({ safeMode: true });
  try {
    const { workflow } = await e.c.post("/v1/workflows", { yaml: wf(e.project, "  a: {prompt: hi}") });
    const { run } = await e.c.post(`/v1/workflows/${workflow.id}/runs`);
    const url = `/v1/runs/${run.id}/task`;
    let updates = 0;
    e.d.engine.events.on("event", event => { if (event.type === "task.updated" && event.runId === run.id) updates++; });
    for (const size of [16_384, 40_000, 256_000, 1_000_000]) {
      const content = "é".repeat(size);
      expect(await e.c.put(url, { content })).toEqual({ ok: true });
      expect(await e.c.get(url)).toEqual({ content });
      expect(updates).toBe(1);
      updates = 0;
    }
  } finally {
    await e.close();
  }
});

it("reads the latest complete transcript lines and starts raw tails at a UTF-8 boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "od-tail-"));
  try {
    const log = join(dir, "a.log");
    writeFileSync(log, "one 🌎 two");
    expect(readLogTail(log, 5)).toBe(" two");
    const lines = Array.from({ length: 8000 }, (_, position) => ({ position, text: "🌎".repeat(10) }));
    writeFileSync(join(dir, "a.events.jsonl"), lines.map(line => JSON.stringify(line)).join("\n") + "\n");
    expect(readTranscript(log)).toEqual(lines.slice(-5000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
