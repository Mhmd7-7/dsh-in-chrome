// Chrome serializes this function, so keep all page-side dependencies inside it.
// Inject in ISOLATED world. The shared DOM holds no action ID or extension credentials.
export function pageActivity({ actionId, status, point, clear, cursor, cursorDurationMs, clearCursor } = {}) {
  const hasAction = typeof actionId === "string" && Boolean(actionId);
  const hasCursor = Number.isFinite(cursor?.x) && Number.isFinite(cursor?.y);
  const changesCursor = hasCursor || clearCursor === true;
  if (!document.documentElement || (!hasAction && !changesCursor)) {
    return changesCursor ? { cursorShown: false } : undefined;
  }

  const key = Symbol.for("dsh.browser-control.page-activity");
  const existing = globalThis[key];
  const state = existing ?? (globalThis[key] = { activity: null, marker: null, cursor: null });
  if (!existing) {
    // A document restored from the back-forward cache must not revive stale overlays.
    globalThis.addEventListener("pagehide", () => {
      remove("activity", state.activity);
      remove("marker", state.marker);
      remove("cursor", state.cursor);
    });
  }
  const activityLifetime = 60_000;
  const markerLifetime = 650;
  const cursorLifetime = 1_500;

  function layer(kind, css) {
    const host = document.createElement("div");
    host.setAttribute("data-dsh-browser-overlay", kind);
    // Only Stop accepts pointers. Use individual CSSOM properties (not cssText,
    // which some style-src-attr policies block) to isolate the host itself.
    for (const [name, value] of Object.entries({
      all: "initial", display: "block", position: "fixed", inset: "0",
      // Keep both the click marker and the actionable Stop card above the AI cursor.
      "z-index": kind === "cursor" ? "2147483646" : "2147483647", "pointer-events": "none",
    })) host.style.setProperty(name, value, "important");
    // An indicator near an edge should not extend the page's scroll area.
    if (kind !== "activity") host.style.setProperty("overflow", "clip", "important");
    const root = host.attachShadow({ mode: "closed" });
    // A constructable sheet also works on pages with a strict style-src policy.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    return { host, root };
  }

  function remove(kind, entry) {
    if (!entry || state[kind] !== entry) return;
    clearTimeout(entry.timer);
    entry.cleanup?.();
    entry.host.remove();
    state[kind] = null;
  }

  if (hasAction && clear === true) {
    if (state.activity?.actionId === actionId) remove("activity", state.activity);
  } else if (hasAction && typeof status === "string" && status.trim()) {
    let entry = state.activity;
    if (entry?.actionId !== actionId || !entry.host.isConnected) {
      remove("activity", entry);
      const { host, root } = layer("activity", `
        .activity {
          /* Resolved light/dark roles from theme-black-blue.css. */
          --surface: #fcfcfd;
          --ink: #000;
          --muted: #333c48;
          --border: #0000001f;
          --accent: #1d5fd6;
          --danger: #b2534d;
          --danger-hover: #ec13130d;
          --shadow: 0 4px 12px #00000005, 0 2px 8px #0000000a;
          box-sizing: border-box;
          position: absolute;
          right: max(12px, env(safe-area-inset-right));
          bottom: max(12px, env(safe-area-inset-bottom));
          width: max-content;
          max-width: calc(100% - max(12px, env(safe-area-inset-left)) - max(12px, env(safe-area-inset-right)));
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 5px 5px 5px 12px;
          border-radius: 12px;
          border: 1px solid var(--border);
          background: var(--surface);
          color: var(--ink);
          box-shadow: var(--shadow);
          font: 13px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
          pointer-events: none;
        }
        @media (prefers-color-scheme: dark) {
          .activity {
            --surface: #171d25;
            --ink: #f5f7fa;
            --muted: #b4bac3;
            --border: #e8eef829;
            --accent: #1f8bff;
            --danger: #e08080;
            --danger-hover: #e0808026;
            --shadow: 0 4px 12px #00000080;
          }
        }
        .dot {
          width: 8px;
          height: 8px;
          flex: 0 0 auto;
          border-radius: 50%;
          background: var(--accent);
        }
        .copy { min-width: 0; }
        .title { display: block; font-weight: 600; overflow-wrap: anywhere; }
        .status {
          display: block;
          color: var(--muted);
          overflow-wrap: anywhere;
        }
        button {
          display: flex;
          flex-shrink: 0;
          align-items: center;
          justify-content: center;
          gap: 6px;
          box-sizing: border-box;
          min-height: 44px;
          padding: 6px 10px;
          border: 1px solid var(--border);
          border-radius: 9px;
          color: var(--danger);
          background: var(--surface);
          font: inherit;
          font-weight: 600;
          cursor: pointer;
          pointer-events: auto;
        }
        button:hover:not([aria-disabled="true"]) { background: var(--danger-hover); }
        button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
        button[aria-disabled="true"] { color: var(--muted); cursor: default; }
        .stop-icon { width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
        @media (forced-colors: active) {
          .activity, button { border-color: CanvasText; }
          .dot, .stop-icon { background: ButtonText; forced-color-adjust: none; }
          button:focus-visible { outline-color: Highlight; }
        }
      `);

      const card = document.createElement("div");
      card.className = "activity";
      card.dir = "ltr";
      card.lang = "en";
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.setAttribute("aria-hidden", "true");
      const copy = document.createElement("div");
      copy.className = "copy";
      const title = document.createElement("strong");
      title.className = "title";
      title.textContent = "DSH in Chrome";
      const message = document.createElement("span");
      message.className = "status";
      message.dir = "auto";
      message.setAttribute("role", "status");
      message.setAttribute("aria-atomic", "true");
      message.id = "activity-status";
      copy.append(title, message);

      const stop = document.createElement("button");
      stop.type = "button";
      stop.setAttribute("aria-label", "Stop DSH browser action");
      stop.setAttribute("aria-describedby", message.id);
      const icon = document.createElement("span");
      icon.className = "stop-icon";
      icon.setAttribute("aria-hidden", "true");
      stop.append(icon, "Stop");
      card.append(dot, copy, stop);
      root.append(card);
      document.documentElement.append(host);

      const active = { actionId, host, message, stopRequested: false, timer: null };
      state.activity = entry = active;
      stop.addEventListener("click", async (event) => {
        // Native keyboard/pointer activation works; scripted `.click()` and dispatchEvent do not.
        if (!event.isTrusted || state.activity !== active || !host.isConnected) return;
        event.stopPropagation();
        if (active.stopRequested) return;
        active.stopRequested = true;
        stop.setAttribute("aria-disabled", "true");
        message.textContent = "Stopping browser action…";
        try {
          const result = await chrome.runtime.sendMessage({ type: "browser-action-stop", actionId });
          if (result?.ok === true) return;
        } catch {
          // The worker/extension may have disconnected while the button was visible.
        }
        if (state.activity !== active || !host.isConnected) return;
        active.stopRequested = false;
        stop.removeAttribute("aria-disabled");
        message.textContent = "Stop not confirmed. Try again if the action is still running.";
      });
    }

    const text = status.trim().slice(0, 160);
    // Update an already-connected live region rather than inserting it pre-populated.
    if (!entry.stopRequested && entry.message.textContent !== text) entry.message.textContent = text;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => remove("activity", entry), activityLifetime);
  }

  if (hasAction && Number.isFinite(point?.x) && Number.isFinite(point?.y)) {
    remove("marker", state.marker);
    const { host, root } = layer("marker", `
      .marker {
        --accent: #1d5fd6;
        box-sizing: border-box;
        position: absolute;
        width: 24px;
        height: 24px;
        translate: -50% -50%;
        border: 2px solid var(--accent);
        border-radius: 50%;
        box-shadow: 0 0 0 2px #fcfcfd, inset 0 0 0 1px #fcfcfd;
        pointer-events: none;
        animation: dsh-click 650ms ease-out both;
      }
      .marker::after {
        content: "";
        position: absolute;
        inset: 37%;
        border-radius: 50%;
        background: var(--accent);
      }
      @keyframes dsh-click {
        0% { scale: .75; }
        45% { opacity: 1; }
        100% { scale: 1.3; opacity: 0; }
      }
      @media (prefers-color-scheme: dark) {
        .marker { --accent: #1f8bff; }
      }
      @media (prefers-reduced-motion: reduce) {
        .marker { animation: none; }
      }
      @media (forced-colors: active) {
        .marker { --accent: Highlight; forced-color-adjust: none; }
      }
    `);
    host.setAttribute("aria-hidden", "true");
    const marker = document.createElement("div");
    marker.className = "marker";
    marker.style.left = `${point.x}px`;
    marker.style.top = `${point.y}px`;
    root.append(marker);
    document.documentElement.append(host);
    const entry = { host, timer: null };
    state.marker = entry;
    entry.timer = setTimeout(() => remove("marker", entry), markerLifetime);
  }

  if (!changesCursor) return;
  const viewport = globalThis.visualViewport;
  if (clearCursor === true || document.visibilityState === "hidden" ||
      cursor.x < 0 || cursor.y < 0 || cursor.x >= globalThis.innerWidth || cursor.y >= globalThis.innerHeight) {
    remove("cursor", state.cursor);
    return { cursorShown: false };
  }

  let entry = state.cursor;
  if (!entry?.host.isConnected) {
    remove("cursor", entry);
    const { host, root } = layer("cursor", `
      .cursor {
        --fill: #1d5fd6;
        --outline: #fcfcfd;
        --ink: #fcfcfd;
        position: absolute;
        direction: ltr;
        pointer-events: none;
        user-select: none;
        font: 600 11px/1.2 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
      }
      svg {
        display: block;
        position: absolute;
        left: -1.5px;
        top: -1.5px;
        width: 22px;
        height: 24px;
        overflow: visible;
        filter: drop-shadow(0 1px 2px #0008);
        transform-origin: 1.5px 1.5px;
        transform: scale(var(--flip-x, 1), var(--flip-y, 1));
        pointer-events: none;
      }
      path {
        fill: var(--fill);
        stroke: var(--outline);
        stroke-width: 1.6;
        stroke-linejoin: round;
      }
      span {
        position: absolute;
        top: 14px;
        left: 17px;
        padding: 2px 5px;
        border: 1px solid var(--outline);
        border-radius: 5px;
        background: var(--fill);
        color: var(--ink);
        white-space: nowrap;
        pointer-events: none;
      }
      .near-right { --flip-x: -1; }
      .near-right span { right: 17px; left: auto; }
      .near-bottom { --flip-y: -1; }
      .near-bottom span { bottom: 9px; top: auto; }
      @media (prefers-color-scheme: dark) {
        .cursor { --fill: #1f8bff; --ink: #000; }
      }
      @media (forced-colors: active) {
        .cursor { --fill: Highlight; --outline: Canvas; --ink: HighlightText; forced-color-adjust: none; }
      }
    `);
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    const anchor = document.createElement("div");
    const ns = "http://www.w3.org/2000/svg";
    const arrow = document.createElementNS(ns, "svg");
    arrow.setAttribute("viewBox", "0 0 22 24");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M1.5 1.5v18l4.7-4.1 3.4 6.8 3.5-1.8-3.4-6.7h6.3Z");
    const label = document.createElement("span");
    label.textContent = "AI mouse";
    arrow.append(path);
    anchor.append(arrow, label);
    root.append(anchor);
    document.documentElement.append(host);

    const current = { host, anchor, timer: null, cleanup: null };
    state.cursor = entry = current;
    const hide = () => remove("cursor", current);
    const hideInBackground = () => { if (document.visibilityState === "hidden") hide(); };
    // Observe rather than handling input: the page and the system pointer stay untouched.
    globalThis.addEventListener("scroll", hide, { capture: true, passive: true });
    globalThis.addEventListener("resize", hide);
    viewport?.addEventListener("scroll", hide);
    viewport?.addEventListener("resize", hide);
    document.addEventListener("visibilitychange", hideInBackground);
    current.cleanup = () => {
      globalThis.removeEventListener("scroll", hide, true);
      globalThis.removeEventListener("resize", hide);
      viewport?.removeEventListener("scroll", hide);
      viewport?.removeEventListener("resize", hide);
      document.removeEventListener("visibilitychange", hideInBackground);
    };
  }
  const viewRight = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? globalThis.innerWidth);
  const viewBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? globalThis.innerHeight);
  entry.anchor.className = `cursor${viewRight - cursor.x < 75 ? " near-right" : ""}${viewBottom - cursor.y < 36 ? " near-bottom" : ""}`;
  entry.anchor.style.left = `${cursor.x}px`;
  entry.anchor.style.top = `${cursor.y}px`;
  clearTimeout(entry.timer);
  const duration = Number.isFinite(cursorDurationMs) ? cursorDurationMs : cursorLifetime;
  entry.timer = duration > 0 ? setTimeout(() => remove("cursor", entry), Math.min(duration, 60_000)) : null;
  return { cursorShown: entry.host.isConnected };
}
