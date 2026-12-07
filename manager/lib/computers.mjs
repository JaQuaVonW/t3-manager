// Every computer that shares the studio folder, and what its T3 Code has.
//
// Each computer writes computers/<its id>/snapshot.json in the shared folder: its name, when it
// last wrote, and the projects and threads its T3 Code has, with each project's documents and git
// remote. The other computers read it to show those games and threads. A computer writes only its
// own snapshot: when something changed (at most every 20 seconds), and every ten minutes so the
// others know it's on.

import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson, hash } from "./util.mjs";

const HEARTBEAT_MS = 10 * 60_000;
const MIN_GAP_MS = 20_000; // while agents work their threads change every few seconds; sync services upload every write
const ONLINE_MS = 25 * 60_000; // a computer counts as on when it wrote this recently

export function createComputers({ store }) {
  let lastHash = null;
  let lastWrite = 0;
  const cache = new Map(); // snapshot file -> { mtime, snapshot }

  const snapshotFile = (id) => store.path("computers", id, "snapshot.json");

  // data: { projects, threads }
  function publish(data) {
    const now = Date.now();
    const file = snapshotFile(store.computer.id);
    const h = hash(store.computer, data);
    const missing = !fs.existsSync(file); // first write, or the shared folder just changed
    if (!missing && (h === lastHash ? now - lastWrite < HEARTBEAT_MS : now - lastWrite < MIN_GAP_MS)) return false;
    writeJson(file, { computer: store.computer, at: now, ...data });
    lastHash = h;
    lastWrite = now;
    return true;
  }

  function readSnapshot(file) {
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
    const hit = cache.get(file);
    if (hit && hit.mtime === mtime) return hit.snapshot;
    const snapshot = readJson(file, null);
    if (snapshot) cache.set(file, { mtime, snapshot });
    return snapshot ?? hit?.snapshot ?? null;
  }

  // The other computers, newest first, each with its last snapshot.
  function others() {
    const self = store.computer.id;
    let ids = [];
    try {
      ids = fs.readdirSync(store.path("computers"), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== self).map((e) => e.name);
    } catch {
      return [];
    }
    const now = Date.now();
    const out = [];
    for (const id of ids) {
      const snapshot = readSnapshot(snapshotFile(id));
      if (!snapshot?.computer) continue;
      out.push({
        id,
        name: snapshot.computer.name || id,
        platform: snapshot.computer.platform ?? null,
        seenAt: snapshot.at ?? 0,
        online: now - (snapshot.at ?? 0) < ONLINE_MS,
        snapshot,
      });
    }
    return out.sort((a, b) => b.seenAt - a.seenAt);
  }

  // Every computer for the page: this one first.
  function list(localCounts = null) {
    const me = store.computer;
    const rows = [{ id: me.id, name: me.name, platform: me.platform, seenAt: Date.now(), online: true, self: true, projects: localCounts?.projects ?? null, threads: localCounts?.threads ?? null }];
    for (const o of others()) {
      rows.push({ id: o.id, name: o.name, platform: o.platform, seenAt: o.seenAt, online: o.online, self: false, projects: o.snapshot.projects?.length ?? 0, threads: o.snapshot.threads?.length ?? 0 });
    }
    return rows;
  }

  const nameOf = (id) => (id === store.computer.id ? store.computer.name : others().find((o) => o.id === id)?.name ?? null);
  const isOnline = (id) => id === store.computer.id || Boolean(others().find((o) => o.id === id)?.online);

  // Removes a computer that no longer shares this folder (its snapshot only; its runs and
  // summaries stay in the history).
  function forget(id) {
    if (id === store.computer.id) throw new Error("This is the computer you're on.");
    fs.rmSync(path.dirname(snapshotFile(id)), { recursive: true, force: true });
  }

  return { publish, others, list, nameOf, isOnline, forget };
}
