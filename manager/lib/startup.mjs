// Starts T3 Manager in the background when you sign in, so scheduled agents run without a console
// window open. Windows: a script in the Startup folder. macOS: a LaunchAgent. Linux: an autostart entry.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { APP_DIR } from "./store.mjs";
import { IS_WINDOWS, IS_MAC } from "./util.mjs";

const LABEL = "com.t3manager.server";
const server = path.join(APP_DIR, "server.mjs");
const logFile = (home) => path.join(home || process.env.T3_MANAGER_HOME || path.join(os.homedir(), ".t3-manager"), "server.log");

function windowsStartupFile() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "T3 Manager.vbs");
}

const macPlist = () => path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const linuxDesktop = () => path.join(os.homedir(), ".config", "autostart", "t3-manager.desktop");

export function installStartup({ home } = {}) {
  const node = process.execPath;
  const log = logFile(home);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const homeArgs = home ? ["--home", path.resolve(home)] : [];
  if (IS_WINDOWS) {
    // VBScript doubles quotes inside strings. cmd /c keeps the output in server.log.
    const q = (s) => `""${s}""`;
    const command = `cmd /c "${q(node)} ${q(server)}${homeArgs.map((a) => " " + q(a)).join("")} >> ${q(log)} 2>&1"`;
    const vbs = `Set sh = CreateObject("WScript.Shell")\r\nsh.CurrentDirectory = "${APP_DIR}"\r\nsh.Run "${command}", 0, False\r\n`;
    const file = windowsStartupFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, vbs);
    return `T3 Manager will start in the background when you sign in (${file}). Its log is ${log}.\nTo start it now without signing out, double-click that file.`;
  }
  if (IS_MAC) {
    const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const argsXml = [node, server, ...homeArgs].map((a) => `    <string>${esc(a)}</string>`).join("\n");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key><string>${esc(APP_DIR)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${esc(log)}</string>
  <key>StandardErrorPath</key><string>${esc(log)}</string>
</dict>
</plist>
`;
    const file = macPlist();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, plist);
    const uid = process.getuid?.() ?? "";
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" });
    const r = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, file], { encoding: "utf8" });
    if (r.status !== 0) spawnSync("launchctl", ["load", "-w", file], { stdio: "ignore" });
    return `T3 Manager is running in the background and starts when you sign in (${file}). Its log is ${log}.`;
  }
  const file = linuxDesktop();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const exec = [node, server, ...homeArgs].map((a) => `"${a}"`).join(" ");
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=T3 Manager\nExec=sh -c '${exec} >> "${log}" 2>&1'\nX-GNOME-Autostart-enabled=true\n`);
  return `T3 Manager will start when you sign in (${file}). Its log is ${log}.`;
}

export function startupInstalled() {
  const file = IS_WINDOWS ? windowsStartupFile() : IS_MAC ? macPlist() : linuxDesktop();
  return fs.existsSync(file);
}

export function removeStartup() {
  if (IS_WINDOWS) {
    fs.rmSync(windowsStartupFile(), { force: true });
    return "Removed. T3 Manager no longer starts at sign-in. If it is running now, it keeps running until you sign out or end node.exe in Task Manager.";
  }
  if (IS_MAC) {
    const uid = process.getuid?.() ?? "";
    spawnSync("launchctl", ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" });
    fs.rmSync(macPlist(), { force: true });
    return "Removed and stopped. T3 Manager no longer starts at sign-in.";
  }
  fs.rmSync(linuxDesktop(), { force: true });
  return "Removed. T3 Manager no longer starts at sign-in.";
}
