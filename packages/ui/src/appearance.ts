export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = typeof APPEARANCES[number];
const key = "oridag.appearance";

function savedAppearance(): Appearance {
  try {
    const saved = localStorage.getItem(key);
    return APPEARANCES.find(value => value === saved) ?? "system";
  } catch { return "system"; }
}

// Appearance belongs to this renderer/profile, not the workflow daemon.
let preference = savedAppearance();
const system = matchMedia("(prefers-color-scheme: dark)");

export function getAppearance() { return preference; }

function apply() {
  document.documentElement.dataset.theme = preference === "system"
    ? (system.matches ? "dark" : "light")
    : preference;
}

export function initializeAppearance() {
  apply();
  system.addEventListener("change", apply);
}

export function setAppearance(value: Appearance) {
  preference = value;
  try { localStorage.setItem(key, value); } catch { /* Keep the in-memory preference. */ }
  apply();
}
