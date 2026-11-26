// DSH in Chrome service worker.
//
// Long-polls the DSH bridge for commands, executes them against the visible
// browser with Chrome APIs, and posts results back. Also answers the side
// panel's requests for configuration and one-off page actions.

const BASE_PATH = "/api/dsh/browser-control";
const POLL_TIMEOUT_MS = 30_000;
const RECONNECT_DELAY_MS = 2_000;
const TARGET_KEY = "browserTarget";
const PANEL_TABS_KEY = "panelTabIds";
const PANEL_PATH = "sidepanel.html";
const TARGET_GROUP_STYLE = { title: "DSH", color: "blue" };
const NO_GROUP = -1;
const PROTOCOL = 2;
const LOCAL_BRIDGE_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

let pollLoopActive = false;
let pollController = null;
let latestCapture = null;
const activationEpochs = new Map();
let panelUpdates = Promise.resolve();

function configureSidePanel() {
  // Keep the global side panel disabled so Chrome only shows DSH in Chrome on its bound tab.
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
  chrome.sidePanel?.setOptions?.({ enabled: false }).catch(() => {});
}

function queuePanelUpdate(work) {
  const next = panelUpdates.then(work);
  panelUpdates = next.catch(() => {});
  return next;
}

async function readPanelTabIds() {
  const stored = (await chrome.storage.session.get(PANEL_TABS_KEY))[PANEL_TABS_KEY];
  return Array.isArray(stored) ? [...new Set(stored.filter(isTabId))] : [];
}

async function writePanelTabIds(ids) {
  await chrome.storage.session.set({ [PANEL_TABS_KEY]: [...new Set(ids.filter(isTabId))] }).catch(() => {});
}

function forgetPanelTab(tabId) {
  if (!isTabId(tabId)) return;
  void queuePanelUpdate(async () => {
    const tracked = await readPanelTabIds();
    if (!tracked.includes(tabId)) return;
    await writePanelTabIds(tracked.filter((id) => id !== tabId));
  });
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  activationEpochs.set(windowId, (activationEpochs.get(windowId) ?? 0) + 1);
  void queuePanelUpdate(async () => {
    const [tracked, binding] = await Promise.all([readPanelTabIds(), readTarget()]);
    if (!isTabId(binding?.id)) return;
    const keep = new Set([binding.id]);
    let changed = false;
    for (const id of tracked) {
      if (id === binding.id) continue;
      if (id !== tabId) {
        await chrome.sidePanel?.setOptions?.({ tabId: id, enabled: false }).catch(() => {});
        changed = true;
      } else {
        keep.add(id);
      }
    }
    if (changed) await writePanelTabIds([...keep]);
  });
});
chrome.windows.onRemoved.addListener((windowId) => activationEpochs.delete(windowId));
chrome.tabs.onRemoved.addListener((tabId) => {
  clearCaptureFor(tabId);
  forgetPanelTab(tabId);
});
chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
  clearCaptureFor(removedTabId);
  forgetPanelTab(removedTabId);
});
chrome.tabs.onDetached.addListener(clearCaptureFor);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || change.url !== undefined) clearCaptureFor(tabId);
});

function clearCaptureFor(tabId) {
  if (latestCapture?.tabId === tabId) latestCapture = null;
}

async function readConfig() {
  const stored = await chrome.storage.local.get(["origin", "token"]);
  const origin = typeof stored.origin === "string" ? stored.origin.replace(/\/+$/, "") : "";
  const token = typeof stored.token === "string" ? stored.token : "";
  return { origin, token, paired: LOCAL_BRIDGE_ORIGIN.test(origin) && token.length >= 32 };
}

function describeTab(tab) {
  if (tab == null) return null;
  return { id: tab.id ?? null, title: tab.title ?? "", url: tab.url ?? "", active: tab.active === true, windowId: tab.windowId ?? null };
}

function isTabId(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isWebTab(tab) {
  return isWebUrl(tab.url) && (tab.pendingUrl === undefined || isWebUrl(tab.pendingUrl));
}

async function readTarget() {
  const target = (await chrome.storage.session.get(TARGET_KEY))[TARGET_KEY];
  return isTabId(target?.id) && typeof target?.revision === "string" ? target : null;
}

async function getTargetStatus(expectedId) {
  const binding = await readTarget();
  if (expectedId !== undefined && (!isTabId(expectedId) || binding?.id !== expectedId)) {
    throw new Error("The requested tab is not the pinned target. Select it in the DSH side panel first.");
  }
  if (!binding) return { binding, targetState: "unselected", tab: null };
  let tab;
  try {
    tab = await chrome.tabs.get(binding.id);
  } catch {
    // Keep the identity for diagnostics. Never fall back to another tab.
    return { binding, targetState: "closed", tab: null };
  }
  return { binding, targetState: isWebTab(tab) ? "ready" : "unsupported", tab };
}

function publicTarget({ binding, targetState, tab }) {
  return { targetTabId: binding?.id ?? null, targetState, tab: describeTab(tab) };
}

async function requireTarget(expectedId) {
  const target = await getTargetStatus(expectedId);
  if (target.targetState === "unselected") throw new Error("Select a target tab in the DSH side panel first.");
  if (target.targetState === "closed") throw new Error("The pinned target tab is closed. Select another tab in DSH.");
  if (target.targetState !== "ready") throw new Error("The pinned target is not an HTTP(S) page.");
  return target;
}

function assertDeadline(deadlineAt) {
  if (deadlineAt !== undefined && (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt)) throw new Error("This browser command expired before it could run.");
}

async function assertSamePin(binding, deadlineAt) {
  const current = await readTarget();
  if (current?.revision !== binding.revision) throw new Error("The pinned target changed. Retry on the intended tab.");
  assertDeadline(deadlineAt);
}

function hasSplitView(tab) {
  return Number.isInteger(tab.splitViewId) && tab.splitViewId >= 0;
}

function isGrouped(tab) {
  return Number.isInteger(tab.groupId) && tab.groupId !== NO_GROUP;
}

function targetGroupState({ binding, targetState, tab }) {
  if (targetState !== "ready") return "";
  if (isGrouped(tab)) return tab.groupId === binding.groupId ? "dsh" : "existing";
  if (tab.pinned) return "pinned";
  if (hasSplitView(tab)) return "split";
  return binding.groupFailed ? "unavailable" : "";
}

async function singletonGroupTab(id, groupId, windowId) {
  const tabs = await chrome.tabs.query({ groupId, windowId });
  const [tab] = tabs;
  return tabs.length === 1 && tab.id === id && !tab.pinned && !hasSplitView(tab);
}

async function releasePreviousGroup(binding) {
  if (!isTabId(binding?.groupId) || !isTabId(binding.groupWindowId)) return;
  try {
    const { id, groupId, groupWindowId: windowId } = binding;
    const group = await chrome.tabGroups.get(groupId);
    // Do not touch other groups, or a group the user has changed or adopted.
    if (group.windowId !== windowId || group.collapsed || group.shared ||
        group.title !== TARGET_GROUP_STYLE.title || group.color !== TARGET_GROUP_STYLE.color) return;
    if (await singletonGroupTab(id, groupId, windowId)) await chrome.tabs.ungroup(id);
  } catch {
    // The old tab or group may have been removed. The new target is independent.
  }
}

async function markTargetGroup(id) {
  let groupId;
  let windowId;
  try {
    const tab = await chrome.tabs.get(id);
    windowId = tab.windowId;
    if (!isWebTab(tab) || tab.pinned || hasSplitView(tab) || isGrouped(tab) || !isTabId(windowId)) return {};
    if (!chrome.tabGroups?.update || !chrome.tabs.group) return { groupFailed: true };
    groupId = await chrome.tabs.group({ tabIds: id, createProperties: { windowId } });
    if (!await singletonGroupTab(id, groupId, windowId)) return {};
    await chrome.tabGroups.update(groupId, TARGET_GROUP_STYLE);
    return { groupId, groupWindowId: windowId };
  } catch {
    if (isTabId(groupId)) {
      try {
        // If labeling fails, remove only our still-untitled singleton group.
        const group = await chrome.tabGroups.get(groupId);
        if (!group.title && !group.collapsed && !group.shared && group.windowId === windowId &&
            await singletonGroupTab(id, groupId, windowId)) await chrome.tabs.ungroup(id);
      } catch { /* Best effort; the pin still works. */ }
    }
    return { groupFailed: true };
  }
}

async function bindPanelToTarget(id, previousId) {
  await queuePanelUpdate(async () => {
    await chrome.sidePanel?.setOptions?.({ tabId: id, path: PANEL_PATH, enabled: true }).catch(() => {});
    const tracked = await readPanelTabIds();
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    const activeIds = new Set(activeTabs.map((tab) => tab.id).filter(isTabId));
    const candidates = new Set([...tracked, previousId].filter(isTabId));
    const keep = new Set([id]);
    for (const otherId of candidates) {
      if (otherId === id) continue;
      if (activeIds.has(otherId)) {
        // Keep the panel open on the focused tab until the user switches away.
        keep.add(otherId);
      } else {
        await chrome.sidePanel?.setOptions?.({ tabId: otherId, enabled: false }).catch(() => {});
      }
    }
    await writePanelTabIds([...keep]);
  });
}

let targetUpdates = Promise.resolve();

function setTarget(id) {
  // Serialize explicit choices from different side panels to avoid stray markers.
  const update = targetUpdates.then(() => applyTarget(id));
  targetUpdates = update.catch(() => {});
  return update;
}

async function applyTarget(id) {
  if (!isTabId(id)) throw new Error("Select a valid tab.");
  const tab = await chrome.tabs.get(id);
  if (!isWebTab(tab)) throw new Error("Only HTTP(S) tabs can be selected.");
  const previous = await readTarget();
  const binding = { id, revision: crypto.randomUUID() };
  if (previous?.id === id && isTabId(previous.groupId) && previous.groupId === tab.groupId) {
    binding.groupId = previous.groupId;
    binding.groupWindowId = previous.groupWindowId;
  }
  await chrome.storage.session.set({ [TARGET_KEY]: binding });
  latestCapture = null;
  if (previous?.id !== id) await releasePreviousGroup(previous);
  if (!isTabId(binding.groupId)) {
    const marker = await markTargetGroup(id);
    if (marker.groupId !== undefined || marker.groupFailed) {
      // A failed write for optional metadata must not fail an already saved pin.
      await chrome.storage.session.set({ [TARGET_KEY]: { ...binding, ...marker } }).catch(() => {});
    }
  }
  await bindPanelToTarget(id, previous?.id);
  const state = await getTargetStatus(id);
  return { ...publicTarget(state), groupState: targetGroupState(state) };
}

// ------------------------------------------------------------ page functions
// Every function below is serialized by chrome.scripting, so it may only use
// its own arguments and browser globals.

function pageSnapshot({ maxElements, selector }) {
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { error: "selector not found" };
  // Keep refs in the extension's isolated script world. Page content cannot
  // author a DSH ref, and an old ref cannot resolve in a new document.
  const state = globalThis.__dshBrowserRefs ??= { prefix: crypto.getRandomValues(new Uint32Array(2)).join("-"), next: 0, ids: new WeakMap(), refs: new Map() };
  state.refs.clear();
  const interactive = 'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[role="textbox"],[contenteditable="true"],[onclick]';
  const candidates = root.matches(interactive) ? [root, ...root.querySelectorAll(interactive)] : root.querySelectorAll(interactive);
  const limit = Math.max(1, Math.min(Number(maxElements) || 120, 300));
  // checkVisibility avoids one full CSSStyleDeclaration per candidate; the
  // getComputedStyle fallback keeps older Chrome behavior.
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
    const labelledBy = (element.getAttribute("aria-labelledby") || "").trim().split(/\s+/).filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent?.trim() || "").filter(Boolean).join(" ");
    const labels = Array.from(element.labels ?? [], (label) => (label.textContent || "").trim()).filter(Boolean).join(" ");
    const raw = labelledBy || element.getAttribute("aria-label") || labels || element.getAttribute("placeholder") || element.textContent ||
      (element instanceof HTMLInputElement && ["submit", "button", "reset"].includes(element.type) ? element.value : "") ||
      element.getAttribute("title") || "";
    elements.push({
      ref,
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute("role") || null,
      type: element.getAttribute("type") || null,
      name: String(raw).replace(/\s+/g, " ").trim().slice(0, 80),
    });
  }
  return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, elements, truncated: visible.length > elements.length };
}

function pageClick({ ref, selector, text, x, y, viewport }) {
  let element;
  if (viewport) {
    const v = visualViewport;
    const now = [innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio, v?.width, v?.height, v?.offsetLeft, v?.offsetTop, v?.scale];
    if (now.some((value, index) => (value ?? null) !== viewport[index])) {
      return { error: "The viewport changed since capture. Take a fresh screenshot." };
    }
    element = document.elementFromPoint(x, y);
    if (element instanceof HTMLIFrameElement) return { error: "Coordinate clicks inside frames are not supported." };
  } else if (ref) {
    element = globalThis.__dshBrowserRefs?.refs.get(ref);
    if (!element?.isConnected) return { error: "Snapshot ref is stale or missing. Take a fresh DOM snapshot." };
  } else if (selector) {
    element = document.querySelector(selector);
  } else if (text) {
    const scope = document.querySelectorAll('a,button,[role="button"],[role="link"],summary,input[type="submit"],input[type="button"]');
    element = [...scope].find((item) => {
      const label = item.getAttribute("aria-label") || item.innerText || item.value || "";
      const rect = item.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(item).visibility === "visible" && label.replace(/\s+/g, " ").trim() === text;
    });
  }
  if (!element) return { error: "element not found" };
  if (element.matches(":disabled") || element.closest('[aria-disabled="true"],[inert]')) return { error: "element is disabled" };
  if (!viewport) element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const label = String(element.getAttribute("aria-label") || element.innerText || element.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0 || getComputedStyle(element).visibility !== "visible") return { error: "element is not visible" };
  const options = { bubbles: true, cancelable: true, composed: true, view: window, clientX: viewport ? x : box.x + box.width / 2, clientY: viewport ? y : box.y + box.height / 2 };
  element.dispatchEvent(new PointerEvent("pointerdown", { ...options, pointerId: 1, pointerType: "mouse", isPrimary: true, buttons: 1 }));
  const focus = element.dispatchEvent(new MouseEvent("mousedown", { ...options, buttons: 1 }));
  if (focus) element.closest('a[href],button,input,select,textarea,[tabindex],[contenteditable="true"]')?.focus?.({ preventScroll: true });
  element.dispatchEvent(new PointerEvent("pointerup", { ...options, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  element.dispatchEvent(new MouseEvent("mouseup", options));
  element.dispatchEvent(new MouseEvent("click", { ...options, detail: 1 }));
  return { target: label || element.tagName.toLowerCase() };
}

function pageType({ ref, selector, text, submit, clear }) {
  const element = ref
    ? globalThis.__dshBrowserRefs?.refs.get(ref)
    : selector
      ? document.querySelector(selector)
      : document.activeElement;
  if (!element?.isConnected) return { error: ref ? "Snapshot ref is stale or missing. Take a fresh DOM snapshot." : "element not found" };
  const supportedInput = element instanceof HTMLInputElement && ["email", "number", "password", "search", "tel", "text", "url"].includes(element.type);
  if (!element.isContentEditable && !supportedInput && !(element instanceof HTMLTextAreaElement)) return { error: "element is not a text input" };
  if (element.disabled || element.readOnly || element.closest('[aria-disabled="true"],[inert]')) return { error: "element is not editable" };
  element.scrollIntoView({ block: "center", behavior: "instant" });
  element.focus({ preventScroll: true });
  const value = String(text ?? "");
  const edit = { inputType: clear ? "insertReplacementText" : "insertText", data: value, bubbles: true, composed: true };
  if (!element.dispatchEvent(new InputEvent("beforeinput", { ...edit, cancelable: true }))) return { error: "the page prevented text entry" };
  if (element.isContentEditable) {
    // Preserve existing child structure when appending.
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
  const label = String(element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  return { target: label || element.tagName.toLowerCase() };
}

function pageRead({ selector, maxChars }) {
  const element = selector ? document.querySelector(selector) : document.body;
  if (!element) return { url: location.href, title: document.title, text: "(selector not found)" };
  const limit = Math.max(200, Math.min(Number(maxChars) || 8000, 40000));
  const text = String(element.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, limit);
  return { url: location.href, title: document.title, text };
}

function pageScroll({ direction, amount, ref, selector }) {
  const element = ref ? globalThis.__dshBrowserRefs?.refs.get(ref) : selector ? document.querySelector(selector) : null;
  if ((ref || selector) && !element?.isConnected) return { error: "scroll target not found; refresh the DOM snapshot if using a ref" };
  const scroller = element || document.scrollingElement;
  if (!scroller) return { error: "page is not scrollable" };
  const left = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const top = direction === "up" ? -amount : direction === "down" ? amount : 0;
  const before = { x: scroller.scrollLeft, y: scroller.scrollTop };
  scroller.scrollBy({ left, top, behavior: "instant" });
  const after = { x: scroller.scrollLeft, y: scroller.scrollTop };
  return { before, after, moved: before.x !== after.x || before.y !== after.y };
}

// ------------------------------------------------------------------ commands

async function runInPage(tabId, func, args, documentId) {
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
  const [result] = await chrome.scripting.executeScript({ target, func, args: [args] });
  if (!result) throw new Error("The target document is unavailable.");
  const value = result.result;
  if (value !== null && typeof value === "object" && typeof value.error === "string") throw new Error(value.error);
  return value;
}

function pageViewport() {
  const v = visualViewport;
  return [innerWidth, innerHeight, scrollX, scrollY, devicePixelRatio, v?.width ?? null, v?.height ?? null, v?.offsetLeft ?? null, v?.offsetTop ?? null, v?.scale ?? null];
}

async function getViewport(tabId, documentId) {
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
  const [injection] = await chrome.scripting.executeScript({ target, func: pageViewport });
  if (!injection?.documentId || !Array.isArray(injection.result)) throw new Error("The pinned page's viewport is unavailable.");
  return { documentId: injection.documentId, state: injection.result };
}

function getPngSize(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) throw new Error("Chrome did not return a PNG capture.");
  const header = atob(dataUrl.slice(22, 54));
  if (!header.startsWith("\x89PNG\r\n\x1a\n") || header.slice(12, 16) !== "IHDR" || header.length < 24) throw new Error("Chrome returned an invalid PNG capture.");
  const view = new DataView(Uint8Array.from(header, (char) => char.charCodeAt(0)).buffer);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function verifyActiveCaptureTab(tab, activationEpoch) {
  // captureVisibleTab cannot take a tab ID; it always captures the active
  // tab of the given window, not Chrome UI (including the side panel).
  const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  const current = await chrome.tabs.get(tab.id).catch(() => null);
  if (active?.id !== tab.id || !current?.active || current.windowId !== tab.windowId ||
      (activationEpochs.get(tab.windowId) ?? 0) !== activationEpoch) {
    throw new Error("The pinned tab must stay active in its Chrome window to capture it. Use Activate target and retry.");
  }
  if (!isWebTab(current) || current.url !== tab.url || current.status === "loading") {
    throw new Error("The pinned page is navigating or unavailable. Retry after it finishes loading.");
  }
  return current;
}

async function captureTarget({ tab, binding }, deadlineAt) {
  latestCapture = null;
  const activationEpoch = activationEpochs.get(tab.windowId) ?? 0;
  const [before] = await Promise.all([getViewport(tab.id), verifyActiveCaptureTab(tab, activationEpoch)]);
  await assertSamePin(binding);
  await Promise.all([verifyActiveCaptureTab(tab, activationEpoch), assertSamePin(binding, deadlineAt)]);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const capturedAt = Date.now();
  const [after, current] = await Promise.all([
    getViewport(tab.id, before.documentId).catch(() => null),
    verifyActiveCaptureTab(tab, activationEpoch),
  ]);
  await assertSamePin(binding);
  if (!after || after.documentId !== before.documentId || before.state.some((value, index) => value !== after.state[index])) {
    throw new Error("The pinned page or viewport changed during capture. Take a fresh screenshot.");
  }
  const [cssWidth, cssHeight, , , devicePixelRatio, visualWidth, visualHeight] = before.state;
  const viewport = { width: visualWidth ?? cssWidth, height: visualHeight ?? cssHeight, devicePixelRatio };
  const captureId = crypto.randomUUID();
  const size = getPngSize(dataUrl);
  latestCapture = { captureId, tabId: tab.id, url: tab.url, bindingRevision: binding.revision, documentId: before.documentId, state: before.state, viewport };
  return { dataUrl, tab: describeTab(current), ...size, viewport, captureId, capturedAt };
}

async function waitForLoad(tabId, timeoutMs = 30_000) {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === "complete") finish();
      })
      .catch(() => finish());
  });
}

const ACTION_SETTLE_MS = 150;

async function settleAfterAction(tabId, beforeUrl) {
  // The wait lives in the service worker, whose timers are not throttled the
  // way a hidden tab's rAF and timers are. A navigation the action started is
  // awaited instead of being guessed from a fixed pause.
  await new Promise((resolve) => setTimeout(resolve, ACTION_SETTLE_MS));
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && (tab.status === "loading" || (beforeUrl !== undefined && tab.url !== beforeUrl))) {
    await waitForLoad(tabId, 5_000);
    return await chrome.tabs.get(tabId).catch(() => null);
  }
  return tab;
}

async function readAfterAction(tabId) {
  // One executeScript read inside this command; the Host sends no second
  // bridge request. A click that unloads the document retries after load.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await runInPage(tabId, pageRead, { maxChars: 2500 });
    } catch {
      await waitForLoad(tabId, 4_000).catch(() => {});
    }
  }
  return null;
}

async function executeCommand(op, args, deadlineAt) {
  assertDeadline(deadlineAt);
  if (op === "status") {
    const target = await getTargetStatus(args.tabId);
    const windows = await chrome.windows.getAll({ populate: false });
    if (target.binding) await assertSamePin(target.binding, deadlineAt);
    return { ...publicTarget(target), protocol: PROTOCOL, windowCount: windows.length, version: chrome.runtime.getManifest().version };
  }

  if (op === "tabs") {
    if (args.action === "list" || args.action === undefined) {
      const tabs = await chrome.tabs.query({});
      return { tabs: tabs.sort((left, right) => left.windowId - right.windowId || left.index - right.index).map(describeTab) };
    }
    if (args.action !== "activate" && args.action !== "close") throw new Error("Open new Chrome tabs directly, then select a target in the DSH side panel.");
    if (!isTabId(args.tabId)) throw new Error("Tab activation and closing require the pinned tab ID.");
    const { binding, tab } = await requireTarget(args.tabId);
    await assertSamePin(binding, deadlineAt);
    if (args.action === "activate") {
      const active = await chrome.tabs.update(tab.id, { active: true });
      await assertSamePin(binding, deadlineAt);
      await chrome.windows.update(tab.windowId, { focused: true });
      return { tabs: [describeTab(active)], note: `activated ${tab.id}` };
    }
    await chrome.tabs.remove(tab.id);
    return { tabs: [], note: `closed ${tab.id}` };
  }

  const target = await requireTarget(args.tabId);
  const { tab, binding } = target;
  await assertSamePin(binding, deadlineAt);
  if (op === "navigate") {
    if (!isWebUrl(args.url)) throw new Error("Navigation requires an absolute HTTP(S) URL.");
    clearCaptureFor(tab.id);
    await chrome.tabs.update(tab.id, { url: args.url });
    await waitForLoad(tab.id);
    const loaded = await chrome.tabs.get(tab.id);
    if (!isWebTab(loaded)) throw new Error("The pinned tab navigated to an unsupported page.");
    const page = await readAfterAction(tab.id);
    return { url: loaded.url ?? args.url, title: loaded.title ?? "", page };
  }

  if (op === "snapshot") return await runInPage(tab.id, pageSnapshot, { maxElements: args.maxElements, selector: args.selector });
  if (op === "click") {
    const input = { ref: args.ref, selector: args.selector, text: args.text };
    let documentId;
    if (args.x !== undefined || args.y !== undefined || args.captureId !== undefined) {
      const capture = latestCapture;
      if (!Number.isFinite(args.x) || !Number.isFinite(args.y) || args.ref || args.selector || args.text) throw new Error("Supply both CSS viewport coordinates without a DOM locator.");
      if (!capture || capture.tabId !== tab.id || capture.url !== tab.url || capture.bindingRevision !== binding.revision ||
          (args.captureId !== undefined && args.captureId !== capture.captureId)) throw new Error("Take a fresh screenshot of the pinned target before clicking coordinates.");
      if (args.x < 0 || args.y < 0 || args.x >= capture.viewport.width || args.y >= capture.viewport.height) throw new Error("Coordinates are outside the screenshot viewport.");
      documentId = capture.documentId;
      input.viewport = capture.state;
      input.x = args.x + (capture.state[7] ?? 0);
      input.y = args.y + (capture.state[8] ?? 0);
    }
    clearCaptureFor(tab.id);
    const payload = await runInPage(tab.id, pageClick, input, documentId);
    const after = await settleAfterAction(tab.id, tab.url);
    const navigated = Boolean(after && (after.status === "loading" || after.url !== tab.url));
    const page = after === null ? null : await readAfterAction(tab.id);
    return { ...payload, navigated, closed: after === null, page };
  }
  if (op === "type") {
    clearCaptureFor(tab.id);
    const payload = await runInPage(tab.id, pageType, { ref: args.ref, selector: args.selector, text: args.text, submit: args.submit === true, clear: args.clear !== false });
    const after = await settleAfterAction(tab.id, tab.url);
    return { ...payload, page: after === null ? null : await readAfterAction(tab.id) };
  }
  if (op === "scroll") {
    if (!["up", "down", "left", "right"].includes(args.direction)) throw new Error("Scroll direction must be up, down, left, or right.");
    if (args.amount !== undefined && (!Number.isFinite(args.amount) || args.amount <= 0 || args.amount > 5000)) throw new Error("Scroll amount must be between 1 and 5000 CSS pixels.");
    clearCaptureFor(tab.id);
    const payload = await runInPage(tab.id, pageScroll, { direction: args.direction, amount: args.amount ?? 600, ref: args.ref, selector: args.selector });
    return { ...payload, page: await readAfterAction(tab.id) };
  }
  if (op === "read") return await runInPage(tab.id, pageRead, { selector: args.selector, maxChars: args.maxChars });
  if (op === "screenshot") return await captureTarget(target, deadlineAt);
  throw new Error(`unknown command: ${op}`);
}

// ---------------------------------------------------------------- poll loop

async function postResult(config, id, ok, data, error) {
  try {
    await fetch(`${config.origin}${BASE_PATH}/result`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", "x-dsh-token": config.token },
      body: JSON.stringify({ id, ok, data, error }),
    });
  } catch {
    /* the next poll reports the disconnect */
  }
}

async function pollOnce(config) {
  const controller = new AbortController();
  pollController = controller;
  const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
  try {
    const target = await getTargetStatus();
    const windows = await chrome.windows.getAll({ populate: false }).catch(() => []);
    const hello = await fetch(`${config.origin}${BASE_PATH}/hello`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", "x-dsh-token": config.token },
      body: JSON.stringify({ ...publicTarget(target), protocol: PROTOCOL, version: chrome.runtime.getManifest().version, windowCount: windows.length }),
      signal: controller.signal,
    });
    if (!hello.ok) throw new Error(`bridge responded ${hello.status}`);
    const response = await fetch(`${config.origin}${BASE_PATH}/poll?protocol=${PROTOCOL}`, { redirect: "error", headers: { "x-dsh-token": config.token }, signal: controller.signal });
    if (!response.ok) throw new Error(`bridge responded ${response.status}`);
    const payload = await response.json();
    if (payload.type !== "command" || controller.signal.aborted) return;
    clearTimeout(timer);
    try {
      const data = await executeCommand(payload.op, payload.args ?? {}, payload.deadlineAt);
      await postResult(config, payload.id, true, data, undefined);
    } catch (error) {
      await postResult(config, payload.id, false, undefined, error instanceof Error ? error.message : String(error));
    }
  } finally {
    clearTimeout(timer);
    if (pollController === controller) pollController = null;
  }
}

async function ensurePollLoop() {
  if (pollLoopActive) return;
  pollLoopActive = true;
  try {
    while (true) {
      const config = await readConfig();
      if (!config.paired) break;
      try {
        await pollOnce(config);
      } catch (error) {
        // A timed-out/aborted long poll is expected. Read config anew.
        if (error?.name !== "AbortError") await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
      }
    }
  } finally {
    pollLoopActive = false;
  }
}

// ------------------------------------------------------------------ lifecycle

chrome.action?.onClicked?.addListener((tab) => {
  if (!isTabId(tab?.id)) return;
  const tabId = tab.id;
  // Call setOptions and open synchronously to preserve Chrome's user gesture.
  chrome.sidePanel?.setOptions?.({ tabId, path: PANEL_PATH, enabled: true }).catch(() => {});
  chrome.sidePanel?.open?.({ tabId }).catch(() => {});
  void queuePanelUpdate(async () => {
    const [tracked, binding] = await Promise.all([readPanelTabIds(), readTarget()]);
    const keep = new Set([tabId]);
    if (isTabId(binding?.id)) keep.add(binding.id);
    for (const id of tracked) {
      if (keep.has(id)) continue;
      await chrome.sidePanel?.setOptions?.({ tabId: id, enabled: false }).catch(() => {});
    }
    await writePanelTabIds([...keep]);
  });
});

chrome.runtime.onInstalled.addListener(async () => {
  configureSidePanel();
  chrome.alarms.create("dsh-keepalive", { periodInMinutes: 0.5 });
  void ensurePollLoop();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
  void ensurePollLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "dsh-keepalive") void ensurePollLoop();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // The pin is an explicit choice in the extension UI, never an agent action.
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("sidepanel.html")) return false;
  (async () => {
    try {
      if (message?.type === "pair") {
        const origin = String(message.origin ?? "").trim().replace(/\/+$/, "");
        const token = String(message.token ?? "").trim();
        if (!LOCAL_BRIDGE_ORIGIN.test(origin) || token.length < 32) throw new Error("Enter the local bridge URL and token from the DSH pairing file.");
        await chrome.storage.local.set({ origin, token });
        pollController?.abort();
        void ensurePollLoop();
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === "target-list") {
        const [tabs, state] = await Promise.all([chrome.tabs.query({}), getTargetStatus()]);
        const available = tabs.filter((tab) => isTabId(tab.id) && isWebTab(tab))
          .sort((left, right) => left.windowId - right.windowId || left.index - right.index)
          .map(describeTab);
        sendResponse({ ok: true, ...publicTarget(state), groupState: targetGroupState(state), tabs: available });
        void ensurePollLoop();
        return;
      }
      if (message?.type === "target-set") {
        const data = await setTarget(message.tabId);
        // Publish the changed target promptly without creating a second poller.
        pollController?.abort();
        sendResponse({ ok: true, ...data });
        return;
      }
      if (message?.type === "target-activate") {
        await executeCommand("tabs", { action: "activate", tabId: message.tabId });
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === "page-context") {
        // Read the pinned tab once, at send time, so the Host can hand the agent
        // the page it is looking at before it interprets the request.
        const tabId = message.tabId;
        if (!isTabId(tabId)) throw new Error("Select a target tab before sending.");
        const state = await getTargetStatus();
        if (state.targetState !== "ready" || state.tab?.id !== tabId) {
          throw new Error("The selected tab is no longer the pinned target.");
        }
        const page = await runInPage(tabId, pageRead, { maxChars: 4000 });
        sendResponse({ ok: true, tabId, page: {
          url: String(page?.url ?? ""),
          title: String(page?.title ?? ""),
          text: String(page?.text ?? ""),
        } });
        return;
      }
      sendResponse({ ok: false, error: "unknown message" });
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  })();
  return true;
});

configureSidePanel();
void ensurePollLoop();
