#!/usr/bin/env node
// T3 Manager: a studio view over T3 Code. Every project is a game with a plain-English history of
// what its agents did, a progress sheet and its memory. Roles (Advertiser, Analyst, ...) work on
// games on a schedule as T3 Code threads.
//
// Serves http://127.0.0.1:7788. No dependencies. Needs Node 18 or newer.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createStore, APP_DIR } from "./lib/store.mjs";
import { createT3 } from "./lib/t3.mjs";
import { createLlm } from "./lib/llm.mjs";
import { createDigest } from "./lib/digest.mjs";
import { createAgents } from "./lib/agents.mjs";
import { buildGames, organizeGames, scanFolder, claudeConfigDirs, claudeMemory, notesFile, gatherContext } from "./lib/games.mjs";
import { IS_WINDOWS, IS_MAC, log, sleep, readText, readJson } from "./lib/util.mjs";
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

const live = { shell: null, projects: [], games: [], lastShellAt: 0 };
const scanCache = new Map(); // gameId -> { at, scan, memory, context }
let memoryDirs = claudeConfigDirs(store.config.claudeConfigDirs);

function getScan(game, { fresh = false } = {}) {
  const cached = scanCache.get(game.id);
  if (!fresh && cached && Date.now() - cached.at < 60_000 && cached.root === game.root) return cached;
  const scan = scanFolder(game.root);
  const memory = claudeMemory(game.root, memoryDirs);
  const context = gatherContext(store, game, scan, memory);
  const entry = { at: Date.now(), root: game.root, scan, memory, context };
  scanCache.set(game.id, entry);
  return entry;
}

const getGames = () => live.games;

const digest = createDigest({ store, t3, llm, getGames, scanGame: (game) => getScan(game) });
const agents = createAgents({
  store,
  t3,
  getGames,
  getGameSheet: (id) => digest.gameDigest(id),
  getScan: (game) => getScan(game).scan,
});

// Projects straight from T3 Code, then sorted into games, other projects and games found in threads.
function rebuild() {
  if (!live.shell) return;
  const saved = store.games();
  live.projects = buildGames(live.shell, saved);
  live.games = organizeGames(live.projects, { saved, threadDigest: digest.threadDigest, gameDigest: digest.gameDigest });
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
  while (true) {
    try {
      const shell = await t3.shell();
      live.shell = shell;
      rebuild();
      live.lastShellAt = Date.now();
      await agents.reconcile(shell);
      if (Date.now() - lastDigestAt > 60_000) {
        lastDigestAt = Date.now();
        digest.refresh(live.games, { reportsFor });
      }
      await sleep(4000);
    } catch (error) {
      await sleep(5000); // the last known games stay on screen
    }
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
    root: game.root,
    hidden: game.hidden,
    stage: game.stage || sheet?.stage || null,
    stageSetByOwner: Boolean(game.stage),
    kind: game.kind,
    kindSetByOwner: Boolean(game.kindSetByOwner),
    auto: Boolean(game.auto),
    loose: Boolean(game.loose),
    canAssign: !game.auto && !game.loose,
    routed: game.threads.filter((t) => t.fromProject).length,
    pitch: sheet?.pitch ?? null,
    progress: progressOf(sheet),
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
    connection: {
      connected: Boolean(t3.conn.connected),
      origin: t3.conn.origin,
      error: t3.conn.error,
      hint: t3.conn.hint,
      lastShellAt: live.lastShellAt,
    },
    summaries: digest.status(),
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
  const threads = game.threads.map((t) => ({ ...t, digest: digest.threadDigest(t.id) }));
  return {
    ...gameCard(game),
    sheet,
    threads,
    docs: scan.docs.map(({ path: p, ...d }) => ({ ...d, path: p })),
    manifest: scan.manifest,
    memory: memory.map((m) => ({ path: m.path, account: m.account, name: m.name, modifiedAt: m.modifiedAt, text: m.text })),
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
  if (within(store.home)) return true;
  if (live.games.some((g) => within(g.root))) return true;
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
  const games = store.games();
  const cur = games[params.id] ?? {};
  for (const k of ["name", "stage", "hidden", "kind"]) if (k in body) cur[k] = body[k] === "" ? null : body[k];
  games[params.id] = cur;
  store.saveGames(games);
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
  const existing = live.projects.find((p) => p.root && path.resolve(p.root) === folder);
  if (existing) return { ok: true, folder, projectId: existing.id, existed: true };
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

route("GET", "/api/settings", () => ({ config: store.config, home: store.home, memoryDirs }));
route("PUT", "/api/settings", ({ body }) => {
  const config = store.saveConfig(body ?? {});
  memoryDirs = claudeConfigDirs(config.claudeConfigDirs);
  scanCache.clear();
  digest.pump();
  return { config, home: store.home, memoryDirs };
});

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
  try {
    const shell = await t3.shell();
    const games = buildGames(shell, store.games());
    console.log(`T3 Code:      ${t3.conn.origin} (token from ${t3.conn.tokenSource})`);
    console.log(`Games:        ${games.length}`);
    for (const g of games.slice(0, 30)) console.log(`  ${g.title.padEnd(32)} ${String(g.threads.length).padStart(4)} threads  ${g.root ?? ""}`);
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
