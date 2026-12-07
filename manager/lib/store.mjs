// Where T3 Manager keeps its own data: ~/.t3-manager unless T3_MANAGER_HOME or --home says otherwise.
//
//   config.json        settings (summaries, agents, connection overrides)
//   games.json         per-game settings you change in the app (name, stage, hidden)
//   assignments.json   which role works on which game, on what schedule
//   roles/<id>/        ROLE.md (the job) and shelf/ (the research the role reads every run)
//   notes/<game>.md    notes you or another assistant keep about a game
//   runs/<id>.json     one record per agent run, with its report
//   cache/             thread summaries and game summaries
//   token              T3 Code read-only token for this app

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeJson, log } from "./util.mjs";

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_CONFIG = {
  port: 7788,
  t3: {
    url: null, // T3 Code server address; read from ~/.t3/userdata/server-runtime.json when empty
    home: null, // T3 Code home folder; T3CODE_HOME or ~/.t3 when empty
    cli: null, // path to the t3 CLI; found automatically when empty
  },
  summaries: {
    enabled: true,
    // "claude" runs `claude -p`, "codex" runs `codex exec`, "command" runs summaries.command.
    engine: "claude",
    threadModel: "haiku",
    gameModel: "sonnet",
    command: null, // for engine "command": a program that reads the prompt on stdin and prints the reply
    env: {}, // extra environment for the summary command, such as {"CLAUDE_CONFIG_DIR": "..."}
    concurrency: 2,
    gameRefreshMinutes: 20,
  },
  agents: {
    enabled: true,
    maxConcurrentRuns: 2,
    missedRunGraceHours: 6, // a run missed while T3 Manager was closed still starts if it is this recent
    runTimeoutHours: 6,
  },
  claudeConfigDirs: [], // extra Claude Code config folders to read project memory from
  newGameFolder: null, // where New game makes folders; the home folder when empty
};

export function createStore(homeArg) {
  const home = path.resolve(homeArg || process.env.T3_MANAGER_HOME || path.join(os.homedir(), ".t3-manager"));
  const p = (...parts) => path.join(home, ...parts);
  for (const dir of ["roles", "notes", "runs", "cache/threads", "cache/games"]) fs.mkdirSync(p(dir), { recursive: true });

  const merge = (base, over) => {
    const out = { ...base };
    for (const [k, v] of Object.entries(over || {})) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" ? merge(base[k], v) : v;
    }
    return out;
  };

  let config = merge(DEFAULT_CONFIG, readJson(p("config.json"), {}));
  if (!fs.existsSync(p("config.json"))) writeJson(p("config.json"), config);

  // First run: copy the example roles in so there is something to assign.
  const bundledRoles = path.join(APP_DIR, "roles");
  if (fs.readdirSync(p("roles")).length === 0 && fs.existsSync(bundledRoles)) {
    fs.cpSync(bundledRoles, p("roles"), { recursive: true });
    log(`Copied the example roles into ${p("roles")}.`);
  }

  return {
    home,
    path: p,
    get config() {
      return config;
    },
    saveConfig(patch) {
      config = merge(config, patch);
      writeJson(p("config.json"), config);
      return config;
    },
    games: () => readJson(p("games.json"), {}),
    saveGames: (games) => writeJson(p("games.json"), games),
    assignments: () => readJson(p("assignments.json"), []),
    saveAssignments: (list) => writeJson(p("assignments.json"), list),
  };
}
