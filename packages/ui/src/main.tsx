import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { initializeAppearance } from "./appearance";

initializeAppearance();

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
