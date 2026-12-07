// Talking to T3 Code: finding the server, a read-only token for its HTTP API, and the t3 CLI
// for starting agent threads.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IS_WINDOWS, run, log, extractJson } from "./util.mjs";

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
          if (typeof state.origin === "string") return { origin: state.origin.replace(/\/+$/, ""), source: file };
        } catch {
          // not there, try the next one
        }
      }
    }
    return { origin: "http://127.0.0.1:3773", source: "default port" };
  }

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

  return { conn, api, shell, transcript, launchThread, cli, discoverOrigin, ensureToken };
}
