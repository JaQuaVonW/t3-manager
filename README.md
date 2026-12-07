# T3 Manager and T3 Graph

Two companion tools for [T3 Code](https://github.com/pingdotgg/t3code), the app for running coding agents.

> **Unofficial.** These are independent projects. They are not affiliated with, endorsed by, or maintained by T3 Tools, Inc. T3 Code is a trademark of T3 Tools, Inc.

| | What it is |
| --- | --- |
| [**T3 Manager**](manager/) | A studio view over T3 Code. Every project becomes a game with a plain-English history of what its agents did, a progress checklist and its memory. Roles such as an Advertiser or an Analyst work on your games on a schedule, each as a normal T3 Code thread, and report back. |
| [**T3 Graph**](graph/) | A live node graph of the agents running in T3 Code right now: projects, agents, subagents, the files they're editing and the tools they're calling. Runs in your browser or built into the T3 Code desktop app. |

![T3 Manager](docs/manager.png)

![T3 Graph](docs/graph.png)

Both run on Windows and macOS (and Linux, except building T3 Graph into the desktop app), need Node.js 18 or newer, and have no dependencies to install.

## Get it

Download this repository (**Code > Download ZIP**, or `git clone`), then:

| | Windows | macOS | Anywhere |
| --- | --- | --- | --- |
| T3 Manager | `manager\start.cmd` | `manager/start.command` | `node manager/server.mjs --open` |
| T3 Graph | `graph\start.cmd` | `graph/start.command` | `node graph/server.mjs --open` |

Each tool finds T3 Code on its own and issues itself a read-only token with the `t3` CLI that T3 Code installs. Try either without T3 Code using `--demo`.

See [manager/README.md](manager/README.md) and [graph/README.md](graph/README.md) for everything else.

## License

MIT. See [LICENSE](LICENSE).
