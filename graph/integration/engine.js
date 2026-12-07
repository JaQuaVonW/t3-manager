// T3 Graph data engine for the in-app build.
// The same model the standalone server.mjs builds, computed in the page. Data comes from
// T3 Code's read API through the host (inject.js), which signs requests with the app's session.
(() => {
  "use strict";

  const SHELL_POLL_MS = 1000;
  const DETAIL_MIN_INTERVAL_MS = 2500;
  const DETAIL_CONCURRENCY = 4;
  const RETRY_MS = 3000;
  const DETAIL_WINDOW_MS = 15 * 60 * 1000; // threads updated within this window get detail reads
  const FILE_WINDOW_MS = 30 * 60 * 1000; // file edits shown for this long
  const TOOL_WINDOW_MS = 15 * 60 * 1000; // tool and integration use shown for this long
  const MAX_FILES_PER_AGENT = 8;

  function host() {
    try {
      return window.parent && window.parent !== window ? window.parent.__t3GraphHost || null : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Turning T3 data into the graph model (kept in step with server.mjs)

  const PROVIDER_LABELS = {
    claude: "Claude",
    claudeagent: "Claude",
    codex: "Codex",
    cursor: "Cursor",
    opencode: "OpenCode",
    grok: "Grok",
    pi: "Pi",
    antigravity: "Antigravity",
    kiro: "Kiro",
    fx: "fx",
    muse: "Muse",
  };

  function providerFamily(instanceId) {
    const id = String(instanceId ?? "").toLowerCase();
    for (const key of Object.keys(PROVIDER_LABELS)) {
      if (id === key || id.startsWith(`${key}-`) || id.startsWith(`${key}_`) || id.startsWith(key)) return key;
    }
    return id || "agent";
  }

  function providerLabel(instanceId) {
    const family = providerFamily(instanceId);
    return PROVIDER_LABELS[family] ?? String(instanceId ?? "Agent");
  }

  function prettyModel(slug) {
    if (!slug) return null;
    let s = String(slug);
    const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(s);
    if (claude) {
      const name = claude[1][0].toUpperCase() + claude[1].slice(1);
      return `${name} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
    }
    const gpt = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(s);
    if (gpt) {
      const suffix = gpt[2] ? ` ${gpt[2].split("-").map((p) => p[0].toUpperCase() + p.slice(1)).join(" ")}` : "";
      return `GPT-${gpt[1]}${suffix}`;
    }
    s = s.replace(/[_-]+/g, " ");
    return s.length > 28 ? `${s.slice(0, 27)}…` : s;
  }

  function optionValue(options, ids) {
    if (!options) return null;
    if (Array.isArray(options)) {
      for (const entry of options) {
        if (entry && ids.includes(entry.id) && entry.value != null) return String(entry.value);
      }
      return null;
    }
    for (const id of ids) {
      if (options[id] != null) return String(options[id]);
    }
    return null;
  }

  const EFFORT_SHORT = { minimal: "min", low: "low", medium: "med", high: "high", xhigh: "xhigh", max: "max" };

  function effortLabel(selection) {
    const value = optionValue(selection?.options, ["effort", "reasoningEffort", "reasoning_effort", "thinkingEffort"]);
    if (!value) return null;
    return EFFORT_SHORT[value.toLowerCase()] ?? value;
  }

  const REQUEST_LABELS = {
    command: "approve a command",
    "file-read": "approve a file read",
    "file-change": "approve an edit",
    "mcp-elicitation": "answer a tool",
    permission: "grant permission",
    dynamic_tool_call: "approve a tool",
    user_input: "answer a question",
    auth_refresh: "sign in again",
  };

  function ms(value) {
    if (value == null) return null;
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }

  function firstLine(text, max = 90) {
    if (!text) return null;
    const line = String(text).replace(/[`*_#>]/g, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (!line) return null;
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  }

  function deriveStatus(thread) {
    const request = thread.pendingRuntimeRequest;
    if (request && request.blocking !== false) {
      return { status: "needs-you", text: `needs you: ${REQUEST_LABELS[request.kind] ?? String(request.kind).replace(/[_-]+/g, " ")}` };
    }
    const live = thread.activityRunStatus ?? null;
    const s = live ?? thread.status;
    if (s === "running") return { status: "working", text: null };
    if (s === "preparing" || s === "starting" || s === "queued") return { status: "starting", text: `${s}…` };
    if (s === "waiting") {
      return { status: "waiting", text: thread.blockedOnThreadWait ? "waiting on another agent" : "waiting on background work" };
    }
    if (s === "failed") return { status: "error", text: firstLine(thread.lastError, 80) ?? "failed" };
    if (thread.usageLimitResetAt) return { status: "error", text: "usage limit reached" };
    if (s === "interrupted" || s === "cancelled") return { status: "idle", text: "stopped" };
    return { status: "idle", text: s === "completed" ? "done" : "idle" };
  }

  function relativePath(file, roots) {
    const normalized = String(file).replace(/\\/g, "/");
    for (const root of roots) {
      if (!root) continue;
      const r = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
      if (normalized.toLowerCase().startsWith(`${r.toLowerCase()}/`)) return normalized.slice(r.length + 1);
    }
    return normalized;
  }

  function baseName(p) {
    return String(p).split("/").filter(Boolean).pop() || String(p);
  }

  function prettifyServer(name) {
    return String(name).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function integrationFor(item) {
    const src = item.toolSource;
    if (src && src.name) {
      if (src.kind === "integration") return { key: src.key ?? `mcp:${src.name.toLowerCase()}`, name: src.name, kind: "integration" };
      return { key: src.kind, name: src.name, kind: src.kind };
    }
    if (item.toolSurface === "browser") return { key: "browser", name: "Browser", kind: "browser" };
    if (item.toolSurface === "computer") return { key: "computer", name: "Computer", kind: "computer" };
    const m = typeof item.toolName === "string" ? /^mcp__(.+?)__(.+)$/i.exec(item.toolName) : null;
    if (m && m[1] !== "t3-code") return { key: `mcp:${m[1].toLowerCase()}`, name: prettifyServer(m[1]), kind: "integration" };
    return null;
  }

  function describeItem(item, roots) {
    switch (item.type) {
      case "reasoning":
        return "thinking…";
      case "assistant_message":
        return "writing…";
      case "file_change": {
        const p = item.changes?.[0]?.path ?? item.fileName;
        return p ? `editing ${baseName(relativePath(p, roots))}` : "editing files";
      }
      case "command_execution":
        return item.monitor ? "watching output" : `running ${firstLine(item.input, 48) ?? "a command"}`;
      case "file_search":
        return "searching files";
      case "web_search":
        return "searching the web";
      case "dynamic_tool": {
        const integ = integrationFor(item);
        const title = item.title ?? item.toolName ?? "a tool";
        return integ ? `${integ.name}: ${title}` : `using ${title}`;
      }
      case "subagent":
        return "starting a subagent";
      case "todo_list":
        return "planning";
      case "approval_request":
      case "user_input_request":
        return "asking you";
      default:
        return item.title ?? null;
    }
  }

  function summarizeDetail(snapshot, roots, now) {
    const items = Array.isArray(snapshot?.projection?.turnItems) ? snapshot.projection.turnItems : [];
    const files = new Map();
    const integrations = new Map();
    let shell = null;
    let current = null;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const at = ms(item.updatedAt) ?? ms(item.completedAt) ?? ms(item.startedAt) ?? 0;
      const running = item.status === "running" || item.status === "pending" || item.status === "waiting";
      if (running && (current === null || (item.ordinal ?? 0) >= (current.ordinal ?? 0))) current = item;
      if (item.type === "file_change" && now - at < FILE_WINDOW_MS) {
        const paths = Array.isArray(item.changes) && item.changes.length > 0 ? item.changes.map((c) => ({ p: c.path, op: c.operation })) : [{ p: item.fileName, op: "edit" }];
        for (const { p, op } of paths) {
          if (!p) continue;
          const rel = relativePath(p, roots);
          const prev = files.get(rel);
          if (!prev || prev.at <= at) {
            files.set(rel, { path: rel, op: op ?? "edit", at, running, additions: item.additions ?? null, deletions: item.deletions ?? null });
          }
        }
      }
      if (now - at < TOOL_WINDOW_MS) {
        if (item.type === "dynamic_tool") {
          const integ = integrationFor(item);
          if (integ) {
            const prev = integrations.get(integ.key);
            integrations.set(integ.key, {
              ...integ,
              at: Math.max(prev?.at ?? 0, at),
              running: running || Boolean(prev?.running),
              calls: (prev?.calls ?? 0) + 1,
              lastCall: item.title ?? item.toolName ?? prev?.lastCall ?? null,
            });
          }
        } else if (item.type === "web_search") {
          const prev = integrations.get("web");
          integrations.set("web", { key: "web", name: "Web", kind: "web", at: Math.max(prev?.at ?? 0, at), running: running || Boolean(prev?.running), calls: (prev?.calls ?? 0) + 1, lastCall: item.query ?? null });
        } else if (item.type === "command_execution" && !item.monitor) {
          shell = {
            at: Math.max(shell?.at ?? 0, at),
            running: running || Boolean(shell?.running),
            calls: (shell?.calls ?? 0) + 1,
            lastCall: firstLine(item.input, 80) ?? shell?.lastCall ?? null,
          };
        }
      }
    }
    const fileList = [...files.values()].sort((a, b) => b.at - a.at).slice(0, MAX_FILES_PER_AGENT);
    return {
      files: fileList,
      integrations: [...integrations.values()].sort((a, b) => b.at - a.at),
      shell,
      activity: current ? describeItem(current, roots) : null,
    };
  }

  function projectRoots(project) {
    const root = project?.workspaceRoot;
    const roots = root ? [root] : [];
    const tracked = Array.isArray(project?.trackedFolders) ? project.trackedFolders : [];
    for (const folder of tracked) {
      const p = typeof folder?.path === "string" ? folder.path : null;
      if (!p || !/^([a-zA-Z]:[\\/]|[\\/])/.test(p)) continue;
      if (root && relativePath(p, [root]) !== String(p).replace(/\\/g, "/")) continue;
      roots.push(p);
    }
    return roots;
  }

  function buildModel(shell, details) {
    const projects = new Map();
    for (const p of shell.projects ?? []) {
      if (p.archivedAt) continue;
      projects.set(p.id, { id: p.id, title: p.title, root: p.workspaceRoot, roots: projectRoots(p) });
    }
    const threads = (shell.threads ?? []).filter((t) => !t.deletedAt && !t.archivedAt);
    const byId = new Map(threads.map((t) => [t.id, t]));
    const agents = [];
    for (const t of threads) {
      const { status, text } = deriveStatus(t);
      const detail = details.get(t.id)?.summary ?? null;
      const lineage = t.lineage ?? {};
      const isChild = (lineage.relationshipToParent === "subagent" || lineage.sideChat === true) && lineage.parentThreadId && byId.has(lineage.parentThreadId);
      const background = (t.pendingBackgroundTasks ?? [])
        .filter((task) => task.kind !== "subagent")
        .map((task) => ({ id: task.taskId, kind: task.kind, description: task.description ?? null }));
      const selection = t.modelSelection ?? {};
      const working = status === "working";
      agents.push({
        id: t.id,
        projectId: t.projectId,
        parentId: isChild ? lineage.parentThreadId : null,
        relation: isChild ? (lineage.sideChat ? "side-chat" : "subagent") : null,
        delegated: Boolean(t.delegatedFrom),
        workflow: t.workflowRun ? (t.workflowRun.name ?? t.workflowRun.title ?? "workflow") : null,
        title: t.title || "Untitled",
        provider: providerFamily(selection.instanceId ?? t.providerInstanceId),
        providerLabel: providerLabel(selection.instanceId ?? t.providerInstanceId),
        model: selection.model ?? null,
        modelLabel: prettyModel(selection.model) ?? providerLabel(t.providerInstanceId),
        effort: effortLabel(selection),
        runtimeMode: t.runtimeMode ?? null,
        branch: t.branch ?? null,
        worktree: t.worktreePath ?? null,
        status,
        statusText: working ? (detail?.activity ?? "working…") : text,
        requestKind: t.pendingRuntimeRequest?.kind ?? null,
        lastMessage: firstLine(t.latestVisibleMessage?.text, 120),
        lastMessageRole: t.latestVisibleMessage?.role ?? null,
        background,
        files: detail?.files ?? [],
        integrations: detail?.integrations ?? [],
        shell: detail?.shell ?? null,
        pinned: Boolean(t.pinnedAt),
        updatedAt: ms(t.updatedAt) ?? 0,
        runStartedAt: ms(t.activityRunStartedAt) ?? ms(t.latestRunStartedAt),
      });
    }
    const projectList = [];
    for (const p of projects.values()) {
      const mine = agents.filter((a) => a.projectId === p.id);
      projectList.push({
        id: p.id,
        title: p.title,
        root: p.root,
        agentCount: mine.length,
        activeCount: mine.filter((a) => a.status !== "idle" && a.status !== "error").length,
      });
    }
    return { projects: projectList, agents };
  }

  // ---------------------------------------------------------------------------
  // Polling (only while the graph is on screen)

  const details = new Map(); // threadId -> { key, fetchedAt, summary, inFlight }

  function wantsDetail(thread, now) {
    const live = thread.activityRunStatus != null || ["queued", "preparing", "starting", "running", "waiting"].includes(thread.status) || thread.pendingRuntimeRequest != null || (thread.pendingBackgroundTasks?.length ?? 0) > 0;
    if (live) return true;
    const updated = ms(thread.updatedAt) ?? 0;
    return now - updated < DETAIL_WINDOW_MS;
  }

  async function refreshDetails(api, shell, now) {
    const projects = new Map((shell.projects ?? []).map((p) => [p.id, p]));
    const queue = [];
    const liveIds = new Set();
    for (const t of shell.threads ?? []) {
      if (t.deletedAt || t.archivedAt) continue;
      if (!wantsDetail(t, now)) continue;
      liveIds.add(t.id);
      const key = `${t.itemCount}|${t.updatedAt}|${t.activityRunStatus ?? t.status}`;
      const entry = details.get(t.id);
      if (entry?.inFlight) continue;
      if (entry && entry.key === key && now - entry.fetchedAt < 20_000) continue;
      if (entry && now - entry.fetchedAt < DETAIL_MIN_INTERVAL_MS) continue;
      const project = projects.get(t.projectId);
      const roots = [t.worktreePath, ...projectRoots(project)].filter(Boolean);
      queue.push({ t, key, roots });
    }
    for (const id of details.keys()) if (!liveIds.has(id)) details.delete(id);
    queue.sort((a, b) => (ms(b.t.updatedAt) ?? 0) - (ms(a.t.updatedAt) ?? 0));
    const batch = queue.slice(0, DETAIL_CONCURRENCY);
    await Promise.all(
      batch.map(async ({ t, key, roots }) => {
        const entry = details.get(t.id) ?? {};
        entry.inFlight = true;
        details.set(t.id, entry);
        try {
          const snapshot = await api(`/api/orchestration/threads/${encodeURIComponent(t.id)}/bounded`);
          entry.summary = summarizeDetail(snapshot, roots, Date.now());
          entry.key = key;
        } catch (error) {
          if (error && error.status === 404) details.delete(t.id);
          else entry.key = null;
        } finally {
          entry.fetchedAt = Date.now();
          entry.inFlight = false;
        }
      }),
    );
  }

  const state = {
    mode: "live",
    connected: false,
    error: null,
    hint: null,
    origin: null,
    model: { projects: [], agents: [] },
    version: 0,
  };
  let modelJson = "";
  let listener = null;
  let visible = true;
  let running = false;
  let wakeUp = null;

  function emit() {
    if (!listener) return;
    listener({ ...state, now: Date.now() });
  }

  function setError(message, hint = null) {
    const changed = state.error !== message || state.hint !== hint || state.connected;
    state.connected = false;
    state.error = message;
    state.hint = hint;
    if (changed) emit();
  }

  function sleep(msValue) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, msValue);
      function done() {
        clearTimeout(timer);
        if (wakeUp === done) wakeUp = null;
        resolve();
      }
      wakeUp = done;
    });
  }

  async function untilVisible() {
    while (!visible) await sleep(60_000);
  }

  async function loop() {
    if (running) return;
    running = true;
    const h = host();
    if (!h || typeof h.api !== "function") {
      setError("T3 Graph runs inside T3 Code.", "Open it from the Graph button in T3 Code's sidebar, or press Ctrl+Alt+G.");
      running = false;
      return;
    }
    try {
      const env = await h.environment();
      state.origin = env?.label || "T3 Code";
    } catch {
      state.origin = "T3 Code";
    }
    while (true) {
      await untilVisible();
      try {
        const shell = await h.api("/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1");
        if (shell && shell.resumable) throw Object.assign(new Error("T3 Code sent a resume marker instead of a snapshot"), { status: 0 });
        await refreshDetails(h.api, shell, Date.now());
        const model = buildModel(shell, details);
        const json = JSON.stringify(model);
        const wasConnected = state.connected;
        state.connected = true;
        state.error = null;
        state.hint = null;
        if (json !== modelJson || !wasConnected) {
          modelJson = json;
          state.model = model;
          state.version++;
          emit();
        }
        await sleep(SHELL_POLL_MS);
      } catch (error) {
        const status = error && typeof error.status === "number" ? error.status : 0;
        if (status === 401) setError("T3 Code didn't accept this window's sign-in.", "Reload T3 Code (Ctrl+R) and open the graph again.");
        else if (status === 403) setError("This window's sign-in can't read threads.", "T3 Graph needs the orchestration:read permission.");
        else if (status === 400) setError(`T3 Code refused the request: ${error.message}`, "This T3 Code version may speak a newer API than this T3 Graph build.");
        else if (status === 0) setError("Can't reach T3 Code's server.", String(error && error.message ? error.message : ""));
        else setError(String(error && error.message ? error.message : error));
        await sleep(RETRY_MS);
      }
    }
  }

  window.T3GraphEngine = {
    paused: false,
    start(onState) {
      listener = onState;
      emit();
      loop();
    },
    setVisible(value) {
      visible = Boolean(value);
      this.paused = !visible;
      if (visible && wakeUp) wakeUp();
    },
    openThread(threadId) {
      const h = host();
      if (h && typeof h.openThread === "function") h.openThread(threadId);
    },
    close() {
      const h = host();
      if (h && typeof h.close === "function") h.close();
    },
    shortcut() {
      const h = host();
      return (h && h.shortcut) || "Ctrl+Alt+G";
    },
  };
})();
