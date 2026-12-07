// Where T3 Manager keeps its data.
//
// This computer's own data lives in ~/.t3-manager (or T3_MANAGER_HOME, or --home):
//   config.json        settings for this computer (summaries, agents, connection, shared folder)
//   computer.json      this computer's id and name
//   token              T3 Code read-only token for this computer's T3 Code
//   manager.log        output when T3 Code starts T3 Manager
//
// Studio data lives in the shared folder when one is set (a folder OneDrive, Dropbox, Google Drive
// or iCloud keeps the same on every computer), and next to the local data otherwise:
//   games/<id>.json        per-game settings you change in the app (name, stage, hidden, kind)
//   assignments/<id>.json  which role works on which game, on which computer, on what schedule
//   roles/<id>/            ROLE.md (the job) and shelf/ (the research the role reads every run)
//   notes/<game>.md        notes you or another assistant keep about a game
//   runs/<id>.json         one record per agent run, with its report
//   cache/threads/         thread summaries, written by the computer the thread ran on
//   cache/games/           game summaries
//   computers/<id>/        what each computer's T3 Code has: its projects, threads and documents
//
// Every computer writes only its own files in computers/, and every other file is one record, so
// two computers never rewrite the same file at the same time.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { readJson, writeJson, log, IS_WINDOWS, IS_MAC } from "./util.mjs";

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_CONFIG = {
  port: 7788,
  sharedFolder: null, // studio data shared between computers; the local data folder when empty
  t3: {
    url: null, // T3 Code server address; read from ~/.t3/userdata/server-runtime.json when empty
    home: null, // T3 Code home folder; T3CODE_HOME or ~/.t3 when empty
    cli: null, // path to the t3 CLI; found automatically when empty
  },
  summaries: {
    enabled: true,
    // "claude" runs `claude -p`, "codex" runs `codex exec`, "command" runs summaries.command.
    engine: "claude",
    threadModel: "haiku",
    gameModel: "sonnet",
    command: null, // for engine "command": a program that reads the prompt on stdin and prints the reply
    env: {}, // extra environment for the summary command, such as {"CLAUDE_CONFIG_DIR": "..."}
    concurrency: 2,
    gameRefreshMinutes: 20,
  },
  agents: {
    enabled: true,
    maxConcurrentRuns: 2,
    missedRunGraceHours: 6, // a run missed while T3 Manager was closed still starts if it is this recent
    runTimeoutHours: 6,
  },
  claudeConfigDirs: [], // extra Claude Code config folders to read project memory from
  newGameFolder: null, // where New game makes folders; the home folder when empty
};

const SHARED_DIRS = ["games", "assignments", "roles", "notes", "runs", "cache/threads", "cache/games", "computers"];

// Folders that sync services keep the same on every computer, as places to put the shared folder.
export function syncedFolderSuggestions() {
  const home = os.homedir();
  const found = [];
  const add = (label, root) => {
    if (root && fs.existsSync(root) && !found.some((f) => f.root === root)) found.push({ label, root, folder: path.join(root, "T3 Manager") });
  };
  if (IS_WINDOWS) {
    add("OneDrive", process.env.OneDriveConsumer);
    add("OneDrive", process.env.OneDrive);
    add("OneDrive (work or school)", process.env.OneDriveCommercial);
  }
  if (IS_MAC) {
    const cloud = path.join(home, "Library", "CloudStorage");
    try {
      for (const name of fs.readdirSync(cloud)) {
        const label = name.startsWith("OneDrive") ? "OneDrive" : name.startsWith("GoogleDrive") ? "Google Drive" : name.startsWith("Dropbox") ? "Dropbox" : name.startsWith("iCloud") ? "iCloud Drive" : name;
        add(label, name.startsWith("GoogleDrive") ? path.join(cloud, name, "My Drive") : path.join(cloud, name));
      }
    } catch {
      // no CloudStorage folder
    }
    add("iCloud Drive", path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs"));
  }
  try {
    for (const name of fs.readdirSync(home)) {
      if (/^OneDrive\b/i.test(name)) add("OneDrive", path.join(home, name));
      if (/^Dropbox\b/i.test(name)) add("Dropbox", path.join(home, name));
      if (/^Google Drive$/i.test(name)) add("Google Drive", path.join(home, name));
      if (/^iCloudDrive$/i.test(name)) add("iCloud Drive", path.join(home, name));
    }
  } catch {
    // unreadable home
  }
  if (IS_WINDOWS) for (const drive of ["G:", "H:", "I:"]) add("Google Drive", path.join(`${drive}\\`, "My Drive"));
  return found;
}

// Copies every file under `from` that `to` doesn't have yet. Existing files in `to` win.
function mergeInto(from, to) {
  if (!fs.existsSync(from) || path.resolve(from) === path.resolve(to)) return 0;
  let copied = 0;
  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(from, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const r = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(r);
      else if (entry.isFile() && !entry.name.endsWith(".tmp") && !fs.existsSync(path.join(to, r))) {
        fs.mkdirSync(path.dirname(path.join(to, r)), { recursive: true });
        fs.copyFileSync(path.join(from, r), path.join(to, r));
        copied++;
      }
    }
  };
  for (const dir of SHARED_DIRS) if (dir !== "computers") walk(dir);
  return copied;
}

// Reads every record in a folder of <id>.json files. A sync service's conflict copy
// ("dig-woods-pc.json") carries the same id inside it; the newest copy of each id wins.
function readRecords(dir) {
  const byId = new Map();
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const record = readJson(file, null);
    if (!record || typeof record !== "object" || !record.id) continue;
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      // gone since the listing
    }
    const prev = byId.get(record.id);
    if (!prev || mtime > prev.mtime) byId.set(record.id, { record, mtime });
  }
  return [...byId.values()].map((v) => v.record);
}

const fileName = (id) => `${String(id).replace(/[^\w.-]+/g, "_")}.json`;

export function createStore(homeArg) {
  const home = path.resolve(homeArg || process.env.T3_MANAGER_HOME || path.join(os.homedir(), ".t3-manager"));
  const local = (...parts) => path.join(home, ...parts);
  fs.mkdirSync(home, { recursive: true });

  const merge = (base, over) => {
    const out = { ...base };
    for (const [k, v] of Object.entries(over || {})) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" ? merge(base[k], v) : v;
    }
    return out;
  };

  let config = merge(DEFAULT_CONFIG, readJson(local("config.json"), {}));
  if (!fs.existsSync(local("config.json"))) writeJson(local("config.json"), config);

  // This computer: a random id made once, and a name (the computer's own name unless renamed).
  // A data folder copied over from another computer gets a new id, so the two never share one.
  let computer = readJson(local("computer.json"), null);
  if (!computer?.id || (computer.host && computer.host !== os.hostname())) {
    computer = { id: crypto.randomBytes(5).toString("hex"), name: os.hostname(), host: os.hostname() };
    writeJson(local("computer.json"), computer);
  } else if (!computer.host) {
    computer = { ...computer, host: os.hostname() };
    writeJson(local("computer.json"), computer);
  }
  const self = () => ({ id: computer.id, name: computer.name || os.hostname(), platform: process.platform });

  const sharedRoot = () => (config.sharedFolder ? path.resolve(config.sharedFolder) : home);
  const p = (...parts) => path.join(sharedRoot(), ...parts);

  function prepareShared() {
    for (const dir of SHARED_DIRS) fs.mkdirSync(p(dir), { recursive: true });
    fs.mkdirSync(p("computers", computer.id), { recursive: true });
    // First run anywhere: copy the example roles in so there is something to assign.
    const bundledRoles = path.join(APP_DIR, "roles");
    if (fs.readdirSync(p("roles")).length === 0 && fs.existsSync(bundledRoles)) {
      fs.cpSync(bundledRoles, p("roles"), { recursive: true });
      log(`Copied the example roles into ${p("roles")}.`);
    }
  }
  try {
    prepareShared();
  } catch (error) {
    log(`The shared folder ${sharedRoot()} isn't usable (${error.message}); using ${home} until it is.`);
    config = { ...config, sharedFolder: null };
    prepareShared();
  }

  return {
    home,
    path: p,
    local,
    get shared() {
      return sharedRoot();
    },
    get config() {
      return config;
    },
    get computer() {
      return self();
    },
    saveConfig(patch) {
      const { sharedFolder, ...rest } = patch ?? {};
      config = merge(config, rest);
      writeJson(local("config.json"), config);
      return config;
    },
    renameComputer(name) {
      computer = { ...computer, name: String(name || "").trim() || os.hostname() };
      writeJson(local("computer.json"), computer);
      return self();
    },
    // Points the studio data at another folder. What this computer has that the folder lacks is
    // copied in first; what the folder already has (from other computers) stays as it is.
    setSharedFolder(folder) {
      const target = folder ? path.resolve(String(folder)) : home;
      if (folder && !path.isAbsolute(String(folder))) throw new Error("Give the shared folder's full path.");
      fs.mkdirSync(target, { recursive: true });
      const copied = mergeInto(sharedRoot(), target);
      config = { ...config, sharedFolder: folder ? target : null };
      writeJson(local("config.json"), config);
      prepareShared();
      log(`Studio data is in ${sharedRoot()}${copied ? ` (copied ${copied} files from this computer)` : ""}.`);
      return { folder: sharedRoot(), copied };
    },

    // Per-game settings: { [gameId]: { name, stage, hidden, kind } }
    games() {
      const out = {};
      for (const r of readRecords(p("games"))) {
        const { id, ...settings } = r;
        out[id] = settings;
      }
      return out;
    },
    saveGame(id, settings) {
      const clean = Object.fromEntries(Object.entries(settings ?? {}).filter(([, v]) => v != null && v !== "" && v !== false));
      const file = p("games", fileName(id));
      if (Object.keys(clean).length === 0) fs.rmSync(file, { force: true });
      else writeJson(file, { id, ...clean });
    },

    assignments: () => readRecords(p("assignments")),
    saveAssignment: (a) => writeJson(p("assignments", fileName(a.id)), a),
    deleteAssignment: (id) => fs.rmSync(p("assignments", fileName(id)), { force: true }),
  };
}
