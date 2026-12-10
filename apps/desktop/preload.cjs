// Exposes the few native features the UI needs. The renderer stays sandboxed.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("oridagDesktop", {
  /** "darwin", "linux"... The UI leaves room for the macOS window buttons, which sit over the sidebar. */
  platform: process.platform,
  /** Called with true/false when the window enters or leaves full screen (the window buttons hide there). */
  onFullScreen: (cb) => { ipcRenderer.on("oridag:fullscreen", (_e, on) => cb(!!on)); },
  /** Open the native folder picker. Resolves to the chosen absolute path, or null if canceled. */
  chooseFolder: (current) => ipcRenderer.invoke("oridag:choose-folder", typeof current === "string" ? current : ""),
});
