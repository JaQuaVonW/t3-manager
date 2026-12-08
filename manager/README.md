# T3 Manager

A studio view over T3 Code. Every T3 Code project shows up on its own, sorted into games and other projects, with a plain-English history of everything its agents did, a progress checklist, and the game's memory in one place. Roles such as an Advertiser or an Analyst work on your games on a schedule, each as a normal T3 Code thread, and leave a short report when they finish.

![T3 Manager](../docs/manager.png)

## What each game shows

| Tab | What's on it |
| --- | --- |
| Overview | What the game is, its core loop, progress, what's next, threads waiting on you, the latest agent reports and milestones. |
| Progress | A checklist of features marked done, in progress or not started, built from the game's design documents and the work its threads did. |
| History | Every agent thread in the project as one plain-English line, newest first, with details on click. Scheduled role runs appear here too. |
| Memory | Decisions and standing rules, your own notes, the agent notes in the game's folder (`CLAUDE.md`, `AGENTS.md`, handoff files) and Claude Code's project memory. |
| Agents | The roles assigned to this game, their schedules and their runs. |
| Files | The Markdown documents in the game's folder, readable in place. |

## How games are found

Nothing has to be set up by hand.

- **Projects.** Every project in T3 Code shows up. The game summary decides whether a project is a game; projects that aren't (tools, websites, shared engines) are listed under **Other projects**. **Not a game** and **It's a game** on a project's page override that call.
- **No project chats.** T3 Code's No project and its scratch folders (one per No project chat, named like `scratch-2026-11-17-63ab`) are not games. Their chats sit together under **No project**, and each one is summarized like any other thread. The summary names the game a chat was about; the chat then shows in that game's history.
- **Chats move into their game's project.** When a summarized No project chat's game has a project in this computer's T3 Code, T3 Manager moves the chat into that project, the same as **Move to project** in T3 Code: it keeps its messages and carries on in the game's folder. A chat moves once it has stopped working, since T3 Code doesn't move a thread mid-turn. Its history entry says it was moved from No project. Settings has a switch to turn this off.
- **Threads in other projects.** Threads in projects that aren't games are summarized too. When one worked on a game, it also shows up in that game's history.
- **Games found in threads.** When chats work on a game that has no project yet, that game appears on its own, marked "found in threads", with its own history and progress.
- **Projects made from chats.** When a game found in threads has a No project chat that has stopped working, the folder of its latest such chat becomes the game's project, the same as **Create project from chat** in T3 Code, and the project is named after the game. The game's other chats then move into it, and from then on it's a game like any other. **Create project** on the game's page instead makes a new, empty folder for it. Settings has a switch to turn this off.
- **New game.** The **+** next to Games makes a folder (in your home folder, or the folder set in Settings) and adds it to T3 Code with `t3 project add`.

## Several computers

T3 Manager on each of your computers shows one studio: every game, thread, note, role and report from all of them. A game you only worked on from one computer shows on the others with its history and progress. The computers stay in step through a private GitHub repo.

**Set it up.** On each computer, open **Settings**, give the computer a name, and set **Sync through GitHub repo** to the same repo, such as `you/t3-studio`. If the repo doesn't exist and the GitHub CLI (`gh`) is signed in, T3 Manager makes it as a private repo; otherwise make it at github.com/new first (private, empty). Git talks to GitHub with the sign-in it already has on that computer. Saving clones the repo into `studio/` in this computer's data folder and moves this computer's studio data into it; whatever other computers already pushed stays.

**How it works.**

- Every two minutes, and a few seconds after you change something, T3 Manager commits what changed in `studio/`, merges what the other computers pushed, and pushes. **Sync now** in Settings does it at once.
- Each computer reads its own T3 Code and writes what it has (its projects, their threads, the names of the documents in each game folder and its git remote) to its own snapshot file: when something changes, at most every 20 seconds, and every ten minutes so the others know it's on. A computer counts as on when its snapshot is under 25 minutes old.
- Projects on different computers that share a folder name, a project title or a git remote are one game. Its page lists each computer it's on, with the folder there.
- Each thread is summarized by the computer it ran on, since only that computer's T3 Code has its transcript. The others read the summary.
- One computer keeps each game's summary sheet: of the computers that are on, the one with the game's latest thread. **Refresh summary** rebuilds it on the computer you press it on.
- Notes, game settings, roles, assignments and run reports are shared. Each of these is its own file, so two computers rarely change the same file; when they do, the version already on GitHub wins.
- Documents and Claude Code memory from another computer are listed by name with the computer they're on. Their text stays on that computer. **Open thread** works for threads on the computer you're using.

**Roles run on one computer.** Each assignment has a **Runs on** computer, which needs the game's project in its T3 Code. That computer starts the scheduled runs; the others show them. A new assignment runs on the computer you make it on when that computer has the game, and otherwise on the computer that has it. **Run now** starts the run on the computer you press it on when that computer has the game.

**A computer you no longer use** shows as off with when it was last seen. **Remove** in Settings takes it off the list; its runs and summaries stay in the history.

## Requirements

- T3 Code running on the same computer (the desktop app or the `t3` server), with the `t3` CLI it installs.
- For the summaries: Claude Code (`claude`) or Codex (`codex`) signed in on the same computer. T3 Manager uses them, so it needs no API key of its own.
- Node.js 18 or newer to install it into T3 Code or to run it on its own. Inside T3 Code it runs on T3 Code's own runtime.

## Start

### Inside T3 Code (Windows and macOS)

Run **Add to T3 Code** from the [integration](../integration/) folder and quit T3 Code. When it reopens, T3 Manager is the **Manager** button at the bottom of T3 Code's sidebar (**Ctrl+Alt+M** on Windows, **⌃⌥M** on macOS) and opens over T3 Code's main area. Its server starts and stops with T3 Code, so scheduled roles run whenever T3 Code is open. [integration/README.md](../integration/README.md) has the details.

Inside T3 Code, **Open thread** on a history entry or a run's report switches T3 Code to that thread.

### On its own

- **Windows:** double-click `start.cmd`.
- **macOS:** double-click `start.command`. The first time, right-click it and choose **Open** if macOS refuses a file downloaded from the internet. If it says the file can't be executed, run `chmod +x start.command` in Terminal from this folder.
- **Anywhere:** `node server.mjs --open`

T3 Manager then opens in your browser at http://127.0.0.1:7788. Leave its window open while you use it, or start it at sign-in so the schedule keeps running.

| Command | What it does |
| --- | --- |
| `node server.mjs --open` | Starts T3 Manager and opens it in your browser. |
| `node server.mjs --demo --open` | Runs with made-up games and agents. No T3 Code needed. |
| `node server.mjs --check` | Connects once, lists the games it sees, tests the summary engine and the `t3` CLI, and exits. |
| `node server.mjs --install-startup` | Starts T3 Manager in the background whenever you sign in (Startup folder on Windows, a LaunchAgent on macOS, autostart on Linux). Not needed inside T3 Code. |
| `node server.mjs --remove-startup` | Stops starting it at sign-in. |

Other options: `--port <n>`, `--home <folder>` (data folder), `--url <address>` (T3 Code server), `--token <token>`, `--parent <pid>` (exit when that process exits; T3 Code starts T3 Manager this way).

## How it works

### Reading T3 Code

On first start T3 Manager issues itself a read-only token with the `t3` CLI (scope `orchestration:read`, label `t3-manager`) and saves it in its data folder. It reads the project and thread list every few seconds and each thread's transcript when it summarizes that thread. `t3 auth session list` shows the token and `t3 auth session revoke <id>` ends it.

### Summaries

- **Threads.** Each top-level thread is summarized once its agent has finished: the owner's and the agent's messages go to the summary engine, and the answer is one plain-English headline plus a few details, decisions and open items. A thread is summarized again only after its messages change; moving it to another project or renaming it keeps its summary.
- **Game names.** The summary names the game a thread worked on. Names match without case, punctuation, a leading "The" or store tags in brackets or parentheses, so "Make a Story! [Puzzle]" and "Make a Story!" are one game. Projects in T3 Code whose titles match that way are one game too, shown under the title without tags.
- **Games.** The game's sheet (pitch, core loop, stage, progress checklist, milestones, decisions, rules, next up) is built from the Markdown documents in the game's folder, your notes, Claude Code's project memory, every thread summary and the latest role reports. It refreshes when any of those change, at most once every 20 minutes, or when you press **Refresh summary**. A new game gets its first sheet as soon as its threads are summarized; a game with more than four threads still unread gets a first sheet right away from its documents and thread titles. A game made into a project keeps the sheet it had as a game found in threads until the next one is built.
- **Order.** Game sheets go ahead of thread summaries, then the threads of games still waiting for a sheet, then every other thread. Until a game has a sheet, its card says where it stands: threads still being summarized, queued (with how many are ahead), being written, kept by another computer, or the error from the last try, which is retried after 5 minutes and then less often.
- **Engine.** `claude -p` by default, with Haiku for threads and Sonnet for game sheets. Settings switch it to Codex or to any command that reads a prompt on stdin and prints the reply. The first start summarizes every existing thread, so it takes a while on a large project.

### Roles

A role is a folder in the data folder's `roles/`:

```
roles/advertiser/
  ROLE.md          the job
  shelf/           research the role reads at the start of every run
```

`ROLE.md` is Markdown with a short header:

```markdown
---
name: Advertiser
description: Runs Roblox sponsored ads for a game and moves budget toward the cheapest real plays.
color: #f59e0b
model: claude-sonnet-5-5
provider: claude
---

What the role does on every run, in order, and what it may and may not do on its own.
```

`model` and `provider` are optional; without them a run uses the project's default model in T3 Code. Roles and their shelves can be edited in the app. The first start copies four example roles into the data folder: Advertiser, Release manager, Thumbnail artist and Analyst.

### Assignments and runs

An assignment puts a role on a game with a task, a schedule (at a time on chosen days, every few hours, or by hand) and an optional spending cap. Each run:

1. Builds one message from the role's instructions, the assignment's task, the spending cap and what earlier runs reported spending, the game's folder and summary, the role's last reports on this game, and its shelf (inline up to about 45,000 characters; larger shelves are listed by path for the agent to open).
2. Starts a thread in the game's T3 Code project with `t3 thread start <project> - --title "<Role> · <Game> · <time>" --wait --json --output-schema <report schema>`.
3. Saves the agent's structured report: a summary, the changes it made, what it spent, next steps, and anything that needs you.

Runs use the project's own permissions in T3 Code. For hands-off runs, set the project to full access in T3 Code; a project that asks before acting pauses the run, and T3 Manager shows it as **Needs you**.

**Spending caps.** The agent is told its cap and what earlier runs reported spending, and T3 Manager skips a run once the reported spend for the day or week reaches the cap. The cap counts what agents report; it does not read your ad account.

**Schedule.** Runs start on the assignment's computer while T3 Manager is running there, which inside T3 Code means whenever T3 Code is open. A run missed while it was closed still starts if it falls inside the catch-up window (6 hours by default); older ones are recorded as skipped. **Agents on/off** on the Schedule page pauses every scheduled run.

## Data folder

This computer's own data is in `~/.t3-manager` unless `T3_MANAGER_HOME` or `--home` says otherwise:

| Path | What it holds |
| --- | --- |
| `config.json` | Settings for this computer |
| `computer.json` | This computer's id and name |
| `token` | The read-only T3 Code token |
| `manager.log` | Output when T3 Code starts it |
| `server.log` | Output when started at sign-in |

This computer's data folder also holds `moved.json` (the No project chats it moved into projects), `projects-made.json` (the projects it made from chats) and `token-operate` (the T3 Code token for both).

Studio data is in `studio/` inside that folder when the studio syncs through GitHub (a clone of the repo), in `sharedFolder` when that's set instead, and in the data folder itself otherwise:

| Path | What it holds |
| --- | --- |
| `games/<id>.json` | Name, stage, hidden flag and game-or-not you set for a game |
| `assignments/<id>.json` | Which role works on which game, on which computer, and when |
| `roles/<id>/` | `ROLE.md` and `shelf/` |
| `notes/<game>.md` | Your notes for a game (the Memory tab edits these) |
| `runs/<id>.json` | One record per run, with the computer it ran on, the message it got and its report |
| `cache/threads/`, `cache/games/` | Thread and game summaries |
| `computers/<id>/snapshot.json` | What each computer's T3 Code has |

## Settings

The Settings page edits `config.json`:

| Key | Default | What it does |
| --- | --- | --- |
| `sync.repo` | empty | GitHub repo the studio syncs through, as `owner/name` or a full URL. Change it in Settings, which clones the repo and moves the data. |
| `sharedFolder` | empty | A folder another tool keeps the same on every computer, used for studio data when `sync.repo` is empty |
| `sorting.moveChats` | `true` | Moves summarized No project chats into their game's project in T3 Code |
| `sorting.createProjects` | `true` | Makes a project from the latest No project chat of a game that has no project |
| `t3.url` | found automatically | T3 Code server address, read from `~/.t3/userdata/server-runtime.json` when empty |
| `t3.cli` | found automatically | Path to the `t3` CLI (`~/.t3/bin/t3`) |
| `summaries.enabled` | `true` | Turns summaries on or off |
| `summaries.engine` | `claude` | `claude`, `codex` or `command` |
| `summaries.threadModel` / `gameModel` | `haiku` / `sonnet` | Models for thread and game summaries |
| `summaries.command` | empty | For `command`: a program that reads the prompt on stdin and prints the reply |
| `summaries.env` | `{}` | Extra environment for the summary engine, such as `CLAUDE_CONFIG_DIR` for another Claude account |
| `summaries.concurrency` | `4` | Summaries run at once |
| `agents.enabled` | `true` | Scheduled runs on or off |
| `agents.maxConcurrentRuns` | `2` | Role runs at once |
| `agents.missedRunGraceHours` | `6` | Catch-up window for runs missed while closed |
| `agents.runTimeoutHours` | `6` | How long a run may take |
| `newGameFolder` | home folder | Where **New game** makes each game's folder |
| `claudeConfigDirs` | `[]` | Extra Claude Code config folders to read project memory from. `~/.claude` and `~/.claude-*` are read automatically. |

## Security

T3 Manager listens on 127.0.0.1 only. It refuses requests addressed to any other host name and changes nothing for a request without its own header, so other web pages can't drive it. Shown inside another page, it renders only when that page is T3 Code or another page served from this computer; anywhere else it stays blank. The file viewer opens only files inside a game's folder, a Claude Code memory folder, or T3 Manager's data folder.

It uses two T3 Code tokens, both issued with the `t3` CLI and kept in this computer's data folder: `token` reads projects and threads (`orchestration:read`), and `token-operate` (`orchestration:read` and `orchestration:operate`, label `t3-manager-sort`) moves No project chats into projects, makes projects from chats and names those projects. `t3 auth session list` shows both and `t3 auth session revoke <id>` ends one.

The studio repo holds your notes, roles, reports, summaries and the titles of your threads, so keep it private.
