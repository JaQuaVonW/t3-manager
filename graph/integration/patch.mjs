#!/usr/bin/env node
// Builds T3 Graph into T3 Code (desktop app, Windows and macOS).
//
// T3 Code serves its web client from an asar archive: resources\server.asar on Windows,
// T3 Code.app/Contents/Resources/app.asar on macOS (apps/server/dist/client in both). This
// script writes a new archive that is the original byte for byte, plus three files:
//   client/t3-graph/inject.js   the sidebar button, the shortcut and the overlay
//   client/t3-graph/graph.html  the graph page (../index.html with the in-app data engine)
//   client/index.html           the original, with one <script> tag that loads inject.js
// Only the archive's table of contents changes; every original file keeps its bytes and offset.
//
//   node patch.mjs status              what is installed
//   node patch.mjs build               build and verify the patched archive, change nothing
//   node patch.mjs apply [--wait] [--relaunch]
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
const GRAPH_ROOT = path.resolve(HERE, "..");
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
  console.error("T3 Graph can be built into the T3 Code desktop app on Windows and macOS. On Linux, run the standalone graph (node ../server.mjs --open).");
  process.exit(1);
}
const APP_DIR = APP.dir;
const RES = APP.resources;
const ASAR = path.join(RES, APP.archive);
const BACKUP = `${ASAR}.t3graph-original`;
const STAGED = `${ASAR}.t3graph-new`;

const CLIENT = "apps/server/dist/client";
const MARK_DIR = "t3-graph";
const SCRIPT_TAG = `<script src="/t3-graph/inject.js" defer data-t3-graph></script>`;
const BLOCK = 4 * 1024 * 1024;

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
  const dir = node(archive.header, `${CLIENT}/${MARK_DIR}`);
  return Boolean(dir && dir.files);
}

function patchedVersion(archive) {
  try {
    return readEntry(archive, `${CLIENT}/${MARK_DIR}/version.txt`).toString("utf8").trim();
  } catch {
    return null;
  }
}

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
  const engine = fs.readFileSync(path.join(HERE, "engine.js"), "utf8").replace(/\r\n/g, "\n");
  if (engine.includes("</script")) throw new Error("engine.js must not contain </script");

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

function buildFiles() {
  const inject = fs.readFileSync(path.join(HERE, "inject.js"));
  const graph = Buffer.from(buildGraphHtml(), "utf8");
  const version = crypto.createHash("sha256").update(inject).update(graph).digest("hex").slice(0, 16);
  return { inject, graph, version };
}

function patchIndexHtml(original) {
  const text = original.toString("utf8");
  if (text.includes("data-t3-graph")) throw new Error("index.html already carries the T3 Graph tag; build from the original archive");
  const at = text.lastIndexOf("</head>");
  if (at < 0) throw new Error("index.html has no </head>");
  return Buffer.from(`${text.slice(0, at)}    ${SCRIPT_TAG}\n  ${text.slice(at)}`, "utf8");
}

// ---------------------------------------------------------------------------
// Build

function originalArchive() {
  const current = readArchive(ASAR);
  if (!isPatched(current)) return current;
  if (!fs.existsSync(BACKUP)) throw new Error(`${APP.archive} is patched but the original backup is missing`);
  const backup = readArchive(BACKUP);
  if (isPatched(backup)) throw new Error("the backup is patched too; reinstall T3 Code to get a clean copy");
  return backup;
}

function fingerprint(file) {
  const st = fs.statSync(file);
  return `${st.size}:${st.mtimeMs}`;
}

async function build(target) {
  const source = originalArchive();
  const files = buildFiles();
  const header = structuredClone(source.header);
  const client = node(header, CLIENT);
  if (!client || !client.files || !client.files["index.html"]) throw new Error(`${CLIENT}/index.html is missing from ${source.file}`);

  const indexHtml = patchIndexHtml(readEntry(source, `${CLIENT}/index.html`));
  const added = [
    { buffer: indexHtml, set: (entry) => (client.files["index.html"] = entry) },
    { buffer: files.inject, set: (entry) => (dir.files["inject.js"] = entry) },
    { buffer: files.graph, set: (entry) => (dir.files["graph.html"] = entry) },
    { buffer: Buffer.from(files.version + "\n"), set: (entry) => (dir.files["version.txt"] = entry) },
  ];
  const dir = { files: {} };
  client.files[MARK_DIR] = dir;

  let offset = source.dataSize;
  for (const a of added) {
    a.set({ size: a.buffer.length, offset: String(offset), integrity: integrity(a.buffer) });
    offset += a.buffer.length;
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
    for (const a of added) fs.writeSync(out, a.buffer);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(out);
  }
  verify(tmp, source, files.version);
  fs.renameSync(tmp, target);
  return { version: files.version, source: source.file, sourceFingerprint: fingerprint(source.file) };
}

// Every original file must read back byte for byte (its integrity hash), and ours must match.
function verify(file, source, version) {
  const built = readArchive(file);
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
  const sourceCount = (() => {
    let c = 0;
    const walk = (n) => {
      for (const e of Object.values(n.files || {})) {
        if (e.files) walk(e);
        else if (!e.unpacked && !e.link) c++;
      }
    };
    walk(source.header);
    return c;
  })();
  if (checked !== sourceCount + 3) throw new Error(`verify: expected ${sourceCount + 3} files, read ${checked}`);
  if (patchedVersion(built) !== version) throw new Error("verify: version marker mismatch");
  if (!readEntry(built, `${CLIENT}/index.html`).toString("utf8").includes(SCRIPT_TAG)) throw new Error("verify: index.html lacks the script tag");
  log(`Verified ${checked} files in ${path.basename(file)} (T3 Graph ${version}).`);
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
        log(`Waiting for T3 Code to close (pids ${pids.join(", ")}). Quit T3 Code and it reopens with T3 Graph built in.`);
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
  const aside = keepAs ?? `${ASAR}.t3graph-old-${Date.now()}`;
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

async function main() {
  if (!fs.existsSync(ASAR)) fail(`T3 Code isn't installed at ${APP_DIR} (set T3CODE_APP_DIR to its ${IS_MAC ? ".app" : "install folder"})`);

  if (command === "status") {
    const current = readArchive(ASAR);
    const files = buildFiles();
    console.log(`T3 Code:        ${APP_DIR}`);
    console.log(`${APP.archive.padEnd(15)} ${isPatched(current) ? `has T3 Graph ${patchedVersion(current)}` : "original (no T3 Graph)"}`);
    console.log(`this build:     T3 Graph ${files.version}${isPatched(current) && patchedVersion(current) === files.version ? " (installed)" : ""}`);
    console.log(`backup:         ${fs.existsSync(BACKUP) ? BACKUP : "none"}`);
    console.log(`staged:         ${fs.existsSync(STAGED) ? STAGED : "none"}`);
    console.log(`T3 Code open:   ${runningT3().length ? "yes" : "no"}`);
    return;
  }

  if (command === "build") {
    const result = await build(STAGED);
    log(`Built ${STAGED} from ${path.basename(result.source)}. Nothing installed yet; run "node patch.mjs apply".`);
    return;
  }

  if (command === "apply") {
    const current = readArchive(ASAR);
    const files = buildFiles();
    if (isPatched(current) && patchedVersion(current) === files.version) {
      log(`T3 Graph ${files.version} is already installed.`);
      if (fs.existsSync(STAGED)) fs.rmSync(STAGED, { force: true });
      return;
    }
    let built = await build(STAGED);
    log(`Staged T3 Graph ${built.version}.`);
    if (runningT3().length) {
      if (!flags.has("--wait")) fail("T3 Code is open. Quit it first, or run with --wait.");
      await waitForExit();
    }
    // T3 Code may have updated itself while it closed: rebuild from the new files if so.
    if (fingerprint(built.source) !== built.sourceFingerprint || (!isPatched(readArchive(ASAR)) && built.source !== ASAR)) {
      log("T3 Code's files changed while waiting; rebuilding.");
      built = await build(STAGED);
    }
    // The original goes to the backup; an older T3 Graph build is simply replaced.
    await swapIn(STAGED, isPatched(readArchive(ASAR)) ? null : BACKUP);
    log(`Installed T3 Graph ${built.version} into T3 Code. Original saved as ${path.basename(BACKUP)}.`);
    if (flags.has("--relaunch")) relaunch();
    return;
  }

  if (command === "restore") {
    if (!fs.existsSync(BACKUP)) fail("No backup to restore.");
    if (isPatched(readArchive(BACKUP))) fail("The backup is patched; reinstall T3 Code instead.");
    if (runningT3().length) {
      if (!flags.has("--wait")) fail("T3 Code is open. Quit it first, or run with --wait.");
      await waitForExit();
    }
    // An unpatched archive here means T3 Code updated itself; keep it aside rather than delete it.
    await swapIn(BACKUP, isPatched(readArchive(ASAR)) ? null : `${ASAR}.unexpected-${Date.now()}`);
    if (fs.existsSync(STAGED)) fs.rmSync(STAGED, { force: true });
    log(`Restored the original ${APP.archive}. T3 Graph is removed from T3 Code.`);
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
