// Files No project chats into their game's project in T3 Code.
//
// A chat started in T3 Code's No project (or a scratch folder) is summarized like any other thread,
// and the summary names the game it was about. When that game has a project in this computer's
// T3 Code, the chat moves into that project, the same as Move to project in T3 Code: it keeps its
// messages and continues in the game's folder. A chat moves once it has stopped working; T3 Code
// refuses to move a thread mid-turn. What moved and what couldn't is kept in moved.json in this
// computer's data folder.

import { readJson, writeJson, log } from "./util.mjs";

const MOVES_PER_PASS = 3;

export function createSorter({ store, t3, getGames }) {
  const file = store.local("moved.json");
  let state = readJson(file, {});
  let busy = false;

  const retryAfter = (attempts) => Math.min(6 * 3600_000, 10 * 60_000 * 2 ** Math.max(0, attempts - 1));

  async function tick() {
    if (busy || !store.config.sorting?.moveChats || typeof t3.moveThread !== "function") return;
    busy = true;
    let moves = 0;
    try {
      for (const game of getGames()) {
        if (game.kind !== "game" || game.auto || game.loose || game.hidden || !game.local || !game.projectId) continue;
        for (const t of game.threads) {
          if (!t.scratch || !t.local || t.status === "working" || t.status === "needs-you") continue;
          const rec = state[t.id];
          if (rec?.movedTo === game.projectId) continue;
          if (rec?.failedAt && Date.now() - rec.failedAt < retryAfter(rec.attempts)) continue;
          if (moves >= MOVES_PER_PASS) return;
          moves++;
          try {
            await t3.moveThread(t.id, game.projectId);
            state[t.id] = { movedTo: game.projectId, game: game.title, title: t.title, at: Date.now() };
            log(`Moved "${t.title}" from No project into ${game.title} in T3 Code.`);
          } catch (error) {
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
    const failed = records.filter((r) => r.failedAt && !r.movedTo).sort((a, b) => b.failedAt - a.failedAt);
    return {
      on: Boolean(store.config.sorting?.moveChats),
      moved: records.filter((r) => r.movedTo).length,
      failing: failed.length,
      lastError: failed[0] ? `${failed[0].title} → ${failed[0].game}: ${failed[0].error}` : null,
    };
  }

  const movedTo = (threadId) => (state[threadId]?.movedTo ? state[threadId].game : null);

  return { tick, status, movedTo };
}
