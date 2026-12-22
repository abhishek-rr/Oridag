import type { HarnessId } from "@oridag/schema";
import type { Adapter, Detection } from "./types.js";
import { fakeAdapter } from "./fake.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { kiroAdapter } from "./kiro.js";

export type { Adapter, Detection, AuthStatus, LoginCommand, AdapterContext, AttemptResult, InterventionAsk, InterventionAnswer } from "./types.js";
export { fakeAdapter, claudeAdapter, codexAdapter, kiroAdapter };

export type HarnessPaths = Partial<Record<HarnessId | "codex-acp", string>>;

// Compatibility for standalone consumers. Daemons always supply their own settings reader.
let standalonePaths: HarnessPaths = {};
/** @deprecated Pass a settings reader to defaultAdapters. */
export function setHarnessPaths(paths: HarnessPaths) { standalonePaths = paths ?? {}; }

export function defaultAdapters(getPaths: () => HarnessPaths = () => standalonePaths): Record<string, Adapter> {
  return {
    "claude-code": claudeAdapter(() => getPaths()["claude-code"]),
    codex: codexAdapter(() => {
      const paths = getPaths();
      return { codex: paths.codex, acp: paths["codex-acp"] };
    }),
    kiro: kiroAdapter(() => getPaths().kiro),
    fake: fakeAdapter,
  };
}

export async function detectAll(adapters: Record<string, Adapter>, paths?: HarnessPaths): Promise<Detection[]> {
  if (paths) setHarnessPaths(paths);
  return Promise.all(Object.values(adapters).filter((a) => a.id !== "fake" || process.env.ORIDAG_SHOW_FAKE).map((a) => a.detect()));
}
