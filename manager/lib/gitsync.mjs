// Keeps the studio data in step with a private GitHub repo, so every computer that syncs through
// the same repo sees the same studio.
//
// The studio data lives in studio/ in this computer's data folder, a clone of the repo. Every two
// minutes, and a few seconds after you change something, T3 Manager commits what changed, merges
// what the other computers pushed, and pushes. Each computer writes its own snapshot and each
// record (a run, a note, an assignment, a summary) is its own file, so merges rarely touch the same
// file; when they do, the version already on GitHub wins. Git does the talking to GitHub with the
// sign-in it already has on this computer (Git Credential Manager, or SSH keys).

import fs from "node:fs";
import path from "node:path";
import { run, log, firstLine } from "./util.mjs";

const INTERVAL_MS = 2 * 60_000;
const SOON_MS = 8_000;

// "you/t3-studio", "github.com/you/t3-studio" or a full URL.
export function repoUrl(repo) {
  const text = String(repo || "").trim();
  if (!text) return null;
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/|\/|[A-Za-z]:[\\/])/.test(text)) return text;
  const m = /^(?:github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(text);
  return m ? `https://github.com/${m[1]}/${m[2]}.git` : null;
}

const ownerAndName = (url) => /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.slice(1, 3).join("/") ?? null;

export function createGitSync({ store, onSynced = () => {} }) {
  const status = { lastSyncAt: null, lastError: null, running: false, pushedAt: null };
  let timer = null;
  let soonTimer = null;
  let chain = Promise.resolve();

  const dir = () => store.local("studio");
  const env = (interactive) => ({ GIT_TERMINAL_PROMPT: "0", ...(interactive ? {} : { GCM_INTERACTIVE: "never" }) });
  const git = (args, { interactive = false, cwd = dir(), timeoutMs = 120_000 } = {}) => run("git", args, { cwd, env: env(interactive), timeoutMs });
  const failText = (r) => firstLine((r.stderr || r.stdout || (r.error ? r.error.message : "") || `git exited ${r.code}`).trim().split(/\r?\n/).filter((l) => !/^hint:/i.test(l)).slice(-2).join(" "), 300);

  async function ensureIdentity() {
    for (const [key, value] of [
      ["user.name", `${store.computer.name} (T3 Manager)`],
      ["user.email", "t3-manager@users.noreply.github.com"],
    ]) {
      const r = await git(["config", key]);
      if (r.code !== 0 || !String(r.stdout).trim()) await git(["config", key, value]);
    }
    await git(["config", "core.autocrlf", "false"]);
  }

  function writeRepoFiles() {
    const files = {
      ".gitattributes": "* -text\n",
      ".gitignore": "*.tmp\n",
      "README.md": "# T3 Manager studio\n\nStudio data that T3 Manager keeps in step between computers: games, notes, roles, assignments, agent run reports, summaries and what each computer's T3 Code has. T3 Manager writes this repo; there is nothing to edit here by hand.\n",
    };
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir(), name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, text);
    }
  }

  // Clones the repo into studio/ (making it on GitHub, private, when it doesn't exist and the gh CLI
  // is signed in), moves this computer's studio data into it and syncs once.
  async function setup(repo) {
    const url = repoUrl(repo);
    if (!url) throw new Error("Give the repo as owner/name, such as you/t3-studio, or its full URL.");
    const target = dir();
    if (fs.existsSync(path.join(target, ".git"))) {
      const current = await git(["remote", "get-url", "origin"]);
      if (String(current.stdout).trim() !== url) {
        fs.renameSync(target, `${target}-${Date.now()}`);
      }
    } else if (fs.existsSync(target) && fs.readdirSync(target).length) {
      fs.renameSync(target, `${target}-${Date.now()}`);
    }
    if (!fs.existsSync(path.join(target, ".git"))) {
      let r = await git(["clone", url, target], { interactive: true, cwd: store.home, timeoutMs: 300_000 });
      if (r.code !== 0 && /not found|does not exist|could not read from remote/i.test(`${r.stderr}${r.stdout}`) && ownerAndName(url)) {
        const made = await run("gh", ["repo", "create", ownerAndName(url), "--private", "--description", "T3 Manager studio data"], { timeoutMs: 60_000 });
        if (made.code === 0) {
          log(`Made the private repo ${ownerAndName(url)} on GitHub.`);
          r = await git(["clone", url, target], { interactive: true, cwd: store.home, timeoutMs: 300_000 });
        } else if (made.error?.code === "ENOENT") {
          throw new Error(`${ownerAndName(url)} isn't on GitHub yet. Make it as a private repo at github.com/new, then save again.`);
        } else {
          throw new Error(`${ownerAndName(url)} isn't on GitHub yet, and gh couldn't make it: ${failText(made)}`);
        }
      }
      if (r.code !== 0) throw new Error(`Couldn't clone ${url}: ${failText(r)}`);
    }
    await ensureIdentity();
    writeRepoFiles();
    const moved = store.setSyncRepo(repo);
    log(`Studio data syncs through ${url}${moved.copied ? ` (copied ${moved.copied} files from this computer)` : ""}.`);
    await sync({ interactive: true });
    start();
    return { url, ...moved };
  }

  async function stop() {
    clearInterval(timer);
    clearTimeout(soonTimer);
    timer = null;
    store.setSyncRepo(null);
  }

  async function branch() {
    const r = await git(["symbolic-ref", "--short", "HEAD"]);
    return String(r.stdout).trim() || "main";
  }

  // Takes GitHub's side of files both computers changed, and keeps every JSON file whole.
  async function resolveConflicts(remote) {
    const unmerged = await git(["diff", "--name-only", "--diff-filter=U"]);
    for (const file of String(unmerged.stdout).split(/\r?\n/).filter(Boolean)) {
      const theirs = await git(["checkout", "--theirs", "--", file]);
      if (theirs.code === 0) await git(["add", "--", file]);
      else await git(["rm", "-q", "--", file]);
    }
    const changed = await git(["diff", "--name-only", "HEAD", remote]);
    for (const file of String(changed.stdout).split(/\r?\n/).filter((f) => f.endsWith(".json"))) {
      try {
        JSON.parse(fs.readFileSync(path.join(dir(), file), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        await git(["checkout", remote, "--", file]);
        await git(["add", "--", file]);
      }
    }
  }

  async function syncOnce({ interactive = false } = {}) {
    if (!store.config.sync?.repo || !fs.existsSync(path.join(dir(), ".git"))) return;
    const name = await branch();
    await git(["add", "-A"]);
    const pending = await git(["status", "--porcelain"]);
    if (String(pending.stdout).trim()) {
      const c = await git(["commit", "-q", "--no-verify", "-m", `${store.computer.name}: sync`]);
      if (c.code !== 0) throw new Error(`Couldn't commit: ${failText(c)}`);
    }
    // Another computer can push between this fetch and this push; then fetch, merge and push again.
    for (let attempt = 1; ; attempt++) {
      const fetched = await git(["fetch", "-q", "origin"], { interactive });
      if (fetched.code !== 0) throw new Error(`Couldn't reach GitHub: ${failText(fetched)}`);
      const remote = `origin/${name}`;
      const hasRemote = (await git(["rev-parse", "--verify", "-q", remote])).code === 0;
      if (hasRemote) {
        const hasLocal = (await git(["rev-parse", "--verify", "-q", "HEAD"])).code === 0;
        if (!hasLocal) {
          await git(["reset", "-q", "--hard", remote]);
        } else {
          const merged = await git(["merge", "-q", "--no-edit", "-X", "theirs", "--allow-unrelated-histories", remote]);
          if (merged.code !== 0) {
            await resolveConflicts(remote);
            const done = await git(["commit", "-q", "--no-verify", "--no-edit", "-m", `${store.computer.name}: merge`]);
            if (done.code !== 0 && !/nothing to commit/i.test(`${done.stdout}${done.stderr}`)) throw new Error(`Couldn't merge: ${failText(done)}`);
          }
        }
      }
      const ahead = hasRemote ? await git(["rev-list", "--count", `${remote}..HEAD`]) : { code: 0, stdout: "1" };
      if (ahead.code !== 0 || Number(String(ahead.stdout).trim()) === 0) break;
      const pushed = await git(["push", "-q", "-u", "origin", `HEAD:${name}`], { interactive });
      if (pushed.code === 0) {
        status.pushedAt = Date.now();
        break;
      }
      if (attempt >= 3 || !/rejected|fetch first|non-fast-forward/i.test(`${pushed.stderr}${pushed.stdout}`)) throw new Error(`Couldn't push: ${failText(pushed)}`);
    }
    status.lastSyncAt = Date.now();
    status.lastError = null;
    onSynced();
  }

  // One sync at a time; a failure is reported and tried again next time.
  function sync(options = {}) {
    chain = chain.then(async () => {
      status.running = true;
      try {
        await syncOnce(options);
      } catch (error) {
        if (status.lastError !== error.message) log(`GitHub sync: ${error.message}`);
        status.lastError = error.message;
      } finally {
        status.running = false;
      }
    });
    return chain;
  }

  function start() {
    if (timer || !store.config.sync?.repo) return;
    timer = setInterval(() => sync(), INTERVAL_MS);
    timer.unref?.();
    sync();
  }

  // After you change something: sync in a few seconds.
  function soon() {
    if (!store.config.sync?.repo) return;
    clearTimeout(soonTimer);
    soonTimer = setTimeout(() => sync(), SOON_MS);
  }

  const view = () => ({ on: Boolean(store.config.sync?.repo), repo: store.config.sync?.repo ?? null, url: repoUrl(store.config.sync?.repo), ...status });

  return { setup, stop, start, sync, soon, status: view };
}
