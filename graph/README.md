# T3 Graph

![T3 Graph](../docs/graph.png)

A live map of the agents running in T3 Code. Every project is a hub, every thread is a node, and the graph shows what each agent is doing right now: which model and effort it runs on, the subagents it started, the background tasks it is watching, the files it edited, and the tools it is calling (Roblox Studio, GitHub, the terminal). Agents that are waiting on you link to the **YOU** node in red.

T3 Graph only reads. It uses a token with T3 Code's `orchestration:read` scope, which can list projects and threads but cannot start, message, or stop anything.

## Inside T3 Code

T3 Graph can be built into the T3 Code desktop app on Windows and macOS, together with T3 Manager. You then get a **Graph** button in T3 Code's sidebar and a shortcut (**Ctrl+Alt+G** on Windows, **⌥⌘G** on macOS), and you don't need the server below. See [integration/README.md](../integration/README.md).

The rest of this page covers the standalone version, which runs in your browser.

## Requirements

- T3 Code (desktop app or `t3` server) running on the same PC
- Node.js 18 or newer

## Start

- **Windows:** double-click `start.cmd`.
- **macOS:** double-click `start.command`. The first time, macOS may refuse to open a file downloaded from the internet: right-click it, choose **Open**, then **Open** again. If it says the file can't be executed, run `chmod +x start.command` in Terminal from this folder.
- **Anywhere:** `node server.mjs --open`

The graph opens at http://127.0.0.1:7787. Leave the console window open while you use it.

On the first run, T3 Graph issues its own read-only token with the `t3` CLI that T3 Code installs (`~/.t3/bin/t3`, or `t3` on your PATH) and saves it to `.t3-graph-token` in this folder. It asks for a 30-day token, and issues a new one by itself when T3 Code rejects the old one. The token is labeled `t3-graph`: `t3 auth session list` shows it and `t3 auth session revoke <id>` ends it.

To see the graph without T3 Code, run it with made-up agents:

```
node server.mjs --demo --open
```

## Reading the graph

| Node | Meaning |
| --- | --- |
| Circle with a folder | Project. The card shows how many agents it has and how many are active. |
| Circle with a robot | Agent (a T3 thread). The ring color is its status. The badge letter is the model. |
| Hexagon with a star | Orchestrator: an agent with subagents. Cyan arrows point to the subagents. |
| Small green swirl | A background task the agent is watching (monitor, long-running command). |
| Hexagon with initials | A tool the agent called in the last 15 minutes, such as an MCP server (blue), the browser (purple) or web search (cyan). Animated when a call is running. |
| Green `>_` hexagon | The terminal. Linked to agents that ran commands in the last 15 minutes. |
| Yellow diamond | A file edited in the last 30 minutes. `✎` means it is being edited now. Two agents linked to one file are working on the same file. |
| YOU | Red dashed lines run to agents that need your approval or answer. |

Ring colors: orange working, red needs you, purple waiting, blue starting, gray idle, solid red error.

**Active** shows agents that are running or changed in the last 15 minutes. **Recent 6h** and **All** widen the window. **Files**, **Tools** and **Watchers** hide those nodes. Hover any node for details. Drag nodes to pin them, double-click to release, scroll to zoom, press F to fit.

## Options

| Option | What it does |
| --- | --- |
| `--open` | Opens the graph in your browser |
| `--check` | Connects once, prints the threads it can see, and exits |
| `--demo` | Uses made-up agents |
| `--port <n>` | Port for the graph page (default 7787) |
| `--url <address>` | T3 Code server address, such as `http://127.0.0.1:3773` |
| `--token <token>` | Uses this token instead of the saved one |
| `--new-token` | Issues a fresh read-only token |
| `--t3-home <folder>` | T3 Code home folder (default `T3CODE_HOME`, then `~/.t3`) |

## When it can't connect

Run `node server.mjs --check`. It prints the address it tried, where the token came from, and the threads it sees.

- **No token, t3 CLI not found.** Issue one yourself and save it in `.t3-graph-token` next to `server.mjs`:
  `t3 auth session issue --scope orchestration:read --label t3-graph --token-only`
- **T3 Code isn't running at the address it found.** T3 Graph reads the address from `~/.t3/userdata/server-runtime.json`. If T3 Code runs its server inside WSL, that file lives in the WSL home folder; pass the address with `--url http://127.0.0.1:<port>`.
- **Port 7787 is in use.** Another copy is already running, or start with `--port 7788`.
