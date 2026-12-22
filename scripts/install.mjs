// Build outside the checkout and stage the files needed at runtime.
import { execFileSync } from "node:child_process";
import {
  appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const home = homedir();
const bin = join(home, ".local/bin");
const command = join(bin, "oridag");
const lib = join(home, ".local/lib/oridag");
const entry = "packages/cli/dist/main.js";
const target = join(lib, entry);
const source = dirname(import.meta.dirname);

function build(work) {
  const src = join(work, "src");
  const runtime = join(work, "runtime");
  const copy = (from, to, file) => cpSync(join(from, file), join(to, file), { recursive: true });
  const packages = ["schema", "daemon", "cli", "ui"];
  for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    copy(source, src, file);
    copy(source, runtime, file);
  }
  for (const pkg of packages) {
    for (const file of ["package.json", "tsconfig.json", "src"]) copy(source, src, `packages/${pkg}/${file}`);
    copy(source, runtime, `packages/${pkg}/package.json`);
  }
  for (const file of ["tsconfig.base.json", "packages/ui/index.html", "packages/ui/public", "packages/ui/vite.config.ts"])
    copy(source, src, file);

  // Use the CI version without requiring a global pnpm or installing Electron.
  const pnpm = (cwd, ...args) => {
    try {
      execFileSync("npm", ["exec", "--yes", "--prefer-offline", "--package=pnpm@10.28.0", "--", "pnpm", ...args],
        { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      process.stderr.write(error.stdout ?? "");
      throw error;
    }
  };
  pnpm(src, "install", "--prod=false", "--frozen-lockfile", "--ignore-scripts");
  pnpm(src, "build");
  for (const pkg of packages) copy(src, runtime, `packages/${pkg}/dist`);
  pnpm(runtime, "--filter", "@oridag/cli...", "install", "--prod", "--offline", "--frozen-lockfile", "--ignore-scripts");
  copy(source, runtime, "LICENSE");
  copy(join(source, ".agents"), runtime, "skills/oridag-workflow");
  execFileSync(process.execPath, [join(runtime, entry), "help"]);
  writeFileSync(join(runtime, ".oridag-install"), "");
  return runtime;
}

function install() {
  const existing = lstatSync(command, { throwIfNoEntry: false });
  if (existing && (!existing.isSymbolicLink() || readlinkSync(command) !== target))
    throw new Error(`Refusing to replace ${command}. Move it aside first.`);

  // A fixed directory keeps paths in launchd and systemd valid after an upgrade.
  const previous = lib + ".previous";
  for (const dir of [lib, previous]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || !existsSync(join(dir, ".oridag-install"))))
      throw new Error(`Refusing to replace ${dir}. Move it aside first.`);
  }
  if (existsSync(previous) && !existsSync(lib)) renameSync(previous, lib);
  mkdirSync(bin, { recursive: true });
  mkdirSync(dirname(lib), { recursive: true });
  const work = mkdtempSync(join(dirname(lib), ".oridag-"));
  try {
    console.log("Building the Oridag CLI, daemon and web UI...");
    const runtime = build(work);
    rmSync(previous, { recursive: true, force: true });
    if (existsSync(lib)) renameSync(lib, previous);
    try {
      renameSync(runtime, lib);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, lib);
      throw error;
    }
    if (!existing) symlinkSync(target, command);
    rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Installed ${command}`);
  console.log(`Workflow authoring skill: ${join(lib, "skills/oridag-workflow/SKILL.md")}`);
}

function addToPath() {
  if (process.env.PATH.split(":").includes(bin)) return;
  const shell = basename(process.env.SHELL || "sh");
  const line = shell === "fish" ? "fish_add_path $HOME/.local/bin" : 'export PATH="$HOME/.local/bin:$PATH"';
  function add(file) {
    const text = shell === "fish" ? line : `case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) ${line} ;; esac`;
    if (existsSync(file) && readFileSync(file, "utf8").split("\n").includes(text)) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `\n# Oridag\n${text}\n`);
    console.log(`Updated ${file}`);
  }
  if (shell === "zsh") {
    add(join(process.env.ZDOTDIR || home, ".zshrc"));
  } else if (shell === "bash") {
    add(join(home, ".bashrc"));
    const profile = [".bash_profile", ".bash_login", ".profile"].find(f => existsSync(join(home, f)));
    add(join(home, profile ?? ".profile"));
  } else if (shell === "fish") {
    add(join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "fish/config.fish"));
  } else if (shell === "sh" || shell === "dash") {
    add(join(home, ".profile"));
  } else {
    console.log(`Add ${bin} to your shell's PATH.`);
    return;
  }
  console.log(`Open a new terminal or run: ${line}`);
}

try {
  install();
  addToPath();
  console.log("Run 'oridag start' and 'oridag status' to check the daemon.");
} catch (error) {
  console.error(`Oridag installation failed: ${error.message}`);
  process.exitCode = 1;
}
