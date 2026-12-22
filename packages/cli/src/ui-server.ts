import { once } from "node:events";
import { pipeline } from "node:stream";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon" };

export function uiDistDir(): string {
  return process.env.ORIDAG_UI_DIST ?? fileURLToPath(new URL("../../ui/dist/", import.meta.url));
}

/**
 * Serves the UI on 127.0.0.1 and proxies /v1 to the daemon socket. A random token (set as an
 * HttpOnly cookie from the first URL) plus Host and Origin checks keep other local pages out.
 */
export async function startUiServer(o: { socket: string; port?: number; token?: string; distDir?: string }): Promise<{ url: string; port: number; token: string; close(): Promise<void> }> {
  const token = o.token ?? randomBytes(24).toString("base64url");
  const dist = resolve(o.distDir ?? uiDistDir());
  let port = 0;
  const okToken = (t: string | undefined) => !!t && Buffer.byteLength(t) === Buffer.byteLength(token) && timingSafeEqual(Buffer.from(t), Buffer.from(token));
  const cookie = (req: IncomingMessage) => /(?:^|;\s*)oridag_token=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

  const server = createServer((req, res) => {
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(421).end("bad host"); return; }
    const url = URL.parse(req.url ?? "/", `http://${host}`);
    if (!url || url.origin !== `http://${host}` || url.pathname.startsWith("//")) { res.writeHead(400).end(); return; }
    if (url.searchParams.has("token")) {
      if (!okToken(url.searchParams.get("token") ?? undefined)) { res.writeHead(403).end("bad token"); return; }
      res.writeHead(302, { "set-cookie": `oridag_token=${token}; HttpOnly; SameSite=Strict; Path=/`, location: url.pathname });
      res.end();
      return;
    }
    if (!okToken(cookie(req))) { res.writeHead(403, { "content-type": "text/plain" }).end("Open the URL printed by `oridag ui`."); return; }
    if (url.pathname.startsWith("/v1/")) {
      const origin = req.headers.origin;
      if (req.method !== "GET" && origin && origin !== `http://${host}`) { res.writeHead(403).end("bad origin"); return; }
      return proxy(o.socket, req, res);
    }
    serveStatic(dist, url.pathname, res);
  });
  server.listen(o.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`, port, token,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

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

function proxy(socket: string, req: IncomingMessage, res: ServerResponse) {
  const headers = { ...req.headers };
  delete headers.cookie; delete headers.host; delete headers.origin; delete headers.referer;
  const up = request({ socketPath: socket, path: req.url, method: req.method, headers }, (u) => {
    res.writeHead(u.statusCode ?? 502, u.headers);
    pipeline(u, res, () => { /* pipeline closes both ends on disconnect */ });
  });
  up.on("error", error => {
    if (res.headersSent) { res.destroy(error); return; }
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "unavailable", message: "oridagd is not running" } }));
  });
  req.on("error", () => up.destroy());
  up.on("socket", guardSocket);
  res.on("close", () => { if (!res.writableEnded) up.destroy(); });
  req.pipe(up);
}

function serveStatic(dist: string, pathname: string, res: ServerResponse) {
  let p: string;
  try { p = join(dist, decodeURIComponent(pathname)); }
  catch { res.writeHead(400).end(); return; }
  if (p.includes("\0") || (p !== dist && !p.startsWith(dist + sep))) { res.writeHead(400).end(); return; }
  if (!statSync(p, { throwIfNoEntry: false })?.isFile()) p = join(dist, "index.html");
  if (!existsSync(p)) { res.writeHead(404, { "content-type": "text/plain" }).end("UI is not built. Run: pnpm --filter @oridag/ui build"); return; }
  res.writeHead(200, {
    "content-type": MIME[extname(p)] ?? "application/octet-stream",
    "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:",
    "cache-control": p.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable",
  });
  pipeline(createReadStream(p), res, () => { /* closed or disconnected */ });
}
