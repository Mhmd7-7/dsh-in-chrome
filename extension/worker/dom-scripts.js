// Page-injected functions for chrome.scripting.executeScript().
// Each exported function is serialized by Chrome via Function.prototype.toString(),
// so every function keeps its DOM/Shadow DOM traversal helpers self-contained
// while sharing a single canonical behavior across all operations.

export const CDP_SHADOW_HELPERS = `
  const dshQueryAll = (selector, root = document) => {
    const out = [], seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      if (typeof node.matches === "function" && node.matches(selector) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      for (const el of node.querySelectorAll(selector)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const w = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let c = w.nextNode(); c; c = w.nextNode()) if (c.shadowRoot) visit(c.shadowRoot);
        } catch {}
      }
    };
    visit(root); return out;
  };
  const dshQuery = (selector, root = document) => dshQueryAll(selector, root)[0] ?? null;
  const dshDeepText = (root = document.body) => {
    const parts = [], seen = new Set();
    const add = (value) => {
      const t = String(value || "").trim();
      if (t && !parts.some((p) => p.includes(t))) parts.push(t);
    };
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.shadowRoot && !seen.has(node.shadowRoot)) {
        add(node.shadowRoot.textContent);
        walk(node.shadowRoot);
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const w = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let c = w.nextNode(); c; c = w.nextNode()) {
            if (c.shadowRoot && !seen.has(c.shadowRoot)) {
              add(c.shadowRoot.textContent);
              walk(c.shadowRoot);
            }
          }
        } catch {}
      }
    };
    add(root?.innerText);
    walk(root);
    return parts.join("\\n");
  };`;

export function pageSnapshot({ maxElements, selector }) {
  // Keep refs in the extension's isolated script world. Page content cannot
  // author a DSH ref, and an old ref cannot resolve in a new document.
  const state = globalThis.__dshBrowserRefs ??= { prefix: crypto.getRandomValues(new Uint32Array(2)).join("-"), next: 0, ids: new WeakMap(), refs: new Map() };
  state.refs.clear();
  const deepQueryAll = (scope, sel) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      if (typeof node.matches === "function" && node.matches(sel) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      for (const el of node.querySelectorAll(sel)) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot) visit(cur.shadowRoot);
          }
        } catch { /* ignore mock DOM without full Node interface */ }
      }
    };
    visit(scope);
    return out;
  };
  const deepHit = (x, y) => {
    // The "working here" button must not count as something covering the page.
    const pass = globalThis[Symbol.for("dsh.browser-control.work-overlay")]?.pass();
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    pass?.();
    return hit;
  };
  const root = selector ? (deepQueryAll(document, selector)[0] ?? null) : document.body;
  if (!root) return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, elements: [], truncated: false };
  const interactive = 'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[role="textbox"],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"]),iframe';
  const candidates = deepQueryAll(root, interactive);
  const limit = Math.max(1, Math.min(Number(maxElements) || 120, 300));
  const shown = (element) => {
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: false, opacityProperty: false });
    }
    const style = getComputedStyle(element);
    return style.visibility !== "hidden" && style.display !== "none" && style.pointerEvents !== "none";
  };
  const visible = [];
  for (const element of candidates) {
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (!shown(element)) continue;
    visible.push(element);
  }
  const elements = [];
  for (const element of visible) {
    if (elements.length >= limit) break;
    let ref = state.ids.get(element);
    if (!ref) {
      ref = `r${++state.next}-${state.prefix}`;
      state.ids.set(element, ref);
    }
    state.refs.set(ref, element);
    const rootNode = typeof element.getRootNode === "function" ? element.getRootNode() : document;
    const labelledBy = (element.getAttribute("aria-labelledby") || "").trim().split(/\s+/).filter(Boolean)
      .map((id) => (rootNode?.getElementById?.(id) ?? document.getElementById?.(id))?.textContent?.trim() || "").filter(Boolean).join(" ");
    const labels = Array.from(element.labels ?? [], (label) => (label.textContent || "").trim()).filter(Boolean).join(" ");
    const raw = labelledBy || element.getAttribute("aria-label") || labels || element.getAttribute("placeholder") || element.textContent ||
      (element instanceof HTMLInputElement && ["submit", "button", "reset"].includes(element.type) ? element.value : "") ||
      element.getAttribute("title") || "";
    elements.push({
      ref,
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute("role") || null,
      type: element.getAttribute("type") || null,
      name: String(raw || element.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80),
      inViewport: (() => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        const hit = deepHit((Math.max(0, left) + Math.min(innerWidth, right)) / 2,
          (Math.max(0, top) + Math.min(innerHeight, bottom)) / 2);
        return Boolean(right > 0 && bottom > 0 && left < innerWidth && top < innerHeight && hit && (hit === element || element.contains(hit)));
      })(),
    });
  }
  return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, elements, truncated: visible.length > elements.length };
}

export function pageClick({ ref, selector, text, phase, key, expectedUrl, allowBackground }) {
  if (expectedUrl !== undefined && location.href !== expectedUrl) return { found: false };
  const deepQueryAll = (scope, sel) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      if (typeof node.matches === "function" && node.matches(sel) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      for (const el of node.querySelectorAll(sel)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot) visit(cur.shadowRoot);
          }
        } catch {}
      }
    };
    visit(scope);
    return out;
  };
  const deepHit = (x, y) => {
    // The "working here" button must not count as something covering the page.
    const pass = globalThis[Symbol.for("dsh.browser-control.work-overlay")]?.pass();
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    pass?.();
    return hit;
  };
  let element;
  const visible = (item) => {
    const rect = item.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(item).visibility === "visible" &&
      (item.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true);
  };
  const labelOf = (item) => String(item.getAttribute("aria-label") || item.innerText || item.value || item.getAttribute("title") || "").replace(/\s+/g, " ").trim();
  if (phase !== "locate") element = globalThis.__dshClickCandidate?.key === key ? globalThis.__dshClickCandidate.element : null;
  else if (ref) element = globalThis.__dshBrowserRefs?.refs.get(ref);
  else if (selector) element = deepQueryAll(document, selector).find(visible);
  else if (text) {
    const scope = deepQueryAll(document, 'a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],summary,input[type="submit"],input[type="button"]');
    element = scope.find((item) => visible(item) && labelOf(item) === text);
  }
  if (!element?.isConnected || !visible(element)) return { found: false };
  const target = (labelOf(element) || element.tagName.toLowerCase()).slice(0, 60);
  if (element.matches(':disabled') || element.closest('[aria-disabled="true"],[inert]')) return { found: true, disabled: true, target };
  if (phase === "locate") {
    globalThis.__dshClickCandidate = { element, key };
    return { found: true, target, url: location.href };
  }
  if (phase === "reveal") {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    const x = (Math.max(0, left) + Math.min(innerWidth, right)) / 2;
    const y = (Math.max(0, top) + Math.min(innerHeight, bottom)) / 2;
    const hit = deepHit(x, y);
    if (window !== window.top || (hit !== element && !element.contains(hit))) {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    return { found: true };
  }
  delete globalThis.__dshClickCandidate;
  const box = element.getBoundingClientRect();
  const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
  const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
  const hit = deepHit(x, y);
  if (!allowBackground && hit !== element && !element.contains(hit)) return { found: false, blocked: true };
  const options = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y };
  element.dispatchEvent(new PointerEvent("pointerdown", { ...options, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 1 }));
  const focus = element.dispatchEvent(new MouseEvent("mousedown", { ...options, buttons: 1 }));
  if (focus) element.closest('a[href],button,input,select,textarea,[tabindex],[contenteditable="true"]')?.focus?.({ preventScroll: true });
  element.dispatchEvent(new PointerEvent("pointerup", { ...options, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  element.dispatchEvent(new MouseEvent("mouseup", options));
  element.dispatchEvent(new MouseEvent("click", { ...options, detail: 1 }));
  return { target, point: { x, y } };
}

export function pageType({ ref, selector, text, submit, clear, phase, allowPasswordFields = false }) {
  const deepQuery = (scope, sel) => {
    if (typeof scope?.matches === "function" && scope.matches(sel)) return scope;
    const direct = scope?.querySelector?.(sel);
    if (direct) return direct;
    if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      try {
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
        for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
          if (cur.shadowRoot) {
            const found = deepQuery(cur.shadowRoot, sel);
            if (found) return found;
          }
        }
      } catch {}
    }
    return null;
  };
  const element = ref
    ? globalThis.__dshBrowserRefs?.refs.get(ref)
    : selector
      ? deepQuery(document, selector)
      : document.activeElement;
  if (!element?.isConnected) {
    if (phase === "locate") return { found: false };
    return { error: ref ? "Snapshot ref is stale or missing. Take a fresh DOM snapshot." : "element not found" };
  }
  const isPassword = element instanceof HTMLInputElement && element.type === "password";
  if (isPassword && !allowPasswordFields) {
    const msg = "Typing into password fields is blocked by default. Enter passwords yourself, or enable it in DSH in Chrome Settings.";
    return phase === "locate" ? { found: true, invalid: msg } : { error: msg };
  }
  const supportedInput = element instanceof HTMLInputElement && ["email", "number", "password", "search", "tel", "text", "url"].includes(element.type);
  if (!element.isContentEditable && !supportedInput && !(element instanceof HTMLTextAreaElement)) {
    return phase === "locate" ? { found: true, invalid: "element is not a text input" } : { error: "element is not a text input" };
  }
  if (element.disabled || element.readOnly || element.closest('[aria-disabled="true"],[inert]')) {
    return phase === "locate" ? { found: true, invalid: "element is not editable" } : { error: "element is not editable" };
  }
  if (phase === "locate") return { found: true };
  element.scrollIntoView({ block: "center", behavior: "instant" });
  element.focus({ preventScroll: true });
  const value = String(text ?? "");
  const edit = { inputType: clear ? "insertReplacementText" : "insertText", data: value, bubbles: true, composed: true };
  if (!element.dispatchEvent(new InputEvent("beforeinput", { ...edit, cancelable: true }))) return { error: "the page prevented text entry" };
  if (element.isContentEditable) {
    if (clear) element.replaceChildren();
    element.append(document.createTextNode(value));
  } else {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    const next = clear ? value : `${element.value || ""}${value}`;
    if (setter) setter.call(element, next);
    else element.value = next;
  }
  element.dispatchEvent(new InputEvent("input", edit));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  if (submit) {
    const keyOptions = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
    const keyDown = element.dispatchEvent(new KeyboardEvent("keydown", keyOptions));
    const keyPress = keyDown && element.dispatchEvent(new KeyboardEvent("keypress", keyOptions));
    element.dispatchEvent(new KeyboardEvent("keyup", keyOptions));
    if (keyPress && element.isConnected && element.form && typeof element.form.requestSubmit === "function") {
      element.form.requestSubmit();
    }
  }
  const box = typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
  const rect = box && Number.isFinite(box.x) && Number.isFinite(box.y) && box.width > 0 && box.height > 0
    ? { x: box.x, y: box.y, width: box.width, height: box.height } : undefined;
  const label = String(element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  return { found: true, target: label || element.tagName.toLowerCase(), ...(rect ? { rect } : {}) };
}

export function pageRead({ selector, maxChars }) {
  const deepQuery = (scope, sel) => {
    if (typeof scope?.matches === "function" && scope.matches(sel)) return scope;
    const direct = scope?.querySelector?.(sel);
    if (direct) return direct;
    if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      try {
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
        for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
          if (cur.shadowRoot) {
            const found = deepQuery(cur.shadowRoot, sel);
            if (found) return found;
          }
        }
      } catch {}
    }
    return null;
  };
  const collectText = (root) => {
    const parts = [];
    const seen = new Set();
    const add = (value) => {
      const t = String(value || "").trim();
      if (t && !parts.some((p) => p.includes(t))) parts.push(t);
    };
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.shadowRoot && !seen.has(node.shadowRoot)) {
        add(node.shadowRoot.textContent);
        walk(node.shadowRoot);
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot && !seen.has(cur.shadowRoot)) {
              add(cur.shadowRoot.textContent);
              walk(cur.shadowRoot);
            }
          }
        } catch {}
      }
    };
    add(root?.innerText);
    walk(root);
    return parts.join("\n");
  };
  const element = selector ? deepQuery(document, selector) : document.body;
  if (!element) return { url: location.href, title: document.title, text: "(selector not found)" };
  const limit = Math.max(200, Math.min(Number(maxChars) || 8000, 40000));
  const text = collectText(element).replace(/\n{3,}/g, "\n\n").trim().slice(0, limit);
  return { url: location.href, title: document.title, text };
}

export function pageScroll({ direction, amount, ref, selector, probe, expectedUrl }) {
  if (expectedUrl !== undefined && location.href !== expectedUrl) return { found: false };
  const deepQuery = (scope, sel) => {
    if (typeof scope?.matches === "function" && scope.matches(sel)) return scope;
    const direct = scope?.querySelector?.(sel);
    if (direct) return direct;
    if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      try {
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
        for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
          if (cur.shadowRoot) {
            const found = deepQuery(cur.shadowRoot, sel);
            if (found) return found;
          }
        }
      } catch {}
    }
    return null;
  };
  const element = ref ? globalThis.__dshBrowserRefs?.refs.get(ref) : selector ? deepQuery(document, selector) : document.scrollingElement;
  if (!element?.isConnected) return { found: false };
  if (probe) return { found: true, url: location.href };
  const horizontal = direction === "left" || direction === "right";
  const distance = amount ?? Math.max(1, Math.floor((horizontal ? element.clientWidth : element.clientHeight) * 0.8));
  const delta = direction === "left" || direction === "up" ? -distance : distance;
  const before = { x: element.scrollLeft, y: element.scrollTop };
  element.scrollBy({ left: horizontal ? delta : 0, top: horizontal ? 0 : delta, behavior: "instant" });
  const after = { x: element.scrollLeft, y: element.scrollTop };
  let point;
  if (element === document.scrollingElement) {
    point = { x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) };
  } else if (typeof element.getBoundingClientRect === "function") {
    const box = element.getBoundingClientRect();
    const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
    const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
    if (Number.isFinite(x) && Number.isFinite(y)) point = { x: Math.round(x), y: Math.round(y) };
  }
  return { found: true, before, after, moved: before.x !== after.x || before.y !== after.y, ...(point ? { point } : {}) };
}

export function pageEvidence({ selector, text, playback, requireInView }) {
  const deepQueryAll = (scope, sel) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      if (typeof node.matches === "function" && node.matches(sel) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      for (const el of node.querySelectorAll(sel)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot) visit(cur.shadowRoot);
          }
        } catch {}
      }
    };
    visit(scope);
    return out;
  };
  const deepHit = (x, y) => {
    // The "working here" button must not count as something covering the page.
    const pass = globalThis[Symbol.for("dsh.browser-control.work-overlay")]?.pass();
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    pass?.();
    return hit;
  };
  const shown = (node) => {
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ??
      getComputedStyle(node).visibility === "visible");
  };
  const inView = (node) => {
    const r = node.getBoundingClientRect();
    const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
    const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const hit = deepHit(x, y);
    return hit === node || node.contains(hit);
  };
  if (selector) return { match: deepQueryAll(document, selector).some((node) => shown(node) && (!requireInView || inView(node))) };
  if (text) {
    const body = document.body;
    const fullText = [String(body?.innerText || "")];
    const seenShadow = new Set();
    const walkShadowText = (node) => {
      if (!node || seenShadow.has(node)) return;
      seenShadow.add(node);
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const w = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = w.nextNode(); cur; cur = w.nextNode()) {
            if (cur.shadowRoot && !seenShadow.has(cur.shadowRoot)) {
              fullText.push(String(cur.shadowRoot.textContent || ""));
              walkShadowText(cur.shadowRoot);
            }
          }
        } catch {}
      }
    };
    walkShadowText(body);
    if (!fullText.join(" ").replace(/\s+/g, " ").includes(text)) return { match: false };
    if (!requireInView) return { match: true };
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.textContent.replace(/\s+/g, " ").includes(text) && node.parentElement && shown(node.parentElement)) {
        const range = document.createRange();
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some((r) => {
          const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
          const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
          const hit = deepHit(x, y);
          return hit === node.parentElement || node.parentElement.contains(hit);
        })) return { match: true };
      }
    }
    return { match: false };
  }
  if (!playback) return { match: false };
  const ids = globalThis.__dshMediaIds ??= { items: new WeakMap(), next: 0 };
  const videos = deepQueryAll(document, "video,audio").filter(shown).slice(0, 24).map((media) => {
    if (!ids.items.has(media)) ids.items.set(media, ++ids.next);
    return { id: ids.items.get(media), time: media.currentTime, playing: !media.paused && !media.ended };
  });
  const pause = deepQueryAll(document, 'button,[role="button"],input[type="button"]').some((node) => {
    const name = node.getAttribute("aria-label") || node.getAttribute("title") || node.innerText || node.value || "";
    return /^pause(?:\b|$)/i.test(name.trim()) && shown(node) && inView(node);
  });
  return { pause, videos };
}

export async function pageEval({ code, mode = "eval", timeoutMs = 10000, taskId = "", monitorId = "" }) {
  const serialize = (value, depth = 0, seen = new Set()) => {
    if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value;
    if (typeof value === "bigint") return value.toString();
    if (depth > 5) return "[MaxDepth]";
    if (value instanceof Error) return { name: value.name, message: value.message };
    if (typeof Element !== "undefined" && value instanceof Element) {
      return { tag: value.tagName.toLowerCase(), id: value.id || undefined, text: String(value.textContent || "").trim().slice(0, 120) };
    }
    if (typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
      try {
        if (Array.isArray(value)) return value.slice(0, 200).map((item) => serialize(item, depth + 1, seen));
        const out = {};
        let count = 0;
        for (const [k, v] of Object.entries(value)) {
          if (++count > 100) break;
          if (typeof v !== "function" && typeof v !== "symbol") out[k] = serialize(v, depth + 1, seen);
        }
        return out;
      } finally {
        seen.delete(value);
      }
    }
    return String(value);
  };
  const dshQueryAll = (selector, root = document) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
      if (typeof node.matches === "function" && node.matches(selector) && !seen.has(node)) {
        seen.add(node);
        out.push(node);
      }
      for (const el of node.querySelectorAll(selector)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot) visit(cur.shadowRoot);
          }
        } catch {}
      }
    };
    visit(root);
    return out;
  };
  const dshQuery = (selector, root = document) => dshQueryAll(selector, root)[0] ?? null;
  const dshDeepText = (root = document.body) => {
    const parts = [];
    const seen = new Set();
    const add = (value) => {
      const t = String(value || "").trim();
      if (t && !parts.some((p) => p.includes(t))) parts.push(t);
    };
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.shadowRoot && !seen.has(node.shadowRoot)) {
        add(node.shadowRoot.textContent);
        walk(node.shadowRoot);
      }
      if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
        try {
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
            if (cur.shadowRoot && !seen.has(cur.shadowRoot)) {
              add(cur.shadowRoot.textContent);
              walk(cur.shadowRoot);
            }
          }
        } catch {}
      }
    };
    add(root?.innerText);
    walk(root);
    return parts.join("\n");
  };

  const monitors = globalThis.__dshMonitors ??= new Map();
  const key = monitorId || (taskId ? `task:${taskId}` : "default");

  if (mode === "poll_monitor") {
    const entry = monitors.get(key);
    if (!entry) return { mode, monitorId: key, monitorStatus: "missing", value: { missing: true, monitorId: key } };
    return {
      mode,
      monitorId: key,
      monitorStatus: entry.status,
      value: entry.status === "error" ? { error: entry.error } : serialize(entry.value),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }
  if (mode === "stop_monitor") {
    const entry = monitors.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      entry.controller?.abort();
      entry.status = "stopped";
      monitors.delete(key);
    }
    return { mode, monitorId: key, monitorStatus: "stopped", value: { stopped: Boolean(entry), monitorId: key } };
  }

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const compile = (source) => {
    const trimmed = String(source ?? "").trim();
    const expr = trimmed.replace(/;+\s*$/, "");
    if (expr) {
      try {
        return new AsyncFunction("dshQuery", "dshQueryAll", "dshDeepText", "signal", `"use strict"; return (\n${expr}\n);`);
      } catch {
        // Fall through to statement-body compilation.
      }
    }
    return new AsyncFunction("dshQuery", "dshQueryAll", "dshDeepText", "signal", `"use strict";\n${trimmed}`);
  };

  let fn;
  try {
    fn = compile(code);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/unsafe-eval|Content Security Policy|EvalError|Trusted Type/i.test(msg)) {
      return { cspBlocked: true, error: msg };
    }
    return { error: msg };
  }

  if (mode === "start_monitor") {
    const previous = monitors.get(key);
    clearTimeout(previous?.timer);
    previous?.controller?.abort();
    const controller = new AbortController();
    const entry = {
      id: key,
      taskId,
      status: "running",
      startedAt: Date.now(),
      updatedAt: Date.now(),
      value: null,
      error: null,
      controller,
      timer: null,
    };
    monitors.set(key, entry);
    entry.timer = setTimeout(() => {
      if (entry.status !== "running") return;
      controller.abort();
      entry.status = "timeout";
      entry.error = `Monitor "${key}" timed out after ${timeoutMs} ms.`;
      entry.updatedAt = Date.now();
    }, timeoutMs);
    Promise.resolve()
      .then(() => fn(dshQuery, dshQueryAll, dshDeepText, controller.signal))
      .then((res) => {
        clearTimeout(entry.timer);
        if (entry.status !== "running") return;
        entry.status = "completed";
        entry.value = serialize(res);
        entry.updatedAt = Date.now();
      })
      .catch((error) => {
        clearTimeout(entry.timer);
        if (entry.status !== "running") return;
        entry.status = "error";
        entry.error = error instanceof Error ? error.message : String(error);
        entry.updatedAt = Date.now();
      });
    return { mode, monitorId: key, monitorStatus: "running", value: { started: true, monitorId: key } };
  }

  const controller = new AbortController();
  let timer;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => fn(dshQuery, dshQueryAll, dshDeepText, controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`browser_eval timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
      }),
    ]);
    return { mode, value: serialize(value), url: location.href };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/unsafe-eval|Content Security Policy|EvalError|Trusted Type/i.test(msg)) {
      return { cspBlocked: true, error: msg };
    }
    return { error: msg, url: location.href };
  } finally {
    clearTimeout(timer);
  }
}

export function pageViewport() {
  const v = visualViewport;
  return [innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio, v?.width ?? null, v?.height ?? null, v?.offsetLeft ?? null, v?.offsetTop ?? null, v?.scale ?? null];
}

export function pageCaptureState() {
  const state = globalThis.__dshCaptureState ??= { scroll: 0, resize: 0, layout: 0, text: 0 };
  if (!state.listening) {
    const bump = (key) => () => { state[key] += 1; };
    const owned = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest("[data-dsh-browser-overlay]");
    const noteLayout = (records) => {
      for (const record of records) {
        if (owned(record.target)) continue;
        if (record.type === "attributes") { state.layout++; continue; }
        const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        const textContainer = !element?.closest("style,script");
        if (record.type === "characterData") { state[textContainer && record.target.nodeType === 3 ? "text" : "layout"]++; continue; }
        const changed = [...record.addedNodes, ...record.removedNodes].filter((node) => !owned(node));
        if (changed.length) state[textContainer && changed.every((node) => node.nodeType === 3) ? "text" : "layout"]++;
      }
    };
    state.observer = new MutationObserver(noteLayout);
    state.observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "inert", "disabled", "aria-hidden", "aria-expanded", "src", "width", "height"],
    });
    state.flushLayout = () => noteLayout(state.observer.takeRecords());
    addEventListener("scroll", bump("scroll"), true);
    for (const event of ["hashchange", "popstate"]) addEventListener(event, bump("scroll"));
    addEventListener("resize", bump("resize"));
    visualViewport?.addEventListener("resize", bump("resize"));
    visualViewport?.addEventListener("scroll", bump("scroll"));
    state.listening = true;
  }
  state.flushLayout();
  return { scroll: state.scroll, resize: state.resize, layout: state.layout, text: state.text };
}

export function pageFrameInfo() {
  return [...document.querySelectorAll("iframe,frame")].map((node) => {
    const box = node.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height];
  });
}

export function pageWaitForPaint() {
  return new Promise((resolve) => {
    let frame;
    const finish = (painted) => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      resolve(painted);
    };
    const timer = setTimeout(() => finish(false), 150);
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => finish(true)); });
  });
}

export function pageCoordinateHit({ x, y }) {
  const pass = globalThis[Symbol.for("dsh.browser-control.work-overlay")]?.pass();
  const element = document.elementFromPoint(x, y);
  pass?.();
  if (!element || element.closest("[data-dsh-browser-overlay]")) return null;
  const state = globalThis.__dshCoordinateHits ??= { ids: new WeakMap(), next: 0 };
  if (!state.ids.has(element)) state.ids.set(element, ++state.next);
  const { left, top, width, height } = element.getBoundingClientRect();
  return [state.ids.get(element), left, top, width, height];
}
