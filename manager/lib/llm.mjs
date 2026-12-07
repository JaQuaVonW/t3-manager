// Runs a one-shot prompt through a coding agent CLI that is already signed in on this computer,
// so T3 Manager needs no API key of its own.
//
//   claude   claude -p --output-format json --model <model> --no-session-persistence
//   codex    codex exec --skip-git-repo-check -o <file> -
//   command  any program that reads the prompt on stdin and prints the reply on stdout

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IS_WINDOWS, run, extractJson } from "./util.mjs";

export function createLlm(store) {
  const workDir = store.path("cache", "llm");
  fs.mkdirSync(workDir, { recursive: true });

  const settings = () => store.config.summaries;

  function claudeCandidates() {
    const list = [];
    if (process.env.T3_MANAGER_CLAUDE) list.push(process.env.T3_MANAGER_CLAUDE);
    list.push("claude");
    if (IS_WINDOWS) {
      list.push("claude.cmd", path.join(os.homedir(), ".local", "bin", "claude.exe"));
    } else {
      list.push(path.join(os.homedir(), ".local", "bin", "claude"), path.join(os.homedir(), ".claude", "local", "claude"));
    }
    return list;
  }

  async function firstWorking(candidates, args, options) {
    let last = null;
    for (const candidate of candidates) {
      if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
      const r = await run(candidate, args, options);
      if (r.error && (r.error.code === "ENOENT" || r.error.code === "EACCES")) {
        last = r;
        continue;
      }
      return r;
    }
    return last ?? { code: null, stdout: "", stderr: "", error: new Error(`${candidates[0]} not found`) };
  }

  // Returns { ok, text, json, error }.
  async function ask(prompt, { model, timeoutMs = 5 * 60 * 1000 } = {}) {
    const s = settings();
    const env = s.env || {};
    let r;
    if (s.engine === "codex") {
      const outFile = path.join(workDir, `codex-${process.pid}-${Date.now()}.txt`);
      const args = ["exec", "--skip-git-repo-check", "-o", outFile];
      if (model) args.push("-m", model);
      args.push("-");
      r = await firstWorking(IS_WINDOWS ? ["codex", "codex.cmd"] : ["codex"], args, { input: prompt, env, cwd: workDir, timeoutMs });
      if (!r.error && r.code === 0) {
        const text = fs.readFileSync(outFile, "utf8");
        fs.rmSync(outFile, { force: true });
        return { ok: true, text, json: extractJson(text) };
      }
    } else if (s.engine === "command") {
      if (!s.command) return { ok: false, error: 'summaries.engine is "command" but summaries.command is empty' };
      const shellArgs = IS_WINDOWS ? ["/d", "/s", "/c", s.command] : ["-c", s.command];
      r = await run(IS_WINDOWS ? "cmd" : "sh", shellArgs, { input: prompt, env: { ...env, T3_MANAGER_MODEL: model ?? "" }, cwd: workDir, timeoutMs });
      if (!r.error && r.code === 0) return { ok: true, text: r.stdout, json: extractJson(r.stdout) };
    } else {
      const args = ["-p", "--output-format", "json", "--no-session-persistence"];
      if (model) args.push("--model", model);
      r = await firstWorking(claudeCandidates(), args, { input: prompt, env, cwd: workDir, timeoutMs });
      if (!r.error && r.code === 0) {
        const envelope = extractJson(r.stdout);
        if (envelope && envelope.is_error) return { ok: false, error: String(envelope.result ?? "claude reported an error").slice(0, 400) };
        const text = envelope?.result ?? r.stdout;
        return { ok: true, text, json: envelope?.structured_output ?? extractJson(text) };
      }
    }
    const reason = r?.error ? r.error.message : (r?.stderr || r?.stdout || "").trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 400) || `exit ${r?.code}`;
    return { ok: false, error: reason };
  }

  return { ask };
}
