// Exposes the few native features the UI needs. The renderer stays sandboxed.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("oridagDesktop", {
  /** Open the native folder picker. Resolves to the chosen absolute path, or null if canceled. */
  chooseFolder: (current) => ipcRenderer.invoke("oridag:choose-folder", typeof current === "string" ? current : ""),
});
