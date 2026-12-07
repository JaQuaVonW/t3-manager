#!/usr/bin/env node
// T3 Manager: a studio view over T3 Code. Every project is a game with a plain-English history of
// what its agents did, a progress sheet and its memory. Roles (Advertiser, Analyst, ...) work on
// games on a schedule as T3 Code threads. Several computers can share one studio through a synced
// folder: each shows the games and threads of all of them.
//
// Serves http://127.0.0.1:7788. No dependencies. Needs Node 18 or newer.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createStore, APP_DIR } from "./lib/store.mjs";
import { createComputers } from "./lib/computers.mjs";
import { createSorter } from "./lib/sorter.mjs";
import { createGitSync } from "./lib/gitsync.mjs";
import { createT3 } from "./lib/t3.mjs";
import { createLlm } from "./lib/llm.mjs";
import { createDigest } from "./lib/digest.mjs";
import { createAgents } from "./lib/agents.mjs";
import { fromShell, gitRemote, buildGames, organizeGames, scanFolder, claudeConfigDirs, claudeMemory, notesFile, gatherContext } from "./lib/games.mjs";
import { IS_WINDOWS, IS_MAC, log, sleep, readText, readJson, safeName } from "./lib/util.mjs";
import { installStartup, removeStartup } from "./lib/startup.mjs";

const VERSION = readJson(path.join(APP_DIR, "package.json"), {}).version ?? "0.0.0";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else out[key] = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`T3 Manager ${VERSION}

Usage: node server.mjs [options]

  --open               Open T3 Manager in your browser
  --check              Connect to T3 Code once, print the games it sees, and exit
  --demo               Run with made-up games and agents (no T3 Code needed)
  --port <n>           Port for the page (default 7788)
  --home <folder>      Data folder (default T3_MANAGER_HOME or ~/.t3-manager)
  --url <address>      T3 Code server address, such as http://127.0.0.1:3773
  --token <token>      Use this T3 Code token instead of the saved one
  --parent <pid>       Exit when that process exits (T3 Code starts T3 Manager this way)
  --install-startup    Start T3 Manager in the background when you sign in, then exit
  --remove-startup     Stop starting it at sign-in, then exit
`);
  process.exit(0);
}

if (args["install-startup"] || args["remove-startup"]) {
  const result = args["install-startup"] ? installStartup({ home: args.home }) : removeStartup();
  console.log(result);
  process.exit(0);
}

const DEMO = Boolean(args.demo);
const store = createStore(args.home ?? (DEMO ? path.join(os.tmpdir(), "t3-manager-demo") : null));
const PORT = Number(args.port ?? process.env.T3_MANAGER_PORT ?? store.config.port ?? 7788);

let t3;
let llm;
if (DEMO) {
  const demo = await import("./lib/demo.mjs");
  ({ t3, llm } = demo.createDemo(store));
} else {
  t3 = createT3(store, { url: typeof args.url === "string" ? args.url : null, token: typeof args.token === "string" ? args.token : null });
  llm = createLlm(store);
}

// ---------------------------------------------------------------------------
// Live state

const computers = createComputers({ store });
const live = { shell: null, local: null, projects: [], games: [], lastShellAt: 0 };
const scanCache = new Map(); // gameId -> { at, scan, memory, context }
let memoryDirs = claudeConfigDirs(store.config.claudeConfigDirs);

// Documents, memory and git remote of this computer's game folders. Only this computer can read them.
function getScan(game, { fresh = false } = {}) {
  const root = game.localRoot ?? null;
  const cached = scanCache.get(game.id);
  if (!fresh && cached && Date.now() - cached.at < 60_000 && cached.root === root) return cached;
  const scan = scanFolder(root);
  const memory = claudeMemory(root, memoryDirs);
  const context = gatherContext(store, game, scan, memory);
  const entry = { at: Date.now(), root, scan, memory, context };
  scanCache.set(game.id, entry);
  return entry;
}

// What the other computers get to see of each local project folder. Rescanned every five minutes.
const folderCache = new Map(); // root -> { at, info }
function folderInfo(root) {
  if (!root) return { gitRemote: null, docs: [], manifest: null, memory: [] };
  const hit = folderCache.get(root);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.info;
  const scan = scanFolder(root);
  const info = {
    gitRemote: gitRemote(root),
    docs: scan.docs.slice(0, 120).map(({ rel, kind, title, size, modifiedAt }) => ({ rel, kind, title, size, modifiedAt })),
    manifest: scan.manifest,
    memory: claudeMemory(root, memoryDirs).map(({ account, name, modifiedAt }) => ({ account, name, modifiedAt })),
  };
  folderCache.set(root, { at: Date.now(), info });
  return info;
}

const getGames = () => live.games;
const others = () => computers.others();

const digest = createDigest({ store, t3, llm, getGames, scanGame: (game) => getScan(game) });
const agents = createAgents({
  store,
  t3,
  getGames,
  getGameSheet: (id) => digest.gameDigest(id),
  getScan: (game) => getScan(game).scan,
  defaultComputerFor,
});

const sorter = createSorter({ store, t3, getGames });
const gitsync = createGitSync({ store, onSynced: () => rebuild() });

// A new assignment runs here when the game is in this computer's T3 Code, and otherwise on the
// computer that has it and was on most recently.
function defaultComputerFor(gameId) {
  const game = live.games.find((g) => g.id === gameId);
  if (!game || game.local) return store.computer.id;
  const seen = new Map(others().map((o) => [o.id, o.seenAt]));
  const place = [...(game.places ?? [])].sort((a, b) => (seen.get(b.computerId) ?? 0) - (seen.get(a.computerId) ?? 0))[0];
  return place?.computerId ?? store.computer.id;
}

// One computer keeps each game's sheet: of the computers that are on, the one with the game's
// latest thread, then one that has the game's project, then the lowest id.
function sheetBuilder(game) {
  const candidates = new Map();
  const add = (id, activity, hasProject) => {
    const c = candidates.get(id) ?? { id, activity: 0, hasProject: false };
    c.activity = Math.max(c.activity, activity);
    c.hasProject ||= hasProject;
    candidates.set(id, c);
  };
  for (const p of game.places ?? []) add(p.computerId, 0, true);
  for (const t of game.threads) if (t.computerId) add(t.computerId, t.updatedAt, false);
  const online = new Set([store.computer.id, ...others().filter((o) => o.online).map((o) => o.id)]);
  const ranked = [...candidates.values()].filter((c) => online.has(c.id)).sort((a, b) => b.activity - a.activity || Number(b.hasProject) - Number(a.hasProject) || a.id.localeCompare(b.id));
  return ranked[0]?.id ?? store.computer.id;
}
const buildsSheet = (game) => sheetBuilder(game) === store.computer.id;

// This computer's T3 Code plus every other computer's last snapshot, merged into games, other
// projects and games found in threads.
function rebuild() {
  const saved = store.games();
  // An id keeps naming a game once something is stored under it.
  const assigned = new Set(agents.assignments().map((a) => a.gameId));
  const hasData = (id) => Boolean(saved[id] || assigned.has(id) || fs.existsSync(store.path("notes", `${id}.md`)) || fs.existsSync(store.path("cache", "games", `${safeName(id)}.json`)));
  const sources = [];
  if (live.local) sources.push({ computer: store.computer, local: true, ...live.local });
  for (const o of others()) {
    sources.push({ computer: { id: o.id, name: o.name }, local: false, projects: o.snapshot.projects ?? [], threads: o.snapshot.threads ?? [] });
  }
  live.projects = buildGames(sources, saved, { hasData });
  live.games = organizeGames(live.projects, { saved, threadDigest: digest.threadDigest, gameDigest: digest.gameDigest });
}

function publishSnapshot() {
  if (!live.local) return;
  try {
    computers.publish({
      projects: live.local.projects.map((p) => (p.scratch ? p : { ...p, ...folderInfo(p.root), gitRemote: p.gitRemote ?? folderInfo(p.root).gitRemote })),
      threads: live.local.threads,
    });
  } catch (error) {
    log(`Couldn't write this computer's snapshot to the shared folder: ${error.message}`);
  }
}

const reportsFor = (gameId) => agents.listRuns({ gameId, limit: 12 }).filter((r) => r.status === "completed" && r.report);

function progressOf(sheet) {
  const items = sheet?.progress ?? [];
  const done = items.filter((p) => p.state === "done").length;
  const doing = items.filter((p) => p.state === "in_progress").length;
  return { done, doing, total: items.length, pct: items.length ? Math.round(((done + doing * 0.5) / items.length) * 100) : null };
}

async function pollLoop() {
  let lastDigestAt = 0;
  let lastGameIds = "";
  while (true) {
    let ok = false;
    try {
      const shell = await t3.shell();
      live.shell = shell;
      const local = fromShell(shell, { scratchRoots: t3.scratchRoots() });
      for (const p of local.projects) if (!p.scratch && !p.gitRemote) p.gitRemote = folderInfo(p.root).gitRemote;
      live.local = local;
      live.lastShellAt = Date.now();
      ok = true;
    } catch {
      // the last known games stay on screen; the other computers' still update
    }
    try {
      rebuild();
      if (ok) {
        publishSnapshot();
        await agents.reconcile(live.shell);
        await sorter.tick();
      }
      // Summaries catch up every minute, and right away when a game appears (a new project, or a
      // game found in threads).
      const gameIds = live.games.map((g) => g.id).sort().join("|");
      if (Date.now() - lastDigestAt > 60_000 || gameIds !== lastGameIds) {
        lastDigestAt = Date.now();
        lastGameIds = gameIds;
        digest.refresh(live.games, { reportsFor, buildsSheet });
      }
    } catch (error) {
      log(`Update failed: ${error.message}`);
    }
    await sleep(ok ? 4000 : 5000);
  }
}

function schedulerLoop() {
  setInterval(() => agents.tick().catch((error) => log(`Scheduler: ${error.message}`)), 20_000);
  setTimeout(() => agents.tick().catch(() => {}), 3000);
}

// ---------------------------------------------------------------------------
// Views for the page

function gameCard(game) {
  const sheet = digest.gameDigest(game.id);
  const summarized = game.threads.filter((t) => digest.threadDigest(t.id)).length;
  const myAssignments = agents.assignments().filter((a) => a.gameId === game.id);
  const next = agents.upcoming().find((u) => myAssignments.some((a) => a.id === u.assignmentId));
  return {
    id: game.id,
    title: game.title,
    t3Title: game.t3Title,
    root: game.localRoot ?? game.root,
    hidden: game.hidden,
    stage: game.stage || sheet?.stage || null,
    stageSetByOwner: Boolean(game.stage),
    kind: game.kind,
    kindSetByOwner: Boolean(game.kindSetByOwner),
    auto: Boolean(game.auto),
    loose: Boolean(game.loose),
    canAssign: !game.auto && !game.loose,
    local: Boolean(game.local),
    places: game.places ?? [],
    routed: game.threads.filter((t) => t.fromProject).length,
    pitch: sheet?.pitch ?? null,
    progress: progressOf(sheet),
    sheetStatus: sheet || game.loose ? null : sheetStatusOf(game),
    working: game.working,
    needsYou: game.needsYou,
    threadCount: game.threads.length,
    summarized,
    lastActivity: game.lastActivity,
    sheetAt: sheet?.at ?? null,
    assignmentCount: myAssignments.length,
    nextRunAt: next?.at ?? null,
  };
}

// Where a missing sheet stands: waiting on threads, queued, being written, failed, or kept by
// another computer.
function sheetStatusOf(game) {
  const here = digest.sheetStatus(game.id);
  if (here) return here;
  const builder = sheetBuilder(game);
  return builder === store.computer.id ? null : { state: "elsewhere", computer: computers.nameOf(builder) };
}

function assignmentView(a) {
  const role = agents.readRole(a.roleId);
  const game = live.games.find((g) => g.id === a.gameId);
  const lastRun = a.lastRunId ? agents.getRun(a.lastRunId) : null;
  return {
    ...a,
    roleName: role?.name ?? a.roleId,
    roleColor: role?.color ?? null,
    gameTitle: game?.title ?? "(game not in T3 Code)",
    scheduleText: agents.describeSchedule(a.schedule),
    computerName: computers.nameOf(a.computer ?? store.computer.id) ?? "a computer that left the folder",
    runsHere: (a.computer ?? store.computer.id) === store.computer.id,
    nextRunAt: a.enabled && a.schedule.type !== "manual" ? agents.nextSlot(a.schedule, a.lastSlot ?? a.createdAt) : null,
    lastRun: lastRun ? runView(lastRun) : null,
  };
}

function runView(r, { full = false } = {}) {
  const { message, ...rest } = r;
  return full ? r : rest;
}

function stateView() {
  return {
    app: { name: "T3 Manager", version: VERSION, home: store.home, demo: DEMO, platform: process.platform },
    computer: store.computer,
    computers: computers.list(live.local ? { projects: live.local.projects.length, threads: live.local.threads.length } : null),
    shared: { folder: store.shared, on: Boolean(store.config.sharedFolder) },
    connection: {
      connected: Boolean(t3.conn.connected),
      origin: t3.conn.origin,
      error: t3.conn.error,
      hint: t3.conn.hint,
      lastShellAt: live.lastShellAt,
    },
    summaries: digest.status(),
    sorting: sorter.status(),
    sync: gitsync.status(),
    agents: { enabled: store.config.agents.enabled, running: agents.listRuns({ limit: 100 }).filter((r) => r.status === "running").length },
    games: live.games.map(gameCard),
    roles: agents.listRoles().map(({ body, dir, ...r }) => ({ ...r, shelfCount: r.shelf.length, shelf: undefined })),
    assignments: agents.assignments().map(assignmentView),
    runs: agents.listRuns({ limit: 40 }).map((r) => runView(r)),
  };
}

function gameView(id) {
  const game = live.games.find((g) => g.id === id);
  if (!game) return null;
  const { scan, memory } = getScan(game, { fresh: true });
  const sheet = digest.gameDigest(game.id);
  const threads = game.threads.map((t) => ({ ...t, digest: digest.threadDigest(t.id), movedFrom: sorter.movedTo(t.id) ? "No project" : null }));
  // Documents and Claude Code memory in the game's folder on other computers: names only, since
  // the files themselves are on that computer.
  const docs = scan.docs.map((d) => ({ ...d, computerName: null }));
  const memoryList = memory.map((m) => ({ path: m.path, account: m.account, name: m.name, modifiedAt: m.modifiedAt, text: m.text, computerName: null }));
  const snapshots = new Map(others().map((o) => [o.id, o.snapshot]));
  for (const place of game.places ?? []) {
    if (place.local) continue;
    const project = snapshots.get(place.computerId)?.projects?.find((p) => p.id === place.projectId);
    for (const d of project?.docs ?? []) if (!docs.some((x) => x.rel === d.rel)) docs.push({ ...d, path: null, computerName: place.computerName });
    for (const m of project?.memory ?? []) memoryList.push({ ...m, path: null, text: null, computerName: place.computerName });
  }
  return {
    ...gameCard(game),
    sheet,
    sheetBuilder: computers.nameOf(sheetBuilder(game)),
    threads,
    docs,
    manifest: scan.manifest ?? (game.places ?? []).map((p) => snapshots.get(p.computerId)?.projects?.find((x) => x.id === p.projectId)?.manifest).find(Boolean) ?? null,
    memory: memoryList,
    notes: readText(notesFile(store, game)) ?? "",
    notesPath: notesFile(store, game),
    assignments: agents.assignments().filter((a) => a.gameId === id).map(assignmentView),
    runs: agents.listRuns({ gameId: id, limit: 60 }).map((r) => runView(r)),
  };
}

// A document may be opened only if it lives in a game's folder, a Claude Code memory folder, or
// T3 Manager's own data folder.
function allowedPath(file) {
  const resolved = path.resolve(file);
  const within = (root) => root && (resolved === path.resolve(root) || resolved.startsWith(path.resolve(root) + path.sep));
  if (within(store.home) || within(store.shared)) return true;
  if (live.games.some((g) => within(g.localRoot))) return true;
  return memoryDirs.some((d) => within(path.join(d, "projects")));
}

// ---------------------------------------------------------------------------
// HTTP

function send(res, status, body, type = "application/json; charset=utf-8") {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 5_000_000) {
        reject(new Error("Body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("Body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), handler });

route("GET", "/api/ping", () => ({ app: "t3-manager", version: VERSION }));
route("GET", "/api/state", () => stateView());
route("GET", "/api/games/:id", ({ params }) => gameView(params.id) ?? { status: 404, error: "No such game." });
route("PUT", "/api/games/:id", ({ params, body }) => {
  const cur = store.games()[params.id] ?? {};
  for (const k of ["name", "stage", "hidden", "kind"]) if (k in body) cur[k] = body[k] === "" ? null : body[k];
  store.saveGame(params.id, cur);
  rebuild();
  return gameView(params.id) ?? { ok: true };
});
// New game: a folder (made if missing) added to T3 Code as a project. It shows up on the next poll.
route("POST", "/api/games", async ({ body }) => {
  const name = String(body.name || "").trim();
  if (!name) return { status: 400, error: "Name the game." };
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/[. ]+$/, "").trim();
  if (!safe) return { status: 400, error: "That name can't be a folder name." };
  const folder = path.resolve(String(body.folder || "").trim() || path.join(store.config.newGameFolder || os.homedir(), safe));
  fs.mkdirSync(folder, { recursive: true });
  const existing = live.projects.find((p) => p.localRoot && path.resolve(p.localRoot) === folder);
  if (existing) return { ok: true, folder, projectId: existing.projectId, existed: true };
  const r = await t3.cli(["project", "add", folder, "--title", name], { timeoutMs: 60_000 });
  if (r.error && !r.cli) return { status: 400, error: `Couldn't run the t3 CLI: ${r.error.message}` };
  if (r.code !== 0) return { status: 400, error: (r.stderr || r.stdout || `t3 exited ${r.code}`).trim().split(/\r?\n/).slice(-2).join(" ") };
  log(`Added ${name} to T3 Code (${folder}).`);
  return { ok: true, folder };
});
route("POST", "/api/games/:id/refresh", ({ params }) => {
  const game = live.games.find((g) => g.id === params.id);
  if (!game) return { status: 404, error: "No such game." };
  scanCache.delete(game.id);
  digest.forceGame(game, reportsFor);
  return { ok: true };
});
route("PUT", "/api/games/:id/notes", ({ params, body }) => {
  const game = live.games.find((g) => g.id === params.id);
  if (!game) return { status: 404, error: "No such game." };
  const file = notesFile(store, game);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(body.text ?? ""));
  scanCache.delete(game.id);
  return { ok: true };
});
route("GET", "/api/file", ({ query }) => {
  const file = query.get("path");
  if (!file || !allowedPath(file)) return { status: 403, error: "That file isn't in a game folder or T3 Manager's data." };
  const text = readText(file, 400_000);
  return text == null ? { status: 404, error: "Can't read that file." } : { path: file, text };
});

route("GET", "/api/roles/:id", ({ params }) => agents.readRole(params.id) ?? { status: 404, error: "No such role." });
route("POST", "/api/roles", ({ body }) => agents.saveRole(null, body));
route("PUT", "/api/roles/:id", ({ params, body }) => agents.saveRole(params.id, body));
route("DELETE", "/api/roles/:id", ({ params }) => (agents.deleteRole(params.id), { ok: true }));
route("GET", "/api/roles/:id/shelf/:name", ({ params }) => ({ name: params.name, text: agents.readShelf(params.id, decodeURIComponent(params.name)) ?? "" }));
route("PUT", "/api/roles/:id/shelf/:name", ({ params, body }) => (agents.saveShelf(params.id, decodeURIComponent(params.name), body.text), agents.readRole(params.id)));
route("DELETE", "/api/roles/:id/shelf/:name", ({ params }) => (agents.deleteShelf(params.id, decodeURIComponent(params.name)), agents.readRole(params.id)));

route("POST", "/api/assignments", ({ body }) => assignmentView(agents.saveAssignment(body)));
route("PUT", "/api/assignments/:id", ({ params, body }) => assignmentView(agents.saveAssignment({ ...body, id: params.id })));
route("DELETE", "/api/assignments/:id", ({ params }) => (agents.deleteAssignment(params.id), { ok: true }));
route("POST", "/api/assignments/:id/run", async ({ params }) => runView(await agents.startRun(params.id, "manual")));
route("GET", "/api/runs/:id", ({ params }) => agents.getRun(params.id) ?? { status: 404, error: "No such run." });

const settingsView = () => ({
  config: store.config,
  home: store.home,
  memoryDirs,
  computer: store.computer,
  shared: { folder: store.shared, on: Boolean(store.config.sharedFolder || store.config.sync?.repo) },
  sync: gitsync.status(),
  computers: computers.list(live.local ? { projects: live.local.projects.length, threads: live.local.threads.length } : null),
});
route("GET", "/api/settings", () => settingsView());
route("PUT", "/api/settings", async ({ body }) => {
  const { computerName, sharedFolder, syncRepo, ...rest } = body ?? {};
  if (typeof computerName === "string" && computerName.trim() !== store.computer.name) store.renameComputer(computerName);
  if (typeof syncRepo === "string" || syncRepo === null) {
    const wanted = String(syncRepo ?? "").trim();
    if (wanted !== (store.config.sync?.repo ?? "")) {
      if (wanted) await gitsync.setup(wanted);
      else await gitsync.stop();
    }
  } else if (sharedFolder !== undefined) {
    const wanted = String(sharedFolder ?? "").trim();
    const current = store.config.sharedFolder ?? "";
    if (path.resolve(wanted || store.home) !== path.resolve(current || store.home)) store.setSharedFolder(wanted || null);
  }
  const config = store.saveConfig(rest);
  memoryDirs = claudeConfigDirs(config.claudeConfigDirs);
  scanCache.clear();
  folderCache.clear();
  publishSnapshot();
  rebuild();
  digest.pump();
  return settingsView();
});
route("POST", "/api/sync", async () => (await gitsync.sync({ interactive: true }), gitsync.status()));
route("DELETE", "/api/computers/:id", ({ params }) => (computers.forget(params.id), rebuild(), { ok: true }));

const PAGE = path.join(APP_DIR, "public", "index.html");

const server = http.createServer(async (req, res) => {
  // Only this computer, and only pages served by T3 Manager itself.
  const host = String(req.headers.host || "");
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(host)) return send(res, 403, { error: "Bad host." });
  const url = new URL(req.url, `http://${host}`);
  if (req.method !== "GET" && req.headers["x-t3-manager"] !== "1") return send(res, 403, { error: "Missing request header." });

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      return send(res, 200, fs.readFileSync(PAGE), "text/html; charset=utf-8");
    } catch {
      return send(res, 500, "index.html is missing", "text/plain");
    }
  }
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(url.pathname);
    if (!m) continue;
    try {
      const body = req.method === "GET" ? {} : await readBody(req);
      const result = await r.handler({ params: m.groups ?? {}, query: url.searchParams, body });
      if (req.method !== "GET") gitsync.soon();
      if (result && typeof result === "object" && "status" in result && "error" in result && Object.keys(result).length === 2) {
        return send(res, result.status, { error: result.error });
      }
      return send(res, 200, result ?? { ok: true });
    } catch (error) {
      return send(res, 400, { error: error.message });
    }
  }
  send(res, 404, { error: "Not found." });
});

function openBrowser(address) {
  const command = IS_WINDOWS ? "cmd" : IS_MAC ? "open" : "xdg-open";
  const commandArgs = IS_WINDOWS ? ["/c", "start", "", address] : [address];
  try {
    spawn(command, commandArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // the address is printed anyway
  }
}

async function runCheck() {
  console.log(`T3 Manager ${VERSION} check`);
  console.log(`Data folder:  ${store.home}`);
  console.log(`Studio data:  ${store.shared}${store.config.sync?.repo ? ` (syncs through ${store.config.sync.repo})` : store.config.sharedFolder ? " (shared folder)" : ""}`);
  console.log(`Computer:     ${store.computer.name}${computers.others().length ? `, sharing with ${computers.others().map((o) => o.name).join(", ")}` : ""}`);
  try {
    const shell = await t3.shell();
    const games = buildGames([{ computer: store.computer, local: true, ...fromShell(shell, { scratchRoots: t3.scratchRoots() }) }], store.games());
    console.log(`T3 Code:      ${t3.conn.origin} (token from ${t3.conn.tokenSource})`);
    console.log(`Games:        ${games.length}`);
    for (const g of games.slice(0, 30)) console.log(`  ${g.title.padEnd(32)} ${String(g.threads.length).padStart(4)} threads  ${g.localRoot ?? ""}`);
    if (games[0]?.threads[0]) {
      await t3.transcript(games[0].threads[0].id);
      console.log("Transcripts:  readable");
    }
  } catch (error) {
    console.log(`T3 Code:      not connected. ${error.message}`);
    if (t3.conn.hint) console.log(`              ${t3.conn.hint}`);
    process.exitCode = 1;
  }
  console.log(`Claude Code memory folders: ${memoryDirs.length ? memoryDirs.join(", ") : "none found"}`);
  console.log(`Summaries:    ${store.config.summaries.enabled ? `${store.config.summaries.engine} (${store.config.summaries.threadModel} / ${store.config.summaries.gameModel})` : "off"}`);
  const probe = await llm.ask('Reply with exactly this JSON: {"ok": true}', { model: store.config.summaries.threadModel, timeoutMs: 120_000 });
  console.log(`Summary test: ${probe.ok ? "works" : `failed: ${probe.error}`}`);
  const cli = await t3.cli?.(["--version"], { timeoutMs: 30_000 });
  if (cli) console.log(`t3 CLI:       ${cli.cli ? `${cli.cli} ${String(cli.stdout).trim()}` : "not found (agent runs need it)"}`);
}

if (args.check) {
  await runCheck();
  process.exit();
}

// Started by T3 Code: live as long as T3 Code's server does.
const PARENT = Number(args.parent) || null;
function watchParent() {
  if (!PARENT) return;
  setInterval(() => {
    try {
      process.kill(PARENT, 0);
    } catch (error) {
      if (error.code === "EPERM") return; // alive, owned by someone else
      log("T3 Code closed; T3 Manager is stopping.");
      agents.stopAll();
      process.exit(0);
    }
  }, 5000).unref();
}

let started = false;
function startLoops() {
  if (started) return;
  started = true;
  pollLoop();
  schedulerLoop();
}

// Under T3 Code the port can still belong to the instance from T3 Code's last start, which exits
// within seconds of its T3 Code; keep trying for a minute. Another T3 Manager that stays (one
// started at sign-in) keeps serving, and this one leaves.
let bindTries = 0;
server.on("error", (error) => {
  if (error.code === "EADDRINUSE" && PARENT && ++bindTries < 30) {
    setTimeout(() => server.listen(PORT, "127.0.0.1"), 2000);
    return;
  }
  if (error.code === "EADDRINUSE") {
    const message = `Port ${PORT} is in use. Another T3 Manager may be running; open http://127.0.0.1:${PORT} or start with --port ${PORT + 1}.`;
    if (PARENT) {
      log(`${message} This copy is leaving it to that one.`);
      process.exit(0);
    }
    console.error(message);
  } else console.error(error.message);
  process.exit(1);
});

server.on("listening", () => {
  const address = `http://127.0.0.1:${PORT}`;
  log(`T3 Manager ${VERSION}${DEMO ? " (demo)" : ""} at ${address}${PARENT ? ` (started by T3 Code, pid ${PARENT})` : ""}`);
  log(`Data folder: ${store.home}`);
  startLoops();
  gitsync.start();
  if (args.open) openBrowser(address);
});

server.listen(PORT, "127.0.0.1");
watchParent();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    agents.stopAll();
    process.exit(0);
  });
}
