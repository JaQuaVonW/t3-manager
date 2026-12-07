// Roles, assignments and the scheduler.
//
// A role is a job: roles/<id>/ROLE.md holds its instructions, roles/<id>/shelf/ holds the research
// it reads on every run. An assignment puts a role on a game with a schedule and an optional
// spending cap, and names the computer it runs on: that computer's T3 Manager starts each scheduled
// run as a T3 Code thread in the game's project there and waits for its report. Reports land in the
// studio data, so every computer sees them.

import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson, readText, shortId, log, slugify, extractJson, firstLine } from "./util.mjs";

const SHELF_INLINE_BUDGET = 45_000;

export const REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "1-3 sentences in plain English: what you did this run and what happened." },
    actions: { type: "array", items: { type: "string" }, description: "One line per change you made. Empty if you changed nothing." },
    spend: {
      type: "object",
      properties: { amount: { type: "number" }, unit: { type: "string" } },
      required: ["amount", "unit"],
      additionalProperties: false,
      description: "What you spent this run, such as 12 ad credits. Amount 0 if nothing.",
    },
    nextSteps: { type: "array", items: { type: "string" } },
    needsAttention: { type: "string", description: "What the owner must do or decide. Empty string if nothing." },
  },
  required: ["summary", "actions", "spend", "nextSteps", "needsAttention"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Roles

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: m[2].trim() };
}

function renderRole(meta, body) {
  const lines = Object.entries(meta)
    .filter(([, v]) => v != null && String(v).trim() !== "")
    .map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, " ")}`);
  return `---\n${lines.join("\n")}\n---\n\n${String(body || "").trim()}\n`;
}

export function createAgents({ store, t3, getGames, getGameSheet, getScan, defaultComputerFor = () => null }) {
  const rolesDir = () => store.path("roles");
  const runFile = (id) => store.path("runs", `${id}.json`);
  const schemaFile = store.local("report-schema.json");
  const me = () => store.computer;
  const runsHere = (a) => (a.computer ?? me().id) === me().id;
  const ranHere = (r) => (r.computer?.id ?? me().id) === me().id;
  writeJson(schemaFile, REPORT_SCHEMA);
  const live = new Map(); // runId -> child process

  // -- roles ---------------------------------------------------------------

  function listRoles() {
    let dirs = [];
    try {
      dirs = fs.readdirSync(rolesDir(), { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return [];
    }
    return dirs
      .map((d) => readRole(d.name))
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function readRole(id) {
    const dir = path.join(rolesDir(), id);
    const text = readText(path.join(dir, "ROLE.md"));
    if (text == null) return null;
    const { meta, body } = parseFrontmatter(text);
    const shelfDir = path.join(dir, "shelf");
    let shelf = [];
    try {
      shelf = fs
        .readdirSync(shelfDir, { withFileTypes: true })
        .filter((f) => f.isFile() && !f.name.startsWith("."))
        .map((f) => {
          const file = path.join(shelfDir, f.name);
          const head = readText(file, 3000) ?? "";
          const heading = head.split("\n").find((l) => /^#\s+/.test(l));
          return { name: f.name, path: file, size: fs.statSync(file).size, title: heading ? heading.replace(/^#\s+/, "").trim() : f.name };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      // no shelf yet
    }
    return {
      id,
      name: meta.name || id,
      description: meta.description || firstLine(body, 160),
      color: meta.color || null,
      model: meta.model || null,
      provider: meta.provider || null,
      options: meta.options ? meta.options.split(",").map((s) => s.trim()).filter(Boolean) : [],
      body,
      shelf,
      dir,
    };
  }

  function saveRole(id, { name, description, color, model, provider, options, body }) {
    const existing = id ? readRole(id) : null;
    const newId = id || uniqueRoleId(name);
    const dir = path.join(rolesDir(), newId);
    fs.mkdirSync(path.join(dir, "shelf"), { recursive: true });
    const meta = {
      name: name ?? existing?.name ?? newId,
      description: description ?? existing?.description ?? "",
      color: color ?? existing?.color ?? "",
      model: model ?? existing?.model ?? "",
      provider: provider ?? existing?.provider ?? "",
      options: Array.isArray(options) ? options.join(", ") : (options ?? existing?.options?.join(", ") ?? ""),
    };
    fs.writeFileSync(path.join(dir, "ROLE.md"), renderRole(meta, body ?? existing?.body ?? ""));
    return readRole(newId);
  }

  function uniqueRoleId(name) {
    const base = slugify(name || "role");
    let id = base;
    for (let i = 2; fs.existsSync(path.join(rolesDir(), id)); i++) id = `${base}-${i}`;
    return id;
  }

  function deleteRole(id) {
    if (assignments().some((a) => a.roleId === id)) throw new Error("Remove this role's assignments first.");
    fs.rmSync(path.join(rolesDir(), id), { recursive: true, force: true });
  }

  function shelfPath(roleId, name) {
    const safe = path.basename(String(name || "")).replace(/[^\w .()-]/g, "_");
    if (!safe || safe.startsWith(".")) throw new Error("Bad file name.");
    return path.join(rolesDir(), roleId, "shelf", safe);
  }

  function saveShelf(roleId, name, text) {
    const file = shelfPath(roleId, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(text ?? ""));
  }

  const readShelf = (roleId, name) => readText(shelfPath(roleId, name));
  const deleteShelf = (roleId, name) => fs.rmSync(shelfPath(roleId, name), { force: true });

  // -- assignments ---------------------------------------------------------

  const assignments = () => store.assignments();
  function updateAssignment(id, patch) {
    const a = assignments().find((x) => x.id === id);
    if (a) store.saveAssignment({ ...a, ...patch });
  }

  function saveAssignment(input) {
    const list = assignments();
    const now = Date.now();
    const existing = input.id ? list.find((a) => a.id === input.id) : null;
    const a = {
      ...(existing ?? { id: shortId(), createdAt: now, lastSlot: null, lastRunId: null }),
      roleId: input.roleId ?? existing?.roleId,
      gameId: input.gameId ?? existing?.gameId,
      task: input.task ?? existing?.task ?? "",
      schedule: normalizeSchedule(input.schedule ?? existing?.schedule),
      spendCap: normalizeCap(input.spendCap !== undefined ? input.spendCap : existing?.spendCap),
      enabled: input.enabled ?? existing?.enabled ?? true,
      model: input.model ?? existing?.model ?? "",
      provider: input.provider ?? existing?.provider ?? "",
    };
    if (!readRole(a.roleId)) throw new Error("Unknown role.");
    if (!a.gameId) throw new Error("Pick a game.");
    a.computer = input.computer || existing?.computer || defaultComputerFor(a.gameId) || me().id;
    // A changed schedule starts counting from now, so it doesn't fire for slots already past.
    if (!existing || JSON.stringify(existing.schedule) !== JSON.stringify(a.schedule)) a.lastSlot = now;
    store.saveAssignment(a);
    return a;
  }

  function deleteAssignment(id) {
    store.deleteAssignment(id);
  }

  function normalizeSchedule(s) {
    if (!s || s.type === "manual") return { type: "manual" };
    if (s.type === "every") return { type: "every", hours: Math.max(1, Number(s.hours) || 24) };
    const time = /^([01]?\d|2[0-3]):([0-5]\d)$/.test(s.time ?? "") ? s.time : "09:00";
    const days = Array.isArray(s.days) && s.days.length ? [...new Set(s.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort() : [0, 1, 2, 3, 4, 5, 6];
    return { type: "daily", time, days };
  }

  function normalizeCap(c) {
    if (!c || c.amount === "" || c.amount == null || !(Number(c.amount) >= 0)) return null;
    return { amount: Number(c.amount), unit: String(c.unit || "ad credits").trim(), per: ["day", "week", "run"].includes(c.per) ? c.per : "day" };
  }

  // The first scheduled time strictly after `after` (ms), or null for manual.
  function nextSlot(schedule, after) {
    if (schedule.type === "every") return after + schedule.hours * 3600_000;
    if (schedule.type !== "daily") return null;
    const [h, m] = schedule.time.split(":").map(Number);
    const d = new Date(after);
    d.setSeconds(0, 0);
    d.setHours(h, m);
    if (d.getTime() <= after) d.setDate(d.getDate() + 1);
    for (let i = 0; i < 8; i++) {
      if (schedule.days.includes(d.getDay())) return d.getTime();
      d.setDate(d.getDate() + 1);
      d.setHours(h, m, 0, 0);
    }
    return null;
  }

  function describeSchedule(s) {
    if (s.type === "every") return s.hours === 1 ? "every hour" : `every ${s.hours} hours`;
    if (s.type !== "daily") return "by hand";
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = s.days.length === 7 ? "every day" : s.days.join(",") === "1,2,3,4,5" ? "weekdays" : s.days.map((d) => names[d]).join(", ");
    return `${days} at ${s.time}`;
  }

  // -- runs ----------------------------------------------------------------

  function listRuns({ gameId, roleId, assignmentId, limit = 200 } = {}) {
    let files = [];
    try {
      files = fs.readdirSync(store.path("runs")).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    return files
      .map((f) => readJson(store.path("runs", f), null))
      .filter(Boolean)
      .filter((r) => (!gameId || r.gameId === gameId) && (!roleId || r.roleId === roleId) && (!assignmentId || r.assignmentId === assignmentId))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, limit);
  }

  const getRun = (id) => readJson(runFile(id), null);
  const saveRun = (run) => writeJson(runFile(run.id), run);

  function spentSoFar(assignment, per) {
    const since = per === "week" ? Date.now() - 7 * 86400_000 : new Date().setHours(0, 0, 0, 0);
    return listRuns({ assignmentId: assignment.id })
      .filter((r) => r.startedAt >= since)
      .reduce((sum, r) => sum + (Number(r.report?.spend?.amount) || 0), 0);
  }

  function buildMessage(role, game, assignment, trigger) {
    const sheet = getGameSheet(game.id);
    const scan = getScan(game);
    const cap = assignment.spendCap;
    let spending = "No spending cap is set for this assignment. Spend only what your job and the assignment call for.";
    if (cap) {
      if (cap.per === "run") {
        spending = `Your cap is ${cap.amount} ${cap.unit} for this run. Never go over it.`;
      } else {
        const spent = spentSoFar(assignment, cap.per);
        const left = Math.max(0, cap.amount - spent);
        spending = `Your cap is ${cap.amount} ${cap.unit} per ${cap.per}. Earlier runs this ${cap.per} reported spending ${spent}, so you have ${left} ${cap.unit} left for this run. Never go over it.`;
      }
    }

    let budget = SHELF_INLINE_BUDGET;
    const inline = [];
    const listed = [];
    for (const file of role.shelf) {
      const text = readText(file.path);
      if (text != null && text.length <= budget) {
        budget -= text.length;
        inline.push(`<shelf file="${file.name}">\n${text}\n</shelf>`);
      } else {
        listed.push(`- ${file.path} (${file.title})`);
      }
    }

    const keyDocs = scan.docs
      .filter((d) => d.kind === "design" || d.kind === "notes")
      .sort((a, b) => a.depth - b.depth || b.modifiedAt - a.modifiedAt)
      .slice(0, 8)
      .map((d) => `- ${d.rel}: ${d.title}`);
    const lastReports = listRuns({ assignmentId: assignment.id, limit: 4 })
      .filter((r) => r.report?.summary || r.error)
      .map((r) => `- ${new Date(r.startedAt).toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}: ${r.report?.summary ?? `failed: ${r.error}`}`);

    const when = trigger === "manual" ? "The owner started this run by hand." : `This is your scheduled run (${describeSchedule(assignment.schedule)}).`;
    return `You are the ${role.name} for ${game.title}. T3 Manager started this thread. ${when} Work on your own: the owner is not watching, so make the calls your job allows and report what you did.

# Your job
${role.body}

# This assignment
${assignment.task?.trim() || "Do your job for this game."}

# Spending
${spending}

# The game
- Folder: ${game.localRoot ?? "(unknown)"}
${sheet?.pitch ? `- What it is: ${sheet.pitch}\n` : ""}${sheet?.stage || game.stage ? `- Stage: ${game.stage || sheet.stage}\n` : ""}${keyDocs.length ? `- Key documents in the folder:\n${keyDocs.map((l) => "  " + l).join("\n")}\n` : ""}
# Your earlier reports on this game
${lastReports.join("\n") || "- None. This is your first run on this game."}

# Your research shelf
Read what bears on today's work before you act.
${inline.join("\n\n") || "(no shelf files inline)"}
${listed.length ? `\nMore shelf files, read them from disk when you need them:\n${listed.join("\n")}` : ""}

# When you finish
Return the structured report: summary (plain English: what you did and what happened), actions (one line per change you made), spend (amount and unit you spent this run, 0 if none), nextSteps, and needsAttention (anything the owner must do or decide, or an empty string).`;
  }

  // Runs going on this computer.
  function runningCount() {
    return listRuns({ limit: 500 }).filter((r) => r.status === "running" && ranHere(r)).length;
  }

  async function startRun(assignmentId, trigger = "manual") {
    const assignment = assignments().find((a) => a.id === assignmentId);
    if (!assignment) throw new Error("Unknown assignment.");
    const role = readRole(assignment.roleId);
    if (!role) throw new Error("This assignment's role no longer exists.");
    const game = getGames().find((g) => g.id === assignment.gameId);
    if (!game) throw new Error("This assignment's game isn't in T3 Code right now.");
    if (game.auto || game.loose) throw new Error("This game has no T3 Code project yet. Create one from the game's page first.");
    if (!game.local || !game.projectId) {
      const where = [...new Set((game.places ?? []).map((p) => p.computerName))].join(" and ");
      throw new Error(`${game.title} isn't in T3 Code on this computer${where ? `. It's on ${where}; run it from there` : ""}.`);
    }
    if (listRuns({ assignmentId, limit: 20 }).some((r) => r.status === "running")) throw new Error("A run for this assignment is still going.");
    const cap = assignment.spendCap;
    if (cap && cap.per !== "run" && spentSoFar(assignment, cap.per) >= cap.amount) {
      return recordSkip(assignment, role, game, trigger, `Spending cap reached (${cap.amount} ${cap.unit} per ${cap.per}).`);
    }

    const id = shortId();
    const stamp = new Date().toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const title = `${role.name} · ${game.title} · ${stamp} · ${id.slice(0, 4)}`;
    const message = buildMessage(role, game, assignment, trigger);
    const run = {
      id,
      assignmentId,
      roleId: role.id,
      roleName: role.name,
      gameId: game.id,
      gameTitle: game.title,
      computer: { id: me().id, name: me().name },
      trigger,
      title,
      status: "running",
      startedAt: Date.now(),
      finishedAt: null,
      threadId: null,
      message,
      report: null,
      reply: null,
      error: null,
    };
    saveRun(run);
    updateAssignment(assignmentId, { lastRunId: id });
    log(`Starting ${role.name} on ${game.title} (${trigger}).`);

    const timeoutMs = (store.config.agents.runTimeoutHours || 6) * 3600_000;
    t3.launchThread({
      projectId: game.projectId,
      title,
      message,
      provider: assignment.provider || role.provider,
      model: assignment.model || role.model,
      options: role.options,
      outputSchemaFile: schemaFile,
      timeoutMs,
      onSpawn: (child) => live.set(id, child),
    })
      .then((result) => finishRun(id, result))
      .catch((error) => finishRun(id, { status: "failed", error: error.message }))
      .finally(() => live.delete(id));
    return run;
  }

  function recordSkip(assignment, role, game, trigger, reason) {
    const run = {
      id: shortId(),
      assignmentId: assignment.id,
      roleId: role.id,
      roleName: role.name,
      gameId: game?.id ?? assignment.gameId,
      gameTitle: game?.title ?? "",
      computer: { id: me().id, name: me().name },
      trigger,
      title: null,
      status: "skipped",
      startedAt: Date.now(),
      finishedAt: Date.now(),
      threadId: null,
      report: null,
      reply: null,
      error: reason,
    };
    saveRun(run);
    log(`Skipped ${role.name} on ${game?.title ?? assignment.gameId}: ${reason}`);
    return run;
  }

  function toReport(output, reply) {
    const j = output && typeof output === "object" ? output : extractJson(reply);
    if (j && typeof j.summary === "string") {
      return {
        summary: j.summary,
        actions: Array.isArray(j.actions) ? j.actions.map(String) : [],
        spend: { amount: Number(j.spend?.amount) || 0, unit: String(j.spend?.unit ?? "") },
        nextSteps: Array.isArray(j.nextSteps) ? j.nextSteps.map(String) : [],
        needsAttention: String(j.needsAttention ?? ""),
      };
    }
    if (reply) return { summary: String(reply).slice(0, 600), actions: [], spend: { amount: 0, unit: "" }, nextSteps: [], needsAttention: "" };
    return null;
  }

  function finishRun(id, result) {
    const run = getRun(id);
    if (!run) return;
    run.status = result.status === "completed" ? "completed" : result.status === "needs_you" ? "needs-you" : "failed";
    run.threadId = result.threadId ?? run.threadId;
    run.reply = result.reply ?? null;
    run.error = result.error ?? null;
    run.report = toReport(result.output, result.reply);
    run.finishedAt = Date.now();
    saveRun(run);
    log(`${run.roleName} on ${run.gameTitle}: ${run.status}${run.error ? ` (${firstLine(run.error, 120)})` : ""}.`);
  }

  // After a restart, runs left "running" belong to threads T3 Code kept going on its own.
  // Find their threads by title and pick up the final reply once they settle.
  async function reconcile(shell) {
    const threads = shell?.threads ?? [];
    for (const run of listRuns({ limit: 300 })) {
      if (run.status !== "running" || !ranHere(run)) continue;
      const thread = threads.find((t) => (run.threadId && t.id === run.threadId) || t.title === run.title);
      if (thread && !run.threadId) {
        run.threadId = thread.id;
        saveRun(run);
      }
      if (live.has(run.id)) continue; // our own CLI is still waiting on it
      if (!thread) {
        if (Date.now() - run.startedAt > 3600_000) finishRun(run.id, { status: "failed", error: "T3 Manager restarted and couldn't find this run's thread." });
        continue;
      }
      const s = thread.activityRunStatus ?? thread.status;
      if (["running", "preparing", "starting", "queued", "waiting"].includes(s)) continue;
      if (thread.pendingRuntimeRequest) {
        finishRun(run.id, { status: "needs_you", threadId: thread.id, error: "The thread is waiting on you in T3 Code." });
        continue;
      }
      let reply = null;
      try {
        const transcript = await t3.transcript(thread.id);
        const last = [...(transcript.items ?? [])].reverse().find((p) => (p.item ?? p).type === "assistant_message");
        reply = last ? (last.item ?? last).text : null;
      } catch {
        // leave reply empty
      }
      finishRun(run.id, { status: s === "failed" ? "failed" : "completed", threadId: thread.id, reply, error: s === "failed" ? thread.lastError ?? "failed" : null });
    }
  }

  // -- scheduler -----------------------------------------------------------

  function upcoming() {
    return assignments()
      .filter((a) => a.enabled && a.schedule.type !== "manual")
      .map((a) => ({ assignmentId: a.id, at: nextSlot(a.schedule, a.lastSlot ?? a.createdAt) }))
      .filter((x) => x.at)
      .sort((a, b) => a.at - b.at);
  }

  let ticking = false;
  async function tick() {
    if (ticking || !store.config.agents.enabled) return;
    ticking = true;
    try {
      const graceMs = (store.config.agents.missedRunGraceHours ?? 6) * 3600_000;
      for (const a of assignments()) {
        if (!a.enabled || a.schedule.type === "manual" || !runsHere(a)) continue;
        let slot = nextSlot(a.schedule, a.lastSlot ?? a.createdAt);
        if (!slot || slot > Date.now()) continue;
        // Several slots may have passed while T3 Manager was closed: only the latest counts.
        for (let next = nextSlot(a.schedule, slot); next && next <= Date.now(); next = nextSlot(a.schedule, next)) slot = next;
        if (runningCount() >= (store.config.agents.maxConcurrentRuns || 2)) break; // try again next tick
        const mark = () => updateAssignment(a.id, { lastSlot: slot });
        const role = readRole(a.roleId);
        const game = getGames().find((g) => g.id === a.gameId);
        if (Date.now() - slot > graceMs) {
          mark();
          if (role) recordSkip(a, role, game, "schedule", "Missed while T3 Manager was closed.");
          continue;
        }
        if (!role || !game) {
          mark();
          if (role) recordSkip(a, role, game, "schedule", game ? "Role missing." : "The game isn't in T3 Code right now.");
          continue;
        }
        mark();
        try {
          await startRun(a.id, "schedule");
        } catch (error) {
          recordSkip(a, role, game, "schedule", error.message);
        }
      }
    } finally {
      ticking = false;
    }
  }

  function stopAll() {
    for (const child of live.values()) {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }
  }

  return {
    listRoles,
    readRole,
    saveRole,
    deleteRole,
    saveShelf,
    readShelf,
    deleteShelf,
    assignments,
    saveAssignment,
    deleteAssignment,
    describeSchedule,
    nextSlot,
    upcoming,
    listRuns,
    getRun,
    startRun,
    reconcile,
    tick,
    stopAll,
    buildMessage,
  };
}
