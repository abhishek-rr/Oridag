import { cpus } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { HARNESS_IDS, parseDuration, type SettingsView } from "@oridag/schema";
import { invalid } from "./errors.js";

export interface Settings extends SettingsView {
  logRetentionDays: number;
}

export const defaultSettings = (): Settings => ({
  maxConcurrent: Math.max(2, Math.floor(cpus().length / 2)),
  perHarness: 4,
  defaults: {},
  harnessPaths: {},
  logRetentionDays: 30,
});

/** Settings updates replace the supplied groups in full, including empty overrides. */
export function applySettings(current: Settings, patch: Partial<Settings>, homeDir: string): Settings {
  const settings = { ...current, ...patch };
  for (const key of ["maxConcurrent", "perHarness"] as const) {
    const value = settings[key];
    if (!Number.isInteger(value) || value < 1 || value > 64) throw invalid(`${key} must be 1–64`);
  }
  if (!Number.isSafeInteger(settings.logRetentionDays) || settings.logRetentionDays < 0) {
    throw invalid("logRetentionDays must be a non-negative integer");
  }
  const { defaults, harnessPaths } = settings;
  for (const [key, group] of Object.entries({ defaults, harnessPaths })) {
    if (!group || typeof group !== "object" || Array.isArray(group)) throw invalid(`${key} must be an object`);
  }
  for (const key of ["timeout", "idleTimeout", "interventionTimeout"] as const) {
    const value = defaults[key];
    if (value !== undefined && (typeof value !== "string" || !parseDuration(value))) {
      throw invalid(`${key} must be a duration like 30s, 45m or 2h`);
    }
  }
  if (defaults.harness !== undefined && !HARNESS_IDS.includes(defaults.harness)) throw invalid("unknown default harness");
  const folder = defaults.workingDirectory;
  if (folder !== undefined && folder !== "" && (typeof folder !== "string" || !isAbsolute(folder)
    || folder.includes("\0") || resolve(folder) === "/" || resolve(folder) === homeDir)) {
    throw invalid("default working directory must be an absolute project folder");
  }
  for (const [key, path] of Object.entries(harnessPaths)) {
    if (path !== undefined && (typeof path !== "string" || (path && !isAbsolute(path)) || path.includes("\0"))) {
      throw invalid(`path for ${key} must be absolute`);
    }
  }
  return settings;
}
