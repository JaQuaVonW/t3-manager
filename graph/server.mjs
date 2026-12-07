#!/usr/bin/env node
// T3 Graph: a live map of the agents running in T3 Code.
// Reads T3 Code's read-only HTTP API and serves the graph page at http://127.0.0.1:7787.
// No dependencies. Needs Node 18 or newer.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE = path.join(HERE, ".t3-graph-token");
const IS_WINDOWS = process.platform === "win32";

const SHELL_POLL_MS = 1000;
const DETAIL_MIN_INTERVAL_MS = 2500;
const DETAIL_CONCURRENCY = 4;
const RECONNECT_MS = 3000;
const DETAIL_WINDOW_MS = 15 * 60 * 1000; // threads updated within this window get detail reads
const FILE_WINDOW_MS = 30 * 60 * 1000; // file edits shown for this long
const TOOL_WINDOW_MS = 15 * 60 * 1000; // tool and integration use shown for this long
const MAX_FILES_PER_AGENT = 8;

// ---------------------------------------------------------------------------
// Arguments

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
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`T3 Graph

Usage: node server.mjs [options]

  --open             Open the graph in your browser
  --check            Test the connection to T3 Code, print what it sees, and exit
  --demo             Run with made-up agents (no T3 Code needed)
  --port <n>         Port for the graph page (default 7787)
  --url <origin>     T3 Code server address (default: read from ~/.t3/userdata/server-runtime.json)
  --token <token>    Bearer token (default: saved token, or issue one with the t3 CLI)
  --t3-home <dir>    T3 Code home folder (default: T3CODE_HOME or ~/.t3)
  --new-token        Issue a fresh read-only token even if one is saved
`);
  process.exit(0);
}

const PORT = Number(args.port ?? process.env.T3_GRAPH_PORT ?? 7787);
const DEMO = Boolean(args.demo);
const CHECK = Boolean(args.check);

// ---------------------------------------------------------------------------
// Finding T3 Code

function t3Homes() {
  const homes = [];
  if (typeof args["t3-home"] === "string") homes.push(args["t3-home"]);
  if (process.env.T3CODE_HOME) homes.push(process.env.T3CODE_HOME);
  homes.push(path.join(os.homedir(), ".t3"));
  return [...new Set(homes)];
}

function discoverOrigin() {
  if (typeof args.url === "string") return { origin: args.url.replace(/\/+$/, ""), source: "--url" };
  if (process.env.T3_URL) return { origin: process.env.T3_URL.replace(/\/+$/, ""), source: "T3_URL" };
  for (const home of t3Homes()) {
    for (const sub of ["userdata", "dev"]) {
      const file = path.join(home, sub, "server-runtime.json");
      try {
        const state = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof state.origin === "string") {
          return { origin: state.origin.replace(/\/+$/, ""), source: file };
        }
      } catch {
        // not there, try the next one
      }
    }
  }
  return { origin: "http://127.0.0.1:3773", source: "default port" };
}

function t3CliCandidates() {
  const list = [];
  if (process.env.T3_CLI) list.push(process.env.T3_CLI);
  for (const home of t3Homes()) {
    list.push(path.join(home, "bin", IS_WINDOWS ? "t3.cmd" : "t3"));
  }
  list.push(IS_WINDOWS ? "t3.cmd" : "t3");
  if (IS_WINDOWS) list.push("t3");
  return [...new Set(list)];
}

function runCli(cli, cliArgs, timeout = 90_000) {
  const options = { encoding: "utf8", timeout, windowsHide: true };
  // Windows can only start .cmd files through cmd.exe, so those get one quoted command line.
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(cli)) {
    const quote = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
    return spawnSync([quote(cli), ...cliArgs.map(quote)].join(" "), { ...options, shell: true });
  }
  return spawnSync(cli, cliArgs, options);
}

function issueTokenWithCli() {
  const attempts = [];
  for (const cli of t3CliCandidates()) {
    if (path.isAbsolute(cli) && !fs.existsSync(cli)) continue;
    const base = ["auth", "session", "issue", "--scope", "orchestration:read", "--label", "t3-graph", "--token-only"];
    for (const extra of [["--ttl", "30d"], []]) {
      const result = runCli(cli, [...base, ...extra]);
      if (result.error) {
        attempts.push(`${cli}: ${result.error.code ?? result.error.message}`);
        break; // command not runnable, skip to the next candidate
      }
      const lines = `${result.stdout ?? ""}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const token = lines.at(-1);
      if (result.status === 0 && token && !/\s/.test(token) && token.length >= 16) {
        return { token, cli };
      }
      attempts.push(`${cli} ${extra.join(" ")}: exit ${result.status}: ${(result.stderr || result.stdout || "").trim().split(/\r?\n/).at(-1) ?? ""}`);
    }
  }
  return { token: null, attempts };
}

function readSavedToken() {
  try {
    const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

function saveToken(token) {
  try {
    fs.writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
  } catch (error) {
    log(`Could not save the token to ${TOKEN_FILE}: ${error.message}`);
  }
}

function forgetToken() {
  try {
    fs.unlinkSync(TOKEN_FILE);
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------
// Talking to T3 Code

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const conn = {
  origin: null,
  originSource: null,
  token: null,
  tokenSource: null,
  tokenTried: false,
};

function resolveToken({ forceNew = false } = {}) {
  if (!forceNew) {
    if (typeof args.token === "string") return { token: args.token, source: "--token" };
    if (process.env.T3_TOKEN) return { token: process.env.T3_TOKEN, source: "T3_TOKEN" };
    const saved = readSavedToken();
    if (saved && !args["new-token"]) return { token: saved, source: "saved token" };
  }
  log("Issuing a read-only token with the t3 CLI (scope orchestration:read)...");
  const issued = issueTokenWithCli();
  if (issued.token) {
    saveToken(issued.token);
    log(`Token issued with ${issued.cli} and saved to ${path.basename(TOKEN_FILE)}.`);
    return { token: issued.token, source: "t3 CLI" };
  }
  return { token: null, source: null, attempts: issued.attempts };
}

async function api(pathname) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let response;
  try {
    response = await fetch(`${conn.origin}${pathname}`, {
      headers: {
        authorization: `Bearer ${conn.token}`,
        "x-t3-orchestration-protocol": "2",
        accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (error) {
    const reason = error.name === "AbortError" ? "timed out" : (error.cause?.code ?? error.message);
    throw new ApiError(`Can't reach T3 Code at ${conn.origin} (${reason})`, 0);
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  if (!response.ok) {
    let detail = text.slice(0, 300);
    try {
      const body = JSON.parse(text);
      detail = body.reason ?? body.message ?? body._tag ?? detail;
    } catch {
      // keep text
    }
    throw new ApiError(`T3 Code answered ${response.status} for ${pathname.split("?")[0]}: ${detail}`, response.status, text);
  }
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// Turning T3 data into the graph model

const PROVIDER_LABELS = {
  claude: "Claude",
  claudeagent: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
  grok: "Grok",
  pi: "Pi",
  antigravity: "Antigravity",
  kiro: "Kiro",
  fx: "fx",
  muse: "Muse",
};

function providerFamily(instanceId) {
  const id = String(instanceId ?? "").toLowerCase();
  for (const key of Object.keys(PROVIDER_LABELS)) {
    if (id === key || id.startsWith(`${key}-`) || id.startsWith(`${key}_`) || id.startsWith(key)) return key;
  }
  return id || "agent";
}

function providerLabel(instanceId) {
  const family = providerFamily(instanceId);
  return PROVIDER_LABELS[family] ?? String(instanceId ?? "Agent");
}

function prettyModel(slug) {
  if (!slug) return null;
  let s = String(slug);
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(s);
  if (claude) {
    const name = claude[1][0].toUpperCase() + claude[1].slice(1);
    return `${name} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  }
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(s);
  if (gpt) {
    const suffix = gpt[2] ? ` ${gpt[2].split("-").map((p) => p[0].toUpperCase() + p.slice(1)).join(" ")}` : "";
    return `GPT-${gpt[1]}${suffix}`;
  }
  s = s.replace(/[_-]+/g, " ");
  return s.length > 28 ? `${s.slice(0, 27)}…` : s;
}

function optionValue(options, ids) {
  if (!options) return null;
  if (Array.isArray(options)) {
    for (const entry of options) {
      if (entry && ids.includes(entry.id) && entry.value != null) return String(entry.value);
    }
    return null;
  }
  for (const id of ids) {
    if (options[id] != null) return String(options[id]);
  }
  return null;
}

const EFFORT_SHORT = { minimal: "min", low: "low", medium: "med", high: "high", xhigh: "xhigh", max: "max" };

function effortLabel(selection) {
  const value = optionValue(selection?.options, ["effort", "reasoningEffort", "reasoning_effort", "thinkingEffort"]);
  if (!value) return null;
  return EFFORT_SHORT[value.toLowerCase()] ?? value;
}

const REQUEST_LABELS = {
  command: "approve a command",
  "file-read": "approve a file read",
  "file-change": "approve an edit",
  "mcp-elicitation": "answer a tool",
  permission: "grant permission",
  dynamic_tool_call: "approve a tool",
  user_input: "answer a question",
  auth_refresh: "sign in again",
};

function ms(value) {
  if (value == null) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function firstLine(text, max = 90) {
  if (!text) return null;
  const line = String(text).replace(/[`*_#>]/g, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function deriveStatus(thread) {
  const request = thread.pendingRuntimeRequest;
  if (request && request.blocking !== false) {
    return { status: "needs-you", text: `needs you: ${REQUEST_LABELS[request.kind] ?? String(request.kind).replace(/[_-]+/g, " ")}` };
  }
  const live = thread.activityRunStatus ?? null;
  const s = live ?? thread.status;
  if (s === "running") return { status: "working", text: null };
  if (s === "preparing" || s === "starting" || s === "queued") return { status: "starting", text: `${s}…` };
  if (s === "waiting") {
    return { status: "waiting", text: thread.blockedOnThreadWait ? "waiting on another agent" : "waiting on background work" };
  }
  if (s === "failed") return { status: "error", text: firstLine(thread.lastError, 80) ?? "failed" };
  if (thread.usageLimitResetAt) return { status: "error", text: "usage limit reached" };
  if (s === "interrupted" || s === "cancelled") return { status: "idle", text: "stopped" };
  return { status: "idle", text: s === "completed" ? "done" : "idle" };
}

function relativePath(file, roots) {
  const normalized = String(file).replace(/\\/g, "/");
  for (const root of roots) {
    if (!root) continue;
    const r = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return normalized.slice(r.length + 1);
  }
  return normalized;
}

function prettifyServer(name) {
  return String(name).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function integrationFor(item) {
  const src = item.toolSource;
  if (src && src.name) {
    if (src.kind === "integration") return { key: src.key ?? `mcp:${src.name.toLowerCase()}`, name: src.name, kind: "integration" };
    return { key: src.kind, name: src.name, kind: src.kind };
  }
  if (item.toolSurface === "browser") return { key: "browser", name: "Browser", kind: "browser" };
  if (item.toolSurface === "computer") return { key: "computer", name: "Computer", kind: "computer" };
  const m = typeof item.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(item.toolName) : null;
  if (m && m[1] !== "t3-code") return { key: `mcp:${m[1].toLowerCase()}`, name: prettifyServer(m[1]), kind: "integration" };
  return null;
}

function describeItem(item, roots) {
  switch (item.type) {
    case "reasoning":
      return "thinking…";
    case "assistant_message":
      return "writing…";
    case "file_change": {
      const p = item.changes?.[0]?.path ?? item.fileName;
      return p ? `editing ${path.posix.basename(relativePath(p, roots))}` : "editing files";
    }
    case "command_execution":
      return item.monitor ? "watching output" : `running ${firstLine(item.input, 48) ?? "a command"}`;
    case "file_search":
      return "searching files";
    case "web_search":
      return "searching the web";
    case "dynamic_tool": {
      const integ = integrationFor(item);
      const title = item.title ?? item.toolName ?? "a tool";
      return integ ? `${integ.name}: ${title}` : `using ${title}`;
    }
    case "subagent":
      return "starting a subagent";
    case "todo_list":
      return "planning";
    case "approval_request":
    case "user_input_request":
      return "asking you";
    default:
      return item.title ?? null;
  }
}

function summarizeDetail(snapshot, roots, now) {
  const items = Array.isArray(snapshot?.projection?.turnItems) ? snapshot.projection.turnItems : [];
  const files = new Map();
  const integrations = new Map();
  let shell = null;
  let current = null;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const at = ms(item.updatedAt) ?? ms(item.completedAt) ?? ms(item.startedAt) ?? 0;
    const running = item.status === "running" || item.status === "pending" || item.status === "waiting";
    if (running && (current === null || (item.ordinal ?? 0) >= (current.ordinal ?? 0))) current = item;
    if (item.type === "file_change" && now - at < FILE_WINDOW_MS) {
      const paths = Array.isArray(item.changes) && item.changes.length > 0 ? item.changes.map((c) => ({ p: c.path, op: c.operation })) : [{ p: item.fileName, op: "edit" }];
      for (const { p, op } of paths) {
        if (!p) continue;
        const rel = relativePath(p, roots);
        const prev = files.get(rel);
        if (!prev || prev.at <= at) {
          files.set(rel, { path: rel, op: op ?? "edit", at, running, additions: item.additions ?? null, deletions: item.deletions ?? null });
        }
      }
    }
    if (now - at < TOOL_WINDOW_MS) {
      if (item.type === "dynamic_tool") {
        const integ = integrationFor(item);
        if (integ) {
          const prev = integrations.get(integ.key);
          integrations.set(integ.key, {
            ...integ,
            at: Math.max(prev?.at ?? 0, at),
            running: running || Boolean(prev?.running),
            calls: (prev?.calls ?? 0) + 1,
            lastCall: item.title ?? item.toolName ?? prev?.lastCall ?? null,
          });
        }
      } else if (item.type === "web_search") {
        const prev = integrations.get("web");
        integrations.set("web", { key: "web", name: "Web", kind: "web", at: Math.max(prev?.at ?? 0, at), running: running || Boolean(prev?.running), calls: (prev?.calls ?? 0) + 1, lastCall: item.query ?? null });
      } else if (item.type === "command_execution" && !item.monitor) {
        shell = {
          at: Math.max(shell?.at ?? 0, at),
          running: running || Boolean(shell?.running),
          calls: (shell?.calls ?? 0) + 1,
          lastCall: firstLine(item.input, 80) ?? shell?.lastCall ?? null,
        };
      }
    }
  }
  const fileList = [...files.values()].sort((a, b) => b.at - a.at).slice(0, MAX_FILES_PER_AGENT);
  return {
    files: fileList,
    integrations: [...integrations.values()].sort((a, b) => b.at - a.at),
    shell,
    activity: current ? describeItem(current, roots) : null,
  };
}

// Folders that file paths are shown relative to: the project folder first, then any
// tracked folders that live outside it (files inside the project read as project-relative).
function projectRoots(project) {
  const root = project?.workspaceRoot;
  const roots = root ? [root] : [];
  const tracked = Array.isArray(project?.trackedFolders) ? project.trackedFolders : [];
  for (const folder of tracked) {
    const p = typeof folder?.path === "string" ? folder.path : null;
    if (!p || !/^([a-zA-Z]:[\\/]|[\\/])/.test(p)) continue;
    if (root && relativePath(p, [root]) !== String(p).replace(/\\/g, "/")) continue;
    roots.push(p);
  }
  return roots;
}

function buildModel(shell, details, now) {
  const projects = new Map();
  for (const p of shell.projects ?? []) {
    if (p.archivedAt) continue;
    projects.set(p.id, { id: p.id, title: p.title, root: p.workspaceRoot, roots: projectRoots(p) });
  }
  const threads = (shell.threads ?? []).filter((t) => !t.deletedAt && !t.archivedAt);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const agents = [];
  for (const t of threads) {
    const project = projects.get(t.projectId);
    const roots = [t.worktreePath, ...(project?.roots ?? [])].filter(Boolean);
    const { status, text } = deriveStatus(t);
    const detail = details.get(t.id)?.summary ?? null;
    const lineage = t.lineage ?? {};
    const isChild = (lineage.relationshipToParent === "subagent" || lineage.sideChat === true) && lineage.parentThreadId && byId.has(lineage.parentThreadId);
    const background = (t.pendingBackgroundTasks ?? [])
      .filter((task) => task.kind !== "subagent")
      .map((task) => ({ id: task.taskId, kind: task.kind, description: task.description ?? null }));
    const selection = t.modelSelection ?? {};
    const working = status === "working";
    agents.push({
      id: t.id,
      projectId: t.projectId,
      parentId: isChild ? lineage.parentThreadId : null,
      relation: isChild ? (lineage.sideChat ? "side-chat" : "subagent") : null,
      delegated: Boolean(t.delegatedFrom),
      workflow: t.workflowRun ? (t.workflowRun.name ?? t.workflowRun.title ?? "workflow") : null,
      title: t.title || "Untitled",
      provider: providerFamily(selection.instanceId ?? t.providerInstanceId),
      providerLabel: providerLabel(selection.instanceId ?? t.providerInstanceId),
      model: selection.model ?? null,
      modelLabel: prettyModel(selection.model) ?? providerLabel(t.providerInstanceId),
      effort: effortLabel(selection),
      runtimeMode: t.runtimeMode ?? null,
      branch: t.branch ?? null,
      worktree: t.worktreePath ?? null,
      status,
      statusText: working ? (detail?.activity ?? "working…") : text,
      requestKind: t.pendingRuntimeRequest?.kind ?? null,
      lastMessage: firstLine(t.latestVisibleMessage?.text, 120),
      lastMessageRole: t.latestVisibleMessage?.role ?? null,
      background,
      files: detail?.files ?? [],
      integrations: detail?.integrations ?? [],
      shell: detail?.shell ?? null,
      pinned: Boolean(t.pinnedAt),
      updatedAt: ms(t.updatedAt) ?? 0,
      runStartedAt: ms(t.activityRunStartedAt) ?? ms(t.latestRunStartedAt),
    });
  }
  const projectList = [];
  for (const p of projects.values()) {
    const mine = agents.filter((a) => a.projectId === p.id);
    projectList.push({
      id: p.id,
      title: p.title,
      root: p.root,
      agentCount: mine.length,
      activeCount: mine.filter((a) => a.status !== "idle" && a.status !== "error").length,
    });
  }
  return { projects: projectList, agents };
}

// ---------------------------------------------------------------------------
// Live state and polling

const state = {
  mode: DEMO ? "demo" : "live",
  connected: false,
  error: null,
  hint: null,
  origin: null,
  model: { projects: [], agents: [] },
  modelJson: "",
  version: 0,
  lastShellAt: 0,
};

const details = new Map(); // threadId -> { key, fetchedAt, summary, inFlight }
let lastShell = null;

function wantsDetail(thread, now) {
  const live = thread.activityRunStatus != null || ["queued", "preparing", "starting", "running", "waiting"].includes(thread.status) || thread.pendingRuntimeRequest != null || (thread.pendingBackgroundTasks?.length ?? 0) > 0;
  if (live) return true;
  const updated = ms(thread.updatedAt) ?? 0;
  return now - updated < DETAIL_WINDOW_MS;
}

async function refreshDetails(shell, now) {
  const projects = new Map((shell.projects ?? []).map((p) => [p.id, p]));
  const queue = [];
  const liveIds = new Set();
  for (const t of shell.threads ?? []) {
    if (t.deletedAt || t.archivedAt) continue;
    if (!wantsDetail(t, now)) continue;
    liveIds.add(t.id);
    const key = `${t.itemCount}|${t.updatedAt}|${t.activityRunStatus ?? t.status}`;
    const entry = details.get(t.id);
    if (entry?.inFlight) continue;
    if (entry && entry.key === key && now - entry.fetchedAt < 20_000) continue;
    if (entry && now - entry.fetchedAt < DETAIL_MIN_INTERVAL_MS) continue;
    const project = projects.get(t.projectId);
    const roots = [t.worktreePath, ...projectRoots(project)].filter(Boolean);
    queue.push({ t, key, roots });
  }
  for (const id of details.keys()) if (!liveIds.has(id)) details.delete(id);
  // newest first so the busiest agents fill in quickly
  queue.sort((a, b) => (ms(b.t.updatedAt) ?? 0) - (ms(a.t.updatedAt) ?? 0));
  const batch = queue.slice(0, DETAIL_CONCURRENCY);
  await Promise.all(
    batch.map(async ({ t, key, roots }) => {
      const entry = details.get(t.id) ?? {};
      entry.inFlight = true;
      details.set(t.id, entry);
      try {
        const snapshot = await api(`/api/orchestration/threads/${encodeURIComponent(t.id)}/bounded`);
        entry.summary = summarizeDetail(snapshot, roots, Date.now());
        entry.key = key;
      } catch (error) {
        if (error.status === 404) details.delete(t.id);
        else entry.key = null;
      } finally {
        entry.fetchedAt = Date.now();
        entry.inFlight = false;
      }
    }),
  );
}

function publish(model) {
  const json = JSON.stringify(model);
  if (json === state.modelJson) return;
  state.model = model;
  state.modelJson = json;
  state.version++;
  broadcast();
}

function setError(message, hint = null) {
  const changed = state.error !== message || state.connected;
  state.connected = false;
  state.error = message;
  state.hint = hint;
  if (changed) {
    log(message + (hint ? `\n  ${hint}` : ""));
    broadcast();
  }
}

async function connect() {
  const found = discoverOrigin();
  conn.origin = found.origin;
  conn.originSource = found.source;
  state.origin = found.origin;
  if (!conn.token) {
    const resolved = resolveToken();
    if (!resolved.token) {
      setError(
        "No token for T3 Code yet.",
        `Run this once, then restart T3 Graph:  t3 auth session issue --scope orchestration:read --label t3-graph --token-only > "${TOKEN_FILE}"` +
          (resolved.attempts?.length ? `   (tried: ${resolved.attempts.join("; ")})` : ""),
      );
      return false;
    }
    conn.token = resolved.token;
    conn.tokenSource = resolved.source;
  }
  return true;
}

let rejectedTokens = 0;

async function pollLoop() {
  let ready = await connect();
  while (true) {
    if (!ready) {
      await sleep(RECONNECT_MS);
      ready = await connect();
      continue;
    }
    try {
      const shell = await api("/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
      if (shell.resumable) throw new ApiError("T3 Code sent a resume marker instead of a snapshot", 0);
      lastShell = shell;
      const now = Date.now();
      await refreshDetails(shell, now);
      const model = buildModel(shell, details, Date.now());
      rejectedTokens = 0;
      if (!state.connected) {
        state.connected = true;
        state.error = null;
        state.hint = null;
        log(`Connected to T3 Code at ${conn.origin} (${model.agents.length} threads, ${model.projects.length} projects).`);
        broadcast();
      }
      state.lastShellAt = now;
      publish(model);
      await sleep(SHELL_POLL_MS);
    } catch (error) {
      if (error.status === 401) {
        const passedIn = conn.tokenSource === "--token" || conn.tokenSource === "T3_TOKEN";
        rejectedTokens++;
        if (passedIn || rejectedTokens > 2) {
          setError(
            "T3 Code rejected the token.",
            passedIn
              ? "Issue a new one with: t3 auth session issue --scope orchestration:read --token-only"
              : "Fresh tokens from the t3 CLI were rejected too. The CLI may be pointed at a different T3 home than the app (check T3CODE_HOME), or pass --url and --token yourself.",
          );
          await sleep(RECONNECT_MS * 10);
          continue;
        }
        forgetToken();
        conn.token = null;
        setError("T3 Code rejected the saved token (it may have expired or been revoked). Issuing a new one.");
        ready = await connect();
        continue;
      }
      if (error.status === 403) {
        setError("The token doesn't have the orchestration:read scope.", "Run with --new-token to issue a read-only token with the right scope.");
      } else if (error.status === 400) {
        setError(`T3 Code refused the request: ${error.message}`, "This T3 Code version may speak a newer API. Update T3 Code and T3 Graph.");
      } else if (error.status === 0) {
        setError("T3 Code isn't running, or it isn't at the address T3 Graph found.", `Tried ${conn.origin} (from ${conn.originSource}). Open T3 Code, or pass --url http://127.0.0.1:<port>.`);
      } else {
        setError(error.message);
      }
      ready = await connect();
      await sleep(RECONNECT_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// Demo data

function demoLoop() {
  state.connected = true;
  state.origin = "demo";
  const start = Date.now();
  const projects = [
    { id: "p1", title: "lobby-system", root: "C:/dev/lobby-system" },
    { id: "p2", title: "web-dashboard", root: "C:/dev/web-dashboard" },
  ];
  const base = [
    { id: "a1", projectId: "p1", title: "Matchmaking queue", provider: "claude", providerLabel: "Claude", modelLabel: "Fable 5.2", effort: "xhigh", orchestrator: true },
    { id: "a2", projectId: "p1", parentId: "a1", relation: "subagent", title: "Design party invite UI", provider: "claude", providerLabel: "Claude", modelLabel: "Fable 5.2", effort: "xhigh" },
    { id: "a3", projectId: "p1", parentId: "a1", relation: "subagent", title: "Write queue tests", provider: "claude", providerLabel: "Claude", modelLabel: "Sonnet 5.5", effort: "high" },
    { id: "a4", projectId: "p1", title: "Fix teleport retry", provider: "codex", providerLabel: "Codex", modelLabel: "GPT-5.5 Codex", effort: "high" },
    { id: "a5", projectId: "p1", title: "Profile server memory", provider: "claude", providerLabel: "Claude", modelLabel: "Opus 5.5", effort: "high" },
    { id: "a6", projectId: "p2", title: "Analytics charts", provider: "codex", providerLabel: "Codex", modelLabel: "GPT-5.5", effort: "med" },
    { id: "a7", projectId: "p2", title: "Auth cleanup", provider: "claude", providerLabel: "Claude", modelLabel: "Opus 5.5", effort: "high" },
  ];
  const files = {
    a1: ["src/server/Matchmaking/Queue.luau", "src/server/Matchmaking/init.luau", "src/shared/Remotes.luau"],
    a2: ["src/client/UI/PartyInvite.luau", "src/client/UI/Theme.luau"],
    a3: ["tests/Queue.spec.luau"],
    a4: ["src/server/Teleport/Retry.luau"],
    a5: [],
    a6: ["app/analytics/Chart.tsx", "app/analytics/useSeries.ts"],
    a7: ["app/auth/session.ts"],
  };
  const activities = {
    a1: ["thinking…", "Roblox Studio: execute luau", "editing Queue.luau", "waiting on background work"],
    a2: ["thinking…", "editing PartyInvite.luau", "writing…"],
    a3: ["running npx run-in-roblox --place test.rbxl", "editing Queue.spec.luau", "thinking…"],
    a4: ["editing Retry.luau", "running rojo build -o game.rbxl", "thinking…"],
    a5: ["Roblox Studio: get console output", "thinking…"],
    a6: ["running pnpm test", "editing Chart.tsx", "thinking…"],
    a7: ["thinking…"],
  };
  const tick = () => {
    const now = Date.now();
    const step = Math.floor((now - start) / 2500);
    const agents = base.map((b, i) => {
      const phase = (step + i * 3) % 14;
      let status = "working";
      let statusText = activities[b.id][(step + i) % activities[b.id].length];
      if (b.id === "a5" && phase < 7) {
        status = "needs-you";
        statusText = "needs you: approve a command";
      } else if (b.id === "a7") {
        status = phase < 9 ? "idle" : "working";
        statusText = status === "idle" ? "done" : "thinking…";
      } else if (b.id === "a1" && phase % 5 === 4) {
        status = "waiting";
        statusText = "waiting on another agent";
      } else if (phase === 13) {
        status = "starting";
        statusText = "starting…";
      }
      const fileList = files[b.id].slice(0, 1 + ((step + i) % Math.max(1, files[b.id].length))).map((p, k) => ({
        path: p,
        op: "edit",
        at: now - k * 40_000 - ((step * 1000) % 30_000),
        running: status === "working" && k === 0 && phase % 3 === 0,
        additions: 4 + k * 7,
        deletions: k,
      }));
      const integrations = [];
      if (["a1", "a5", "a3"].includes(b.id)) integrations.push({ key: "mcp:roblox_studio", name: "Roblox Studio", kind: "integration", at: now - 5000, running: status === "working" && /Studio/.test(statusText), calls: 12 + step, lastCall: "execute_luau" });
      if (b.id === "a6") integrations.push({ key: "mcp:github", name: "GitHub", kind: "integration", at: now - 60_000, running: false, calls: 3, lastCall: "list_pull_requests" });
      const shell = ["a3", "a4", "a6"].includes(b.id) ? { at: now - 3000, running: /running/.test(statusText), calls: 5 + step, lastCall: statusText.replace(/^running /, "") } : null;
      const background = [];
      if (b.id === "a1") background.push({ id: "m1", kind: "monitor", description: "watch Studio output" });
      if (b.id === "a3") background.push({ id: "m2", kind: "command", description: "rojo serve" });
      if (b.id === "a6") background.push({ id: "m3", kind: "command", description: "pnpm dev" });
      return {
        id: b.id,
        projectId: b.projectId,
        parentId: b.parentId ?? null,
        relation: b.relation ?? null,
        delegated: false,
        workflow: null,
        title: b.title,
        provider: b.provider,
        providerLabel: b.providerLabel,
        model: null,
        modelLabel: b.modelLabel,
        effort: b.effort,
        runtimeMode: "full-access",
        branch: `t3/${b.id}`,
        worktree: null,
        status,
        statusText,
        requestKind: status === "needs-you" ? "command" : null,
        lastMessage: status === "idle" ? "Session refresh now rotates tokens on every request." : null,
        lastMessageRole: "assistant",
        background,
        files: status === "idle" ? fileList.slice(0, 1) : fileList,
        integrations,
        shell,
        pinned: false,
        updatedAt: now - (status === "idle" ? 400_000 : 2000),
        runStartedAt: now - 90_000,
      };
    });
    const projectList = projects.map((p) => {
      const mine = agents.filter((a) => a.projectId === p.id);
      return { ...p, agentCount: mine.length, activeCount: mine.filter((a) => a.status !== "idle" && a.status !== "error").length };
    });
    publish({ projects: projectList, agents });
  };
  tick();
  setInterval(tick, 1000);
}

// ---------------------------------------------------------------------------
// Web server

const clients = new Set();

function snapshotPayload() {
  return JSON.stringify({
    mode: state.mode,
    connected: state.connected,
    error: state.error,
    hint: state.hint,
    origin: state.origin,
    version: state.version,
    now: Date.now(),
    model: state.model,
  });
}

function broadcast() {
  const payload = `event: state\ndata: ${snapshotPayload()}\n\n`;
  for (const res of clients) res.write(payload);
}

setInterval(() => {
  for (const res of clients) res.write(`: ping ${Date.now()}\n\n`);
}, 15_000).unref();

function startWebServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      fs.readFile(path.join(HERE, "index.html"), (error, data) => {
        if (error) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("index.html is missing next to server.mjs");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(data);
      });
      return;
    }
    if (url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: state\ndata: ${snapshotPayload()}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (url.pathname === "/state") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(snapshotPayload());
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use. Is T3 Graph already running? Try --port ${PORT + 1}.`);
      process.exit(1);
    }
    throw error;
  });
  // localhost only: the page shows your thread titles and file names
  server.listen(PORT, "127.0.0.1", () => {
    const address = `http://127.0.0.1:${PORT}`;
    log(`T3 Graph is running at ${address}${DEMO ? " (demo data)" : ""}`);
    if (args.open) openBrowser(address);
  });
}

function openBrowser(address) {
  const command = IS_WINDOWS ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const commandArgs = IS_WINDOWS ? ["/c", "start", "", address] : [address];
  try {
    spawn(command, commandArgs, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {
    // the address is printed above
  }
}

// ---------------------------------------------------------------------------
// --check

async function runCheck() {
  const found = discoverOrigin();
  conn.origin = found.origin;
  console.log(`T3 Code address: ${found.origin}  (from ${found.source})`);
  const resolved = resolveToken();
  if (!resolved.token) {
    console.log("Token: none.");
    if (resolved.attempts?.length) console.log(`  Tried the t3 CLI: ${resolved.attempts.join("\n    ")}`);
    console.log(`  Issue one by hand: t3 auth session issue --scope orchestration:read --label t3-graph --token-only`);
    console.log(`  Then save it in ${TOKEN_FILE} or pass --token <token>.`);
    process.exit(1);
  }
  conn.token = resolved.token;
  console.log(`Token: ${resolved.source}`);
  try {
    const shell = await api("/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
    const now = Date.now();
    await refreshDetails(shell, now);
    await refreshDetails(shell, now + DETAIL_MIN_INTERVAL_MS + 1);
    const model = buildModel(shell, details, Date.now());
    console.log(`Connected. ${model.projects.length} projects, ${model.agents.length} threads.`);
    const shown = [...model.agents].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
    for (const a of shown) {
      const extras = [
        a.parentId ? `child of ${a.parentId.slice(0, 8)}` : null,
        a.background.length ? `${a.background.length} background` : null,
        a.files.length ? `${a.files.length} files` : null,
        a.integrations.length ? `tools: ${a.integrations.map((i) => i.name).join(", ")}` : null,
      ].filter(Boolean);
      console.log(`  [${a.status}] ${a.title}  ·  ${a.modelLabel}${a.effort ? ` · ${a.effort}` : ""}  ·  ${a.statusText ?? ""}${extras.length ? `  (${extras.join("; ")})` : ""}`);
    }
    process.exit(0);
  } catch (error) {
    console.log(`Failed: ${error.message}`);
    if (error.status === 401) {
      forgetToken();
      console.log("The saved token was removed. Run --check again to issue a new one.");
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------

function log(message) {
  const time = new Date().toLocaleTimeString();
  console.log(`[${time}] ${message}`);
}

function sleep(msValue) {
  return new Promise((resolve) => setTimeout(resolve, msValue));
}

if (typeof fetch !== "function") {
  console.error("T3 Graph needs Node 18 or newer.");
  process.exit(1);
}

if (CHECK) {
  await runCheck();
} else {
  startWebServer();
  if (DEMO) demoLoop();
  else pollLoop();
}
