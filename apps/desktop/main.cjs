// Oridag desktop shell. The renderer is sandboxed and talks to the daemon only through the
// oridag:// protocol, which serves the UI and proxies /v1 to the daemon's Unix socket.
const { app, BrowserWindow, protocol, shell, Menu, dialog, ipcMain } = require("electron");
const { spawn, execFile } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { once } = require("node:events");
const { Readable } = require("node:stream");

// Playwright can drive the renderer without displaying a window or taking focus.
const hiddenTest = process.env.ORIDAG_TEST_HIDDEN === "1";
if (hiddenTest && process.platform === "darwin") app.setActivationPolicy("accessory");

// Packaged builds (see scripts/stage.mjs) carry daemon/ and ui/ next to this file. The daemon is unpacked
// from the asar archive, because it is run as a separate process. Development runs use the workspace packages.
const packaged = fs.existsSync(path.join(__dirname, "daemon", "oridagd.mjs"));
// The daemon's own definition of the data folder ($ORIDAG_HOME or ~/.oridag), so the two can't drift apart.
// It also moves data left at the old location, once.
const { pathsFor } = require(packaged ? "./paths.cjs" : "@oridag/daemon/paths");
const { dataDir, socket, tasksDir } = pathsFor();
const unpacked = (p) => p.replace(/app\.asar(?=[\\/])/, "app.asar.unpacked");
const uiDist = path.resolve(process.env.ORIDAG_UI_DIST || (packaged ? path.join(__dirname, "ui") : path.join(__dirname, "node_modules", "@oridag", "ui", "dist")));
const daemonMain = packaged ? unpacked(path.join(__dirname, "daemon", "oridagd.mjs")) : path.join(__dirname, "node_modules", "@oridag", "daemon", "dist", "main.js");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };

protocol.registerSchemesAsPrivileged([{ scheme: "oridag", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: false } }]);

function probe() {
  return new Promise((resolve) => {
    const s = net.connect(socket);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

/**
 * Apps opened from the Finder, the dock or a desktop launcher get a minimal PATH, without Homebrew, nvm
 * or ~/.local/bin. Ask the user's login shell for theirs, so the daemon finds `claude`, `codex`, `node`
 * and `npx` the same way a terminal does.
 */
function loginShellPath() {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const mark = "__ORIDAG_PATH__";
  return new Promise((resolve) => {
    execFile(shell, ["-ilc", `printf '${mark}%s${mark}' "$PATH"`], { encoding: "utf8", timeout: 5000, env: { ...process.env, ORIDAG_RESOLVING_PATH: "1" } },
      (err, stdout) => {
        const m = !err && typeof stdout === "string" ? stdout.match(new RegExp(`${mark}(.*)${mark}`)) : null;
        resolve(m ? m[1] : null);
      });
  });
}

/** Start the daemon if neither the login service nor a previous launch already did. */
async function ensureDaemon() {
  if (await probe()) return true;
  fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true, mode: 0o700 });
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  const shellPath = await loginShellPath();
  const PATH = [...new Set([...(shellPath || "").split(path.delimiter), ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean))].join(path.delimiter);
  const log = fs.openSync(path.join(dataDir, "logs", "daemon.log"), "a", 0o600);
  let child;
  try {
    child = spawn(nodeOk ? process.execPath : "node", [daemonMain, "--data-dir", dataDir], {
      detached: true, stdio: ["ignore", log, log], env: { ...process.env, PATH, ...(nodeOk ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    });
    await once(child, "spawn");
    child.unref();
  } finally {
    fs.closeSync(log);
  }
  for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 100)); if (await probe()) return true; }
  return false;
}

const openUpstreams = new Set();
// The daemon may answer before a large body is fully written; don't let the late EPIPE crash the app.
// Once per socket: keep-alive reuses sockets across requests.
const guarded = new WeakSet();
function guardSocket(s) { if (guarded.has(s)) return; guarded.add(s); s.on("error", () => {}); }
async function proxy(request) {
  const url = new URL(request.url);
  let body;
  try { if (request.body) body = Buffer.from(await request.arrayBuffer()); }
  catch { return new Response("Cannot read request body", { status: 400 }); }
  if (request.signal.aborted) return new Response(null, { status: 499 });
  return new Promise((resolve) => {
    const headers = {};
    request.headers.forEach((v, k) => { if (!["host", "origin", "referer", "cookie"].includes(k)) headers[k] = v; });
    const up = http.request({ socketPath: socket, path: url.pathname + url.search, method: request.method, headers }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined && k !== "content-length" && k !== "connection") h.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: h }));
    });
    openUpstreams.add(up);
    up.on("socket", guardSocket);
    const cancel = () => up.destroy();
    request.signal.addEventListener("abort", cancel, { once: true });
    up.on("close", () => {
      request.signal.removeEventListener("abort", cancel);
      openUpstreams.delete(up);
    });
    up.on("error", () => resolve(new Response(JSON.stringify({ error: { code: "unavailable", message: "oridagd is not running" } }), { status: 502, headers: { "content-type": "application/json" } })));
    up.end(body);
  });
}

function serveFile(pathname) {
  let p;
  try { p = path.join(uiDist, decodeURIComponent(pathname)); }
  catch { return new Response("bad path", { status: 400 }); }
  if (p.includes("\0") || (p !== uiDist && !p.startsWith(uiDist + path.sep))) return new Response("bad path", { status: 400 });
  if (!fs.statSync(p, { throwIfNoEntry: false })?.isFile()) p = path.join(uiDist, "index.html");
  if (!fs.existsSync(p)) return new Response("UI is not built", { status: 404 });
  return new Response(fs.readFileSync(p), { headers: {
    "content-type": MIME[path.extname(p)] || "application/octet-stream",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:",
  } });
}

// Packaged builds carry the icon in the app bundle; this covers Linux windows and running from source.
const ICON = [path.join(__dirname, "icon.png"), path.join(__dirname, "resources", "icon.png")].find((p) => fs.existsSync(p));

async function createWindow() {
  const win = new BrowserWindow({
    ...(ICON && process.platform !== "darwin" ? { icon: ICON } : {}),
    width: 1360, height: 880, minWidth: 900, minHeight: 600, show: false, title: "Oridag",
    // Keep native traffic lights aligned with the sidebar brand. Electron exposes their inset to CSS.
    ...(process.platform === "darwin" && {
      titleBarStyle: "hiddenInset", titleBarOverlay: true, trafficLightPosition: { x: 14, y: 25 },
    }),
    backgroundColor: "#fbfbfc", focusable: !hiddenTest,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false, preload: path.join(__dirname, "preload.cjs") },
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("oridag://app/")) e.preventDefault(); });
  if (hiddenTest) win.webContents.setBackgroundThrottling(false);
  else win.once("ready-to-show", () => win.show());
  // The editor blocks unloading while it has unsaved changes; Electron would cancel the close silently.
  win.webContents.on("will-prevent-unload", (event) => {
    if (hiddenTest) return event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: "question", buttons: ["Leave", "Stay"], defaultId: 1, cancelId: 1,
      message: "Leave without saving?", detail: "Your changes to this workflow will be lost.",
    });
    if (choice === 0) event.preventDefault();
  });
  await win.loadURL("oridag://app/index.html#/runs");
  return win;
}

ipcMain.handle("oridag:open-run-folder", async (event, runId) => {
  if (!event.senderFrame?.url.startsWith("oridag://app/")) return false;
  if (typeof runId !== "string" || !/^run_[0-9A-HJKMNP-TV-Z]{26}$/.test(runId)) return false;
  const folder = path.join(tasksDir, runId);
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false;
  return (await shell.openPath(folder)) === "";
});

ipcMain.handle("oridag:choose-folder", async (event, current) => {
  if (!event.senderFrame || !event.senderFrame.url.startsWith("oridag://app/")) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const start = typeof current === "string" && current.startsWith("/") && fs.existsSync(current) ? current : os.homedir();
  const r = await dialog.showOpenDialog(win, { title: "Choose project folder", buttonLabel: "Choose", defaultPath: start, properties: ["openDirectory", "createDirectory"] });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
});

app.whenReady().then(async () => {
  if (!hiddenTest && process.platform === "darwin" && !app.isPackaged && ICON) app.dock?.setIcon(ICON); // running from source
  protocol.handle("oridag", (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") return new Response("not found", { status: 404 });
    return url.pathname.startsWith("/v1/") ? proxy(request) : serveFile(url.pathname);
  });
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);
  const ok = await ensureDaemon().catch(error => {
    console.error("Could not start the daemon", error);
    return false;
  });
  if (!ok && hiddenTest) return app.exit(1);
  if (!ok) dialog.showErrorBox("Oridag", `The Oridag daemon did not start. See ${path.join(dataDir, "logs", "daemon.log")}.`);
  await createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) void createWindow(); });
});

// Long-lived event streams would otherwise hold the app open on quit.
app.on("before-quit", () => { for (const u of openUpstreams) u.destroy(); });

// Closing the window leaves the daemon running, so workflows keep going.
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
