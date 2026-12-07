// Plain-English summaries: one per agent thread, and a status sheet per game built from the
// game's documents, its notes and every thread summary. Results are cached in the studio data, so
// each thread is summarized once and again only after it changes. A thread is summarized by the
// computer it ran on (only that computer's T3 Code has its transcript); the others read the result.

import fs from "node:fs";
import { readJson, writeJson, hash, log } from "./util.mjs";

const THREAD_SCHEMA = `{"headline": "under 14 words", "details": ["up to 4 short items"], "decisions": ["choices the owner made or approved"], "open": ["unfinished work or problems left"], "kind": "build|fix|art|audio|design|research|marketing|analytics|release|tooling|other", "game": "the one game this thread worked on, or empty"}`;

const GAME_SCHEMA = `{
  "isGame": true,
  "pitch": "1-2 sentences: what the game is",
  "coreLoop": "1 sentence: what the player does again and again",
  "stage": "idea|prototype|in development|beta|live|retired",
  "progress": [{"name": "feature or system, named the way a player or the owner would", "state": "done|in_progress|not_started", "note": "short"}],
  "milestones": [{"date": "YYYY-MM-DD", "text": "one line"}],
  "decisions": ["standing decisions the owner made"],
  "rules": ["standing rules agents follow on this project"],
  "nextUp": ["most likely next work"]
}`;

function compactTranscript(transcript) {
  const lines = [];
  for (const projected of transcript.items ?? []) {
    const item = projected.item ?? projected;
    if (item.type === "user_message") {
      if (item.createdBy === "system") continue;
      lines.push(`OWNER: ${String(item.text ?? "").slice(0, 1500)}`);
    } else if (item.type === "assistant_message" && !item.streaming) {
      lines.push(`AGENT: ${String(item.text ?? "").slice(0, 2000)}`);
    }
  }
  let text = lines.join("\n\n");
  if (text.length > 42_000) text = text.slice(0, 9000) + "\n\n…(middle of the thread cut)…\n\n" + text.slice(-32_000);
  return text;
}

export function createDigest({ store, t3, llm, getGames, scanGame }) {
  const threadFile = (id) => store.path("cache", "threads", `${id}.json`);
  const gameFile = (id) => store.path("cache", "games", `${id}.json`);
  const state = { queue: [], running: 0, errors: 0, lastError: null, done: 0, paused: false };
  const inQueue = new Set();
  const pendingByGame = new Map(); // gameId -> thread summaries queued or running
  const sheetWanted = new Map(); // gameId -> reportsFor, for a sheet that waits on its threads

  const threadDigest = (id) => readJson(threadFile(id), null);
  const knownGames = () => [...new Set(getGames().filter((g) => g.kind === "game").map((g) => g.title))].slice(0, 200);
  const gameDigest = (id) => readJson(gameFile(id), null);

  function enqueue(job) {
    if (inQueue.has(job.key)) return;
    inQueue.add(job.key);
    if (job.priority) state.queue.unshift(job);
    else state.queue.push(job);
    pump();
  }

  function pump() {
    const s = store.config.summaries;
    if (!s.enabled || state.paused) return;
    while (state.running < Math.max(1, s.concurrency || 1) && state.queue.length) {
      const job = state.queue.shift();
      state.running++;
      job
        .run()
        .catch((error) => {
          state.errors++;
          state.lastError = error.message;
          log(`Summary failed (${job.key}): ${error.message}`);
        })
        .finally(() => {
          inQueue.delete(job.key);
          state.running--;
          state.done++;
          pump();
        });
    }
  }

  function queueThread(game, thread, priority = false) {
    const key = `thread:${thread.id}`;
    if (inQueue.has(key)) return;
    pendingByGame.set(game.id, (pendingByGame.get(game.id) ?? 0) + 1);
    enqueue({
      key,
      priority,
      run: () =>
        summarizeThread(game, thread).finally(() => {
          const left = (pendingByGame.get(game.id) ?? 1) - 1;
          pendingByGame.set(game.id, left);
          if (left <= 0 && sheetWanted.has(game.id)) {
            const reportsFor = sheetWanted.get(game.id);
            sheetWanted.delete(game.id);
            queueSheet(game.id, reportsFor);
          }
        }),
    });
  }

  // A sheet normally waits for its game's queued thread summaries, so it reads them. `wait: false`
  // builds it now from what's there (thread titles stand in for summaries not written yet).
  function queueSheet(gameId, reportsFor, priority = false, wait = true) {
    if (wait && (pendingByGame.get(gameId) ?? 0) > 0) {
      sheetWanted.set(gameId, reportsFor);
      return;
    }
    enqueue({
      key: `game:${gameId}`,
      priority,
      run: async () => {
        const game = getGames().find((g) => g.id === gameId);
        if (game) await summarizeGame(game, { reports: reportsFor(gameId) });
      },
    });
  }

  async function summarizeThread(game, thread) {
    const transcript = await t3.transcript(thread.id);
    const body = compactTranscript(transcript);
    if (!body.trim()) {
      writeJson(threadFile(thread.id), { threadId: thread.id, gameId: game.id, computerId: store.computer.id, sourceUpdatedAt: thread.updatedAt, headline: thread.title, details: [], decisions: [], open: [], kind: "other", empty: true, createdAt: thread.createdAt, at: Date.now() });
      return;
    }
    const prompt = `You summarize one agent thread for the owner of a game project. The owner wants to know what got done without reading code.

Project: ${game.title}
Thread: "${thread.title}", started ${new Date(thread.createdAt ?? thread.updatedAt).toISOString().slice(0, 10)}
Games the owner has: ${knownGames().join(", ") || "(none yet)"}

Rules:
- Plain English a non-programmer understands. Say what changed in the game or the project, not how it was coded.
- No file names, paths, function names, commit hashes or code. Name features the way a player or the owner would.
- If the thread was only a question, research or a plan and nothing was built, say so.
- "game" names the one game the thread was mostly about. Use the name exactly as it appears in the owner's list when it is one of those. When it is a game that isn't in the list, give that game's name. Leave it empty when the thread wasn't about one particular game (tooling, several games, general questions).
- Do not use any tools. Answer from the transcript below.

Answer with JSON only, in this shape:
${THREAD_SCHEMA}

Transcript (OWNER is the person, AGENT is the AI):
${body}`;
    const answer = await llm.ask(prompt, { model: store.config.summaries.threadModel });
    if (!answer.ok) throw new Error(answer.error);
    const j = answer.json ?? {};
    writeJson(threadFile(thread.id), {
      threadId: thread.id,
      gameId: game.id,
      computerId: store.computer.id,
      sourceUpdatedAt: thread.updatedAt,
      createdAt: thread.createdAt,
      headline: String(j.headline || thread.title).slice(0, 160),
      details: (Array.isArray(j.details) ? j.details : []).slice(0, 4).map(String),
      decisions: (Array.isArray(j.decisions) ? j.decisions : []).slice(0, 6).map(String),
      open: (Array.isArray(j.open) ? j.open : []).slice(0, 6).map(String),
      kind: String(j.kind || "other"),
      game: typeof j.game === "string" ? j.game.trim().slice(0, 80) : "",
      at: Date.now(),
    });
  }

  async function summarizeGame(game, { reports = [] } = {}) {
    const { context } = scanGame(game);
    const threads = game.threads
      .map((t) => ({ t, d: threadDigest(t.id) }))
      .filter((x) => x.d && !x.d.empty)
      .sort((a, b) => (a.t.createdAt ?? a.t.updatedAt) - (b.t.createdAt ?? b.t.updatedAt));
    const threadText = threads
      .map(({ t, d }) => `${new Date(t.createdAt ?? t.updatedAt).toISOString().slice(0, 10)}  ${d.headline}${d.details.length ? ` (${d.details.join("; ")})` : ""}${d.decisions.length ? ` Decided: ${d.decisions.join("; ")}.` : ""}${d.open.length ? ` Open: ${d.open.join("; ")}.` : ""}`)
      .join("\n")
      .slice(-40_000);
    const unsummarized = game.threads
      .filter((t) => !threadDigest(t.id))
      .slice(0, 60)
      .map((t) => `${new Date(t.createdAt ?? t.updatedAt).toISOString().slice(0, 10)}  "${t.title}"${t.lastMessage ? `: ${t.lastMessage}` : ""}`)
      .join("\n");
    const reportText = reports
      .slice(0, 8)
      .map((r) => `${new Date(r.startedAt).toISOString().slice(0, 10)}  ${r.roleName}: ${r.report?.summary ?? r.reply ?? r.status}`)
      .join("\n");
    const prompt = `You keep a one-page status sheet for a game project. Build it from the project's own documents, the owner's notes, and the summaries of every agent thread that worked on it.

Game: ${game.title}
${game.stage ? `Stage set by the owner: ${game.stage}\n` : ""}
Write for the owner. Plain English, no file names or code. Set "isGame" to false when this project is not a game: a tool, a library, a website, a shared engine or a scratch space. The other fields still describe it. Use the design documents' own plan for the progress list where there is one, and mark each item from what the threads and reports show was built. 6 to 20 progress items, up to 12 milestones, 12 decisions, 10 rules, 5 next items. Do not use any tools.

Answer with JSON only, in this shape:
${GAME_SCHEMA}

=== Owner's notes ===
${context.ownerNotes || "(none)"}

=== Project documents ===
${context.text || "(none found in the game's folder)"}

=== Agent threads, oldest first ===
${threadText || "(none summarized yet)"}
${unsummarized ? `\n=== Threads not summarized yet: title and the agent's last line ===\n${unsummarized}\n` : ""}
=== Recent agent role reports ===
${reportText || "(none)"}`;
    const answer = await llm.ask(prompt, { model: store.config.summaries.gameModel, timeoutMs: 8 * 60 * 1000 });
    if (!answer.ok) throw new Error(answer.error);
    const j = answer.json;
    if (!j || typeof j !== "object") throw new Error("the summary wasn't JSON");
    const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    writeJson(gameFile(game.id), {
      gameId: game.id,
      at: Date.now(),
      builtOn: store.computer.name,
      fingerprint: fingerprintFor(game, context.fingerprint, reports),
      isGame: j.isGame !== false,
      pitch: String(j.pitch ?? ""),
      coreLoop: String(j.coreLoop ?? ""),
      stage: String(j.stage ?? ""),
      progress: list(j.progress, 24).map((p) => ({ name: String(p.name ?? p), state: ["done", "in_progress", "not_started"].includes(p.state) ? p.state : "not_started", note: String(p.note ?? "") })),
      milestones: list(j.milestones, 14).map((m) => ({ date: String(m.date ?? ""), text: String(m.text ?? m) })),
      decisions: list(j.decisions, 14).map(String),
      rules: list(j.rules, 12).map(String),
      nextUp: list(j.nextUp, 6).map(String),
    });
  }

  function fingerprintFor(game, contextFingerprint, reports) {
    return hash(
      contextFingerprint,
      game.threads.map((t) => threadDigest(t.id)?.sourceUpdatedAt ?? 0),
      reports.map((r) => r.id + r.status),
    );
  }

  // Queues whatever is out of date: threads that changed since their summary (once they settle),
  // then the game sheet when its inputs changed and the last one is old enough.
  // `buildsSheet(game)` says whether this computer keeps that game's sheet (one computer does).
  function refresh(games, { force = false, reportsFor = () => [], buildsSheet = () => true } = {}) {
    const s = store.config.summaries;
    if (!s.enabled) return;
    for (const game of games) {
      if (game.hidden) continue;
      let pendingThreads = 0;
      for (const thread of game.threads) {
        if (!thread.local || thread.status === "working" || thread.status === "needs-you") continue;
        const d = threadDigest(thread.id);
        if (d && d.sourceUpdatedAt >= thread.updatedAt) continue;
        pendingThreads++;
        queueThread(game, thread);
      }
      if (game.loose) continue; // threads outside projects get summaries, not a sheet
      if (!force && !buildsSheet(game)) continue;
      const sheet = gameDigest(game.id);
      const reports = reportsFor(game.id);
      const ageMin = sheet ? (Date.now() - sheet.at) / 60000 : Infinity;
      const { context } = scanGame(game);
      const stale = !sheet || sheet.fingerprint !== fingerprintFor(game, context.fingerprint, reports);
      // A game with only a few threads waits for their summaries; one with many gets a first sheet
      // right away from its documents and thread titles. Later sheets refresh at most every
      // gameRefreshMinutes.
      if (!sheet && pendingThreads > 4) queueSheet(game.id, reportsFor, true, false);
      else if (force || !sheet || (stale && ageMin >= (s.gameRefreshMinutes ?? 20))) queueSheet(game.id, reportsFor, force);
    }
  }

  function forceGame(game, reportsFor) {
    for (const thread of game.threads) {
      if (!thread.local || thread.status === "working") continue;
      const d = threadDigest(thread.id);
      if (!d || d.sourceUpdatedAt < thread.updatedAt) queueThread(game, thread, true);
    }
    // The sheet waits for those threads so it reads their fresh summaries.
    queueSheet(game.id, reportsFor, true);
  }

  function status() {
    return { queued: state.queue.length, running: state.running, done: state.done, errors: state.errors, lastError: state.lastError, enabled: store.config.summaries.enabled };
  }

  function clearGame(gameId) {
    fs.rmSync(gameFile(gameId), { force: true });
  }

  return { refresh, forceGame, threadDigest, gameDigest, status, clearGame, pump };
}
