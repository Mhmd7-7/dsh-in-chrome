// Chrome serializes this function, so keep all page-side dependencies inside it.
// Inject in ISOLATED world. The shared DOM holds no action ID or extension credentials.
export function pageActivity({ actionId, status, point: markerPoint, clear, cursor, cursorDurationMs, cursorIdleMs, clearCursor, pinnedCursor, cursorTheme, cursorImage } = {}) {
  const theme = cursorTheme === "orange" || cursorTheme === "blue" ? cursorTheme : "orange";
  const art = typeof cursorImage === "string" && /^data:image\/(png|webp);base64,/.test(cursorImage) ? cursorImage : "";
  const applyTheme = (entry, value) => {
    if (!entry) return;
    entry.theme = value;
    if (entry.anchor) entry.anchor.dataset.theme = value;
    if (entry.effects) entry.effects.dataset.theme = value;
  };
  // The supplied paper-plane art is a raster sprite; the vector glyph stays as a
  // fallback for pages whose img-src policy blocks data: URLs.
  const applyArt = (entry, image) => {
    if (!entry?.art || !entry.glyph) return;
    const wanted = image || "";
    if (entry.artFailed && entry.artFailedFor === wanted) return;
    entry.artFailed = false;
    entry.artFailedFor = "";
    if (wanted) {
      if (entry.art.src !== wanted) entry.art.src = wanted;
      entry.art.hidden = false;
      entry.glyph.hidden = true;
    } else {
      entry.art.hidden = true;
      entry.glyph.hidden = false;
    }
  };
  if (pinnedCursor === "show") {
    const existing = globalThis[Symbol.for("dsh.browser-control.page-activity")];
    if (existing?.cursor?.pinned && existing.cursor.host.isConnected) {
      // A theme change must reach an already-mounted pinned cursor.
      if (existing.cursor.theme !== theme) applyTheme(existing.cursor, theme);
      applyArt(existing.cursor, art);
      return { cursorShown: true };
    }
    if (existing?.pinnedHidden) return { cursorShown: false };
    cursor = { x: Math.max(0, innerWidth - 155), y: Math.max(0, innerHeight - 60), state: "idle" };
  }
  const hasAction = typeof actionId === "string" && Boolean(actionId);
  const hasCursor = Number.isFinite(cursor?.x) && Number.isFinite(cursor?.y);
  const changesCursor = cursor != null || clearCursor === true;
  if (!document.documentElement || (!hasAction && !changesCursor)) {
    return changesCursor ? { cursorShown: false } : undefined;
  }

  const key = Symbol.for("dsh.browser-control.page-activity");
  const state = globalThis[key] ??= { activity: null, marker: null, cursor: null, pagehide: null, pinnedHidden: false };
  const activityLifetime = 60_000;
  const markerLifetime = 650;
  const cursorLifetime = 1_500;
  const cursorIdleLifetime = 5_000;
  const cursorTravelMs = 120;

  function layer(kind, css) {
    const host = document.createElement("div");
    host.setAttribute("data-dsh-browser-overlay", kind);
    // Only Stop accepts pointers. Use individual CSSOM properties (not cssText,
    // which some style-src-attr policies block) to isolate the host itself.
    for (const [name, value] of Object.entries({
      all: "initial", display: "block", position: "fixed", inset: "0",
      "z-index": "2147483647", "pointer-events": "none",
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
    state[kind] = null;
    clearTimeout(entry.timer);
    entry.cleanup?.();
    entry.host.remove();
    if (!state.activity && !state.marker && !state.cursor && state.pagehide) {
      globalThis.removeEventListener("pagehide", state.pagehide);
      state.pagehide = null;
    }
  }

  function watchPage() {
    if (state.pagehide) return;
    // A document restored from the back-forward cache must not revive stale overlays.
    state.pagehide = () => {
      state.pinnedHidden = false;
      remove("activity", state.activity);
      remove("marker", state.marker);
      remove("cursor", state.cursor);
    };
    globalThis.addEventListener("pagehide", state.pagehide);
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
      watchPage();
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

  if (hasAction && Number.isFinite(markerPoint?.x) && Number.isFinite(markerPoint?.y)) {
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
    marker.style.left = `${markerPoint.x}px`;
    marker.style.top = `${markerPoint.y}px`;
    root.append(marker);
    document.documentElement.append(host);
    const entry = { host, timer: null };
    state.marker = entry;
    watchPage();
    entry.timer = setTimeout(() => remove("marker", entry), markerLifetime);
  }

  if (!changesCursor) return;
  if (clearCursor === true || (document.visibilityState === "hidden" && !pinnedCursor)) {
    state.pinnedHidden = false;
    remove("cursor", state.cursor);
    return { cursorShown: false };
  }

  const viewport = globalThis.visualViewport;
  const inView = (point) => Number.isFinite(point?.x) && Number.isFinite(point?.y) &&
    point.x >= 0 && point.y >= 0 && point.x < innerWidth && point.y < innerHeight;
  const point = hasCursor ? { x: cursor.x, y: cursor.y } : state.cursor?.point;
  if (!inView(point)) {
    remove("cursor", state.cursor);
    return { cursorShown: false };
  }
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const position = ({ x, y }) => `translate3d(${x}px, ${y}px, 0)`;
  const kind = cursor.kind;
  const mode = ["active", "idle", "waiting", "error"].includes(cursor.state) ? cursor.state : "active";
  let entry = state.cursor;
  if (!entry?.host.isConnected) {
    remove("cursor", entry);
    const { host, root } = layer("cursor", `
      *, *::before, *::after { pointer-events: none !important; user-select: none; }
      .cursor, .effects { --body: #1e3fd6; --face: #eef3ff; --halo: #fbfdff; --accent: #4f8dff; --badge: #0b1727; }
      .cursor[data-theme="orange"], .effects[data-theme="orange"] { --body: #f97316; --face: #0b0c0f; --accent: #ff8a3d; }
      .cursor[data-theme="blue"], .effects[data-theme="blue"] { --body: #1e3fd6; --face: #eef3ff; --accent: #4f8dff; }
      .cursor {
        position: absolute;
        inset: 0 auto auto 0;
        direction: ltr;
        font: 650 12px/1.25 system-ui, sans-serif;
      }
      .cursor[data-state="idle"] { opacity: .8; }
      .cursor[data-state="waiting"] { --face: #ffd75e; }
      .cursor[data-state="error"] { --face: #ff8a9a; }
      .glyph {
        display: block;
        position: absolute;
        inset: -2px auto auto -2px;
        width: 30px;
        height: 32px;
        overflow: visible;
        filter: drop-shadow(0 2px 2px #071625b3);
        transform-origin: 2px 2px;
        transform: scale(var(--flip-x, 1), var(--flip-y, 1));
      }
      .art {
        position: absolute;
        inset: -1px auto auto -1px;
        width: 34px;
        height: 28px;
        object-fit: contain;
        display: block;
        /* The white ring keeps the plane readable on dark pages. */
        filter: drop-shadow(0 0 1.5px #ffffffd9) drop-shadow(0 2px 3px #071625a6);
        user-select: none;
        -webkit-user-drag: none;
      }
      .art[hidden] { display: none; }
      .shell { fill: var(--body); stroke: var(--halo); stroke-width: 2; stroke-linejoin: round; }
      .signal { fill: var(--face); }
      .badge, .direction {
        position: absolute;
        inset: 27px auto auto 16px;
        border: 1px solid var(--halo);
        border-radius: 7px;
        background: var(--badge);
        color: var(--halo);
        box-shadow: 0 2px 5px #07162580;
        white-space: nowrap;
      }
      .badge { display: flex; align-items: center; gap: 5px; padding: 3px 7px; }
      .badge[hidden] { display: none; }
      .brand { color: var(--body); font-size: 9px; font-weight: 800; letter-spacing: .04em; }
      .direction { inset: 0 7px auto auto; padding: 1px 4px; color: var(--accent); }
      .near-right { --flip-x: -1; }
      .near-right .badge { inset-inline: auto 16px; }
      .near-right .direction { inset-inline: 7px auto; }
      .near-bottom { --flip-y: -1; }
      .near-bottom .badge { top: auto; bottom: 14px; }
      .effects { position: absolute; inset: 0; }
      .effect { position: absolute; inset: 0 auto auto 0; box-sizing: border-box; }
      .ripple {
        inset: -15px auto auto -15px;
        width: 30px;
        height: 30px;
        border: 2px solid var(--accent);
        border-radius: 50%;
        box-shadow: 0 0 0 1px var(--badge), inset 0 0 0 1px var(--halo);
      }
      .glow {
        border: 2px solid var(--accent);
        border-radius: 7px;
        box-shadow: 0 0 0 1px var(--halo), 0 0 9px #169dff80;
      }
      .trail {
        height: 4px;
        transform-origin: left center;
        background: var(--accent);
        border-radius: 2px;
        box-shadow: 0 0 0 1px var(--badge), 0 0 0 2px var(--halo);
      }
      @media (forced-colors: active) {
        .cursor, .effects { --body: Highlight; --face: Canvas; --halo: CanvasText; --accent: Highlight; --badge: Canvas; forced-color-adjust: none; }
      }
    `);
    host.style.setProperty("transition", "none", "important");
    host.style.setProperty("animation", "none", "important");
    host.setAttribute("aria-hidden", "true");
    host.inert = true;
    const anchor = document.createElement("div");
    const effects = document.createElement("div");
    effects.className = "effects";
    const ns = "http://www.w3.org/2000/svg";
    const arrow = document.createElementNS(ns, "svg");
    arrow.setAttribute("class", "glyph");
    arrow.setAttribute("viewBox", "0 0 30 32");
    const shell = document.createElementNS(ns, "path");
    shell.setAttribute("class", "shell");
    shell.setAttribute("d", "M2 2 25 12.5a1.5 1.5 0 0 1 0 2.8l-8.1 2.8 3.2 6.8a2 2 0 0 1-1 2.6l-2.9 1.4a2 2 0 0 1-2.6-.9l-3.2-6.7-5.9 5.8a1.5 1.5 0 0 1-2.5-1.1Z");
    const signal = document.createElementNS(ns, "path");
    signal.setAttribute("class", "signal");
    signal.setAttribute("d", "M6 8 19 13.8l-8 2.8-5 4.9Z");
    const sprite = document.createElement("img");
    sprite.className = "art";
    sprite.setAttribute("alt", "");
    sprite.setAttribute("aria-hidden", "true");
    sprite.setAttribute("draggable", "false");
    sprite.hidden = true;
    const badge = document.createElement("span");
    badge.className = "badge";
    const brand = document.createElement("span");
    brand.className = "brand";
    brand.textContent = "DSH";
    const label = document.createElement("bdi");
    badge.append(brand, label);
    arrow.append(shell, signal);
    anchor.append(sprite, arrow, badge);
    root.append(effects, anchor);
    document.documentElement.append(host);

    const current = { host, anchor, badge, label, effects, art: sprite, glyph: arrow,
      artFailed: false, artFailedFor: "", feedback: new Set(), point: null, travel: null, timer: null };
    sprite.addEventListener?.("error", () => {
      // A page CSP that blocks data: images falls back to the vector plane.
      current.artFailed = true;
      current.artFailedFor = sprite.src || "";
      sprite.hidden = true;
      arrow.hidden = false;
    });
    state.cursor = entry = current;
    watchPage();
    const hide = () => remove("cursor", current);
    const onResize = () => {
      if (!current.pinned) return hide();
      if (current.point && !inView(current.point)) {
        current.travel?.finish(false);
        current.point = { x: Math.max(0, innerWidth - 155), y: Math.max(0, innerHeight - 60) };
        current.anchor.style.transform = position(current.point);
      }
    };
    const hideInBackground = () => { if (!current.pinned && document.visibilityState === "hidden") hide(); };
    const onMotionPreference = () => {
      if (!reduced.matches) return;
      for (const clear of current.feedback) clear();
      current.travel?.finish(true);
    };
    globalThis.addEventListener("resize", onResize);
    viewport?.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", hideInBackground);
    reduced.addEventListener("change", onMotionPreference);
    current.cleanup = () => {
      current.travel?.finish(false);
      for (const clear of current.feedback) clear();
      globalThis.removeEventListener("resize", onResize);
      viewport?.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", hideInBackground);
      reduced.removeEventListener("change", onMotionPreference);
    };
  }

  const viewRight = (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth);
  const viewBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight);
  entry.anchor.className = `cursor${viewRight - point.x < 130 ? " near-right" : ""}${viewBottom - point.y < 45 ? " near-bottom" : ""}`;
  if (pinnedCursor) entry.pinned = true;
  state.pinnedHidden = false;
  applyTheme(entry, theme);
  entry.anchor.dataset.state = mode;
  applyArt(entry, art);
  entry.badge.hidden = cursor.label === false;
  const words = /^ar\b/i.test(navigator.language)
    ? { active: "مؤشر الذكاء", idle: "خامل", waiting: "ينتظر", error: "خطأ", click: "ينقر", move: "يتحرك", scroll: "يمرّر", type: "يكتب", drag: "يسحب" }
    : { active: "AI mouse", idle: "Idle", waiting: "Waiting", error: "Error", click: "Clicking", move: "Moving", scroll: "Scrolling", type: "Typing", drag: "Dragging" };
  const label = mode === "active" && Object.hasOwn(words, kind) ? words[kind] : words[mode];
  if (entry.label.textContent !== label) entry.label.textContent = label;
  clearTimeout(entry.timer);
  const duration = Number.isFinite(cursorDurationMs) ? cursorDurationMs : cursorLifetime;
  const idleDuration = Number.isFinite(cursorIdleMs) ? cursorIdleMs : cursorIdleLifetime;
  const hideWhenIdle = () => {
    if (state.cursor !== entry) return;
    if (entry.pinned) state.pinnedHidden = true;
    remove("cursor", entry);
  };
  const scheduleIdleHide = () => {
    entry.timer = idleDuration > 0 ? setTimeout(hideWhenIdle, Math.min(idleDuration, 60_000)) : null;
  };
  if (duration > 0) {
    entry.timer = setTimeout(() => {
      if (state.cursor !== entry || !entry.host.isConnected) return;
      if (!entry.pinned) return remove("cursor", entry);
      entry.anchor.dataset.state = "idle";
      entry.label.textContent = words.idle;
      scheduleIdleHide();
    }, Math.min(duration, 60_000));
  } else if (entry.pinned && mode === "idle") {
    scheduleIdleHide();
  } else {
    entry.timer = null;
  }

  function effect(node, container, frames, duration, delay = 0) {
    node.style.opacity = "0"; // Delayed pulses stay hidden until their own animation starts.
    container.append(node);
    let animation;
    const clear = () => {
      entry.feedback.delete(clear);
      animation?.cancel();
      node.remove();
    };
    try {
      animation = node.animate(frames, { duration, delay, fill: "none", easing: reduced.matches ? "steps(1, end)" : "ease-out" });
      entry.feedback.add(clear);
      animation.finished.then(clear, clear);
    } catch { clear(); }
  }

  function showFeedback() {
    if (kind === "click") {
      const count = [2, 3].includes(cursor.count) ? cursor.count : 1;
      for (let i = 0; i < count; i++) {
        const node = document.createElement("div");
        node.className = "effect ripple";
        node.style.transform = position(point);
        const start = reduced.matches ? .8 + .27 * i : .65;
        effect(node, entry.effects, [{ scale: start, opacity: .95 }, { scale: reduced.matches ? start : 1.75, opacity: 0 }],
          reduced.matches ? 240 : 290, reduced.matches ? 0 : i * 105);
      }
    } else if (kind === "scroll") {
      const directions = { up: "↑", down: "↓", left: "←", right: "→" };
      if (!Object.hasOwn(directions, cursor.direction)) return;
      const node = document.createElement("span");
      node.className = "direction";
      node.textContent = directions[cursor.direction];
      effect(node, entry.anchor, [{ opacity: 1 }, { opacity: 1, offset: .55 }, { opacity: 0 }], 480);
    } else if (kind === "type") {
      const box = cursor.rect;
      if (![box?.x, box?.y, box?.width, box?.height].every(Number.isFinite)) return;
      const x = Math.max(0, box.x);
      const y = Math.max(0, box.y);
      const width = Math.min(innerWidth, box.x + box.width) - x;
      const height = Math.min(innerHeight, box.y + box.height) - y;
      if (width <= 0 || height <= 0) return;
      const node = document.createElement("div");
      node.className = "effect glow";
      node.style.transform = position({ x, y });
      node.style.width = `${width}px`;
      node.style.height = `${height}px`;
      effect(node, entry.effects, [{ opacity: .8 }, { opacity: .8, offset: .45 }, { opacity: 0 }], 480);
    } else if (kind === "drag" && inView(cursor.from)) {
      const dx = point.x - cursor.from.x;
      const dy = point.y - cursor.from.y;
      if (!dx && !dy) return;
      const node = document.createElement("div");
      node.className = "effect trail";
      node.style.width = `${Math.hypot(dx, dy)}px`;
      node.style.transform = `${position(cursor.from)} translateY(-2px) rotate(${Math.atan2(dy, dx)}rad)`;
      effect(node, entry.effects, [{ opacity: .92 }, { opacity: .92, offset: .45 }, { opacity: 0 }], 520);
    }
  }

  const result = (arrived) => ({ cursorShown: state.cursor === entry && entry.host.isConnected, arrived });
  let from = entry.point;
  const previous = entry.travel;
  if (previous) {
    // Retarget from the interpolated position, without measuring the DOM or the viewport every frame.
    const progress = previous.animation.effect.getComputedTiming().progress ?? 0;
    from = { x: previous.from.x + (from.x - previous.from.x) * progress, y: previous.from.y + (from.y - previous.from.y) * progress };
    previous.finish(false);
  }
  if (!from && cursor.awaitArrival === true) {
    const offset = (value) => value >= 24 ? value - 24 : value + 24;
    const approach = { x: offset(point.x), y: offset(point.y) };
    if (inView(approach)) from = approach;
  }
  entry.point = point;
  entry.anchor.style.transform = position(point);
  if (!from || reduced.matches || (point.x === from.x && point.y === from.y)) {
    showFeedback();
    return result(true);
  }

  let animation;
  try {
    animation = entry.anchor.animate([{ transform: position(from) }, { transform: position(point) }],
      { duration: cursorTravelMs, easing: "cubic-bezier(.2,.75,.25,1)" });
  } catch { showFeedback(); return result(false); }
  const arrival = new Promise((resolve) => {
    const finish = (arrived) => {
      if (entry.travel?.animation !== animation) return;
      entry.travel = null;
      clearTimeout(timer);
      animation.cancel();
      arrived = arrived && state.cursor === entry && entry.host.isConnected;
      if (arrived) showFeedback();
      resolve(result(arrived));
    };
    // Bound visual waits even if animation frames are throttled. The base style is already at the destination.
    const timer = setTimeout(() => finish(false), 155);
    entry.travel = { animation, from, finish };
    animation.finished.then(() => finish(true), () => finish(false));
  });
  return cursor.awaitArrival === true ? arrival : { cursorShown: true };
}
