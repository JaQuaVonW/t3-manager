// T3 Graph inside T3 Code.
// Loaded by T3 Code's index.html (added by patch.mjs). Adds a "Graph" button to the sidebar
// footer and a Ctrl+Alt+G shortcut (⌥⌘G on macOS). Both open the graph over the main area. The graph reads
// T3 Code's own API with the app's sign-in (the desktop bearer token, or the browser cookie).
(() => {
  "use strict";
  if (window.__t3GraphHost) return;

  const GRAPH_URL = "/t3-graph/graph.html";
  const Z_INDEX = 45; // above the app, below T3 Code's dialogs and menus (z-50)

  // -------------------------------------------------------------------------
  // Talking to T3 Code's server with the app's own sign-in

  let tokenPromise = null;
  function bridge() {
    return window.desktopBridge && typeof window.desktopBridge.getLocalEnvironmentBearerToken === "function" ? window.desktopBridge : null;
  }
  function apiBase() {
    const b = bridge();
    try {
      const boots = b && typeof b.getLocalEnvironmentBootstraps === "function" ? b.getLocalEnvironmentBootstraps() : [];
      const primary = Array.isArray(boots) ? boots.find((e) => e && e.id === "primary") : null;
      if (primary && primary.httpBaseUrl) return new URL(primary.httpBaseUrl, location.origin).toString();
    } catch {
      // fall through to the page origin
    }
    return location.origin.startsWith("http") ? `${location.origin}/` : null;
  }
  async function authHeaders(fresh) {
    const b = bridge();
    if (!b) return {}; // browser: the session cookie goes along by itself (same origin)
    if (fresh) tokenPromise = null;
    if (!tokenPromise) {
      tokenPromise = Promise.resolve(b.getLocalEnvironmentBearerToken()).catch((error) => {
        tokenPromise = null;
        throw error;
      });
    }
    const token = await tokenPromise;
    return token ? { authorization: `Bearer ${token}` } : {};
  }
  async function api(pathname) {
    const base = apiBase();
    if (!base) {
      const error = new Error("T3 Code's local server isn't available in this window.");
      error.status = 0;
      throw error;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { accept: "application/json", "x-t3-orchestration-protocol": "2", ...(await authHeaders(attempt > 0)) };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      let response;
      try {
        response = await fetch(new URL(pathname, base), { headers, signal: controller.signal, cache: "no-store" });
      } catch (cause) {
        const error = new Error(`Can't reach T3 Code's server (${cause && cause.name === "AbortError" ? "timed out" : "offline"}).`);
        error.status = 0;
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (response.status === 401 && attempt === 0 && bridge()) continue; // token rotated: ask the app for a fresh one
      const text = await response.text();
      if (!response.ok) {
        let detail = text.slice(0, 300);
        try {
          const body = JSON.parse(text);
          detail = body.reason || body.message || body._tag || detail;
        } catch {
          // keep the text
        }
        const error = new Error(`T3 Code answered ${response.status} for ${pathname.split("?")[0]}: ${detail}`);
        error.status = response.status;
        throw error;
      }
      return JSON.parse(text);
    }
    const error = new Error("T3 Code rejected this window's sign-in.");
    error.status = 401;
    throw error;
  }

  let environmentPromise = null;
  function environment() {
    if (!environmentPromise) {
      environmentPromise = api("/.well-known/t3/environment").catch((error) => {
        environmentPromise = null;
        throw error;
      });
    }
    return environmentPromise;
  }

  // -------------------------------------------------------------------------
  // The overlay that holds the graph

  let overlay = null;
  let frame = null;
  let open = false;
  let openedAtPath = null;
  let watchTimer = null;
  let restoreFocus = null;

  function mainArea() {
    return document.querySelector('[data-slot="sidebar-inset"]');
  }

  function place() {
    if (!overlay) return;
    const area = mainArea();
    const r = area ? area.getBoundingClientRect() : null;
    const box = r && r.width > 200 && r.height > 200 ? r : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    overlay.style.left = `${Math.round(box.left)}px`;
    overlay.style.top = `${Math.round(box.top)}px`;
    overlay.style.width = `${Math.round(box.width)}px`;
    overlay.style.height = `${Math.round(box.height)}px`;
  }

  function engine() {
    try {
      return frame && frame.contentWindow ? frame.contentWindow.T3GraphEngine : null;
    } catch {
      return null;
    }
  }

  async function build() {
    overlay = document.createElement("div");
    overlay.setAttribute("data-t3-graph-overlay", "");
    overlay.style.cssText = `position:fixed;z-index:${Z_INDEX};display:none;background:#090b0e;overflow:hidden;border-radius:inherit;box-shadow:0 0 0 1px rgba(255,255,255,0.06);`;
    frame = document.createElement("iframe");
    frame.title = "T3 Graph";
    frame.style.cssText = "display:block;width:100%;height:100%;border:0;background:#090b0e;color-scheme:dark;";
    overlay.appendChild(frame);
    document.body.appendChild(overlay);
    try {
      const response = await fetch(GRAPH_URL, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      frame.srcdoc = await response.text();
    } catch (error) {
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;height:100vh;background:#090b0e;color:#e6e8eb;font:13px ui-monospace,Consolas,monospace">T3 Graph couldn't load (${String(error && error.message ? error.message : error).replace(/</g, "&lt;")}).</body>`;
    }
    frame.addEventListener("load", () => {
      const e = engine();
      if (e && typeof e.setVisible === "function") e.setVisible(open);
      if (open) focusFrame();
    });
    window.addEventListener("resize", place);
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(place);
      const area = mainArea();
      if (area) ro.observe(area);
    }
  }

  function focusFrame() {
    try {
      frame.focus();
      if (frame.contentWindow) frame.contentWindow.focus();
    } catch {
      // ignore
    }
  }

  async function show() {
    if (open) return;
    if (window.__t3ManagerHost && typeof window.__t3ManagerHost.close === "function") window.__t3ManagerHost.close();
    if (!overlay) await build();
    open = true;
    restoreFocus = document.activeElement;
    place();
    overlay.style.display = "block";
    const e = engine();
    if (e && typeof e.setVisible === "function") e.setVisible(true);
    focusFrame();
    openedAtPath = location.pathname;
    clearInterval(watchTimer);
    // Close when the app navigates somewhere else (a thread clicked in the sidebar, a shortcut).
    watchTimer = setInterval(() => {
      if (location.pathname !== openedAtPath) hide({ keepFocus: true });
      else place();
    }, 300);
    syncButton();
  }

  function hide(options = {}) {
    if (!open) return;
    open = false;
    clearInterval(watchTimer);
    if (overlay) overlay.style.display = "none";
    const e = engine();
    if (e && typeof e.setVisible === "function") e.setVisible(false);
    if (!options.keepFocus && restoreFocus && typeof restoreFocus.focus === "function" && document.contains(restoreFocus)) {
      try {
        restoreFocus.focus();
      } catch {
        // ignore
      }
    }
    restoreFocus = null;
    syncButton();
  }

  function toggle() {
    if (open) hide();
    else show();
  }

  // -------------------------------------------------------------------------
  // Opening a thread from the graph

  async function openThread(threadId) {
    let env;
    try {
      env = await environment();
    } catch {
      env = null;
    }
    const environmentId = env && env.environmentId ? env.environmentId : location.pathname.split("/").filter(Boolean)[0];
    if (!environmentId || !threadId) return;
    const target = `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
    hide({ keepFocus: true });
    if (location.pathname === target) return;
    // T3 Code's router (TanStack) follows the browser history: push the thread's address,
    // then tell the router the location changed.
    const current = history.state && typeof history.state === "object" ? history.state : {};
    const key = Math.random().toString(36).slice(2, 10);
    const state = { key, __TSR_key: key };
    if (typeof current.__TSR_index === "number") state.__TSR_index = current.__TSR_index + 1;
    history.pushState(state, "", target);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  }

  // -------------------------------------------------------------------------
  // The sidebar button. T3 Graph and T3 Manager share one row of launchers at the top of the
  // sidebar footer, in a fixed order.

  const ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:none"><circle cx="5" cy="6" r="2.2"/><circle cx="19" cy="6" r="2.2"/><circle cx="12" cy="18" r="2.2"/><circle cx="12" cy="10" r="1.6"/><path d="M6.8 7.1 10.6 9.2"/><path d="M17.2 7.1 13.4 9.2"/><path d="M12 11.6v4.2"/></svg>`;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
  const SHORTCUT_LABEL = IS_MAC ? "⌥⌘G" : "Ctrl+Alt+G";
  const ORDER = 2;
  let button = null;

  function makeButton() {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("data-t3-graph-launcher", "");
    b.dataset.order = String(ORDER);
    b.title = `T3 Graph: live map of your agents (${SHORTCUT_LABEL})`;
    b.setAttribute("aria-label", "Open T3 Graph");
    b.innerHTML = `${ICON}<span style="flex:1;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Graph</span><kbd style="font:inherit;font-size:11px;opacity:.55;flex:none">${SHORTCUT_LABEL}</kbd>`;
    b.style.cssText = [
      "display:flex", "align-items:center", "gap:8px", "width:100%", "min-height:32px", "padding:6px 8px",
      "border:0", "border-radius:8px", "background:transparent", "color:inherit", "font:inherit", "font-size:13px",
      "cursor:pointer", "text-align:left", "opacity:.88",
    ].join(";");
    b.addEventListener("mouseenter", () => { if (!open) b.style.background = "color-mix(in oklab, currentColor 9%, transparent)"; });
    b.addEventListener("mouseleave", () => { if (!open) b.style.background = "transparent"; });
    b.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggle();
    });
    return b;
  }

  function syncButton() {
    if (!button) return;
    button.setAttribute("aria-pressed", open ? "true" : "false");
    button.style.background = open ? "color-mix(in oklab, currentColor 13%, transparent)" : "transparent";
    button.style.opacity = open ? "1" : ".88";
  }

  function launcherRow(footer) {
    let row = footer.querySelector(":scope > [data-t3-launchers]");
    if (!row) {
      row = document.createElement("div");
      row.setAttribute("data-t3-launchers", "");
      row.style.cssText = "display:flex;flex-direction:column;gap:2px";
      footer.prepend(row);
    }
    return row;
  }

  function ensureButton() {
    const footer = document.querySelector('[data-slot="sidebar-footer"]');
    if (!footer) return;
    if (!button) button = makeButton();
    const row = launcherRow(footer);
    if (row.contains(button)) return;
    const after = [...row.children].find((el) => Number(el.dataset.order) > ORDER);
    row.insertBefore(button, after || null);
    syncButton();
  }

  // -------------------------------------------------------------------------
  // Keys

  window.addEventListener(
    "keydown",
    (event) => {
      const key = String(event.key || "").toLowerCase();
      const mod = IS_MAC ? event.metaKey : event.ctrlKey;
      if (mod && event.altKey && !event.shiftKey && (key === "g" || event.code === "KeyG")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        toggle();
        return;
      }
      if (open && key === "escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        hide();
      }
    },
    true,
  );

  // -------------------------------------------------------------------------

  window.__t3GraphHost = {
    version: 1,
    api,
    environment,
    openThread,
    close: () => hide(),
    toggle,
    show,
    shortcut: SHORTCUT_LABEL,
  };

  const start = () => {
    ensureButton();
    setInterval(ensureButton, 1000);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
