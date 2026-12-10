import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// In the desktop app, tell the CSS which platform it's on: on macOS the window buttons sit over the sidebar.
const desktop = window.oridagDesktop;
if (desktop?.platform) {
  document.documentElement.dataset.desktop = desktop.platform;
  desktop.onFullScreen?.((on) => { document.documentElement.dataset.fullscreen = on ? "1" : "0"; });
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
