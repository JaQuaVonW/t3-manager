#!/usr/bin/env node
// Builds T3 Manager and T3 Graph into T3 Code (desktop app, Windows and macOS).
//
// T3 Code ships its server and web client in an asar archive: resources\server.asar on Windows,
// T3 Code.app/Contents/Resources/app.asar on macOS (apps/server/dist in both). This script writes
// a new archive that is the original byte for byte, plus:
//   client/t3-manager/inject.js      the Manager button, its shortcut and the panel that shows T3 Manager
//   t3-manager-launch.mjs            starts T3 Manager's server whenever T3 Code starts its own
//   bin.mjs                          the original, plus one line that imports t3-manager-launch.mjs
//   client/t3-graph/inject.js        the Graph button, its shortcut and its overlay
//   client/t3-graph/graph.html       the graph page (../graph/index.html with the in-app data engine)
//   client/index.html                the original, plus one <script> tag per tool
//   client/t3-tools/installed.json   which tools this build has, and its version
// Only the archive's table of contents changes; every original file keeps its bytes and offset.
//
//   node patch.mjs status              what is installed
//   node patch.mjs build               build and verify the patched archive, change nothing
//   node patch.mjs apply [--wait] [--relaunch] [--only manager|graph]
//                                      swap the patched archive in (T3 Code must be closed;
//                                      --wait waits for it to close, --relaunch reopens it)
//   node patch.mjs restore [--wait] [--relaunch]
//                                      put the original archive back

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GRAPH_ROOT = path.resolve(HERE, "..", "graph");
const MANAGER_ROOT = path.resolve(HERE, "..", "manager");
const LOG_FILE = path.join(HERE, "patch.log");

const IS_WINDOWS = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

// Finds the installed app. Set T3CODE_APP_DIR to the install folder (Windows) or the .app (macOS)
// when it lives somewhere else.
function findApp() {
  if (IS_WINDOWS) {
    const dir = process.env.T3CODE_APP_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "t3code");
    const exe = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => /^T3 Code.*\.exe$/i.test(f)) : null;
    return { dir, exe: path.join(dir, exe || "T3 Code (Beta).exe"), resources: path.join(dir, "resources"), archive: "server.asar", processNames: [exe || "T3 Code (Beta).exe", "t3-resource-monitor.exe"] };
  }
  if (IS_MAC) {
    const candidates = [];
    if (process.env.T3CODE_APP_DIR) candidates.push(process.env.T3CODE_APP_DIR);
    for (const parent of ["/Applications", path.join(os.homedir(), "Applications")]) {
      try {
        for (const name of fs.readdirSync(parent)) if (/^T3 Code.*\.app$/i.test(name)) candidates.push(path.join(parent, name));
      } catch {
        // no such folder
      }
    }
    const app = candidates.find((c) => fs.existsSync(path.join(c, "Contents", "Resources", "app.asar"))) ?? candidates[0] ?? "/Applications/T3 Code (Beta).app";
    return { dir: app, exe: app, resources: path.join(app, "Contents", "Resources"), archive: "app.asar", processNames: [] };
  }
  return null;
}

const APP = findApp();
if (!APP) {
  console.error("T3 Manager and T3 Graph build into the T3 Code desktop app on Windows and macOS. On Linux, run them on their own: node ../manager/server.mjs --open, node ../graph/server.mjs --open.");
  process.exit(1);
}
const APP_DIR = APP.dir;
const RES = APP.resources;
const ASAR = path.join(RES, APP.archive);
const BACKUP = `${ASAR}.t3-original`;
const BACKUPS = [BACKUP, `${ASAR}.t3graph-original`]; // also accepted: the name a T3 Graph-only install uses
const STAGED = `${ASAR}.t3-new`;

const DIST = "apps/server/dist";
const CLIENT = `${DIST}/client`;
const MARKER = `${CLIENT}/t3-tools/installed.json`;
const GRAPH_ONLY_DIR = `${CLIENT}/t3-graph`; // a T3 Graph-only install has this and no MARKER
const TAGS = {
  manager: `<script src="/t3-manager/inject.js" defer data-t3-manager></script>`,
  graph: `<script src="/t3-graph/inject.js" defer data-t3-graph></script>`,
};
const LAUNCH_LINE = `import("./t3-manager-launch.mjs").catch(() => {}); // T3 Manager starts with T3 Code's server\n`;
const BLOCK = 4 * 1024 * 1024;
const ALL_PARTS = ["manager", "graph"];

// T3 Manager's data folder and port, the same way T3 Manager itself finds them.
const MANAGER_HOME = path.resolve(process.env.T3_MANAGER_HOME || path.join(os.homedir(), ".t3-manager"));
function managerPort() {
  if (process.env.T3_MANAGER_PORT) return Number(process.env.T3_MANAGER_PORT);
  try {
    const port = JSON.parse(fs.readFileSync(path.join(MANAGER_HOME, "config.json"), "utf8")).port;
    if (Number.isInteger(port) && port > 0) return port;
  } catch {
    // no settings yet
  }
  return 7788;
}

// ---------------------------------------------------------------------------

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {
    // logging is best effort
  }
}

function fail(message) {
  log(`ERROR: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// asar reading and writing

function readArchive(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    if (head.readUInt32LE(0) !== 4) throw new Error(`${file} is not an asar archive`);
    const headerPickleSize = head.readUInt32LE(4);
    const jsonSize = head.readUInt32LE(12);
    const json = Buffer.alloc(jsonSize);
    fs.readSync(fd, json, 0, jsonSize, 16);
    const header = JSON.parse(json.toString("utf8"));
    const dataStart = 8 + headerPickleSize;
    const size = fs.fstatSync(fd).size;
    return { file, header, dataStart, dataSize: size - dataStart, size };
  } finally {
    fs.closeSync(fd);
  }
}

function node(header, p) {
  let n = header;
  for (const part of p.split("/")) {
    if (!n || !n.files || !(part in n.files)) return null;
    n = n.files[part];
  }
  return n;
}

function readEntry(archive, p) {
  const n = node(archive.header, p);
  if (!n || n.files) throw new Error(`${p} is not a file in ${archive.file}`);
  if (n.unpacked) return fs.readFileSync(`${archive.file}.unpacked/${p}`);
  const out = Buffer.alloc(n.size);
  const fd = fs.openSync(archive.file, "r");
  try {
    fs.readSync(fd, out, 0, n.size, archive.dataStart + Number(n.offset));
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

function integrity(buffer) {
  const blocks = [];
  for (let i = 0; i < buffer.length; i += BLOCK) {
    blocks.push(crypto.createHash("sha256").update(buffer.subarray(i, i + BLOCK)).digest("hex"));
  }
  if (blocks.length === 0) blocks.push(crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
  return { algorithm: "SHA256", hash: crypto.createHash("sha256").update(buffer).digest("hex"), blockSize: BLOCK, blocks };
}

function encodeHeader(header) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const padded = (json.length + 3) & ~3;
  const headerPickle = Buffer.alloc(8 + padded);
  headerPickle.writeUInt32LE(4 + padded, 0); // pickle payload size
  headerPickle.writeUInt32LE(json.length, 4); // string length
  json.copy(headerPickle, 8);
  const sizePickle = Buffer.alloc(8);
  sizePickle.writeUInt32LE(4, 0);
  sizePickle.writeUInt32LE(headerPickle.length, 4);
  return Buffer.concat([sizePickle, headerPickle]);
}

function isPatched(archive) {
  return Boolean(node(archive.header, MARKER) || node(archive.header, GRAPH_ONLY_DIR));
}

// { version, parts } of the tools built into an archive, or null for an original archive.
function installed(archive) {
  try {
    return JSON.parse(readEntry(archive, MARKER).toString("utf8"));
  } catch {
    // not this kind of build
  }
  const graphDir = node(archive.header, GRAPH_ONLY_DIR);
  if (!graphDir) return null;
  let version = "?";
  try {
    version = readEntry(archive, `${GRAPH_ONLY_DIR}/version.txt`).toString("utf8").trim();
  } catch {
    // no version file
  }
  return { version, parts: ["graph"] };
}

const describe = (info) => (info ? `${info.parts.map((p) => (p === "manager" ? "T3 Manager" : "T3 Graph")).join(" + ")} (build ${info.version})` : "nothing");

// ---------------------------------------------------------------------------
// The files we add

function replaceOnce(text, find, replace, what) {
  const first = text.indexOf(find);
  if (first < 0) throw new Error(`graph.html build: couldn't find ${what} in index.html`);
  if (text.indexOf(find, first + find.length) >= 0) throw new Error(`graph.html build: ${what} appears more than once in index.html`);
  return text.slice(0, first) + replace + text.slice(first + find.length);
}

function buildGraphHtml() {
  let html = fs.readFileSync(path.join(GRAPH_ROOT, "index.html"), "utf8").replace(/\r\n/g, "\n");
  const engine = fs.readFileSync(path.join(HERE, "graph-engine.js"), "utf8").replace(/\r\n/g, "\n");
  if (engine.includes("</script")) throw new Error("graph-engine.js must not contain </script");

  html = replaceOnce(
    html,
    `function connectFeed() {
  const source = new EventSource("/events");
  source.addEventListener("state", (event) => {
    const payload = JSON.parse(event.data);
    clockOffset = payload.now - Date.now();
    feed = payload;
    bridgeDown = false;
    rebuild();
    updateHud();
  });
  source.onerror = () => {
    bridgeDown = true;
    updateHud();
  };
}`,
    `function connectFeed() {
  // Inside T3 Code the data engine reads T3 Code's API from this page; no server.mjs.
  window.T3GraphEngine.start((payload) => {
    clockOffset = payload.now - Date.now();
    feed = payload;
    bridgeDown = false;
    rebuild();
    updateHud();
  });
}`,
    "connectFeed()",
  );

  html = replaceOnce(
    html,
    `<span class="origin" id="origin"></span></div>`,
    `<span class="origin" id="origin"></span><button class="close" id="close" title="Close (Esc)" aria-label="Close T3 Graph">✕</button></div>`,
    "the HUD title",
  );

  html = replaceOnce(
    html,
    `  #help { position: fixed; bottom: 14px; right: 14px; color: var(--dim); font-size: 11px; user-select: none; }`,
    `  #help { position: fixed; bottom: 14px; right: 14px; color: var(--dim); font-size: 11px; user-select: none; }
  #hud .close { font: inherit; font-size: 12px; line-height: 1; color: var(--muted); background: transparent; border: 1px solid var(--border); border-radius: 6px; padding: 3px 7px; cursor: pointer; margin-left: 8px; }
  #hud .close:hover { color: var(--text); background: #1b2028; }`,
    "the #help style",
  );

  html = replaceOnce(
    html,
    `<div id="help">drag to move · scroll to zoom · F to fit · double-click a node to let it float</div>`,
    `<div id="help">click an agent to open it · drag to move · scroll to zoom · F to fit · Esc to close</div>`,
    "the help line",
  );

  html = replaceOnce(
    html,
    `    if (d.background.length) html += \`<div class="sec"><span class="k">background</span>\${list(d.background.map((b) => \`\${esc(b.kind)} <span class="k">\${esc(b.description || "")}</span>\`))}</div>\`;
    return html;`,
    `    if (d.background.length) html += \`<div class="sec"><span class="k">background</span>\${list(d.background.map((b) => \`\${esc(b.kind)} <span class="k">\${esc(b.description || "")}</span>\`))}</div>\`;
    html += \`<div class="sec k">click to open this thread</div>\`;
    return html;`,
    "the agent tooltip",
  );

  html = replaceOnce(
    html,
    `function frame(time) {\n`,
    `function frame(time) {
  if (window.T3GraphEngine && window.T3GraphEngine.paused) { requestAnimationFrame(frame); return; }
`,
    "frame()",
  );

  html = replaceOnce(
    html,
    `connectFeed();
requestAnimationFrame(frame);`,
    `// Inside T3 Code: a click on an agent opens its thread, Esc or Ctrl+Alt+G closes the graph.
let openTimer = null;
canvas.addEventListener("click", (e) => {
  if (drag.moved) return;
  const n = hitTest(e.clientX, e.clientY);
  if (!n || (n.kind !== "agent" && n.kind !== "subagent")) return;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => window.T3GraphEngine.openThread(n.data.id), 250); // wait out a double-click
});
canvas.addEventListener("dblclick", () => clearTimeout(openTimer));
window.addEventListener("keydown", (e) => {
  const key = String(e.key || "").toLowerCase();
  if (key === "escape" || ((e.ctrlKey || e.metaKey) && e.altKey && (key === "g" || e.code === "KeyG"))) {
    e.preventDefault();
    window.T3GraphEngine.close();
  }
});
document.getElementById("close").addEventListener("click", () => window.T3GraphEngine.close());

connectFeed();
requestAnimationFrame(frame);`,
    "the startup lines",
  );

  html = replaceOnce(html, `<script>\n"use strict";`, `<script>\n${engine}\n</script>\n<script>\n"use strict";`, "the main <script>");
  return html;
}

function fill(template, values, what) {
  let text = template;
  for (const [key, value] of Object.entries(values)) {
    if (!text.includes(key)) throw new Error(`${what}: ${key} is missing`);
    text = text.split(key).join(JSON.stringify(value));
  }
  return text;
}

function managerFiles() {
  const server = path.join(MANAGER_ROOT, "server.mjs");
  if (!fs.existsSync(server)) throw new Error(`T3 Manager isn't at ${MANAGER_ROOT}`);
  const origin = `http://127.0.0.1:${managerPort()}`;
  const inject = fill(fs.readFileSync(path.join(HERE, "manager-inject.js"), "utf8"), { __MANAGER_ORIGIN__: origin, __LOG_FILE__: path.join(MANAGER_HOME, "manager.log") }, "manager-inject.js");
  const launch = fill(fs.readFileSync(path.join(HERE, "manager-launch.mjs"), "utf8"), { __SERVER__: server, __HOME__: MANAGER_HOME }, "manager-launch.mjs");
  return [
    { path: `${CLIENT}/t3-manager/inject.js`, buffer: Buffer.from(inject, "utf8") },
    { path: `${DIST}/t3-manager-launch.mjs`, buffer: Buffer.from(launch, "utf8") },
  ];
}

function graphFiles() {
  return [
    { path: `${CLIENT}/t3-graph/inject.js`, buffer: fs.readFileSync(path.join(HERE, "graph-inject.js")) },
    { path: `${CLIENT}/t3-graph/graph.html`, buffer: Buffer.from(buildGraphHtml(), "utf8") },
  ];
}

function patchIndexHtml(original, parts) {
  const text = original.toString("utf8");
  if (/data-t3-(graph|manager)\b/.test(text)) throw new Error("index.html already carries a T3 tools tag; build from the original archive");
  const at = text.lastIndexOf("</head>");
  if (at < 0) throw new Error("index.html has no </head>");
  const lineStart = text.lastIndexOf("\n", at) + 1;
  const indent = /^\s*$/.test(text.slice(lineStart, at)) ? `${text.slice(lineStart, at)}  ` : "";
  const cut = indent ? lineStart : at;
  const tags = parts.map((p) => `${indent}${TAGS[p]}\n`).join("");
  return Buffer.from(`${text.slice(0, cut)}${tags}${text.slice(cut)}`, "utf8");
}

function patchBinMjs(original) {
  const text = original.toString("utf8");
  if (text.includes("t3-manager-launch.mjs")) throw new Error("bin.mjs already imports the T3 Manager launcher; build from the original archive");
  // After the #! line, if there is one. import() is an expression, so it can come before the
  // module's import declarations, which load first either way.
  const cut = text.startsWith("#!") ? text.indexOf("\n") + 1 : 0;
  if (text.startsWith("#!") && cut === 0) throw new Error("bin.mjs is a single #! line");
  return Buffer.from(text.slice(0, cut) + LAUNCH_LINE + text.slice(cut), "utf8");
}

// Every file this build writes into the archive: new ones and changed copies of original ones.
function buildFiles(source, parts) {
  const files = [];
  if (parts.includes("manager")) {
    files.push(...managerFiles());
    files.push({ path: `${DIST}/bin.mjs`, buffer: patchBinMjs(readEntry(source, `${DIST}/bin.mjs`)) });
  }
  if (parts.includes("graph")) files.push(...graphFiles());
  files.push({ path: `${CLIENT}/index.html`, buffer: patchIndexHtml(readEntry(source, `${CLIENT}/index.html`), parts) });
  const hash = crypto.createHash("sha256");
  for (const f of [...files].sort((x, y) => x.path.localeCompare(y.path))) hash.update(f.path).update(f.buffer);
  const version = hash.digest("hex").slice(0, 16);
  files.push({ path: MARKER, buffer: Buffer.from(JSON.stringify({ version, parts }, null, 2) + "\n") });
  return { files, version };
}

// ---------------------------------------------------------------------------
// Build

// The archive T3 Code shipped: the one in place, or the backup when the one in place has our tools.
function originalArchive() {
  const current = readArchive(ASAR);
  if (!isPatched(current)) return current;
  const backup = BACKUPS.find((file) => fs.existsSync(file));
  if (!backup) throw new Error(`${APP.archive} has T3 tools built in but the original backup is missing; reinstall T3 Code to get a clean copy`);
  const archive = readArchive(backup);
  if (isPatched(archive)) throw new Error("the backup has T3 tools built in too; reinstall T3 Code to get a clean copy");
  return archive;
}

function fingerprint(file) {
  const st = fs.statSync(file);
  return `${st.size}:${st.mtimeMs}`;
}

// Puts an entry at a path, making the folders on the way.
function setEntry(header, p, entry) {
  const parts = p.split("/");
  let dir = header;
  for (const part of parts.slice(0, -1)) {
    dir.files[part] ??= { files: {} };
    dir = dir.files[part];
    if (!dir.files) throw new Error(`${p}: ${part} is a file in the archive`);
  }
  const previous = dir.files[parts.at(-1)];
  if (previous && !previous.files && previous.executable) entry.executable = true;
  dir.files[parts.at(-1)] = entry;
}

async function build(target, parts) {
  const source = originalArchive();
  const header = structuredClone(source.header);
  for (const required of [`${CLIENT}/index.html`, ...(parts.includes("manager") ? [`${DIST}/bin.mjs`] : [])]) {
    const n = node(header, required);
    if (!n || n.files) throw new Error(`${required} is missing from ${source.file}`);
  }

  const { files, version } = buildFiles(source, parts);
  let offset = source.dataSize;
  for (const f of files) {
    setEntry(header, f.path, { size: f.buffer.length, offset: String(offset), integrity: integrity(f.buffer) });
    offset += f.buffer.length;
  }

  const head = encodeHeader(header);
  const tmp = `${target}.partial`;
  const out = fs.openSync(tmp, "w");
  try {
    fs.writeSync(out, head);
    const inFd = fs.openSync(source.file, "r");
    try {
      const chunk = Buffer.alloc(8 * 1024 * 1024);
      let pos = source.dataStart;
      const end = source.size;
      while (pos < end) {
        const n = fs.readSync(inFd, chunk, 0, Math.min(chunk.length, end - pos), pos);
        if (n <= 0) throw new Error("short read while copying the archive");
        fs.writeSync(out, chunk, 0, n);
        pos += n;
      }
    } finally {
      fs.closeSync(inFd);
    }
    for (const f of files) fs.writeSync(out, f.buffer);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(out);
  }
  verify(tmp, source, files, version, parts);
  fs.renameSync(tmp, target);
  return { version, parts, source: source.file, sourceFingerprint: fingerprint(source.file) };
}

// Every file must read back matching its integrity hash: the originals byte for byte, ours as built.
function verify(file, source, files, version, parts) {
  const built = readArchive(file);
  const countFiles = (header) => {
    let c = 0;
    const walk = (n) => {
      for (const e of Object.values(n.files || {})) {
        if (e.files) walk(e);
        else if (!e.unpacked && !e.link) c++;
      }
    };
    walk(header);
    return c;
  };
  const fd = fs.openSync(file, "r");
  let checked = 0;
  try {
    const walk = (n, p) => {
      for (const [name, entry] of Object.entries(n.files || {})) {
        const q = p ? `${p}/${name}` : name;
        if (entry.files) {
          walk(entry, q);
          continue;
        }
        if (entry.unpacked || entry.link) continue;
        const buf = Buffer.alloc(entry.size);
        if (entry.size > 0) fs.readSync(fd, buf, 0, entry.size, built.dataStart + Number(entry.offset));
        if (entry.integrity && crypto.createHash("sha256").update(buf).digest("hex") !== entry.integrity.hash) {
          throw new Error(`verify: ${q} does not match its integrity hash`);
        }
        checked++;
      }
    };
    walk(built.header, "");
  } finally {
    fs.closeSync(fd);
  }
  const added = files.filter((f) => !node(source.header, f.path)).length;
  const expected = countFiles(source.header) + added;
  if (checked !== expected) throw new Error(`verify: expected ${expected} files, read ${checked}`);
  for (const f of files) {
    if (!readEntry(built, f.path).equals(f.buffer)) throw new Error(`verify: ${f.path} reads back different`);
  }
  const info = installed(built);
  if (!info || info.version !== version || info.parts.join() !== parts.join()) throw new Error("verify: the installed.json marker is wrong");
  const index = readEntry(built, `${CLIENT}/index.html`).toString("utf8");
  for (const p of parts) if (!index.includes(TAGS[p])) throw new Error(`verify: index.html lacks the ${p} tag`);
  if (parts.includes("manager") && !readEntry(built, `${DIST}/bin.mjs`).toString("utf8").includes(LAUNCH_LINE)) throw new Error("verify: bin.mjs lacks the launcher line");
  log(`Verified ${checked} files in ${path.basename(file)} (${describe(info)}).`);
}

// ---------------------------------------------------------------------------
// T3 Code processes

function runningT3() {
  if (IS_MAC) {
    // Every T3 Code process runs from inside the .app bundle.
    const r = spawnSync("pgrep", ["-f", `${APP_DIR}/Contents/`], { encoding: "utf8" });
    return (r.stdout || "").split(/\s+/).filter(Boolean);
  }
  const found = [];
  for (const name of APP.processNames) {
    const r = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
    for (const line of (r.stdout || "").split(/\r?\n/)) {
      if (line.toLowerCase().startsWith(`"${name.toLowerCase()}"`)) found.push(line.split(",")[1]?.replace(/"/g, ""));
    }
  }
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForExit() {
  let announced = false;
  let quietSince = null;
  while (true) {
    const pids = runningT3();
    if (pids.length === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= 4000) return; // stays closed for 4s (an updater would show up here)
    } else {
      quietSince = null;
      if (!announced) {
        log(`Waiting for T3 Code to close (pids ${pids.join(", ")}). Quit T3 Code and it reopens with the change.`);
        announced = true;
      }
    }
    await sleep(2000);
  }
}

function relaunch() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ELECTRON_|T3CODE_|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  const child = IS_MAC
    ? spawn("open", ["-a", APP_DIR], { detached: true, stdio: "ignore", env })
    : spawn(APP.exe, [], { detached: true, stdio: "ignore", env, cwd: APP_DIR, windowsHide: false });
  child.unref();
  log("Reopened T3 Code.");
}

async function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      // antivirus scanners and the indexer hold new files for a moment
      if (!["EBUSY", "EPERM", "EACCES"].includes(error.code) || i >= 20) throw error;
      await sleep(1000);
    }
  }
}

// Puts `incoming` in place of the archive. The archive in place now moves to `keepAs`
// (or is deleted when keepAs is null). If the second step fails, the first is undone, so
// the archive is never left missing.
async function swapIn(incoming, keepAs) {
  const aside = keepAs ?? `${ASAR}.t3-old-${Date.now()}`;
  if (keepAs && fs.existsSync(keepAs)) fs.rmSync(keepAs, { force: true });
  await renameWithRetry(ASAR, aside);
  try {
    await renameWithRetry(incoming, ASAR);
  } catch (error) {
    await renameWithRetry(aside, ASAR);
    throw error;
  }
  if (!keepAs) fs.rmSync(aside, { force: true });
}

// ---------------------------------------------------------------------------
// Commands

const [command = "status", ...rest] = process.argv.slice(2);
const flags = new Set(rest);

function chosenParts() {
  const at = rest.indexOf("--only");
  if (at < 0) return ALL_PARTS;
  const wanted = String(rest[at + 1] || "").split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const unknown = wanted.filter((p) => !ALL_PARTS.includes(p));
  if (!wanted.length || unknown.length) fail(`--only takes ${ALL_PARTS.join(" or ")} (or both, comma-separated).`);
  return ALL_PARTS.filter((p) => wanted.includes(p));
}

// T3 Manager started at sign-in and T3 Manager started by T3 Code would want the same port.
async function stopSignInStartup() {
  try {
    const startup = await import(new URL("../manager/lib/startup.mjs", import.meta.url));
    if (startup.startupInstalled()) {
      startup.removeStartup();
      log("T3 Manager no longer starts by itself at sign-in; T3 Code starts it now.");
    }
  } catch (error) {
    log(`Couldn't check T3 Manager's sign-in startup: ${error.message}`);
  }
}

async function main() {
  if (!fs.existsSync(ASAR)) fail(`T3 Code isn't installed at ${APP_DIR} (set T3CODE_APP_DIR to its ${IS_MAC ? ".app" : "install folder"})`);

  if (command === "status") {
    const current = readArchive(ASAR);
    const wanted = buildFiles(originalArchive(), chosenParts());
    const info = installed(current);
    console.log(`T3 Code:        ${APP_DIR}`);
    console.log(`${APP.archive.padEnd(15)} ${info ? `has ${describe(info)}` : "original (no T3 tools)"}`);
    console.log(`this build:     ${describe({ version: wanted.version, parts: chosenParts() })}${info && info.version === wanted.version ? " (installed)" : ""}`);
    if (chosenParts().includes("manager")) console.log(`T3 Manager:     ${MANAGER_ROOT}, data in ${MANAGER_HOME}, port ${managerPort()}`);
    console.log(`backup:         ${BACKUPS.find((f) => fs.existsSync(f)) ?? "none"}`);
    console.log(`T3 Code open:   ${runningT3().length ? "yes" : "no"}`);
    return;
  }

  if (command === "build") {
    const result = await build(STAGED, chosenParts());
    log(`Built ${STAGED} from ${path.basename(result.source)}. Nothing installed yet; run "node patch.mjs apply".`);
    return;
  }

  if (command === "apply") {
    const parts = chosenParts();
    const wanted = buildFiles(originalArchive(), parts);
    const info = installed(readArchive(ASAR));
    if (info && info.version === wanted.version) {
      log(`${describe(info)} is already in T3 Code.`);
      if (fs.existsSync(STAGED)) fs.rmSync(STAGED, { force: true });
      if (parts.includes("manager")) await stopSignInStartup();
      return;
    }
    let built = await build(STAGED, parts);
    log(`Staged ${describe(built)}.`);
    if (runningT3().length) {
      if (!flags.has("--wait")) fail("T3 Code is open. Quit it first, or run with --wait.");
      await waitForExit();
    }
    // T3 Code may have updated itself while it closed: rebuild from the new files if so.
    if (fingerprint(built.source) !== built.sourceFingerprint || (!isPatched(readArchive(ASAR)) && built.source !== ASAR)) {
      log("T3 Code's files changed while waiting; rebuilding.");
      built = await build(STAGED, parts);
    }
    if (isPatched(readArchive(ASAR))) {
      // The original is already in a backup; the build in place is simply replaced.
      const kept = BACKUPS.find((f) => fs.existsSync(f));
      await swapIn(STAGED, null);
      if (kept && kept !== BACKUP) await renameWithRetry(kept, BACKUP);
    } else {
      await swapIn(STAGED, BACKUP);
      for (const f of BACKUPS) if (f !== BACKUP && fs.existsSync(f)) fs.rmSync(f, { force: true }); // from before a T3 Code update
    }
    log(`Built ${describe(built)} into T3 Code. Original saved as ${path.basename(BACKUP)}.`);
    if (parts.includes("manager")) await stopSignInStartup();
    if (flags.has("--relaunch")) relaunch();
    return;
  }

  if (command === "restore") {
    const backup = BACKUPS.find((f) => fs.existsSync(f));
    if (!backup) fail("No backup to restore.");
    if (isPatched(readArchive(backup))) fail("The backup has T3 tools built in; reinstall T3 Code instead.");
    if (runningT3().length) {
      if (!flags.has("--wait")) fail("T3 Code is open. Quit it first, or run with --wait.");
      await waitForExit();
    }
    // An archive in place without our tools means T3 Code updated itself; keep it aside rather than delete it.
    await swapIn(backup, isPatched(readArchive(ASAR)) ? null : `${ASAR}.unexpected-${Date.now()}`);
    for (const f of BACKUPS) if (f !== backup && fs.existsSync(f)) fs.rmSync(f, { force: true });
    if (fs.existsSync(STAGED)) fs.rmSync(STAGED, { force: true });
    log(`Restored the original ${APP.archive}. T3 Manager and T3 Graph are out of T3 Code.`);
    if (flags.has("--relaunch")) relaunch();
    return;
  }

  fail(`Unknown command "${command}". Use status, build, apply or restore.`);
}

main().catch((error) => {
  if (IS_MAC && error && (error.code === "EPERM" || error.code === "EACCES")) {
    fail(
      `macOS blocked changes to ${path.basename(APP_DIR)}. Open System Settings > Privacy & Security > App Management, ` +
        "turn it on for the app you ran this from (Terminal), then run it again.",
    );
  }
  fail(error && error.stack ? error.stack : String(error));
});
