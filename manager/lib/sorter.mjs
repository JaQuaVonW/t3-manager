// Files No project chats into their game's project in T3 Code.
//
// A chat started in T3 Code's No project (or a scratch folder) is summarized like any other thread,
// and the summary names the game it was about. When that game has a project in this computer's
// T3 Code, the chat moves into that project, the same as Move to project in T3 Code: it keeps its
// messages and continues in the game's folder. A chat moves once it has stopped working; T3 Code
// refuses to move a thread mid-turn.
//
// A game that only exists in No project chats gets a project of its own: the folder of its latest
// chat becomes the project, the same as Create project from chat in T3 Code, and the project is
// named after the game. The game's other chats then move into it like any other.
//
// What moved and what couldn't is kept in moved.json in this computer's data folder, and the
// projects made from chats in projects-made.json.
//
// T3 Code before 0.1.14 can't move a thread between projects at all. Then no move is tried again
// for an hour, no chat is marked as failing, and the status says to update T3 Code.

import { readJson, writeJson, log } from "./util.mjs";
import { normalName } from "./games.mjs";
import { MOVE_UNSUPPORTED } from "./t3.mjs";

const MOVES_PER_PASS = 3;
const UNSUPPORTED_RECHECK_MS = 3600_000;

export function createSorter({ store, t3, getGames }) {
  const file = store.local("moved.json");
  const madeFile = store.local("projects-made.json");
  let state = readJson(file, {});
  // Failures from a T3 Code that couldn't move threads say nothing about the chats themselves.
  const stale = Object.keys(state).filter((id) => !state[id].movedTo && MOVE_UNSUPPORTED.test(state[id].error ?? ""));
  if (stale.length) {
    for (const id of stale) delete state[id];
    writeJson(file, state);
  }
  let made = readJson(madeFile, {}); // normalized game name -> { title, projectId, renamed, at, error }
  let unsupported = null; // { at, version } while T3 Code can't move threads
  let busy = false;
  const idle = (t) => t.status !== "working" && t.status !== "needs-you";

  async function makeProject(game) {
    const key = normalName(game.title);
    const rec = made[key];
    if (rec?.projectId && rec.renamed) return; // made; the game shows up as a project on the next poll
    if (rec?.failedAt && Date.now() - rec.failedAt < retryAfter(rec.attempts)) return;
    try {
      let projectId = rec?.projectId;
      if (!projectId) {
        const chat = game.threads.filter((t) => t.scratch && t.local && t.folder && idle(t)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (!chat) return;
        projectId = (await t3.createProjectFromThread(chat.id)).projectId;
        made[key] = { title: game.title, projectId, renamed: false, from: chat.title, at: Date.now() };
        writeJson(madeFile, made);
        log(`Made a T3 Code project for ${game.title} from the chat "${chat.title}".`);
      }
      await t3.renameProject(projectId, game.title);
      made[key] = { ...made[key], renamed: true, failedAt: null, error: null };
    } catch (error) {
      made[key] = { ...(made[key] ?? { title: game.title }), failedAt: Date.now(), attempts: (rec?.attempts ?? 0) + 1, error: error.message };
      log(`Couldn't make a project for ${game.title}: ${error.message}`);
    }
    writeJson(madeFile, made);
  }

  const retryAfter = (attempts) => Math.min(6 * 3600_000, 10 * 60_000 * 2 ** Math.max(0, attempts - 1));

  async function tick() {
    if (busy || !store.config.sorting?.moveChats || typeof t3.moveThread !== "function") return;
    busy = true;
    let moves = 0;
    try {
      if (store.config.sorting?.createProjects !== false && typeof t3.createProjectFromThread === "function") {
        for (const game of getGames()) {
          if (game.auto && game.kind === "game" && !game.hidden) await makeProject(game);
        }
      }
      if (unsupported && Date.now() - unsupported.at < UNSUPPORTED_RECHECK_MS) return;
      for (const game of getGames()) {
        if (game.kind !== "game" || game.auto || game.loose || game.hidden || !game.local || !game.projectId) continue;
        for (const t of game.threads) {
          if (!t.scratch || !t.local || !idle(t)) continue;
          const rec = state[t.id];
          if (rec?.movedTo === game.projectId) continue;
          if (rec?.failedAt && Date.now() - rec.failedAt < retryAfter(rec.attempts)) continue;
          if (moves >= MOVES_PER_PASS) return;
          moves++;
          try {
            await t3.moveThread(t.id, game.projectId);
            unsupported = null;
            state[t.id] = { movedTo: game.projectId, game: game.title, title: t.title, at: Date.now() };
            log(`Moved "${t.title}" from No project into ${game.title} in T3 Code.`);
          } catch (error) {
            if (MOVE_UNSUPPORTED.test(error.message)) {
              const version = t3.serverVersion?.() ?? null;
              if (!unsupported) log(`T3 Code${version ? ` ${version}` : ""} can't move chats between projects; update T3 Code to 0.1.14 or newer. Trying again in an hour.`);
              unsupported = { at: Date.now(), version };
              return;
            }
            state[t.id] = { failedAt: Date.now(), attempts: (rec?.attempts ?? 0) + 1, game: game.title, title: t.title, error: error.message };
            log(`Couldn't move "${t.title}" into ${game.title}: ${error.message}`);
          }
          writeJson(file, state);
        }
      }
    } finally {
      busy = false;
    }
  }

  function status() {
    const records = Object.values(state);
    const failed = records.filter((r) => r.failedAt && !r.movedTo).map((r) => ({ at: r.failedAt, text: `${r.title} → ${r.game}: ${r.error}` }));
    for (const r of Object.values(made)) if (r.error) failed.push({ at: r.failedAt, text: `New project for ${r.title}: ${r.error}` });
    failed.sort((a, b) => b.at - a.at);
    const lastError = unsupported
      ? `This T3 Code${unsupported.version ? ` (${unsupported.version})` : ""} can't move chats between projects. Update T3 Code to 0.1.14 or newer, then run Add to T3 Code again.`
      : failed[0]?.text ?? null;
    return {
      on: Boolean(store.config.sorting?.moveChats),
      makesProjects: Boolean(store.config.sorting?.moveChats) && store.config.sorting?.createProjects !== false,
      moved: records.filter((r) => r.movedTo).length,
      projectsMade: Object.values(made).filter((r) => r.projectId).length,
      failing: failed.length,
      unsupported: Boolean(unsupported),
      lastError,
    };
  }

  // The game a project was made for, by project id (for the history: "made from a No project chat").
  const madeFor = (projectId) => Object.values(made).find((r) => r.projectId === projectId) ?? null;

  const movedTo = (threadId) => (state[threadId]?.movedTo ? state[threadId].game : null);

  return { tick, status, movedTo, madeFor };
}
