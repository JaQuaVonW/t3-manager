// T3 Manager inside T3 Code.
// Loaded by T3 Code's index.html (added by patch.mjs). Adds a "Manager" button to the sidebar
// footer and a Ctrl+Alt+M shortcut (⌃⌥M on macOS). Both open T3 Manager over the main area.
// T3 Manager's own server runs beside T3 Code's (t3-manager-launch.mjs starts it with T3 Code) and
// serves the view this panel shows. The view asks this script to close or to open a thread.
(() => {
  "use strict";
  if (window.__t3ManagerHost) return;

  const MANAGER_ORIGIN = __MANAGER_ORIGIN__; // filled in by patch.mjs
  const LOG_FILE = __LOG_FILE__; // filled in by patch.mjs
  const Z_INDEX = 45; // above the app, below T3 Code's dialogs and menus (z-50)
  const BG = "#000";

  // -------------------------------------------------------------------------
  // Talking to T3 Code's server with the app's own sign-in (to open a thread)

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
    if (!base) throw new Error("T3 Code's local server isn't available in this window.");
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { accept: "application/json", "x-t3-orchestration-protocol": "2", ...(await authHeaders(attempt > 0)) };
      const response = await fetch(new URL(pathname, base), { headers, cache: "no-store" });
      if (response.status === 401 && attempt === 0 && bridge()) continue; // token rotated: ask the app for a fresh one
      if (!response.ok) throw new Error(`T3 Code answered ${response.status} for ${pathname}`);
      return response.json();
    }
    throw new Error("T3 Code rejected this window's sign-in.");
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
  // Is T3 Manager's server up? An opaque (no-cors) request succeeds whenever anything answers.

  async function managerUp() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      await fetch(`${MANAGER_ORIGIN}/api/ping`, { mode: "no-cors", cache: "no-store", signal: controller.signal });
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // The overlay: T3 Manager's view in a frame, or a note when its server isn't answering

  let overlay = null;
  let frame = null;
  let note = null;
  let open = false;
  let frameState = "none"; // none | loading | ready
  let openedAtPath = null;
  let watchTimer = null;
  let retryTimer = null;
  let readyTimer = null;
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

  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  function build() {
    overlay = document.createElement("div");
    overlay.setAttribute("data-t3-manager-overlay", "");
    overlay.style.cssText = `position:fixed;z-index:${Z_INDEX};display:none;background:${BG};overflow:hidden;border-radius:inherit;box-shadow:0 0 0 1px rgba(255,255,255,0.06);`;

    frame = document.createElement("iframe");
    frame.title = "T3 Manager";
    frame.style.cssText = `display:none;width:100%;height:100%;border:0;background:${BG};color-scheme:dark;`;
    overlay.appendChild(frame);

    note = document.createElement("div");
    note.style.cssText = `display:none;height:100%;box-sizing:border-box;padding:28px;color:#f5f5f5;background:${BG};font:14px/1.5 -apple-system,"Inter Variable",Inter,"Segoe UI",system-ui,sans-serif;`;
    overlay.appendChild(note);

    document.body.appendChild(overlay);
    window.addEventListener("resize", place);
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(place);
      const area = mainArea();
      if (area) ro.observe(area);
    }
  }

  function showNote(kind) {
    const title = kind === "loading" ? "Starting T3 Manager…" : kind === "blocked" ? "T3 Manager didn't load here" : "T3 Manager isn't running";
    const body =
      kind === "loading"
        ? "T3 Code starts it in the background when T3 Code opens. This takes a few seconds."
        : kind === "blocked"
          ? `Its server is answering at ${escapeHtml(MANAGER_ORIGIN)}, but the view didn't finish loading inside T3 Code.`
          : `T3 Code starts it in the background when T3 Code opens, and it isn't answering at ${escapeHtml(MANAGER_ORIGIN)}. What went wrong is in its log:`;
    note.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:22px">
        <div style="font-size:15px;font-weight:600;flex:1">${title}</div>
        <button type="button" data-close style="font:inherit;font-size:13px;color:#a3a3a3;background:transparent;border:1px solid rgba(255,255,255,.12);border-radius:8px;padding:4px 10px;cursor:pointer">Close</button>
      </div>
      <div style="max-width:560px;color:#a3a3a3">
        <p style="margin:0 0 10px">${body}</p>
        ${kind === "down" ? `<div style="font:12px ui-monospace,SFMono-Regular,Consolas,monospace;color:#f5f5f5;background:#111;border:1px solid rgba(255,255,255,.08);border-radius:8px;padding:8px 10px;word-break:break-all">${escapeHtml(LOG_FILE)}</div>
        <p style="margin:12px 0 0">If T3 Manager's folder moved since it was added to T3 Code, run <b style="color:#f5f5f5">Add to T3 Code</b> from its new place.</p>` : ""}
        ${kind === "blocked" ? `<button type="button" data-retry style="margin-top:6px;font:inherit;font-size:13px;color:#fff;background:#346bf1;border:0;border-radius:8px;padding:6px 12px;cursor:pointer">Try again</button>` : ""}
        ${kind !== "blocked" ? `<p style="margin:14px 0 0;font-size:13px;color:#8f8f8f">Checking again every few seconds.</p>` : ""}
      </div>`;
    note.querySelector("[data-close]").addEventListener("click", () => hide());
    const retry = note.querySelector("[data-retry]");
    if (retry) retry.addEventListener("click", () => reloadFrame());
    frame.style.display = "none";
    note.style.display = "block";
  }

  function showFrame() {
    note.style.display = "none";
    frame.style.display = "block";
    if (open) focusFrame();
  }

  function reloadFrame() {
    frameState = "loading";
    showNote("loading");
    frame.src = `${MANAGER_ORIGIN}/?embed=1`;
    clearTimeout(readyTimer);
    readyTimer = setTimeout(() => {
      if (frameState !== "ready") showNote("blocked");
    }, 12000);
  }

  // Loads the view once the server answers; until then the note says what's going on.
  async function connect() {
    clearTimeout(retryTimer);
    if (!open || frameState !== "none") return;
    if (await managerUp()) {
      reloadFrame();
      return;
    }
    if (!open) return;
    showNote(frame.dataset.seen ? "down" : "loading");
    frame.dataset.seen = "1";
    retryTimer = setTimeout(connect, 3000);
  }

  function focusFrame() {
    try {
      frame.focus();
      if (frame.contentWindow) frame.contentWindow.focus();
    } catch {
      // ignore
    }
  }

  function post(message) {
    try {
      if (frame && frame.contentWindow && frameState === "ready") frame.contentWindow.postMessage(message, MANAGER_ORIGIN);
    } catch {
      // the view is gone; it reloads on the next show
    }
  }

  function show() {
    if (open) return;
    if (window.__t3GraphHost && typeof window.__t3GraphHost.close === "function") window.__t3GraphHost.close();
    if (!overlay) build();
    open = true;
    restoreFocus = document.activeElement;
    place();
    overlay.style.display = "block";
    if (frameState === "ready") {
      showFrame();
      post({ t3host: "shown" });
    } else if (frameState === "none") connect();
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
    clearTimeout(retryTimer);
    if (overlay) overlay.style.display = "none";
    post({ t3host: "hidden" });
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

  // Messages from T3 Manager's view. Only the frame this script made, at T3 Manager's address.
  window.addEventListener("message", (event) => {
    if (!frame || event.source !== frame.contentWindow || event.origin !== MANAGER_ORIGIN) return;
    const data = event.data && typeof event.data === "object" ? event.data : null;
    if (!data || typeof data.t3manager !== "string") return;
    switch (data.t3manager) {
      case "ready":
        frameState = "ready";
        clearTimeout(readyTimer);
        if (open) {
          showFrame();
          post({ t3host: "shown" });
        }
        break;
      case "close":
        hide();
        break;
      case "open-thread":
        if (typeof data.threadId === "string") openThread(data.threadId);
        break;
      case "graph":
        if (window.__t3GraphHost && typeof window.__t3GraphHost.show === "function") window.__t3GraphHost.show();
        break;
      default:
        break;
    }
  });

  // -------------------------------------------------------------------------
  // The sidebar button. T3 Manager and T3 Graph share one row of launchers at the top of the
  // sidebar footer, in a fixed order.

  const ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:none"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
  const SHORTCUT_LABEL = IS_MAC ? "⌃⌥M" : "Ctrl+Alt+M";
  const ORDER = 1;
  let button = null;

  function makeButton() {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("data-t3-manager-launcher", "");
    b.dataset.order = String(ORDER);
    b.title = `T3 Manager: your games, their history and your agents (${SHORTCUT_LABEL})`;
    b.setAttribute("aria-label", "Open T3 Manager");
    b.innerHTML = `${ICON}<span style="flex:1;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Manager</span><kbd style="font:inherit;font-size:11px;opacity:.55;flex:none">${SHORTCUT_LABEL}</kbd>`;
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
      const mod = IS_MAC ? event.ctrlKey && !event.metaKey : event.ctrlKey;
      if (mod && event.altKey && !event.shiftKey && (key === "m" || event.code === "KeyM")) {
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

  window.__t3ManagerHost = {
    version: 1,
    origin: MANAGER_ORIGIN,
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
