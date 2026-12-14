// Stage a self-contained app folder for electron-builder: build/app/
//   main.cjs, preload.cjs   Electron main process and preload
//   paths.cjs               the daemon's data-folder code, for the main process
//   daemon/oridagd.mjs      the daemon, bundled into one file (no node_modules needed)
//   daemon/*.mjs            helper scripts it runs with process.execPath (approval relay, test harness)
//   ui/                     the built web UI
//   icon.png                the window icon on Linux
// Run `pnpm build` at the repository root first.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "..");
const root = join(desktop, "..", "..");
const out = join(desktop, "build", "app");
const daemonDist = join(root, "packages", "daemon", "dist");
const uiDist = join(root, "packages", "ui", "dist");

for (const [p, what] of [[join(daemonDist, "main.js"), "daemon"], [join(uiDist, "index.html"), "UI"]])
  if (!existsSync(p)) { console.error(`The ${what} is not built. Run \`pnpm build\` at the repository root first.`); process.exit(1); }

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "daemon"), { recursive: true });

await build({
  entryPoints: [join(daemonDist, "main.js")],
  outfile: join(out, "daemon", "oridagd.mjs"),
  bundle: true, platform: "node", format: "esm", target: "node22",
  // Some dependencies may still call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __oridagCreateRequire } from 'node:module'; const require = __oridagCreateRequire(import.meta.url);" },
  legalComments: "linked", logLevel: "warning",
});
// The main process reads the data folder location from the daemon's own code.
await build({
  entryPoints: [join(daemonDist, "paths.js")],
  outfile: join(out, "paths.cjs"),
  bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "warning",
});
for (const f of readdirSync(join(daemonDist, "adapters")).filter((f) => f.endsWith(".mjs")))
  cpSync(join(daemonDist, "adapters", f), join(out, "daemon", f));

cpSync(uiDist, join(out, "ui"), { recursive: true });
for (const f of ["main.cjs", "preload.cjs"]) cpSync(join(desktop, f), join(out, f));
cpSync(join(desktop, "resources", "icon.png"), join(out, "icon.png")); // the window icon on Linux

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(join(out, "package.json"), JSON.stringify({
  name: "oridag", productName: "Oridag", version: rootPkg.version,
  description: "Run workflows of coding-agent steps on your own machine",
  main: "main.cjs", license: rootPkg.license, author: "Oridag", desktopName: "oridag.desktop",
  homepage: "https://github.com/abhishek-rr/oridag",
}, null, 2) + "\n");
console.log(`staged ${out}`);
