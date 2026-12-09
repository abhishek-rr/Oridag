import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

export const LAUNCHD_LABEL = "dev.oridag.daemon";
export const SYSTEMD_UNIT = "oridag.service";

export interface ServiceSpec { node: string; script: string; dataDir: string; path: string }

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist(s: ServiceSpec): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(s.node)}</string><string>${xml(s.script)}</string><string>--data-dir</string><string>${xml(s.dataDir)}</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(s.path)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(join(s.dataDir, "logs", "daemon.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(s.dataDir, "logs", "daemon.log"))}</string>
</dict>
</plist>
`;
}

export function systemdUnit(s: ServiceSpec): string {
  const q = (v: string) => `"${v.replace(/(["\\])/g, "\\$1")}"`;
  return `[Unit]
Description=Oridag workflow daemon
After=default.target

[Service]
Type=simple
ExecStart=${q(s.node)} ${q(s.script)} --data-dir ${q(s.dataDir)}
Environment=${q(`PATH=${s.path}`)}
Restart=on-failure
RestartSec=5
# Exit code 75 means another instance is already running; do not loop.
RestartPreventExitStatus=75
KillMode=mixed
TimeoutStopSec=15

[Install]
WantedBy=default.target
`;
}

export function serviceFile(platform = process.platform): string {
  return platform === "darwin"
    ? join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", SYSTEMD_UNIT);
}

/**
 * Linux only: whether systemd keeps this user's services running while they're logged out ("lingering").
 * Without it, a server stops Oridag when the SSH session ends. null when it can't be checked.
 */
export function lingerEnabled(): boolean | null {
  if (process.platform !== "linux") return null;
  try {
    const user = userInfo().username;
    const v = execFileSync("loginctl", ["show-user", user, "--property=Linger", "--value"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return v === "yes" ? true : v === "no" ? false : null;
  } catch { return null; }
}

export function installService(spec: ServiceSpec, opts: { dryRun?: boolean } = {}): { file: string; content: string; activated: boolean } {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux") throw new Error(`service install is not supported on ${process.platform} yet`);
  const file = serviceFile();
  const content = darwin ? launchdPlist(spec) : systemdUnit(spec);
  if (opts.dryRun) return { file, content, activated: false };
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(spec.dataDir, "logs"), { recursive: true });
  writeFileSync(file, content);
  let activated = false;
  try {
    if (darwin) {
      const uid = process.getuid?.() ?? 501;
      try { execFileSync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`], { stdio: "ignore" }); } catch { /* not loaded */ }
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, file], { stdio: "ignore" });
    } else {
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
      execFileSync("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT], { stdio: "ignore" });
    }
    activated = true;
  } catch { /* the file is written; the user can activate it by hand */ }
  return { file, content, activated };
}

export function uninstallService(): { file: string; removed: boolean } {
  const file = serviceFile();
  try {
    if (process.platform === "darwin") execFileSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${LAUNCHD_LABEL}`], { stdio: "ignore" });
    else execFileSync("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT], { stdio: "ignore" });
  } catch { /* not loaded */ }
  const removed = existsSync(file);
  rmSync(file, { force: true });
  return { file, removed };
}
