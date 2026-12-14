import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    // Code that falls back to the default data folder must never touch (or move) the real ~/.oridag.
    env: { ORIDAG_HOME: join(tmpdir(), `oridag-test-home-${process.pid}`) },
    include: ["packages/*/test/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: "forks",
  },
});
