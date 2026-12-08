// Turns T3 Code projects into games: their threads, the documents in their folders, the notes
// agents keep for them, and Claude Code's project memory.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ms, firstLine, readText, listFiles, claudeProjectSlug, slugify, hash } from "./util.mjs";

const REQUEST_LABELS = {
  approval: "approval",
  command_approval: "a command approval",
  file_change_approval: "a file change approval",
  user_input: "an answer",
  question: "an answer",
  secret: "a secret",
  link: "a link",
};

export function threadStatus(thread) {
  const request = thread.pendingRuntimeRequest;
  if (request && request.blocking !== false) {
    return { status: "needs-you", text: `needs ${REQUEST_LABELS[request.kind] ?? String(request.kind).replace(/[_-]+/g, " ")}` };
  }
  const s = thread.activityRunStatus ?? thread.status;
  if (s === "running") return { status: "working", text: "working" };
  if (s === "preparing" || s === "starting" || s === "queued") return { status: "working", text: s };
  if (s === "waiting") return { status: "working", text: "waiting on background work" };
  if (s === "failed") return { status: "error", text: firstLine(thread.lastError, 80) || "failed" };
  if (thread.usageLimitResetAt) return { status: "error", text: "usage limit reached" };
  return { status: "idle", text: s === "completed" ? "done" : "idle" };
}

function isTopLevel(thread) {
  const lineage = thread.lineage ?? {};
  return !(lineage.relationshipToParent === "subagent" || lineage.sideChat === true);
}

function threadView(t) {
  const { status, text } = threadStatus(t);
  return {
    id: t.id,
    projectId: t.projectId ?? null,
    title: t.title || "Untitled",
    status,
    statusText: text,
    archived: Boolean(t.archivedAt),
    createdAt: ms(t.createdAt),
    updatedAt: ms(t.updatedAt) ?? 0,
    model: t.modelSelection?.model ?? null,
    provider: t.modelSelection?.instanceId ?? t.providerInstanceId ?? null,
    scheduled: Boolean(t.scheduledTaskId),
    lastMessage: firstLine(t.latestVisibleMessage?.text, 160),
    folder: t.worktreePath ?? null, // a No project chat's own folder
  };
}

const samePath = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
const inside = (child, parent) => {
  const rel = path.relative(path.resolve(String(parent)), path.resolve(String(child)));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// T3 Code's "No project": a project titled No project rooted at <T3 Code home>/scratch, where every
// chat gets its own folder. Projects titled after one of those folders ("scratch-2026-11-17-63ab")
// are scratch space too. A project made from a No project chat keeps the chat's folder inside the
// scratch folder and has a real title, so it counts as a project.
export function isScratchProject(project, scratchRoots = []) {
  const root = project.workspaceRoot ?? project.root ?? null;
  if (root && scratchRoots.some((s) => samePath(root, s))) return true;
  if (project.projectIcon?.name === "message-square-dashed" && project.title === "No project") return true;
  return /^scratch-\d{4}-\d{2}-\d{2}\b/i.test(String(project.title ?? ""));
}

// This computer's T3 Code, reduced to what the page and the other computers need: live projects
// and their top-level threads.
export function fromShell(shell, { scratchRoots = [] } = {}) {
  const projects = (shell?.projects ?? [])
    .filter((p) => !p.archivedAt && !p.deletedAt)
    .map((p) => ({
      id: p.id,
      title: p.title,
      root: p.workspaceRoot ?? null,
      updatedAt: ms(p.updatedAt) ?? 0,
      scratch: isScratchProject(p, scratchRoots),
      inScratch: Boolean(p.workspaceRoot && scratchRoots.some((r) => inside(p.workspaceRoot, r))),
      gitRemote: p.repositoryIdentity?.webUrl ? normalizeRemote(p.repositoryIdentity.webUrl) : null,
    }));
  const threads = (shell?.threads ?? []).filter((t) => !t.deletedAt && isTopLevel(t)).map(threadView);
  return { projects, threads };
}

// "git@github.com:Owner/Repo.git" and "https://github.com/owner/repo" both read "github.com/owner/repo".
export function normalizeRemote(url) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/i.exec(String(url || "").trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function gitRemote(root) {
  if (!root) return null;
  const text = readText(path.join(root, ".git", "config"), 20_000);
  if (!text) return null;
  const block = /\[remote "origin"\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  const url = block && /\n\s*url\s*=\s*(\S+)/.exec(block[1])?.[1];
  return url ? normalizeRemote(url) : null;
}

const folderName = (root) => (root ? path.basename(String(root).replace(/[\\/]+$/, "").replace(/\\/g, "/")) : "");

// The names a project is known by. Two projects that share any of them are the same game, on one
// computer or across several: the same folder name, the same project title, or the same git repo.
function matchKeys(project) {
  const keys = [];
  const folder = project.inScratch ? "" : normalName(folderName(project.root));
  const title = normalName(project.title);
  if (folder.length >= 2) keys.push(`f:${folder}`);
  if (title.length >= 2) keys.push(`f:${title}`);
  if (project.gitRemote) keys.push(`g:${project.gitRemote}`);
  return keys;
}

const tagThread = (t, source) => ({ ...t, computerId: source.computer.id, computerName: source.computer.name, local: source.local });

// Builds the project list from every computer's T3 Code. `sources` is this computer's projects and
// threads plus each other computer's snapshot:
//   [{ computer: { id, name }, local, projects: [{ id, title, root, updatedAt, gitRemote }], threads }]
// Projects that are the same game on several computers become one entry holding all their threads.
// `saved` holds the settings you set per game; `hasData(id)` says whether an id already has notes,
// settings or assignments, so a game keeps its id when another computer joins it.
export function buildGames(sources, saved, { hasData = () => false } = {}) {
  const entries = [];
  for (const source of sources) {
    const real = source.projects.filter((p) => !p.scratch);
    const known = new Set(real.map((p) => p.id));
    for (const project of real) {
      entries.push({ source, project, threads: source.threads.filter((t) => t.projectId === project.id).map((t) => tagThread(t, source)) });
    }
    // No project chats, scratch folders and threads in no project at all: sorted by their summaries.
    source.loose = source.threads.filter((t) => !known.has(t.projectId)).map((t) => ({ ...tagThread(t, source), scratch: true }));
  }

  // Union-find over shared names.
  const parent = entries.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map();
  entries.forEach((e, i) => {
    for (const key of matchKeys(e.project)) {
      if (owner.has(key)) parent[find(i)] = find(owner.get(key));
      else owner.set(key, i);
    }
  });
  const groups = new Map();
  entries.forEach((e, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(e);
  });

  const games = [];
  const taken = new Set();
  for (const members of groups.values()) {
    const activity = (e) => e.threads.reduce((max, t) => Math.max(max, t.updatedAt), e.project.updatedAt ?? 0);
    members.sort((a, b) => Number(b.source.local) - Number(a.source.local) || activity(b) - activity(a));
    const primary = members[0];
    const localMember = members.find((m) => m.source.local) ?? null;
    // A folder in the scratch space has a generated name; the project's title names it there.
    const idName = (p) => (p.inScratch ? p.title : folderName(p.root) || p.title);
    const candidates = [...new Set(members.map((m) => slugify(idName(m.project))).filter(Boolean))].sort();
    let id = candidates.find((c) => hasData(c) && !taken.has(c)) ?? candidates.find((c) => !taken.has(c)) ?? `${candidates[0] || "project"}-${primary.project.id}`;
    taken.add(id);
    const settings = saved[id] ?? {};
    const threads = members.flatMap((m) => m.threads).sort((a, b) => b.updatedAt - a.updatedAt);
    // Projects merged by name show the plainest title among them.
    const shown = members.map((m) => m.project.title).find((t) => t && !hasTags(t)) ?? primary.project.title;
    games.push({
      id,
      t3Title: primary.project.title,
      title: settings.name || shown,
      root: primary.project.root,
      localRoot: localMember?.project.root ?? null,
      projectId: localMember?.project.id ?? null,
      local: Boolean(localMember),
      places: members.map((m) => ({ computerId: m.source.computer.id, computerName: m.source.computer.name, local: m.source.local, projectId: m.project.id, root: m.project.root, title: m.project.title })),
      hidden: Boolean(settings.hidden),
      stage: settings.stage ?? null,
      key: id,
      threads,
      working: threads.filter((t) => t.status === "working").length,
      needsYou: threads.filter((t) => t.status === "needs-you").length,
      lastActivity: Math.max(0, ...members.map(activity)),
    });
  }

  const loose = sources.flatMap((s) => s.loose ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
  if (loose.length) {
    games.push({
      id: LOOSE_ID,
      t3Title: "No project",
      title: "No project",
      root: null,
      localRoot: null,
      projectId: null,
      local: false,
      places: [],
      hidden: false,
      stage: null,
      key: "no-project",
      threads: loose,
      working: loose.filter((t) => t.status === "working").length,
      needsYou: loose.filter((t) => t.status === "needs-you").length,
      lastActivity: loose.reduce((max, t) => Math.max(max, t.updatedAt), 0),
      loose: true,
    });
  }
  return games.sort((a, b) => b.lastActivity - a.lastActivity);
}

export const LOOSE_ID = "__outside-projects";

// Names compare without case, spaces or punctuation: "Highway of the Dead" matches "highway-of-the-dead".
// The name a game is matched by: lowercase letters and digits only, without a leading "the" and
// without store tags in brackets or parentheses ("Make a Story! [Puzzle]" is "makeastory").
const squash = (name) => name.toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]/g, "");
export const normalName = (name) => {
  const text = String(name || "");
  const bare = squash(text.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").trim());
  return bare.length >= 2 ? bare : squash(text);
};
const hasTags = (name) => /\[[^\]]*\]|\([^)]*\)/.test(String(name || ""));

// Decides which projects are games and files threads under the game they worked on.
//
// - A project is a game unless its summary says it isn't (a tool, website or scratch space) or
//   the owner marked it. Non-games are listed apart as "other".
// - A thread in a non-game project whose summary names a game is shown under that game too.
// - A named game with no project yet becomes a game of its own, built from those threads, until
//   it gets a project.
export function organizeGames(projectGames, { saved, threadDigest, gameDigest }) {
  const games = projectGames.map((g) => {
    const set = saved[g.id]?.kind;
    const sheet = g.loose ? null : gameDigest(g.id);
    const isGame = g.loose ? false : set ? set === "game" : sheet?.isGame !== false;
    return { ...g, kind: isGame ? "game" : "other", kindSetByOwner: Boolean(set), threads: [...g.threads] };
  });
  const byName = new Map();
  for (const g of games) if (g.kind === "game") byName.set(normalName(g.title), g), byName.set(normalName(g.t3Title), g);
  const autos = new Map();
  for (const source of games) {
    if (source.kind === "game") continue;
    for (const t of source.threads) {
      const named = threadDigest(t.id)?.game;
      const key = normalName(named);
      if (!key || key.length < 2) continue;
      const copy = { ...t, fromProject: source.title, fromProjectId: source.loose ? null : source.id };
      const target = byName.get(key);
      if (target) {
        target.threads.push(copy);
        continue;
      }
      if (!autos.has(key)) autos.set(key, { name: String(named).trim(), threads: [] });
      const auto = autos.get(key);
      if (hasTags(auto.name) && !hasTags(named)) auto.name = String(named).trim();
      auto.threads.push(copy);
    }
  }
  for (const [key, a] of autos) {
    const id = `auto-${key}`;
    const settings = saved[id] ?? {};
    if (settings.kind === "other") continue; // the owner said it isn't a game
    const threads = a.threads.sort((x, y) => y.updatedAt - x.updatedAt);
    games.push({
      id,
      t3Title: a.name,
      title: settings.name || a.name,
      root: null,
      localRoot: null,
      projectId: null,
      local: false,
      places: [],
      hidden: Boolean(settings.hidden),
      stage: settings.stage ?? null,
      key: settings.key || slugify(settings.name || a.name),
      threads,
      working: threads.filter((t) => t.status === "working").length,
      needsYou: threads.filter((t) => t.status === "needs-you").length,
      lastActivity: threads.reduce((max, t) => Math.max(max, t.updatedAt), 0),
      kind: "game",
      auto: true,
    });
  }
  for (const g of games) {
    g.threads.sort((a, b) => b.updatedAt - a.updatedAt);
    g.lastActivity = Math.max(g.lastActivity, ...g.threads.map((t) => t.updatedAt), 0);
  }
  return games.sort((a, b) => b.lastActivity - a.lastActivity);
}

// ---------------------------------------------------------------------------
// The game's folder

const NOTES = /^(claude|agents|gemini|copilot-instructions)\.md$|handoff|memory|^notes?\b/i;
const DESIGN = /gdd|design|spec|bible|pitch|concept|plan|roadmap|readme|overview|contract|script|vision|brief/i;
const REPORT = /report|findings|investigation|analytics|baseline|round|results|audit|review|postmortem/i;

function kindOf(rel) {
  const name = path.basename(rel);
  if (rel.split(/[\\/]/).includes(".claude") || NOTES.test(name)) return "notes";
  if (REPORT.test(name)) return "report";
  if (DESIGN.test(name)) return "design";
  return "other";
}

function titleOf(file, text) {
  const heading = (text || "").split("\n").find((l) => /^#\s+/.test(l));
  return heading ? heading.replace(/^#\s+/, "").trim().slice(0, 120) : path.basename(file);
}

export function scanFolder(root) {
  if (!root || !fs.existsSync(root)) return { docs: [], manifest: null };
  const files = listFiles(root, {
    maxDepth: 4,
    maxFiles: 300,
    includeHiddenDirs: [".claude", ".github"],
    match: (name) => /\.(md|markdown|mdx)$/i.test(name) || /^readme(\.txt)?$/i.test(name),
  });
  const docs = [];
  for (const file of files) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.size > 2_000_000) continue;
    const rel = path.relative(root, file);
    const head = readText(file, 4000) ?? "";
    docs.push({ path: file, rel: rel.replace(/\\/g, "/"), kind: kindOf(rel), size: stat.size, modifiedAt: stat.mtimeMs, title: titleOf(file, head), depth: rel.split(/[\\/]/).length - 1 });
  }
  let manifest = null;
  for (const name of ["woods.project.json", "package.json", "default.project.json"]) {
    const text = readText(path.join(root, name), 20_000);
    if (!text) continue;
    try {
      const json = JSON.parse(text);
      if (json.description || json.name) {
        manifest = { file: name, name: json.name ?? null, description: json.description ?? null };
        break;
      }
    } catch {
      // not JSON
    }
  }
  return { docs, manifest };
}

// Claude Code keeps per-project memory in <config dir>/projects/<slug>/memory/*.md.
export function claudeConfigDirs(extra = []) {
  const home = os.homedir();
  const dirs = new Set();
  if (process.env.CLAUDE_CONFIG_DIR) dirs.add(process.env.CLAUDE_CONFIG_DIR);
  dirs.add(path.join(home, ".claude"));
  for (const d of extra) dirs.add(d);
  try {
    for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.claude[-_.]/i.test(entry.name)) dirs.add(path.join(home, entry.name));
    }
  } catch {
    // unreadable home
  }
  for (const parent of [path.join(home, "ClaudeAccounts")]) {
    try {
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) if (entry.isDirectory()) dirs.add(path.join(parent, entry.name));
    } catch {
      // no such folder
    }
  }
  return [...dirs].filter((d) => fs.existsSync(path.join(d, "projects")));
}

export function claudeMemory(root, configDirs) {
  if (!root) return [];
  const slug = claudeProjectSlug(root).toLowerCase();
  const out = [];
  for (const dir of configDirs) {
    let projects;
    try {
      projects = fs.readdirSync(path.join(dir, "projects"), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of projects) {
      const name = entry.name.toLowerCase();
      if (!entry.isDirectory() || !(name === slug || name.startsWith(slug + "-"))) continue;
      const memDir = path.join(dir, "projects", entry.name, "memory");
      let files;
      try {
        files = fs.readdirSync(memDir).filter((f) => f.endsWith(".md"));
      } catch {
        continue;
      }
      for (const f of files) {
        const file = path.join(memDir, f);
        const text = readText(file, 30_000);
        if (text == null) continue;
        let modifiedAt = 0;
        try {
          modifiedAt = fs.statSync(file).mtimeMs;
        } catch {
          // keep 0
        }
        out.push({ path: file, account: path.basename(dir), name: f, text, modifiedAt });
      }
    }
  }
  return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

// Notes live in notes/<game>.md, named after the game or after its folder.
export function notesFile(store, game) {
  const keys = [game.key];
  if (game.root) keys.push(slugify(path.basename(String(game.root).replace(/\\/g, "/"))));
  for (const key of keys) {
    const file = store.path("notes", `${key}.md`);
    if (fs.existsSync(file)) return file;
  }
  return store.path("notes", `${game.key}.md`);
}

// The text a game summary reads: owner's notes, then the documents most likely to describe the
// game (README and design docs first, then agent notes, then reports, newest first).
export function gatherContext(store, game, scan, memory) {
  const parts = [];
  let budget = 48_000;
  const take = (label, text, cap) => {
    if (!text || budget <= 0) return;
    const clipped = text.length > cap ? text.slice(0, cap) + "\n…(cut)" : text;
    const piece = clipped.slice(0, budget);
    budget -= piece.length;
    parts.push(`--- ${label} ---\n${piece}`);
  };
  const ownerNotes = readText(notesFile(store, game), 12_000);
  if (scan.manifest?.description) take(`${scan.manifest.file} description`, scan.manifest.description, 1000);
  const rank = { design: 0, notes: 1, report: 2, other: 3 };
  const docs = [...scan.docs].sort((a, b) => {
    const aReadme = /^readme/i.test(path.basename(a.rel)) && a.depth === 0 ? -1 : 0;
    const bReadme = /^readme/i.test(path.basename(b.rel)) && b.depth === 0 ? -1 : 0;
    return aReadme - bReadme || rank[a.kind] - rank[b.kind] || a.depth - b.depth || b.modifiedAt - a.modifiedAt;
  });
  for (const doc of docs.slice(0, 24)) take(doc.rel, readText(doc.path, 9000), doc.kind === "report" ? 3500 : 7000);
  for (const m of memory.slice(0, 6)) take(`Claude Code memory (${m.account}) ${m.name}`, m.text, 3000);
  return { ownerNotes, text: parts.join("\n\n"), fingerprint: hash(ownerNotes, docs.map((d) => [d.rel, d.modifiedAt]), memory.map((m) => [m.path, m.modifiedAt])) };
}
