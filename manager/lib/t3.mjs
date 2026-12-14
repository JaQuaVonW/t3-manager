// Talking to T3 Code: finding the server, a read-only token for its HTTP API, the t3 CLI for
// starting agent threads, and T3 Code's WebSocket API for moving a thread into another project.

import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { IS_WINDOWS, run, log, extractJson, firstLine } from "./util.mjs";

// T3 Code's answer to threads.moveWorkspace when it's older than 0.1.14 and can't move threads.
export const MOVE_UNSUPPORTED = /Unknown request tag: threads\.moveWorkspace/;

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function createT3(store, overrides = {}) {
  const cfg = () => ({ ...store.config.t3, ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v != null)) });
  const tokenFile = store.local("token");

  const homes = () => {
    const list = [];
    if (cfg().home) list.push(cfg().home);
    if (process.env.T3CODE_HOME) list.push(process.env.T3CODE_HOME);
    list.push(path.join(os.homedir(), ".t3"));
    return [...new Set(list)];
  };

  function discoverOrigin() {
    if (cfg().url) return { origin: cfg().url.replace(/\/+$/, ""), source: "settings" };
    if (process.env.T3_URL) return { origin: process.env.T3_URL.replace(/\/+$/, ""), source: "T3_URL" };
    for (const home of homes()) {
      for (const sub of ["userdata", "dev"]) {
        const file = path.join(home, sub, "server-runtime.json");
        try {
          const state = JSON.parse(fs.readFileSync(file, "utf8"));
          if (typeof state.origin === "string") return { origin: state.origin.replace(/\/+$/, ""), source: file, version: state.serverVersion ?? null };
        } catch {
          // not there, try the next one
        }
      }
    }
    return { origin: "http://127.0.0.1:3773", source: "default port" };
  }

  // T3 Code keeps No project chats in <its home>/scratch.
  const scratchRoots = () => homes().map((h) => path.join(h, "scratch"));

  function cliCandidates() {
    const list = [];
    if (cfg().cli) list.push(cfg().cli);
    if (process.env.T3_CLI) list.push(process.env.T3_CLI);
    for (const home of homes()) list.push(path.join(home, "bin", IS_WINDOWS ? "t3.cmd" : "t3"));
    list.push(IS_WINDOWS ? "t3.cmd" : "t3");
    if (IS_WINDOWS) list.push("t3");
    return [...new Set(list)];
  }

  let workingCli = null;
  async function cli(args, options = {}) {
    const candidates = workingCli ? [workingCli] : cliCandidates();
    const tried = [];
    for (const candidate of candidates) {
      if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
      const result = await run(candidate, args, options);
      if (result.error && (result.error.code === "ENOENT" || result.error.code === "EACCES")) {
        tried.push(`${candidate}: ${result.error.code}`);
        continue;
      }
      workingCli = candidate;
      return { ...result, cli: candidate };
    }
    return { code: null, stdout: "", stderr: "", error: new Error(`t3 CLI not found (tried ${tried.join("; ") || candidates.join(", ")})`) };
  }

  async function issueToken() {
    const base = ["auth", "session", "issue", "--scope", "orchestration:read", "--label", "t3-manager", "--token-only"];
    for (const extra of [["--ttl", "30d"], []]) {
      const r = await cli([...base, ...extra], { timeoutMs: 90_000 });
      if (r.error && !r.cli) return { token: null, reason: r.error.message };
      const token = `${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
      if (r.code === 0 && token && !/\s/.test(token) && token.length >= 16) {
        try {
          fs.writeFileSync(tokenFile, token + "\n", { mode: 0o600 });
        } catch (error) {
          log(`Could not save the token: ${error.message}`);
        }
        log(`Issued a read-only T3 Code token with ${r.cli}.`);
        return { token };
      }
      if (extra.length === 0) return { token: null, reason: (r.stderr || r.stdout || "").trim().split(/\r?\n/).at(-1) };
    }
    return { token: null, reason: "unknown" };
  }

  const conn = { origin: null, originSource: null, token: null, tokenSource: null, error: null, hint: null, connected: false };

  async function ensureToken(forceNew = false) {
    if (!forceNew) {
      if (overrides.token) return ((conn.tokenSource = "--token"), (conn.token = overrides.token));
      if (process.env.T3_TOKEN) return ((conn.tokenSource = "T3_TOKEN"), (conn.token = process.env.T3_TOKEN));
      try {
        const saved = fs.readFileSync(tokenFile, "utf8").trim();
        if (saved) return ((conn.tokenSource = "saved token"), (conn.token = saved));
      } catch {
        // none saved
      }
    }
    const issued = await issueToken();
    if (!issued.token) {
      conn.error = "No token for T3 Code yet.";
      conn.hint = `Issue one with: t3 auth session issue --scope orchestration:read --label t3-manager --token-only > "${tokenFile}"  (${issued.reason ?? ""})`;
      return null;
    }
    conn.tokenSource = "t3 CLI";
    conn.token = issued.token;
    return issued.token;
  }

  let rejected = 0;
  async function api(pathname, { timeoutMs = 20_000 } = {}) {
    if (!conn.origin) Object.assign(conn, (({ origin, source }) => ({ origin, originSource: source }))(discoverOrigin()));
    if (!conn.token && !(await ensureToken())) throw new ApiError(conn.error, 0);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(`${conn.origin}${pathname}`, {
        headers: { authorization: `Bearer ${conn.token}`, "x-t3-orchestration-protocol": "2", accept: "application/json" },
        signal: controller.signal,
      });
    } catch (error) {
      const reason = error.name === "AbortError" ? "timed out" : (error.cause?.code ?? error.message);
      conn.connected = false;
      conn.error = "T3 Code isn't running, or it isn't at the address T3 Manager found.";
      conn.hint = `Tried ${conn.origin} (from ${conn.originSource}): ${reason}. Open T3 Code, or set the address in Settings.`;
      conn.origin = null; // look again next time; T3 Code may have moved ports
      throw new ApiError(conn.error, 0);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (response.status === 401 && conn.tokenSource !== "--token" && conn.tokenSource !== "T3_TOKEN" && rejected < 2) {
      rejected++;
      try {
        fs.unlinkSync(tokenFile);
      } catch {
        // already gone
      }
      conn.token = null;
      log("T3 Code rejected the saved token; issuing a new one.");
      return api(pathname, { timeoutMs });
    }
    if (!response.ok) {
      let detail = text.slice(0, 300);
      try {
        const body = JSON.parse(text);
        detail = body.reason ?? body.message ?? body._tag ?? detail;
      } catch {
        // keep text
      }
      conn.connected = false;
      conn.error = `T3 Code answered ${response.status}: ${detail}`;
      conn.hint = response.status === 403 ? "The token lacks orchestration:read. Delete the token file in T3 Manager's data folder and restart." : null;
      throw new ApiError(conn.error, response.status, text);
    }
    rejected = 0;
    conn.connected = true;
    conn.error = null;
    conn.hint = null;
    return JSON.parse(text);
  }

  async function shell() {
    const snapshot = await api("/api/orchestration/shell?omitIdleSubagents=1");
    if (snapshot.resumable) throw new ApiError("T3 Code sent a resume marker instead of a snapshot", 0);
    return snapshot;
  }

  const transcript = (threadId) => api(`/api/orchestration/threads/${encodeURIComponent(threadId)}/transcript`, { timeoutMs: 60_000 });

  // Starts an agent thread in a project and waits for it to finish. The message goes in on stdin.
  // Resolves with { status, threadId, runId, reply, error, output, exitCode }.
  async function launchThread({ projectId, title, message, provider, model, options = [], outputSchemaFile, timeoutMs, onSpawn }) {
    const args = ["thread", "start", projectId, "-", "--title", title, "--wait", "--json"];
    if (outputSchemaFile) args.push("--output-schema", outputSchemaFile);
    if (provider && model) {
      args.push("--provider", provider, "--model", model);
      for (const opt of options) args.push("--option", opt);
    } else if (model) {
      args.push("--model", model);
    }
    const r = await cli(args, { input: message, timeoutMs, onSpawn });
    if (r.error && !r.cli) return { status: "failed", error: r.error.message, exitCode: null };
    // --json prints one JSON object, possibly across several lines and after log lines.
    const parsed = extractJson(r.stdout);
    const status = r.code === 2 ? "needs_you" : parsed?.status ?? (r.code === 0 ? "completed" : "failed");
    return {
      status,
      threadId: parsed?.threadId ?? null,
      runId: parsed?.runId ?? null,
      reply: parsed?.reply ?? null,
      error: parsed?.error ?? (r.code !== 0 && r.code !== 2 ? (r.stderr || r.stdout || "").trim().slice(-800) || `t3 exited ${r.code}` : null),
      output: parsed?.output ?? null,
      exitCode: r.code,
    };
  }

  // Moving threads needs a second token with orchestration:operate, issued the first time it's needed.
  const operateFile = store.local("token-operate");
  async function operateToken(fresh = false) {
    if (!fresh) {
      try {
        const saved = fs.readFileSync(operateFile, "utf8").trim();
        if (saved) return saved;
      } catch {
        // none yet
      }
    }
    const base = ["auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--label", "t3-manager-sort", "--token-only"];
    for (const extra of [["--ttl", "30d"], []]) {
      const r = await cli([...base, ...extra], { timeoutMs: 90_000 });
      const token = `${r.stdout}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
      if (r.code === 0 && token && !/\s/.test(token) && token.length >= 16) {
        fs.writeFileSync(operateFile, token + "\n", { mode: 0o600 });
        log("Issued a T3 Code token for moving threads between projects.");
        return token;
      }
      if (r.error && !r.cli) throw new Error(r.error.message);
    }
    throw new Error("The t3 CLI didn't issue a token for moving threads.");
  }

  // One call on T3 Code's WebSocket API (Effect RPC, JSON frames): send a Request, wait for its Exit.
  async function rpc(tag, payload, { timeoutMs = 30_000, freshToken = false } = {}) {
    if (typeof WebSocket !== "function") throw new Error("This Node.js has no WebSocket; use Node 22 or newer.");
    if (!conn.origin) Object.assign(conn, (({ origin, source }) => ({ origin, originSource: source }))(discoverOrigin()));
    const token = await operateToken(freshToken);
    const url = `${conn.origin.replace(/^http/i, "ws")}/ws?orchestrationProtocol=2`;
    const result = await new Promise((resolve) => {
      let opened = false;
      let settled = false;
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // already closed
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ok: false, opened, error: `T3 Code didn't answer ${tag} in time.` }), timeoutMs);
      ws.onopen = () => {
        opened = true;
        ws.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
      };
      ws.onmessage = (event) => {
        let messages;
        try {
          const parsed = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
          messages = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
          return;
        }
        for (const m of messages) {
          if (m?._tag === "Exit" && String(m.requestId) === "1") {
            if (m.exit?._tag === "Success") finish({ ok: true, value: m.exit.value });
            else finish({ ok: false, opened, error: describeCause(m.exit?.cause) });
          } else if (m?._tag === "Defect" || m?._tag === "ClientProtocolError") {
            finish({ ok: false, opened, error: firstLine(JSON.stringify(m.defect ?? m), 300) });
          }
        }
      };
      ws.onerror = () => finish({ ok: false, opened, error: opened ? "The connection to T3 Code dropped." : "T3 Code refused the connection." });
      ws.onclose = (event) => finish({ ok: false, opened, error: `T3 Code closed the connection${event.reason ? `: ${event.reason}` : ""}.` });
    });
    if (result.ok) return result.value;
    // A token T3 Code no longer knows is refused before the connection opens: issue a new one once.
    if (!result.opened && !freshToken) return rpc(tag, payload, { timeoutMs, freshToken: true });
    throw new Error(result.error);
  }

  function describeCause(cause) {
    const parts = Array.isArray(cause) ? cause : [cause];
    for (const part of parts) {
      const e = part?.error ?? part?.defect;
      if (!e) continue;
      if (typeof e === "string") return e;
      const text = e.message ?? e.reason ?? e.detail ?? (typeof e.cause === "string" ? e.cause : null) ?? e._tag;
      if (text) return String(text);
    }
    return "T3 Code refused the request.";
  }

  // Moves a thread into a project, the same as Move to project in T3 Code. T3 Code refuses while
  // the thread is still working. T3 Code before 0.1.14 has no threads.moveWorkspace and answers
  // "Unknown request tag"; MOVE_UNSUPPORTED recognizes that answer.
  const moveThread = (threadId, projectId) => rpc("threads.moveWorkspace", { threadId, target: { type: "project", projectId } });

  // Turns a No project chat's folder into a project in place (Create project from chat in T3 Code).
  // T3 Code titles it after the chat and moves every chat working in that folder into it.
  const createProjectFromThread = (threadId) => rpc("projects.createFromThread", { threadId });

  const renameProject = (projectId, title) =>
    rpc("projects.mutate", { type: "project.update", commandId: `t3-manager-rename:${crypto.randomUUID()}`, projectId, title });

  // The version of the T3 Code server that's running, when it says (from server-runtime.json).
  const serverVersion = () => discoverOrigin().version ?? null;

  return { conn, api, shell, transcript, launchThread, cli, discoverOrigin, ensureToken, scratchRoots, moveThread, createProjectFromThread, renameProject, serverVersion };
}
