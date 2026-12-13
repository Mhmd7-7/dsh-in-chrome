// The "DeepSeek is working here" frame and Stop button on the tab being worked on.
// Chrome serializes this function, so keep all page-side dependencies inside it.
// Injected in the ISOLATED world: the page cannot reach the state or press Stop.
export function pageWorkOverlay({ show, remove, hidden, pass } = {}) {
  const key = Symbol.for("dsh.browser-control.work-overlay");
  let overlay = globalThis[key];

  const unmount = () => {
    if (!overlay) return;
    clearTimeout(overlay.expiry);
    clearTimeout(overlay.restoreHidden);
    clearTimeout(overlay.restorePass);
    globalThis.removeEventListener("pagehide", overlay.onPageHide);
    overlay.host.remove();
    delete globalThis[key];
    overlay = undefined;
  };

  if (remove) {
    unmount();
    return { shown: false };
  }

  if (show && document.documentElement) {
    if (overlay && !overlay.host.isConnected) unmount();
    if (!overlay) {
      const arabic = /^ar\b/i.test(navigator.language);
      const words = arabic
        ? { working: "DeepSeek يعمل هنا", approval: "DeepSeek ينتظر موافقتك في DSH", stop: "إيقاف",
          stopLabel: "إيقاف عمل DeepSeek على هذه الصفحة", stopping: "جارٍ الإيقاف… ما تم تنفيذه يبقى",
          failed: "لم يتأكد الإيقاف. أوقفه من اللوحة الجانبية أو DSH." }
        : { working: "DeepSeek is working here", approval: "DeepSeek needs your approval in DSH", stop: "Stop",
          stopLabel: "Stop DeepSeek working on this page", stopping: "Stopping… finished actions stay done",
          failed: "Stop not confirmed. Use the side panel or DSH." };

      const host = document.createElement("div");
      host.setAttribute("data-dsh-browser-overlay", "work");
      // Individual CSSOM properties: some style-src-attr policies block cssText.
      for (const [name, value] of Object.entries({
        all: "initial", display: "block", position: "fixed", inset: "0",
        "z-index": "2147483646", "pointer-events": "none", overflow: "clip",
      })) host.style.setProperty(name, value, "important");
      const root = host.attachShadow({ mode: "closed" });
      // A constructable sheet also works on pages with a strict style-src policy.
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(`
        .frame {
          --tone: #4d6bfe;
          position: absolute;
          inset: 0;
          box-sizing: border-box;
          border: 3px solid var(--tone);
          box-shadow: inset 0 0 14px color-mix(in srgb, var(--tone) 55%, transparent);
          pointer-events: none;
        }
        .badge {
          position: absolute;
          top: 0;
          left: 50%;
          translate: -50% 0;
          box-sizing: border-box;
          width: max-content;
          max-width: calc(100% - 24px);
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 6px 6px 8px 14px;
          border-radius: 0 0 12px 12px;
          background: var(--tone);
          color: #fff;
          box-shadow: 0 4px 14px #00000055;
          font: 600 13px/1.3 "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
          user-select: none;
          pointer-events: none;
        }
        .badge[dir="rtl"] { padding: 6px 14px 8px 6px; }
        .frame[data-state="approval"], .frame[data-state="approval"] .badge { --tone: #9a5b00; }
        .dot {
          width: 8px;
          height: 8px;
          flex: 0 0 auto;
          border-radius: 50%;
          background: #fff;
          animation: dsh-pulse 1.4s ease-in-out infinite;
        }
        .frame[data-state="approval"] .dot { animation: none; }
        .text { min-width: 0; overflow-wrap: anywhere; }
        button {
          display: flex;
          flex-shrink: 0;
          align-items: center;
          gap: 6px;
          min-height: 32px;
          padding: 4px 12px;
          border: 0;
          border-radius: 8px;
          background: #101828;
          color: #fff;
          font: inherit;
          cursor: pointer;
          pointer-events: auto;
        }
        button:hover:not([aria-disabled="true"]) { background: #8f1d16; }
        button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
        button[aria-disabled="true"] { opacity: .6; cursor: default; }
        .stop-icon { width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
        @keyframes dsh-pulse { 50% { opacity: .25; } }
        @media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
        @media (forced-colors: active) {
          .frame { border-color: Highlight; box-shadow: none; }
          .badge { border: 1px solid CanvasText; background: Canvas; color: CanvasText; }
          .dot { background: CanvasText; forced-color-adjust: none; }
        }
      `);
      root.adoptedStyleSheets = [sheet];

      const frame = document.createElement("div");
      frame.className = "frame";
      const badge = document.createElement("div");
      badge.className = "badge";
      badge.dir = arabic ? "rtl" : "ltr";
      badge.lang = arabic ? "ar" : "en";
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.setAttribute("aria-hidden", "true");
      const text = document.createElement("span");
      text.className = "text";
      text.setAttribute("role", "status");
      const stop = document.createElement("button");
      stop.type = "button";
      stop.setAttribute("aria-label", words.stopLabel);
      const icon = document.createElement("span");
      icon.className = "stop-icon";
      icon.setAttribute("aria-hidden", "true");
      stop.append(icon, words.stop);
      badge.append(dot, text, stop);
      frame.append(badge);
      root.append(frame);
      document.documentElement.append(host);

      const mounted = { host, frame, text, stop, words, state: "working", note: "", expiry: null };
      overlay = globalThis[key] = mounted;
      // A document restored from the back-forward cache must not revive a stale frame.
      mounted.onPageHide = () => { if (globalThis[key] === mounted) unmount(); };
      globalThis.addEventListener("pagehide", mounted.onPageHide);
      // Lets the agent's hit tests and input go through the button. Returns an undo.
      mounted.pass = () => {
        const before = stop.style.getPropertyValue("pointer-events");
        stop.style.setProperty("pointer-events", "none", "important");
        return () => {
          if (before) stop.style.setProperty("pointer-events", before, "important");
          else stop.style.removeProperty("pointer-events");
        };
      };
      stop.addEventListener("click", async (event) => {
        // Native keyboard or pointer activation only; scripted clicks do nothing.
        if (!event.isTrusted || globalThis[key] !== mounted || mounted.note === words.stopping) return;
        event.stopPropagation();
        mounted.note = words.stopping;
        stop.setAttribute("aria-disabled", "true");
        text.textContent = words.stopping;
        let ok = false;
        try {
          ok = (await chrome.runtime.sendMessage({ type: "dsh-stop-work" }))?.ok === true;
        } catch { /* the extension reloaded while the button was visible */ }
        if (ok || globalThis[key] !== mounted) return;
        mounted.note = words.failed;
        stop.removeAttribute("aria-disabled");
        text.textContent = words.failed;
      });
    }
    overlay.state = show === "approval" ? "approval" : "working";
    overlay.frame.dataset.state = overlay.state;
    const message = overlay.note || overlay.words[overlay.state];
    if (overlay.text.textContent !== message) overlay.text.textContent = message;
    // The worker refreshes this with every poll. If it or DSH goes away, the frame must not linger.
    clearTimeout(overlay.expiry);
    overlay.expiry = setTimeout(unmount, 70_000);
  }

  if (!overlay) return { shown: false };

  if (typeof pass === "boolean") {
    clearTimeout(overlay.restorePass);
    overlay.undoPass?.();
    overlay.undoPass = null;
    if (pass) {
      overlay.undoPass = overlay.pass();
      overlay.restorePass = setTimeout(() => { overlay?.undoPass?.(); if (overlay) overlay.undoPass = null; }, 5_000);
    }
  }

  if (typeof hidden === "boolean") {
    clearTimeout(overlay.restoreHidden);
    const host = overlay.host;
    const reveal = () => host.style.removeProperty("visibility");
    if (!hidden) reveal();
    else {
      host.style.setProperty("visibility", "hidden", "important");
      overlay.restoreHidden = setTimeout(reveal, 5_000);
      // Resolve only once the hidden frame has been painted, so a screenshot excludes it.
      return new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve({ shown: true }); };
        const timer = setTimeout(done, 150);
        requestAnimationFrame(() => requestAnimationFrame(done));
      });
    }
  }
  return { shown: true };
}
