# T3 Graph inside T3 Code

This folder builds T3 Graph into the T3 Code desktop app on Windows and macOS, so it runs as part of T3 Code: no console window, no browser tab, no separate token.

- **Open it:** the **Graph** button at the bottom of T3 Code's sidebar, or **Ctrl+Alt+G** (Windows) / **⌥⌘G** (macOS).
- **Close it:** Esc, the shortcut again, the ✕ in the graph's panel, or click any thread in the sidebar.
- **Open a thread:** click an agent in the graph. T3 Code switches to that thread.

The graph covers the main area and leaves the sidebar usable. It reads T3 Code's own API with the app's sign-in, and it only polls while it's on screen.

## How it's installed

T3 Code serves its interface from an asar archive inside the app:

| System | Archive |
| --- | --- |
| Windows | `resources\server.asar` in the install folder (`%LOCALAPPDATA%\Programs\t3code`) |
| macOS | `Contents/Resources/app.asar` inside `T3 Code (Beta).app` in `/Applications` or `~/Applications` |

`patch.mjs` writes a new copy of that archive. The copy keeps every original file byte for byte and adds three things:

| File | What it is |
| --- | --- |
| `client/t3-graph/inject.js` | The sidebar button, the shortcut, the overlay, and the bridge to T3 Code's sign-in. Source: `inject.js` here. |
| `client/t3-graph/graph.html` | The graph page: `..\index.html` with the in-app data engine (`engine.js` here) in place of `server.mjs`. |
| `client/index.html` | The original, plus one `<script>` tag that loads `inject.js`. |

The original archive is kept next to it with `.t3graph-original` added to its name. If T3 Code is installed somewhere else, set `T3CODE_APP_DIR` to the install folder (Windows) or the `.app` (macOS).

### macOS permission

macOS protects apps from being changed by other programs. The first time you apply T3 Graph, macOS may block it; `patch.mjs` then says so. Open **System Settings > Privacy & Security > App Management**, turn it on for **Terminal**, and run the apply again.

## Commands

Run these from this folder:

| Command | What it does |
| --- | --- |
| `node patch.mjs status` | Whether T3 Code has T3 Graph, and which build. |
| `node patch.mjs apply --wait --relaunch` | Installs or updates it. Waits for you to quit T3 Code, then reopens it. |
| `node patch.mjs restore --wait --relaunch` | Removes it and puts the original archive back. |

Or double-click the scripts in this folder:

| | Install or update | Remove |
| --- | --- | --- |
| Windows | **Apply T3 Graph to T3 Code.cmd** | **Remove T3 Graph from T3 Code.cmd** |
| macOS | **Apply T3 Graph to T3 Code.command** | **Remove T3 Graph from T3 Code.command** |

The Windows scripts wait in the background until you quit T3 Code. The macOS scripts open a Terminal window that waits for you to quit T3 Code (⌘Q) and then reopens it.

Each run writes to `patch.log` here.

## After a T3 Code update

An update replaces the archive, so the Graph button disappears. Run the apply script again. It builds from the new version.

If you change `index.html`, `engine.js` or `inject.js`, run apply again to put the new build in.
