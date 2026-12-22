import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { startUiServer } from "../src/ui-server.js";

let dir: string;
let ui: Awaited<ReturnType<typeof startUiServer>>;
let socket: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "od-web-"));
  socket = join(dir, "daemon.sock");
  writeFileSync(join(dir, "index.html"), "spa");
  ui = await startUiServer({ socket, distDir: dir });
});

afterEach(async () => {
  await ui.close();
  rmSync(dir, { recursive: true, force: true });
});

function read(path: string) {
  return fetch(new URL(path, ui.url), { headers: { cookie: "oridag_token=" + ui.token } });
}

it("rejects an occupied port and stays available after malformed paths", async () => {
  await expect(startUiServer({ socket, port: ui.port })).rejects.toMatchObject({ code: "EADDRINUSE" });
  for (const path of ["/%FF", "/..%2Foutside", "/%00"]) expect((await read(path)).status).toBe(400);
  expect(await (await read("/")).text()).toBe("spa");
  expect((await read("/v1/health")).status).toBe(502);
});

it("closes a broken upstream stream without appending a second response", async () => {
  const daemon = createServer((_req, res) => {
    res.writeHead(200, { "content-length": 100 });
    res.write("partial");
    setTimeout(() => res.destroy(), 30);
  });
  try {
    daemon.listen(socket);
    await once(daemon, "listening");
    await expect(read("/v1/events").then(res => res.text())).rejects.toThrow();
    expect(await (await read("/")).text()).toBe("spa");
  } finally {
    daemon.close();
    daemon.closeAllConnections();
  }
});
