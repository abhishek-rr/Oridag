import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import type { Engine } from "./engine.js";
import type { OridagEvent } from "./events.js";
import { sha256 } from "./task.js";
import { ApiError, badRequest, conflict, invalid, notFound } from "./errors.js";
import type { LoginManager } from "./login.js";

export interface ApiContext {
  engine: Engine;
  version: string;
  startedAt: number;
  detect(): Promise<unknown>;
  logins: LoginManager;
  exitSafeMode(): void;
  scheduleInfo(): unknown;
  onShutdown?(): void;
}

type Handler = (req: IncomingMessage, params: Record<string, string>, body: unknown, url: URL) => unknown | Promise<unknown>;
interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler }

const MAX_BODY = 4 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Drain oversized uploads without retaining them. Replying on a closing
      // connection mid-write can replace the 413 response with EPIPE.
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return reject(new ApiError(413, "too_large", "request body too large"));
      if (!size) return resolve(undefined);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(badRequest("body is not valid JSON")); }
    });
    req.on("error", reject);
  });
}

const MIME: Record<string, string> = { ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".html": "text/plain; charset=utf-8" };

function body(value: unknown = {}): Record<string, unknown> {
  if (!isObject(value)) throw invalid("request body must be a JSON object");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runLimit(value: string | null) {
  if (value === null) return undefined;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) throw badRequest("limit must be a positive integer");
  return limit;
}

export function createApi(ctx: ApiContext): Server {
  const { engine } = ctx;
  const routes: Route[] = [];
  const add = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp("^" + path.replace(/:(\w+)(\*)?/g, (_, k, star) => { keys.push(k); return star ? "(.+)" : "([^/]+)"; }) + "$");
    routes.push({ method, pattern, keys, handler });
  };

  add("GET", "/v1/health", () => ({
    ok: true, capabilities: ["runRevision"], version: ctx.version, pid: process.pid, startedAt: ctx.startedAt, safeMode: engine.safeMode,
    restartRequired: engine.restartRequired, activeAttempts: engine.activeCount(), platform: process.platform,
  }));
  add("POST", "/v1/safe-mode/exit", () => { ctx.exitSafeMode(); return { safeMode: false }; });
  add("POST", "/v1/shutdown", () => { setTimeout(() => ctx.onShutdown?.(), 50); return { ok: true }; });
  add("GET", "/v1/harnesses", () => ctx.detect());
  add("GET", "/v1/harnesses/:id/login", (_r, p) => ctx.logins.get(p.id));
  add("POST", "/v1/harnesses/:id/login", (_r, p) => ctx.logins.start(p.id));
  add("POST", "/v1/harnesses/:id/login/code", (_r, p, b) => ctx.logins.sendCode(p.id, body(b).code));
  add("DELETE", "/v1/harnesses/:id/login", (_r, p) => ctx.logins.cancel(p.id));
  add("GET", "/v1/settings", () => engine.settings());
  add("PUT", "/v1/settings", (_r, _p, b) => engine.updateSettings(body(b)));
  add("GET", "/v1/schedules", () => ctx.scheduleInfo());

  add("GET", "/v1/workflows", () => engine.listWorkflows());
  add("POST", "/v1/workflows", (_r, _p, b) => engine.createWorkflow(body(b)));
  add("POST", "/v1/workflows/validate", (_r, _p, b) => engine.validate(body(b)));
  add("GET", "/v1/workflows/:id", (_r, p) => engine.getWorkflow(p.id));
  add("PUT", "/v1/workflows/:id", (r, p, b) => engine.updateWorkflow(p.id, body(b), (r.headers["if-match"] as string | undefined)?.replace(/"/g, "")));
  add("DELETE", "/v1/workflows/:id", (_r, p) => { engine.deleteWorkflow(p.id); return { ok: true }; });
  add("POST", "/v1/workflows/:id/enable", (_r, p) => engine.setWorkflowEnabled(p.id, true));
  add("POST", "/v1/workflows/:id/disable", (_r, p) => engine.setWorkflowEnabled(p.id, false));
  add("GET", "/v1/workflows/:id/revisions", (_r, p) => engine.revisions(p.id));
  add("GET", "/v1/revisions/:id/yaml", (_r, p) => ({ yaml: engine.revisionYaml(p.id) }));
  add("POST", "/v1/workflows/:id/runs", (_r, p, b) => {
    const o = body(b);
    if (o.inputs !== undefined) throw badRequest("Set variables on the workflow instead of sending run inputs.");
    if (o.requestId !== undefined && typeof o.requestId !== "string") throw invalid("requestId must be a string");
    if (o.triggerId !== undefined && typeof o.triggerId !== "string") throw badRequest("triggerId must be a string");
    if (o.expectedRevisionId !== undefined && typeof o.expectedRevisionId !== "string") throw badRequest("expectedRevisionId must be a string");
    return engine.startRun(p.id, { expectedRevisionId: o.expectedRevisionId, requestId: o.requestId, triggerId: o.triggerId });
  });

  add("GET", "/v1/runs", (_r, _p, _b, u) => engine.listRuns({
    workflowId: u.searchParams.get("workflowId") ?? undefined, status: u.searchParams.get("status") ?? undefined,
    limit: runLimit(u.searchParams.get("limit")), before: u.searchParams.get("before") ?? undefined,
  }));
  add("GET", "/v1/runs/:id", (_r, p) => engine.getRun(p.id));
  add("POST", "/v1/runs/:id/cancel", (_r, p) => engine.cancelRun(p.id));
  add("POST", "/v1/runs/:id/pause", (_r, p) => engine.pauseRun(p.id));
  add("POST", "/v1/runs/:id/resume", (_r, p) => engine.resumeRun(p.id));
  add("POST", "/v1/runs/:id/steps/:step/retry", (_r, p) => engine.retryStep(p.id, p.step));
  add("POST", "/v1/runs/:id/steps/:step/hold", (_r, p) => engine.holdStep(p.id, p.step, true));
  add("POST", "/v1/runs/:id/steps/:step/release", (_r, p) => engine.holdStep(p.id, p.step, false));
  add("GET", "/v1/runs/:id/task", (_r, p) => { engine.getRun(p.id); return engine.tasks.read(p.id); });
  add("PUT", "/v1/runs/:id/task", (req, p, b) => {
    const o = body(b);
    if (typeof o.content !== "string" || Object.keys(o).length !== 1) throw badRequest("expected only a content string");
    const match = req.headers["if-match"];
    if (match !== undefined && !/^"[a-f0-9]{64}"$/.test(match)) throw badRequest("invalid Task digest");
    engine.getRun(p.id);
    engine.tasks.write(p.id, o.content, match?.slice(1, -1));
    engine.events.emitEvent("task.updated", { runId: p.id, by: "you" }, p.id);
  });
  add("GET", "/v1/runs/:id/artifacts", (_r, p) => { engine.getRun(p.id); return engine.tasks.artifacts(p.id); });

  add("GET", "/v1/attempts/:id/events", (_r, p) => engine.attemptEvents(p.id));
  add("GET", "/v1/attempts/:id/log", (_r, p) => ({ log: engine.attemptLog(p.id) }));
  add("GET", "/v1/interventions", (_r, _p, _b, u) => engine.listInterventions({ status: u.searchParams.get("status") ?? undefined, runId: u.searchParams.get("runId") ?? undefined }));
  add("POST", "/v1/interventions/:id/respond", (_r, p, b) => {
    const { decision, optionId, text } = body(b);
    if (decision !== "allow" && decision !== "deny" && decision !== "answer" && decision !== "check" && decision !== "cancel") {
      throw invalid("decision must be allow, deny, answer, check or cancel");
    }
    if (optionId !== undefined && typeof optionId !== "string") throw invalid("optionId must be a string");
    if (text !== undefined && typeof text !== "string") throw invalid("text must be a string");
    if (decision === "check") {
      if (optionId !== undefined || text !== undefined) throw invalid("check takes no options or text");
      return engine.respondIntervention(p.id, { decision });
    }
    return engine.respondIntervention(p.id, { decision, optionId, text });
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://oridag");
      if (req.method === "GET" && url.pathname === "/v1/events") return sse(req, res, url, ctx);
      const preview = /^\/v1\/interventions\/([^/]+)\/artifact$/.exec(url.pathname);
      if (req.method === "GET" && preview) {
        const item = engine.interventionArtifact(preview[1]);
        const bytes = existsSync(item.path) && statSync(item.path).isFile() ? readFileSync(item.path) : null;
        if (!bytes || sha256(bytes) !== item.digest) throw conflict("The artifact changed after the request");
        res.writeHead(200, { "content-type": "text/plain", "content-length": bytes.length,
          "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "no-store" });
        return res.end(bytes);
      }
      const art = /^\/v1\/runs\/([^/]+)\/artifacts\/(.+)$/.exec(url.pathname);
      if (req.method === "GET" && art) return sendFile(res, engine.tasks.artifactPath(art[1], decodeURIComponent(art[2])));
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const b = req.method === "GET" || req.method === "DELETE" ? undefined : await readBody(req);
        const out = await r.handler(req, params, b, url);
        return json(res, 200, out ?? { ok: true });
      }
      throw new ApiError(404, "not_found", `no route ${req.method} ${url.pathname}`);
    } catch (e) {
      if (e instanceof URIError || (e instanceof TypeError && "code" in e && e.code === "ERR_INVALID_URL")) {
        return json(res, 400, { error: { code: "bad_request", message: "invalid URL" } });
      }
      if (e instanceof ApiError) return json(res, e.status, { error: { code: e.code, message: e.message, details: e.details } });
      console.error("[oridagd] request failed", e);
      return json(res, 500, { error: { code: "internal", message: (e as Error).message } });
    }
  });
  server.on("checkContinue", (req, res) => {
    if (Number(req.headers["content-length"]) > MAX_BODY) {
      return json(res, 413, { error: { code: "too_large", message: "request body too large" } });
    }
    res.writeContinue();
    server.emit("request", req, res);
  });
  return server;
}

function json(res: ServerResponse, status: number, data: unknown) {
  if (res.headersSent) return;
  const s = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s), "cache-control": "no-store" });
  res.end(s);
}

function sendFile(res: ServerResponse, p: string) {
  if (!existsSync(p) || !statSync(p).isFile()) throw notFound("artifact");
  res.writeHead(200, {
    "content-type": MIME[extname(p).toLowerCase()] ?? "application/octet-stream",
    "content-length": statSync(p).size, "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "no-store",
  });
  pipeline(createReadStream(p), res, error => {
    if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("[oridagd] artifact stream failed", error);
  });
}

function sse(req: IncomingMessage, res: ServerResponse, url: URL, ctx: ApiContext) {
  const { engine } = ctx;
  const raw = (req.headers["last-event-id"] as string | undefined) ?? url.searchParams.get("since") ?? undefined;
  const runFilter = url.searchParams.get("runId");
  let since = raw !== undefined && raw !== "" ? Number(raw) : engine.events.latest();
  if (!Number.isSafeInteger(since) || since < 0) return json(res, 400, { error: { code: "bad_request", message: "invalid cursor" } });
  const highWater = engine.events.latest();
  const backlog = engine.events.after(since);
  if (backlog === null) return json(res, 410, { error: { code: "cursor_expired", message: "event cursor is too old; reload state", details: { latest: engine.events.latest() } } });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(`retry: 1000\n: connected\n\n`);
  const send = (ev: OridagEvent) => {
    if (runFilter && ev.runId !== runFilter) return;
    if (ev.seq) since = ev.seq;
    res.write(`${ev.seq ? `id: ${ev.seq}\n` : ""}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  // Replay all retained pages synchronously before listening. Advance the cursor
  // even across pages containing only events for other runs.
  let page = backlog;
  while (page.length) {
    for (const ev of page) send(ev);
    since = page[page.length - 1].seq;
    if (since >= highWater) break;
    page = engine.events.after(since) ?? [];
  }
  const onEvent = (ev: OridagEvent) => { if (!ev.seq || ev.seq > since) send(ev); };
  engine.events.on("event", onEvent);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  const close = () => { clearInterval(ping); engine.events.off("event", onEvent); };
  res.on("close", close);
  res.on("error", close);
}
