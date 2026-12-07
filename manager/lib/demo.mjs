// Made-up games and agents for `--demo`: lets you try T3 Manager without T3 Code, and is what the
// screenshots in the README show. Nothing here touches T3 Code or a model.

import { sleep, writeJson } from "./util.mjs";

const DAY = 86400_000;
const now = Date.now();
const iso = (t) => new Date(t).toISOString();

const PROJECTS = [
  { id: "p-lava", title: "Lava Rush", workspaceRoot: null },
  { id: "p-cafe", title: "Cafe Empire", workspaceRoot: null },
  { id: "p-night", title: "Night Shift", workspaceRoot: null },
  { id: "p-tools", title: "studio-tools", workspaceRoot: null },
  { id: "p-scratch", title: "Scratch", workspaceRoot: null },
];

const THREADS = [
  ["p-lava", "Rising lava and checkpoint system", 21, "Built the rising lava that speeds up each round, plus checkpoints every 10 stages.", "build"],
  ["p-lava", "Stage pack 2: 20 new stages", 17, "Added 20 harder stages with moving platforms and a lava waterfall finale.", "build"],
  ["p-lava", "Fix players falling through spinners", 15, "Fixed players clipping through spinning bars on stages 31-40.", "fix"],
  ["p-lava", "Skip stage and revive products", 11, "Added a Skip Stage and a Revive purchase, and a timer pass.", "build"],
  ["p-lava", "Thumbnail round 1 review", 6, "Reviewed the first 10 thumbnails; the lava close-ups converted best.", "marketing"],
  ["p-lava", "Daily rewards and streaks", 2, "Started a 7-day reward calendar; the claim screen is done, rewards are not wired yet.", "build"],
  ["p-cafe", "Core tycoon loop", 30, "Customers now walk in, order, wait and pay; you hire baristas to serve faster.", "build"],
  ["p-cafe", "Menu upgrades", 24, "Added 12 drinks unlocked with cash, each with its own price and prep time.", "build"],
  ["p-cafe", "Rebirth design", 19, "Planned rebirths: owner chose a 2x cash multiplier per rebirth, capped at 10.", "design"],
  ["p-cafe", "Rebirth system", 9, "Built rebirths with the multiplier and a reset confirmation screen.", "build"],
  ["p-cafe", "Analytics funnel", 3, "Set up funnels for the first 5 minutes; most players leave before hiring the first barista.", "analytics"],
  ["p-night", "Concept and rules sheet", 5, "Wrote the premise: a night guard following a rules sheet in a closed mall.", "design"],
  ["p-night", "Greybox mall layout", 1, "Blocked out the mall's two floors and the security office.", "build"],
  ["p-tools", "Shared save module", 12, "Built the save module every game uses, with retries and a version field.", "tooling"],
  ["p-scratch", "Lava Rush trailer cut", 4, "Cut a 30-second Lava Rush trailer from the stage 40 footage.", "marketing", "Lava Rush"],
  ["p-scratch", "Pizza Panic pitch", 3, "Wrote the pitch for Pizza Panic: deliver pizzas through a city that floods every night.", "design", "Pizza Panic"],
  ["p-scratch", "Pizza Panic prototype map", 1, "Blocked out the first delivery district and the flood timer.", "build", "Pizza Panic"],
  [null, "Which game should be next?", 2, "Compared three ideas and leaned toward Pizza Panic.", "research", ""],
];

const SHEETS = {
  "p-lava": {
    pitch: "An obby where lava rises behind you every round, so every stage is a race against the floor.",
    coreLoop: "Clear stages before the lava catches you, bank coins at checkpoints, buy boosts.",
    stage: "beta",
    progress: [
      ["Rising lava", "done"], ["Checkpoints", "done"], ["Stage pack 1 (30 stages)", "done"], ["Stage pack 2 (20 stages)", "done"],
      ["Skip and revive purchases", "done"], ["Daily rewards", "in_progress"], ["Leaderboards", "not_started"], ["Friends race mode", "not_started"],
    ],
    milestones: [[25, "Project started"], [21, "Lava and checkpoints playable"], [11, "Monetization in"], [6, "First thumbnail round"]],
    decisions: ["Skips cost the same on every stage", "Lava speeds up 5% per round, no cap"],
    rules: ["Never sell a way past the final stage", "Every purchase has an icon and a one-line description"],
    nextUp: ["Wire daily rewards", "Leaderboards", "Second thumbnail round"],
  },
  "p-cafe": {
    pitch: "A cozy cafe tycoon: serve drinks, hire staff and grow a corner shop into a chain.",
    coreLoop: "Serve customers, earn cash, buy upgrades and staff, rebirth for a multiplier.",
    stage: "in development",
    progress: [
      ["Customers and orders", "done"], ["Hiring baristas", "done"], ["Drink menu", "done"], ["Rebirths", "done"],
      ["Decorating", "in_progress"], ["Second location", "not_started"], ["Game passes", "not_started"],
    ],
    milestones: [[30, "Core loop playable"], [19, "Rebirths designed"], [9, "Rebirths shipped"]],
    decisions: ["2x cash per rebirth, capped at 10 rebirths"],
    rules: ["Prices are set by the owner only"],
    nextUp: ["Fix the first-barista drop-off", "Decorating mode"],
  },
  "p-scratch": { isGame: false, pitch: "Loose work that doesn't belong to one project.", coreLoop: "", stage: "", progress: [], milestones: [], decisions: [], rules: [], nextUp: [] },
  "Pizza Panic": {
    pitch: "Deliver pizzas across a city that floods a little more every night.",
    coreLoop: "Take an order, pick a route before the water rises, deliver, upgrade your scooter.",
    stage: "idea",
    progress: [["Pitch", "done"], ["First district", "in_progress"], ["Flood timer", "in_progress"], ["Scooter upgrades", "not_started"]],
    milestones: [[3, "Pitch written"]],
    decisions: [],
    rules: [],
    nextUp: ["Finish the first district"],
  },
  "p-night": {
    pitch: "A rules horror game: you're the night guard in a closed mall and the rules sheet is the only thing keeping you alive.",
    coreLoop: "Read the rules, patrol, notice what changed, follow the right rule before 6 AM.",
    stage: "prototype",
    progress: [["Rules sheet", "done"], ["Mall greybox", "in_progress"], ["Anomalies", "not_started"], ["Night 1", "not_started"]],
    milestones: [[5, "Concept locked"], [1, "Greybox started"]],
    decisions: ["Five nights, each adds two rules"],
    rules: [],
    nextUp: ["Finish the greybox", "First three anomalies"],
  },
};

// A second computer sharing the studio folder: Lava Rush is on both, Tiny Hero only on the laptop.
const LAPTOP = { id: "demo-laptop", name: "Laptop", platform: "darwin" };
const LAPTOP_PROJECTS = [
  { id: "lp-lava", title: "Lava Rush", root: "/Users/demo/Games/Lava Rush", updatedAt: now - 8 * DAY, gitRemote: null },
  { id: "lp-hero", title: "Tiny Hero", root: "/Users/demo/Games/Tiny Hero", updatedAt: now - DAY, gitRemote: null },
];
const LAPTOP_THREADS = [
  ["lp-lava", "Lobby music and checkpoint sounds", 8, "Added lobby music and a sound for every checkpoint.", "audio"],
  ["lp-hero", "Movement: run, wall jump, dash", 6, "Built running, wall jumps and a dash with a short cooldown.", "build"],
  ["lp-hero", "World 1 map", 3, "Laid out World 1: eight levels, a shop and a boss gate.", "design"],
  ["lp-hero", "Coin magnet upgrade", 1, "Added a coin magnet upgrade with three levels.", "build"],
];
const HERO_SHEET = {
  isGame: true,
  pitch: "A tiny platformer hero runs, wall-jumps and dashes through bite-size worlds.",
  coreLoop: "Clear a level, collect coins, buy an upgrade, take on the next level.",
  stage: "prototype",
  progress: [["Movement", "done"], ["World 1 layout", "done"], ["Coin magnet", "done"], ["Boss 1", "not_started"], ["World 2", "not_started"]],
  milestones: [[6, "Movement feels right"], [3, "World 1 laid out"]],
  decisions: ["Dash has a short cooldown, no stamina bar"],
  rules: [],
  nextUp: ["Boss 1", "Shop screen"],
};

function seedLaptop(store) {
  const threads = LAPTOP_THREADS.map(([projectId, title, daysAgo, , kind], i) => ({
    id: `lt-${i}`,
    projectId,
    title,
    status: "idle",
    statusText: "done",
    archived: false,
    createdAt: now - daysAgo * DAY,
    updatedAt: now - daysAgo * DAY + 2 * 3600_000,
    model: "claude-opus-5-5",
    provider: "claude",
    scheduled: false,
    lastMessage: LAPTOP_THREADS[i][3],
    kind,
  }));
  const projects = LAPTOP_PROJECTS.map((p) => ({ ...p, docs: [{ rel: "README.md", kind: "design", title: p.title, size: 2400, modifiedAt: p.updatedAt }], memory: [] }));
  const write = () => writeJson(store.path("computers", LAPTOP.id, "snapshot.json"), { computer: LAPTOP, at: Date.now() - 4 * 60_000, projects, threads });
  write();
  setInterval(write, 60_000).unref();
  for (const t of threads) {
    writeJson(store.path("cache", "threads", `${t.id}.json`), { threadId: t.id, computerId: LAPTOP.id, sourceUpdatedAt: t.updatedAt, createdAt: t.createdAt, headline: t.lastMessage, details: [], decisions: [], open: [], kind: t.kind, game: "", at: now });
  }
  writeJson(store.path("cache", "games", "tiny-hero.json"), {
    gameId: "tiny-hero",
    at: now - 3600_000,
    builtOn: LAPTOP.name,
    fingerprint: "demo",
    ...HERO_SHEET,
    progress: HERO_SHEET.progress.map(([name, state]) => ({ name, state, note: "" })),
    milestones: HERO_SHEET.milestones.map(([d, text]) => ({ date: iso(now - d * DAY).slice(0, 10), text })),
  });
}

export function createDemo(store) {
  const projects = PROJECTS.map((p) => ({ ...p, updatedAt: iso(now) }));
  const threads = THREADS.map(([projectId, title, daysAgo, , kind], i) => ({
    id: `t-${i}`,
    projectId: projectId ?? "scratch-loose",
    title,
    status: i === 5 ? "running" : "completed",
    activityRunStatus: i === 5 ? "running" : null,
    createdAt: iso(now - daysAgo * DAY),
    updatedAt: iso(now - daysAgo * DAY + 3 * 3600_000 - (i === 5 ? 3 * 3600_000 - 60_000 : 0)),
    modelSelection: { instanceId: i % 3 === 0 ? "codex" : "claude", model: i % 3 === 0 ? "gpt-5.5" : "claude-opus-5-5" },
    latestVisibleMessage: { role: "assistant", text: THREADS[i][3] },
    kind,
  }));
  const conn = { connected: true, origin: "demo", error: null, hint: null, tokenSource: "demo" };

  const t3 = {
    conn,
    scratchRoots: () => [],
    async shell() {
      return { projects, threads };
    },
    async transcript(id) {
      const t = threads.find((x) => x.id === id);
      return { threadId: id, title: t?.title, updatedAt: t?.updatedAt, items: [{ item: { type: "user_message", text: t?.title } }, { item: { type: "assistant_message", text: t?.latestVisibleMessage.text, streaming: false } }] };
    },
    async launchThread({ title, projectId }) {
      const id = `t-run-${Date.now()}`;
      threads.push({ id, projectId, title, status: "running", activityRunStatus: "running", createdAt: iso(Date.now()), updatedAt: iso(Date.now()), modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5" }, latestVisibleMessage: { role: "assistant", text: "Working…" } });
      await sleep(8000);
      const t = threads.find((x) => x.id === id);
      Object.assign(t, { status: "completed", activityRunStatus: null, updatedAt: iso(Date.now()), latestVisibleMessage: { role: "assistant", text: "Run finished." } });
      return {
        status: "completed",
        threadId: id,
        reply: "Done.",
        output: {
          summary: "Checked the last 3 settled days. Turned off the two thumbnails with the worst play rate and moved 4 credits to the cheapest campaign.",
          actions: ["Turned off creative 'Lava close-up 2' (0.9% play rate)", "Turned off creative 'Logo only' (0.7%)", "Moved 4 credits/day from Engagement to Plays"],
          spend: { amount: 12, unit: "ad credits" },
          nextSteps: ["Upload two new lava close-ups", "Re-check CPP on Friday"],
          needsAttention: "",
        },
      };
    },
    async cli() {
      return { cli: "demo", stdout: "demo", code: 0 };
    },
  };

  const llm = {
    async ask(prompt) {
      await sleep(300);
      if (prompt.startsWith("You summarize one agent thread")) {
        const title = /Thread: "([^"]+)"/.exec(prompt)?.[1];
        const row = THREADS.find((r) => r[1] === title);
        return { ok: true, json: { headline: row?.[3] ?? title, details: [], decisions: [], open: [], kind: row?.[4] ?? "other", game: row?.[5] ?? "" } };
      }
      const game = /Game: (.+)/.exec(prompt)?.[1]?.trim();
      const project = PROJECTS.find((p) => p.title === game);
      const s = SHEETS[project?.id] ?? SHEETS[game];
      if (!s) return { ok: true, json: { isGame: false, pitch: "Shared code used by every game.", coreLoop: "", stage: "in development", progress: [], milestones: [], decisions: [], rules: [], nextUp: [] } };
      return {
        ok: true,
        json: {
          ...s,
          progress: s.progress.map(([name, state]) => ({ name, state, note: "" })),
          milestones: s.milestones.map(([d, text]) => ({ date: iso(now - d * DAY).slice(0, 10), text })),
        },
      };
    },
  };

  // Seed the demo's own data folder so the Agents and Schedule pages have something on them.
  store.renameComputer("PC");
  seedLaptop(store);
  if (store.assignments().length === 0) {
    const here = store.computer.id;
    for (const a of [
      { id: "demo-ads", roleId: "advertiser", gameId: "lava-rush", computer: here, task: "Run the Lava Rush Plays campaign. Keep 3 to 5 thumbnails on.", schedule: { type: "daily", time: "09:30", days: [0, 1, 2, 3, 4, 5, 6] }, spendCap: { amount: 20, unit: "ad credits", per: "day" }, enabled: true, model: "", provider: "", createdAt: now - 3 * DAY, lastSlot: now - 3600_000, lastRunId: null },
      { id: "demo-analyst", roleId: "analyst", gameId: "cafe-empire", computer: here, task: "Watch the first-5-minutes funnel and flag where players leave.", schedule: { type: "daily", time: "08:15", days: [1, 2, 3, 4, 5] }, spendCap: null, enabled: true, model: "", provider: "", createdAt: now - 3 * DAY, lastSlot: now - 3600_000, lastRunId: null },
      { id: "demo-thumbs", roleId: "thumbnail-artist", gameId: "lava-rush", computer: here, task: "Replace any thumbnail confirmed under the play-through target.", schedule: { type: "every", hours: 6 }, spendCap: null, enabled: false, model: "", provider: "", createdAt: now - 3 * DAY, lastSlot: now - 3600_000, lastRunId: null },
      { id: "demo-hero-qa", roleId: "analyst", gameId: "tiny-hero", computer: LAPTOP.id, task: "Play World 1 and list anything that feels unfair.", schedule: { type: "daily", time: "18:00", days: [1, 3, 5] }, spendCap: null, enabled: true, model: "", provider: "", createdAt: now - 2 * DAY, lastSlot: now - 3600_000, lastRunId: null },
    ]) {
      store.saveAssignment(a);
    }
  }

  return { t3, llm };
}
