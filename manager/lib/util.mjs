// Small helpers shared by T3 Manager's modules. No dependencies.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

export const IS_WINDOWS = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

export function log(message) {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  console.log(`[${time}] ${message}`);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function hash(...parts) {
  const h = crypto.createHash("sha256");
  for (const part of parts) h.update(typeof part === "string" ? part : JSON.stringify(part ?? null));
  return h.digest("hex").slice(0, 16);
}

export function shortId() {
  return crypto.randomBytes(4).toString("hex");
}

export function ms(value) {
  if (value == null) return null;
  if (typeof value === "number") return value;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

// An id as a file name. Some thread ids hold ":" ("import:claudeAgent:<uuid>", "mcp:launch:<hash>"),
// which Windows doesn't allow in file names and git can't check out there, so anything but
// letters, digits, "_", "." and "-" becomes "_". UUIDs and the other plain ids keep their names.
export const safeName = (id) => String(id).replace(/[^\w.-]+/g, "_");

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const pause = (msec) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, msec);

// Writes through a temp file so a crash never leaves half a JSON file behind. Sync services
// and antivirus scanners hold files open for a moment, so the swap retries.
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(value, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      if (attempt >= 8) {
        fs.writeFileSync(file, text);
        fs.rmSync(tmp, { force: true });
        return;
      }
      pause(150);
    }
  }
}

export function readText(file, max = Infinity) {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    return text.length > max ? text.slice(0, max) + "\n…(cut)" : text;
  } catch {
    return null;
  }
}

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

// Claude Code names a project's folder under <config>/projects by replacing every character
// that is not a letter or digit with "-": C:\Users\me\DIG -> C--Users-me-DIG.
export function claudeProjectSlug(folder) {
  return String(folder).replace(/[^a-zA-Z0-9]/g, "-");
}

export function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 60) || "game";
}

export function firstLine(text, max = 140) {
  const line = String(text || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

// Pulls the first JSON object out of a model reply, with or without a ```json fence.
export function extractJson(text) {
  if (text == null) return null;
  if (typeof text === "object") return text;
  const s = String(text).trim();
  try {
    return JSON.parse(s);
  } catch {
    // keep looking
  }
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1]);
    } catch {
      // keep looking
    }
  }
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

// Runs a command with text on stdin and collects stdout/stderr. Windows .cmd/.bat files can only
// start through cmd.exe, so those get one quoted command line.
// Under T3 Code, T3 Manager runs on T3 Code's own runtime (ELECTRON_RUN_AS_NODE); the programs it
// starts get the environment without that switch.
const CHILD_ENV = (() => {
  const env = { ...process.env };
  if (process.versions.electron) delete env.ELECTRON_RUN_AS_NODE;
  return env;
})();

export function run(command, args, { input = null, env = null, cwd = null, timeoutMs = 10 * 60 * 1000, onSpawn = null } = {}) {
  return new Promise((resolve) => {
    const options = {
      cwd: cwd ?? undefined,
      env: env ? { ...CHILD_ENV, ...env } : CHILD_ENV,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    };
    let child;
    // cmd.exe reports a missing .cmd with exit code 1 rather than ENOENT; callers that try several
    // candidates need ENOENT to go on to the next one.
    const viaShell = IS_WINDOWS && /\.(cmd|bat)$/i.test(command);
    try {
      if (viaShell) {
        const quote = (a) => (/[\s"&|<>^()]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);
        child = spawn([quote(command), ...args.map(quote)].join(" "), [], { ...options, shell: true });
      } else {
        child = spawn(command, args, options);
      }
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error });
      return;
    }
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (viaShell && code === 1 && !stdout && /is not recognized as an internal or external command/i.test(stderr)) {
        resolve({ code, stdout, stderr, error: Object.assign(new Error(`${command} not found`), { code: "ENOENT" }) });
        return;
      }
      resolve({ code, stdout, stderr, error: null });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

// Lists files under a folder, breadth first, skipping heavy and hidden build folders.
const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "export", "backups", "trash", "cache", "__pycache__",
  ".venv", "venv", "Packages", "art", "audio", "models", "scenes", "snapshots", "previews", "history",
]);

export function listFiles(root, { maxDepth = 3, maxFiles = 400, match = () => true, includeHiddenDirs = [] } = {}) {
  const out = [];
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length && out.length < maxFiles) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith(".") && !includeHiddenDirs.includes(entry.name)) continue;
        queue.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && match(entry.name, full)) {
        out.push(full);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out;
}
