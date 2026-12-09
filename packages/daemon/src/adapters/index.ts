import type { HarnessId } from "@oridag/schema";
import type { Adapter, Detection } from "./types.js";
import { fakeAdapter } from "./fake.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { kiroAdapter } from "./kiro.js";

export type { Adapter, Detection, AuthStatus, LoginCommand, AdapterContext, AttemptResult, InterventionAsk, InterventionAnswer } from "./types.js";
export { fakeAdapter, claudeAdapter, codexAdapter, kiroAdapter };

export type HarnessPaths = Partial<Record<HarnessId | "codex-acp", string>>;
let pathOverrides: HarnessPaths = {};
export function setHarnessPaths(p: HarnessPaths) { pathOverrides = p ?? {}; }

export function defaultAdapters(): Record<string, Adapter> {
  return {
    "claude-code": claudeAdapter(() => pathOverrides["claude-code"]),
    codex: codexAdapter(() => ({ codex: pathOverrides.codex, acp: pathOverrides["codex-acp"] })),
    kiro: kiroAdapter(() => pathOverrides.kiro),
    fake: fakeAdapter,
  };
}

export async function detectAll(adapters: Record<string, Adapter>, paths: HarnessPaths = {}): Promise<Detection[]> {
  setHarnessPaths(paths);
  return Promise.all(Object.values(adapters).filter((a) => a.id !== "fake" || process.env.ORIDAG_SHOW_FAKE).map((a) => a.detect()));
}
