import type { HarnessId } from "@oridag/schema";
import type { Adapter, Detection } from "./types.js";
import { fakeAdapter } from "./fake.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { kiroAdapter } from "./kiro.js";

export type { Adapter, Detection, AdapterContext, AttemptResult, InterventionAsk, InterventionAnswer } from "./types.js";
export { fakeAdapter, claudeAdapter, codexAdapter, kiroAdapter };

let pathOverrides: Partial<Record<HarnessId, string>> = {};
export function setHarnessPaths(p: Partial<Record<HarnessId, string>>) { pathOverrides = p ?? {}; }

export function defaultAdapters(): Record<string, Adapter> {
  return {
    "claude-code": claudeAdapter(() => pathOverrides["claude-code"]),
    codex: codexAdapter(() => ({ codex: pathOverrides.codex })),
    kiro: kiroAdapter(() => pathOverrides.kiro),
    fake: fakeAdapter,
  };
}

export async function detectAll(adapters: Record<string, Adapter>, paths: Partial<Record<HarnessId, string>> = {}): Promise<Detection[]> {
  setHarnessPaths(paths);
  return Promise.all(Object.values(adapters).filter((a) => a.id !== "fake" || process.env.ORIDAG_SHOW_FAKE).map((a) => a.detect()));
}
