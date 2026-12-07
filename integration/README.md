# T3 Manager and T3 Graph inside T3 Code

This folder builds T3 Manager and T3 Graph into the T3 Code desktop app on Windows and macOS. Both then open inside T3 Code's window from buttons at the bottom of its sidebar. There is no browser tab and no console window to keep open.

| | Open | Close |
| --- | --- | --- |
| **Manager** | The **Manager** button, or **Ctrl+Alt+M** (Windows) / **⌃⌥M** (macOS) | Esc, the shortcut again, the ✕ in its top bar, or click any thread in T3 Code's sidebar |
| **Graph** | The **Graph** button, or **Ctrl+Alt+G** (Windows) / **⌥⌘G** (macOS) | Esc, the shortcut again, the ✕ in its panel, or click any thread in T3 Code's sidebar |

Each tool covers T3 Code's main area and leaves its sidebar usable. Opening one closes the other. **Open thread** in T3 Manager's history and in a run's report, and a click on an agent in the graph, switch T3 Code to that thread.

## Install

Double-click the script for your system:

| | Add | Remove |
| --- | --- | --- |
| Windows | **Add to T3 Code.cmd** | **Remove from T3 Code.cmd** |
| macOS | **Add to T3 Code.command** | **Remove from T3 Code.command** |

Then quit T3 Code if it's open. The change goes in as soon as T3 Code closes, and T3 Code reopens by itself. The Windows scripts wait in the background; the macOS scripts wait in a Terminal window (quit T3 Code with ⌘Q).

The installer needs Node.js 18 or newer. Each run writes to `patch.log` in this folder.

### macOS permission

macOS protects apps from being changed by other programs. The first time, macOS may block the change and `patch.mjs` says so. Open **System Settings > Privacy & Security > App Management**, turn it on for **Terminal**, and run the script again.

## How T3 Manager runs inside T3 Code

T3 Manager has two parts: a server that reads T3 Code, writes the summaries and runs the schedule, and the view you look at.

- **The server** starts whenever T3 Code starts its own server, and stops within a few seconds of T3 Code closing. It runs on T3 Code's built-in runtime, so it needs no separate Node.js, and it writes its output to `manager.log` in T3 Manager's data folder (`~/.t3-manager`). Scheduled roles run whenever T3 Code is open.
- **The view** is T3 Manager's page, served by that server at `http://127.0.0.1:7788` and shown in a panel over T3 Code's main area. When the server isn't answering, the panel says so, shows the path to `manager.log`, and loads the view as soon as the server is up.

The server runs from this copy of the repository, at the path it had when you added it to T3 Code. After moving the folder, run **Add to T3 Code** again from the new place. The same goes for a change to T3 Manager's port in its settings.

Adding T3 Manager to T3 Code turns off T3 Manager's own start at sign-in (`--install-startup`), since T3 Code starts it from then on.

## What changes in T3 Code

T3 Code ships its server and its interface in an asar archive inside the app:

| System | Archive |
| --- | --- |
| Windows | `resources\server.asar` in the install folder (`%LOCALAPPDATA%\Programs\t3code`) |
| macOS | `Contents/Resources/app.asar` inside `T3 Code (Beta).app` in `/Applications` or `~/Applications` |

`patch.mjs` writes a new copy of that archive. The copy keeps every original file byte for byte and adds these, all under `apps/server/dist`:

| File | What it is |
| --- | --- |
| `client/t3-manager/inject.js` | The Manager button, its shortcut and the panel. Source: `manager-inject.js` here. |
| `t3-manager-launch.mjs` | Starts T3 Manager's server beside T3 Code's. Source: `manager-launch.mjs` here. |
| `bin.mjs` | T3 Code's server entry, plus one line at the top that imports `t3-manager-launch.mjs`. |
| `client/t3-graph/inject.js` | The Graph button, its shortcut, the overlay, and the bridge to T3 Code's sign-in. Source: `graph-inject.js` here. |
| `client/t3-graph/graph.html` | The graph page: `../graph/index.html` with the in-app data engine (`graph-engine.js` here). |
| `client/index.html` | The original, plus one `<script>` tag per tool. |
| `client/t3-tools/installed.json` | Which tools this build has, and its version. |

`bin.mjs` is also the `t3` command-line tool. The launcher acts only in the process T3 Code's desktop app starts as its server, so `t3` commands run as before.

The original archive is kept next to it with `.t3-original` added to its name. If T3 Code is installed somewhere else, set `T3CODE_APP_DIR` to the install folder (Windows) or the `.app` (macOS).

## Commands

Run these from this folder:

| Command | What it does |
| --- | --- |
| `node patch.mjs status` | What T3 Code has built in, and which build. |
| `node patch.mjs apply --wait --relaunch` | Installs or updates both tools. Waits for you to quit T3 Code, then reopens it. |
| `node patch.mjs apply --only manager` | Installs T3 Manager alone. `--only graph` installs T3 Graph alone. |
| `node patch.mjs restore --wait --relaunch` | Takes both out and puts the original archive back. |

## After a T3 Code update

An update replaces the archive, so the Manager and Graph buttons disappear. Run **Add to T3 Code** again. It builds from the new version. Your games, roles, schedules and reports stay in T3 Manager's data folder either way.
