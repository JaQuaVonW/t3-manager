// Starts T3 Manager beside T3 Code's desktop server.
//
// patch.mjs copies this file into T3 Code as apps/server/dist/t3-manager-launch.mjs and adds one
// line to apps/server/dist/bin.mjs that imports it. bin.mjs is also the t3 CLI, so this only acts
// in the process T3 Code's desktop app starts as its server (the one given --bootstrap-fd).
//
// T3 Manager runs on T3 Code's own runtime (the app's executable with ELECTRON_RUN_AS_NODE), so
// it needs no separate Node.js. It writes to manager.log in its data folder and exits when this
// server exits.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const SERVER = __SERVER__; // T3 Manager's server.mjs, filled in by patch.mjs
const HOME = __HOME__; // T3 Manager's data folder, filled in by patch.mjs
const LOG_LIMIT = 5 * 1024 * 1024;

// Variables T3 Code's desktop app sets for its own server only.
const SERVER_ONLY_ENV = /^(T3CODE_DESKTOP_|NODE_OPTIONS$|NODE_COMPILE_CACHE$)/;

function start() {
  if (!process.argv.includes("--bootstrap-fd")) return;
  if (process.env.T3_MANAGER_DISABLE === "1") return;
  if (!fs.existsSync(SERVER)) return;

  fs.mkdirSync(HOME, { recursive: true });
  const logFile = path.join(HOME, "manager.log");
  try {
    if (fs.statSync(logFile).size > LOG_LIMIT) fs.renameSync(logFile, `${logFile}.1`);
  } catch {
    // no log yet
  }
  const out = fs.openSync(logFile, "a");

  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!SERVER_ONLY_ENV.test(key)) env[key] = value;
  env.ELECTRON_RUN_AS_NODE = "1";
  env.T3_MANAGER_HOME = HOME;
  // The t3 command this copy of T3 Code installed, for starting agent threads.
  if (process.env.T3CODE_CLI_PATH && !env.T3_CLI) env.T3_CLI = process.env.T3CODE_CLI_PATH;

  const child = spawn(process.execPath, [SERVER, "--parent", String(process.pid)], {
    cwd: path.dirname(SERVER),
    env,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  fs.closeSync(out);
  child.on("error", () => {});
  child.unref();
  process.once("exit", () => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  });
}

try {
  start();
} catch {
  // T3 Code's server starts either way
}
