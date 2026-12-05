// DSH in Chrome service worker.
//
// Long-polls the DSH bridge for commands, executes them against the visible
// browser with Chrome APIs, and posts results back. Also answers the side
// panel's requests for configuration and one-off page actions.

import { pageActivity } from "./activity.js";

const BASE_PATH = "/api/dsh/browser-control";
const POLL_TIMEOUT_MS = 30_000;
const RECONNECT_DELAY_MS = 2_000;
const HELLO_REFRESH_MS = 10_000;
const TARGET_KEY = "browserTarget";
const LAST_TARGET_KEY = "browserLastTarget";
const ACTION_ACTIVITY_KEY = "browserActionActivity";
const TASKS_STORAGE_KEY = "browserTasks";
const TASK_ALARM_PREFIX = "dsh-task:";
const PANEL_TABS_KEY = "panelTabIds";
const PANEL_PATH = "sidepanel.html";
const TARGET_GROUP_STYLE = { title: "DSH", color: "blue" };
const NO_GROUP = -1;
const PROTOCOL = 2;
const LOCAL_BRIDGE_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

let pollLoopActive = false;
let pollController = null;
let latestCapture = null;
let workerRestartPending = true;
let lastHelloAt = 0;
let lastHelloKey = "";
let lastCommandStatus = false;
let activeTasksCache = [];
let cursorTheme = "orange";
const CURSOR_THEMES = new Set(["orange", "blue"]);
// Raster art shipped with the extension. It travels to page overlays as a data
// URL so no web-accessible resource or network request is needed at runtime.
const CURSOR_ART = Object.freeze({ orange: "cursors/plane-orange.png", blue: "cursors/plane-blue.png" });
const cursorArtCache = new Map();
const activationEpochs = new Map();
const frameEpochs = new Map();
const navigationEpochs = new Map();
const browserActions = new Map();
const ownedDebuggers = new Map();
let mouseMode = null;
let mouseModeWarning = null;
let mouseModeGeneration = 0;
const MOUSE_PAUSE_KEY = 'mousePausedPin';
let pausedMouseRevision;
let autoMouseUpdates = Promise.resolve();

function pauseAutoMouse(lease) {
  pausedMouseRevision = lease.bindingRevision;
  void chrome.storage.session.set({ [MOUSE_PAUSE_KEY]: pausedMouseRevision }).catch(() => {});
}

function reconcileAutoMouse() {
  autoMouseUpdates = autoMouseUpdates.then(async () => {
    const { binding, tab, targetState } = await getTargetStatus();
    if (!binding || targetState !== 'ready' || !tab.active || tab.status === 'loading' || mouseMode || browserActions.has(tab.id)) return;
    const paused = (await chrome.storage.session.get(MOUSE_PAUSE_KEY))[MOUSE_PAUSE_KEY];
    if (binding.revision === paused || binding.revision === pausedMouseRevision) return;
    await startMouseMode(tab.id, binding.revision);
  }).catch(() => {}); // A blocked debugger must not break pinning or DOM tools.
  return autoMouseUpdates;
}
let panelUpdates = Promise.resolve();

chrome.debugger?.onDetach.addListener(({ tabId }, reason) => {
  const lease = ownedDebuggers.get(tabId);
  if (!lease) return;
  lease.detached = reason;
  ownedDebuggers.delete(tabId);
  if (mouseMode === lease && !lease.releasing) {
    stopBrowserAction(tabId, 'Chrome ended the AI mouse session.');
    if (reason === 'canceled_by_user') pauseAutoMouse(lease);
    finishMouseMode(lease, reason === 'canceled_by_user' ? 'AI mouse was stopped from Chrome’s debugging notice.' : `Chrome ended AI mouse (${reason}).`);
  }
});
function noteNavigation({ tabId, frameId, documentLifecycle }) {
  if (documentLifecycle && documentLifecycle !== 'active') return;
  frameEpochs.set(tabId, (frameEpochs.get(tabId) ?? 0) + 1);
  if (frameId === 0) navigationEpochs.set(tabId, (navigationEpochs.get(tabId) ?? 0) + 1);
  clearCaptureFor(tabId);
}
chrome.webNavigation?.onCommitted.addListener((event) => {
  noteNavigation(event);
  if (event.frameId === 0 && (!event.documentLifecycle || event.documentLifecycle === 'active')) {
    void updatePinnedCursor(event.tabId, event.documentId);
  }
});
chrome.webNavigation?.onCompleted?.addListener(({ tabId, frameId, documentId }) => {
  if (frameId === 0) {
    void updatePinnedCursor(tabId, documentId);
    void reconcileAutoMouse();
    void notifyTaskPageEvent(tabId, "page_event");
  }
});
chrome.webNavigation?.onReferenceFragmentUpdated?.addListener(noteNavigation);
chrome.webNavigation?.onHistoryStateUpdated?.addListener(noteNavigation);
chrome.tabs.onZoomChange?.addListener(({ tabId }) => clearCaptureFor(tabId));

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
  void updatePinnedCursor(tabId);
  if (mouseMode?.windowId === windowId && mouseMode.tabId !== tabId) {
    void stopMouseMode(mouseMode, 'AI mouse ended when you switched tabs.').then(reconcileAutoMouse);
  } else {
    void reconcileAutoMouse();
  }
  for (const [id, action] of browserActions) {
    if (action.windowId === windowId && id !== tabId && !action.allowBackground) stopBrowserAction(id, "The pinned tab is no longer active.");
  }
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
  frameEpochs.delete(tabId);
  navigationEpochs.delete(tabId);
  stopBrowserAction(tabId, "The pinned tab closed.");
  if (mouseMode?.tabId === tabId) void stopMouseMode(mouseMode, 'The pinned tab closed.');
  forgetPanelTab(tabId);
});
chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
  clearCaptureFor(removedTabId);
  frameEpochs.delete(removedTabId);
  navigationEpochs.delete(removedTabId);
  stopBrowserAction(removedTabId, "Chrome replaced the pinned tab.");
  if (mouseMode?.tabId === removedTabId) void stopMouseMode(mouseMode, 'Chrome replaced the pinned tab.');
  forgetPanelTab(removedTabId);
});
chrome.tabs.onDetached.addListener((tabId) => {
  clearCaptureFor(tabId);
  stopBrowserAction(tabId, "The pinned tab moved to another window.");
  if (mouseMode?.tabId === tabId) void stopMouseMode(mouseMode, 'AI mouse ended when the tab moved to another window.');
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status === "loading" || change.url !== undefined) clearCaptureFor(tabId);
  if (mouseMode?.tabId === tabId && tab && !isWebTab(tab)) {
    void stopMouseMode(mouseMode, 'AI mouse ended when the tab left HTTP(S).');
  }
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

// Chrome forbids extension scripting on its own pages, so these tabs are listed
// in the picker as disabled entries with the reason instead of being hidden.
function blockedTabReason(url) {
  const text = typeof url === "string" ? url : "";
  if (/^chrome:\/\/(newtab|new-tab-page)/i.test(text)) return "Chrome's new-tab page — open a website here first";
  if (/^chrome:\/\/extensions/i.test(text)) return "Chrome's extensions page — ask DSH to list or toggle extensions instead";
  if (text.startsWith("chrome://") || text.startsWith("edge://") || text.startsWith("about:")) return "Browser internal page";
  if (text.startsWith("chrome-extension://")) return "Another extension's page";
  if (text.startsWith("devtools://")) return "DevTools page";
  if (text.startsWith("file:")) return "Local file — Chrome blocks extension scripts on file URLs";
  return "Not an HTTP(S) page";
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
let cursorUpdates = Promise.resolve();

function normalizeCursorTheme(value) {
  return CURSOR_THEMES.has(value) ? value : "orange";
}

async function readCursorTheme() {
  try {
    const stored = (await chrome.storage.local.get("cursorTheme"))?.cursorTheme;
    if (CURSOR_THEMES.has(stored)) cursorTheme = stored;
  } catch {}
  return cursorTheme;
}

function toDataUrl(bytes, mime = "image/png") {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

// Read and cache the plane sprite for one theme. Unreadable art is not fatal:
// the page overlay keeps its vector plane fallback.
async function readCursorArt(theme) {
  const file = CURSOR_ART[normalizeCursorTheme(theme)];
  if (cursorArtCache.has(file)) return cursorArtCache.get(file);
  let url = "";
  try {
    const response = await fetch(chrome.runtime.getURL(file));
    if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "error"}`);
    url = toDataUrl(new Uint8Array(await response.arrayBuffer()));
  } catch {
    return "";
  }
  cursorArtCache.set(file, url);
  return url;
}

function updatePinnedCursor(tabId, documentId, previousId) {
  cursorUpdates = cursorUpdates.then(async () => {
    const binding = await readTarget();
    if (previousId !== undefined && previousId !== binding?.id) {
      await inject(previousId, pageActivity, { clearCursor: true }).catch(() => {});
    }
    if (!binding || (tabId !== undefined && binding.id !== tabId)) return;
    const tab = await chrome.tabs.get(binding.id);
    if (!isWebTab(tab)) return;
    if ((await readTarget())?.revision !== binding.revision) return;
    const theme = await readCursorTheme();
    await inject(binding.id, pageActivity, { pinnedCursor: "show", cursorDurationMs: 0, cursorTheme: theme, cursorImage: await readCursorArt(theme) }, { documentId });
  }).catch(() => {}); // Chrome may block injection on some documents.
  return cursorUpdates;
}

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
  if (previous) stopBrowserAction(previous.id, "The pinned target changed.");
  if (mouseMode) {
    await stopMouseMode(mouseMode, 'AI mouse ended when the pinned tab changed.');
    if (mouseMode) throw new Error('Chrome has not released AI mouse. Stop it or reload the extension before choosing another tab.');
  }
  const binding = { id, revision: crypto.randomUUID() };
  if (previous?.id === id && isTabId(previous.groupId) && previous.groupId === tab.groupId) {
    binding.groupId = previous.groupId;
    binding.groupWindowId = previous.groupWindowId;
  }
  await chrome.storage.session.set({ [TARGET_KEY]: binding });
  let origin = "";
  try { origin = new URL(tab.url).origin; } catch {}
  await chrome.storage.local.set?.({ [LAST_TARGET_KEY]: { id, url: tab.url || "", origin, title: tab.title || "", revision: binding.revision, updatedAt: Date.now() } })?.catch?.(() => {});
  latestCapture = null;
  await updatePinnedCursor(id, undefined, previous?.id);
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
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const root = selector ? (deepQueryAll(document, selector)[0] ?? null) : document.body;
  if (!root) return { url: location.href, title: document.title, viewport: `${innerWidth}x${innerHeight}`, elements: [], truncated: false };
  const interactive = 'a,button,input,textarea,select,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[role="textbox"],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"]),iframe';
  const candidates = deepQueryAll(root, interactive);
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

function pageClick({ ref, selector, text, phase, key, expectedUrl, allowBackground }) {
  if (expectedUrl !== undefined && location.href !== expectedUrl) return { found: false };
  const deepQueryAll = (scope, sel) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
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
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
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
    // A local hit in an iframe does not prove its embedding rectangle is visible.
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

function pageType({ ref, selector, text, submit, clear, phase }) {
  const deepQuery = (scope, sel) => {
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
  const box = typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
  const rect = box && Number.isFinite(box.x) && Number.isFinite(box.y) && box.width > 0 && box.height > 0
    ? { x: box.x, y: box.y, width: box.width, height: box.height } : undefined;
  const label = String(element.getAttribute("aria-label") || element.getAttribute("placeholder") || element.tagName).replace(/\s+/g, " ").trim().slice(0, 60);
  return { found: true, target: label || element.tagName.toLowerCase(), ...(rect ? { rect } : {}) };
}

function pageRead({ selector, maxChars }) {
  const deepQuery = (scope, sel) => {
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

function pageScroll({ direction, amount, ref, selector, probe, expectedUrl }) {
  if (expectedUrl !== undefined && location.href !== expectedUrl) return { found: false };
  const deepQuery = (scope, sel) => {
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

function pageEvidence({ selector, text, playback, requireInView }) {
  const deepQueryAll = (scope, sel) => {
    const out = [];
    const seen = new Set();
    const visit = (node) => {
      if (!node || typeof node.querySelectorAll !== "function") return;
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
    let hit = document.elementFromPoint?.(x, y) ?? null;
    while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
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
  const videos = deepQueryAll(document, 'video,audio').filter(shown).slice(0, 24).map((media) => {
    if (!ids.items.has(media)) ids.items.set(media, ++ids.next);
    return { id: ids.items.get(media), time: media.currentTime, playing: !media.paused && !media.ended };
  });
  const pause = deepQueryAll(document, 'button,[role="button"],input[type="button"]').some((node) => {
    const name = node.getAttribute("aria-label") || node.getAttribute("title") || node.innerText || node.value || "";
    return /^pause(?:\b|$)/i.test(name.trim()) && shown(node) && inView(node);
  });
  return { pause, videos };
}

async function pageEval({ code, mode = "eval", timeoutMs = 10000, taskId = "", monitorId = "" }) {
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
    // Strip trailing semicolons before trying expression mode so IIFEs like
    // `(() => { ... return { ready: true }; })();` return their value instead
    // of falling back to statement mode and returning `undefined`.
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

function pageCaptureState() {
  const state = globalThis.__dshCaptureState ??= { scroll: 0, resize: 0, layout: 0, text: 0 };
  if (!state.listening) {
    const bump = (key) => () => { state[key] += 1; };
    const owned = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-dsh-browser-overlay]');
    const noteLayout = (records) => {
      for (const record of records) {
        if (owned(record.target)) continue;
        if (record.type === 'attributes') { state.layout++; continue; }
        // Stylesheet edits are not text-only page updates.
        const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        const textContainer = !element?.closest('style,script');
        if (record.type === 'characterData') { state[textContainer && record.target.nodeType === 3 ? 'text' : 'layout']++; continue; }
        const changed = [...record.addedNodes, ...record.removedNodes].filter((node) => !owned(node));
        if (changed.length) state[textContainer && changed.every((node) => node.nodeType === 3) ? 'text' : 'layout']++;
      }
    };
    state.observer = new MutationObserver(noteLayout);
    state.observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open', 'inert', 'disabled', 'aria-hidden', 'aria-expanded', 'src', 'width', 'height'] });
    state.flushLayout = () => noteLayout(state.observer.takeRecords());
    addEventListener('scroll', bump('scroll'), true);
    for (const event of ['hashchange', 'popstate']) addEventListener(event, bump('scroll'));
    addEventListener('resize', bump('resize'));
    visualViewport?.addEventListener('resize', bump('resize'));
    visualViewport?.addEventListener('scroll', bump('scroll'));
    state.listening = true;
  }
  state.flushLayout();
  return { scroll: state.scroll, resize: state.resize, layout: state.layout, text: state.text };
}

function pageFrameInfo() {
  return [...document.querySelectorAll('iframe,frame')].map((node) => {
    const box = node.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height];
  });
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

async function viewportSummary(tabId, state) {
  const [layoutWidth, layoutHeight, scrollX, scrollY, devicePixelRatio, visualWidth, visualHeight, offsetX, offsetY, visualScale] = state;
  const zoomFactor = await chrome.tabs.getZoom?.(tabId).catch(() => undefined);
  return { width: visualWidth ?? layoutWidth, height: visualHeight ?? layoutHeight, devicePixelRatio,
    ...(zoomFactor === undefined ? {} : { zoomFactor }), scrollX, scrollY, visualScale, offsetX, offsetY };
}

async function captureTarget({ tab, binding }, deadlineAt) {
  latestCapture = null;
  const debuggerGeneration = mouseModeGeneration;
  if (mouseMode?.tabId === tab.id && (!mouseMode.ready || mouseMode.stopRequested)) throw new Error('Wait for AI mouse to finish starting or stopping, then take a fresh screenshot.');
  const activationEpoch = activationEpochs.get(tab.windowId) ?? 0;
  const [before, stamp] = await Promise.all([getViewport(tab.id), captureStamp(tab.id), verifyActiveCaptureTab(tab, activationEpoch)]);
  await assertSamePin(binding);
  await Promise.all([verifyActiveCaptureTab(tab, activationEpoch), assertSamePin(binding, deadlineAt)]);
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const capturedAt = Date.now();
  const [after, current, endStamp] = await Promise.all([
    getViewport(tab.id, before.documentId).catch(() => null),
    verifyActiveCaptureTab(tab, activationEpoch), captureStamp(tab.id),
  ]);
  await assertSamePin(binding, deadlineAt);
  // Text churn can be harmless while Chrome captures the PNG. Keep the
  // earlier stamp so a coordinate action must confirm its pixels if that happened.
  if (!after || after.documentId !== before.documentId || !sameState(before.state, after.state) || !sameStampGeometry(stamp, endStamp)) {
    throw new Error("The pinned page or viewport changed during capture. Take a fresh screenshot.");
  }
  const viewport = await viewportSummary(tab.id, before.state);
  if (debuggerGeneration !== mouseModeGeneration) throw new Error('AI mouse mode changed during capture. Take a fresh screenshot.');
  const captureId = crypto.randomUUID();
  const size = getPngSize(dataUrl);
  latestCapture = { captureId, tabId: tab.id, url: tab.url, bindingRevision: binding.revision, documentId: before.documentId, state: before.state, viewport, stamp, activationEpoch, dataUrl, ...size };
  return { dataUrl, tab: describeTab(current), ...size, viewport, captureId, capturedAt, mouseMode: mouseModeState(tab.id) };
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

async function readAfterAction(tabId, action) {
  // One executeScript read inside this command; the Host sends no second
  // bridge request. A click that unloads the document retries after load.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    action?.check();
    try {
      return await runInPage(tabId, pageRead, { maxChars: 2500 });
    } catch {
      if (action) await sleep(125, action.controller.signal);
      else await waitForLoad(tabId, 4_000).catch(() => {});
    }
  }
  return null;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  signal?.addEventListener('abort', abort, { once: true });
});
const sameState = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const boundedTime = (ms, fallback, max) => {
  if (ms === undefined) return fallback;
  if (!Number.isInteger(ms) || ms < 1 || ms > max) throw new Error(`Timeout must be between 1 and ${max} ms.`);
  return ms;
};

function stopBrowserAction(tabId, reason = 'Stopped by the user.') {
  browserActions.get(tabId)?.controller.abort(new Error(reason));
}

async function inject(tabId, func, args, frame) {
  const target = frame?.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame?.frameId ?? 0] };
  const [entry] = await chrome.scripting.executeScript({ target, func, args: args === undefined ? [] : [args] });
  if (!entry || entry.error) throw new Error(entry?.error || 'The target document is unavailable.');
  if (entry.result?.error) throw new Error(entry.result.error);
  return { frameId: frame?.frameId ?? 0, documentId: entry.documentId, result: entry.result };
}

async function scanFrames(tabId, func, args, onlyMain = false, checkpoint = () => {}) {
  const inventory = onlyMain ? [] : await chrome.webNavigation?.getAllFrames({ tabId }) ?? [];
  const children = inventory.filter((frame) => frame.frameId !== 0 && frame.documentLifecycle !== 'prerender' && frame.documentLifecycle !== 'cached');
  const root = inventory.find((frame) => frame.frameId === 0) ?? { frameId: 0 };
  let inaccessibleFrames = Math.max(0, children.length - 32);
  const rows = [];
  for (const frame of [root, ...children.slice(0, 32)]) {
    checkpoint();
    try { rows.push(await inject(tabId, func, args, frame)); }
    catch (error) {
      if (frame.frameId === 0 || /SyntaxError|not a valid selector/.test(error.message)) throw error;
      inaccessibleFrames++;
    }
  }
  checkpoint();
  return { rows, inaccessibleFrames };
}

async function captureStamp(tabId) {
  const epoch = frameEpochs.get(tabId) ?? 0;
  const { rows, inaccessibleFrames } = await scanFrames(tabId, pageCaptureState);
  const geometry = await inject(tabId, pageFrameInfo);
  return { epoch, inaccessibleFrames, frames: rows.map(({documentId, result}) => [documentId, result]), geometry: geometry.result };
}

function sameStampGeometry(left, right) {
  const stableFrames = (stamp) => stamp.frames.map(([id, { scroll, resize, layout }]) => [id, scroll, resize, layout]);
  return Boolean(left && right && left.epoch === right.epoch && left.inaccessibleFrames === right.inaccessibleFrames &&
    JSON.stringify(left.geometry) === JSON.stringify(right.geometry) && JSON.stringify(stableFrames(left)) === JSON.stringify(stableFrames(right)));
}

function sameStamp(left, right) {
  return sameStampGeometry(left, right) && left.frames.every(([, state], index) => state?.text === right.frames[index][1]?.text);
}

function pageWaitForPaint() {
  // Two callbacks bracket a rendering opportunity; one callback runs before paint.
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

// Only use this after the viewport and structural stamps still agree. No image
// leaves the extension for this check, and opaque iframes need no extra access.
async function samePointPixels(capture, currentPng, point) {
  const { width, height } = getPngSize(currentPng);
  if (width !== capture.width || height !== capture.height) return false;
  const { width: cssWidth, height: cssHeight, offsetX, offsetY } = capture.viewport;
  const sx = width / cssWidth;
  const sy = height / cssHeight;
  const x = point.x - (offsetX ?? 0);
  const y = point.y - (offsetY ?? 0);
  const radius = 32; // Sample around the tip, not just the color of a single pixel.
  const left = Math.max(0, Math.floor((x - radius) * sx));
  const top = Math.max(0, Math.floor((y - radius) * sy));
  const w = Math.min(width, Math.ceil((x + radius) * sx)) - left;
  const h = Math.min(height, Math.ceil((y + radius) * sy)) - top;
  if (!(w > 0 && h > 0) || w * h > 1_048_576) return false;
  const context = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  if (!context) return false;
  const sample = async (dataUrl) => {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob(), left, top, w, h);
    try {
      context.clearRect(0, 0, w, h);
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, w, h).data;
    } finally { bitmap.close(); }
  };
  const expected = await sample(capture.dataUrl);
  const observed = await sample(currentPng);
  return expected.every((channel, index) => channel === observed[index]);
}

async function takeSnapshot(tabId, args, action) {
  const { rows, inaccessibleFrames } = await scanFrames(tabId, pageSnapshot, args, false, action?.check);
  const main = rows[0]?.result ?? {};
  const limit = Math.max(1, Math.min(Number(args.maxElements) || 120, 300));
  const elements = rows.flatMap(({ frameId, result }) => (result?.elements ?? []).map((el) => ({ ...el, frameId })));
  return { ...main, inaccessibleFrames, elements: elements.slice(0, limit), truncated: elements.length > limit || rows.some(({result}) => result?.truncated) };
}

function currentActionActivity(tabId) {
  const active = isTabId(tabId) ? browserActions.get(tabId) : browserActions.values().next().value;
  if (!active || active.controller.signal.aborted || !active.status) return null;
  return { active: true, actionId: active.actionId, tabId: active.tabId, status: active.status };
}

function publishActionActivity(activity) {
  const value = activity ?? null;
  void chrome.storage?.session?.set?.({ [ACTION_ACTIVITY_KEY]: value }).catch(() => {});
  try {
    chrome.runtime?.sendMessage?.({ type: "browser-action-activity", activity: value })?.catch?.(() => {});
  } catch { /* side panel may be closed */ }
}

async function browserAction({ tab, binding }, deadlineAt, remote, work, { allowBackground = false } = {}) {
  if (browserActions.has(tab.id)) throw new Error('Another DSH browser action is already running in this tab.');
  const controller = new AbortController();
  const action = { actionId: crypto.randomUUID(), tabId: tab.id, windowId: tab.windowId, allowBackground, status: '', controller, stopRemote: remote?.stop, check: () => {
    controller.signal.throwIfAborted();
    assertDeadline(deadlineAt);
  } };
  action.show = async (status, frame, point) => {
    if (controller.signal.aborted) return;
    if (typeof status === 'string' && status.trim()) {
      action.status = status.trim();
      publishActionActivity({ active: true, actionId: action.actionId, tabId: tab.id, status: action.status });
    }
    if (point) {
      // Only show the non-blocking click marker dot on the page; activity status lives in the chat panel.
      try {
        await inject(tab.id, pageActivity, { actionId: action.actionId, point }, frame);
      } catch { /* Chrome/page may not allow an overlay; never use it as verification. */ }
    }
  };
  const epoch = activationEpochs.get(tab.windowId) ?? 0;
  let pendingProbe;
  const probe = async () => {
    if (!remote || controller.signal.aborted) return;
    if (!pendingProbe) pendingProbe = remote().then((active) => {
      if (!active) stopBrowserAction(tab.id, 'Stopped: the DSH command is no longer active.');
    }, () => stopBrowserAction(tab.id, 'Stopped: cannot confirm the DSH command is still active.')).finally(() => { pendingProbe = null; });
    await pendingProbe;
  };
  action.guard = async (beforeEffect = false) => {
    action.check();
    if (beforeEffect) await probe();
    const live = await chrome.tabs.get(tab.id);
    if (binding) await assertSamePin(binding, deadlineAt);
    else assertDeadline(deadlineAt);
    action.check();
    if (!allowBackground && (!live.active || live.windowId !== tab.windowId || (activationEpochs.get(tab.windowId) ?? 0) !== epoch)) {
      throw new Error('The pinned tab must stay active in its Chrome window. Use Activate target and retry.');
    }
    if (!isWebTab(live)) throw new Error('The pinned tab is not an HTTP(S) page.');
    return live;
  };
  browserActions.set(tab.id, action);
  let heartbeat;
  if (remote) heartbeat = (async () => {
    while (!controller.signal.aborted) {
      await sleep(250, controller.signal);
      await probe();
    }
  })().catch(() => {});
  try {
    await action.guard();
    return await work(action);
  } finally {
    // Keep the registry entry until cleanup ends, so an older probe cannot stop its successor.
    controller.abort();
    if (heartbeat) await heartbeat;
    browserActions.delete(tab.id);
    publishActionActivity(currentActionActivity());
  }
}

function validateCondition(params, allowingPlayback = false) {
  if (params === undefined) return;
  if (!params || typeof params !== 'object' || [params.selector, params.text, allowingPlayback && params.playback === true].filter(Boolean).length !== 1 ||
      (params.selector !== undefined && (typeof params.selector !== 'string' || !params.selector.trim())) ||
      (params.text !== undefined && (typeof params.text !== 'string' || !params.text.trim()))) {
    throw new Error(`Supply exactly one ${allowingPlayback ? 'selector, text, or playback:true' : 'selector or text'} for the condition.`);
  }
}

async function evidence(tabId, condition, action, requireInView = false) {
  const scan = await scanFrames(tabId, pageEvidence, { ...condition, requireInView }, false, action.check);
  return scan.rows;
}

async function scrollOnce(tabId, options, action, lookup = false) {
  const { direction, amount, ref, selector } = options;
  if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('Scroll direction must be up, down, left, or right.');
  if (amount !== undefined && (!Number.isFinite(amount) || amount < 1 || amount > 5000)) throw new Error('Scroll amount must be between 1 and 5000 CSS pixels.');
  const live = await action.guard();
  const { rows } = await scanFrames(tabId, pageScroll, { direction, amount, ref, selector, probe: true }, !ref && !selector, action.check);
  const match = rows.find(({result}) => result?.found);
  if (!match) {
    if (lookup) return { moved: false };
    throw new Error('Scroll target not found. Take a fresh snapshot if using a ref.');
  }
  await action.guard(true);
  clearCaptureFor(tabId);
  const { result } = await inject(tabId, pageScroll, { direction, amount, ref, selector, expectedUrl: match.result.url }, match);
  if (!result?.found || (!ref && !selector && live.url !== (await action.guard()).url)) {
    if (lookup) return { moved: false };
    throw new Error('The scroll target changed. Take a fresh snapshot.');
  }
  return result;
}

async function readiness(tabId, action, { timeoutMs, scroll }, check, description, stopAtUrl) {
  const end = Date.now() + boundedTime(timeoutMs, 5000, 15000);
  let lastScroll = 0;
  let shownDocument;
  while (true) {
    const live = await action.guard();
    if (stopAtUrl && live.url !== stopAtUrl) throw new Error('The page navigated before the action. Inspect its current state.');
    if (live.status !== 'loading') {
      // An activity attached to a previous document cannot provide Stop on the new one.
      const doc = (navigationEpochs.get(tabId) ?? 0) + ':' + live.url;
      if (doc !== shownDocument) {
        const shortStatus = String(description ?? '').split(/[.;](?:\s|$)/)[0].trim();
        await action.show(`Waiting for ${shortStatus || 'page'}…`);
        shownDocument = doc;
      }
      const value = await check(live);
      action.check();
      if (value) return value;
      if (scroll && Date.now() < end && Date.now() - lastScroll >= 400) {
        lastScroll = Date.now();
        await scrollOnce(tabId, scroll, action, true);
      }
    }
    if (Date.now() >= end) throw new Error(`Timed out waiting for ${description}.`);
    await sleep(Math.min(125, end - Date.now()), action.controller.signal);
  }
}

async function verifyClick(tabId, action, condition, baseline, before, initialDocument) {
  if (!condition) return { outcome: 'unverified', evidence: 'No outcome check was requested. Dispatch alone does not prove the intended control responded.' };
  const end = Date.now() + boundedTime(condition.timeoutMs, 3500, 10000);
  const baselineMatch = baseline.some(({result}) => result?.match);
  const byDocument = new Map(baseline.map((row) => [row.documentId, row.result]));
  const firstSeen = new Map();
  const overlayDocument = (live) => `${navigationEpochs.get(tabId) ?? 0}:${live.url}`;
  let shownDocument = overlayDocument(before);
  while (true) {
    const live = await action.guard();
    if (live.status !== 'loading') {
      const doc = overlayDocument(live);
      if (shownDocument !== doc) {
        shownDocument = doc;
        await action.show('Checking click outcome…');
      }
      const rows = await evidence(tabId, condition, action);
      const replaced = Boolean(initialDocument && rows[0]?.documentId && rows[0].documentId !== initialDocument);
      const navigated = live.url !== before.url || replaced;
      // A hash or pushState update doesn't make already-visible content new.
      if (!condition.playback && (!baselineMatch || replaced) && rows.some(({result}) => result?.match)) {
        return { outcome: 'verified', evidence: condition.selector ? 'The requested element appeared.' : 'The requested text appeared.', navigated };
      }
      if (condition.playback) for (const { documentId, result } of rows) {
        if (!result) continue;
        const previous = byDocument.get(documentId);
        if (!baseline.some((row) => row.result?.pause) && result.pause) return { outcome: 'verified', evidence: 'A visible Pause control appeared.', navigated };
        for (const media of result.videos ?? []) {
          const key = `${documentId}:${media.id}`;
          const old = previous?.videos?.find((item) => item.id === media.id);
          if (old?.playing) continue; // A previously playing player is not proof this click worked.
          if (!firstSeen.has(key)) firstSeen.set(key, media.time);
          if (media.playing && media.time > firstSeen.get(key) + 0.1) return { outcome: 'verified', evidence: 'Playback time advanced.', navigated };
        }
      }
    }
    if (Date.now() >= end) return { outcome: 'unverified', evidence: baselineMatch ? 'The requested content was already present before the click.' : 'No new matching outcome was observed before timeout.' };
    await sleep(Math.min(125, end - Date.now()), action.controller.signal);
  }
}

function pageCoordinateHit({ x, y }) {
  const element = document.elementFromPoint(x, y);
  if (!element || element.closest('[data-dsh-browser-overlay]')) return null;
  // Pin the hit element and its box across debugger attach: even a height-only
  // resize can move a bottom-aligned control or change a responsive layout.
  const state = globalThis.__dshCoordinateHits ??= { ids: new WeakMap(), next: 0 };
  if (!state.ids.has(element)) state.ids.set(element, ++state.next);
  const { left, top, width, height } = element.getBoundingClientRect();
  return [state.ids.get(element), left, top, width, height];
}

async function coordinates(target, args, action) {
  const { tab, binding } = target;
  const { x, y, captureId, imageWidth, imageHeight } = args;
  const space = args.coordinateSpace ?? (captureId ? 'css' : undefined);
  if (!Number.isFinite(x) || !Number.isFinite(y) || args.ref || args.selector || args.text || !['css', 'image'].includes(space)) {
    throw new Error('Supply both coordinates, without a DOM locator. Explicit live coordinates require coordinateSpace: css.');
  }
  if (space !== 'image' && (imageWidth !== undefined || imageHeight !== undefined)) throw new Error('Image dimensions require coordinateSpace: image.');
  if (space === 'image' && (!captureId || ((imageWidth !== undefined || imageHeight !== undefined) &&
    (!Number.isFinite(imageWidth) || imageWidth <= 0 || !Number.isFinite(imageHeight) || imageHeight <= 0)))) {
    throw new Error('Image coordinates require a capture ID and, if resized, both positive image dimensions.');
  }
  const capture = captureId ? latestCapture : null;
  const freshError = (detail) => new Error(`The screenshot or viewport is stale. ${detail ? `${detail} ` : ''}No pointer input was sent. Take a fresh screenshot of the pinned tab before sending pointer input.`);
  const valid = () => capture && capture === latestCapture && capture.captureId === captureId && capture.tabId === tab.id &&
    capture.url === tab.url && capture.bindingRevision === binding.revision && capture.activationEpoch === (activationEpochs.get(tab.windowId) ?? 0);
  if (captureId && !valid()) throw freshError();
  const before = await getViewport(tab.id, capture?.documentId).catch(() => { throw freshError(); });
  const state = before.state;
  const stamp = capture ? capture.stamp : await captureStamp(tab.id);
  const width = state[5] ?? state[0];
  const height = state[6] ?? state[1];
  const fromWidth = space === 'image' ? imageWidth ?? capture.width : width;
  const fromHeight = space === 'image' ? imageHeight ?? capture.height : height;
  if (!(x >= 0 && y >= 0 && x < fromWidth && y < fromHeight)) throw new Error('Coordinates are outside the screenshot viewport.');
  const point = { x: x * width / fromWidth + (state[7] ?? 0), y: y * height / fromHeight + (state[8] ?? 0) };
  let initialHit;
  const validate = async ({ attached = false, justAttached = false } = {}) => {
    const changed = (detail) => justAttached ? new Error(`The viewport or target changed when Chrome attached the debugger. ${detail} No pointer input was sent. Start AI mouse in the panel, wait for Chrome’s notice, then take a fresh screenshot.`) : freshError(detail);
    const checkPoint = async (expected) => {
      const live = await action.guard(true);
      if (live.status === 'loading' || live.url !== tab.url) throw freshError('The page is navigating.');
      if (capture && (!valid() || !sameState(capture.state, state))) throw freshError();
      const currentStamp = await captureStamp(tab.id);
      const current = await getViewport(tab.id, before.documentId).catch(() => { throw changed('The target document is no longer available.'); });
      if (!sameState(state, current.state)) throw changed('The viewport size, scroll position or zoom changed.');
      if (!sameStampGeometry(expected, currentStamp)) throw changed('The page structure, an iframe, or a scroll position changed.');
      const hit = (await inject(tab.id, pageCoordinateHit, point, before)).result;
      if (attached && (!hit || !sameState(initialHit, hit))) throw changed('The element at the point changed.');
      if (!hit) throw new Error('The pointer point is not on the web page or is over the DSH Stop control. No pointer input was sent.');
      if (!attached) initialHit = hit;
      action.check();
      if (capture && !valid()) throw freshError();
      return currentStamp;
    };
    const currentStamp = await checkPoint(stamp);
    if (sameStamp(stamp, currentStamp)) return;
    if (!capture) throw changed('Page text changed while preparing this live point.');
    // Check only once, on the last pass before input. Never use the recheck PNG
    // as a new capture ID, nor weaken the navigation, hit, or scroll guards.
    if (!attached) return;
    let matches;
    try {
      const { result: painted } = await inject(tab.id, pageWaitForPaint, undefined, before);
      if (!painted) throw new Error('The page did not render in time.');
      await verifyActiveCaptureTab(tab, capture.activationEpoch);
      action.check();
      const png = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      matches = await samePointPixels(capture, png, point);
    } catch {
      action.check();
      throw freshError('Page text changed and Chrome could not recheck the target area.');
    }
    action.check();
    if (!matches) throw freshError('The image around the target point changed.');
    if (!sameStamp(currentStamp, await checkPoint(currentStamp))) throw freshError('Page text kept changing during the visual recheck.');
  };
  await validate();
  return { point, validate, before };
}

async function attachDebugger(lease) {
  const api = chrome.debugger;
  if (!api?.attach) throw new Error('Chrome debugger permission is unavailable. Reload the extension and review its permissions.');
  if (ownedDebuggers.has(lease.tabId)) throw new Error('A DSH debugger session already exists for this tab. Stop AI mouse or reload the extension before retrying.');
  ownedDebuggers.set(lease.tabId, lease);
  try { await api.attach({ tabId: lease.tabId }, '1.3'); }
  catch (error) {
    if (ownedDebuggers.get(lease.tabId) === lease) ownedDebuggers.delete(lease.tabId);
    throw new Error(`Chrome refused debugger attachment: ${error.message}. Close DevTools or another debugger if attached; Chrome settings or administrator policy may restrict debugging.`);
  }
}

async function releaseDebugger(lease) {
  if (ownedDebuggers.get(lease.tabId) !== lease) return;
  if (lease.releasing) return lease.releasing;
  lease.releasing = (async () => {
    try {
      await chrome.debugger.detach({ tabId: lease.tabId });
      if (ownedDebuggers.get(lease.tabId) === lease) ownedDebuggers.delete(lease.tabId);
    } catch (error) {
      if (ownedDebuggers.get(lease.tabId) === lease) return `Chrome debugger detachment could not be confirmed: ${error.message}. Try Stop again or reload the extension.`;
    }
  })();
  try { return await lease.releasing; }
  finally { lease.releasing = null; }
}

function mouseModeState(tabId) {
  const lease = mouseMode && mouseMode.tabId === tabId ? mouseMode : null;
  return {
    active: Boolean(lease?.ready),
    ...(lease ? { tabId: lease.tabId, starting: !lease.ready && !lease.stopRequested,
      stopping: Boolean(lease.stopRequested && lease.stopPromise), needsStop: Boolean(lease.stopRequested && !lease.stopPromise) } : {}),
    ...(mouseModeWarning && mouseModeWarning.tabId === tabId ? { warning: mouseModeWarning.message } : {}),
  };
}

function finishMouseMode(lease, warning) {
  if (mouseMode !== lease) return;
  mouseMode = null;
  mouseModeGeneration++;
  mouseModeWarning = warning ? { tabId: lease.tabId, message: warning } : null;
  clearCaptureFor(lease.tabId);
  // A late overlay from this lease must be removed without clearing a new lease's pointer.
  void Promise.resolve(lease.cursorUpdate).finally(() => {
    if (!mouseMode || mouseMode === lease) return updatePinnedCursor(lease.tabId);
  }).catch(() => {});
}

function stopMouseMode(lease, reason) {
  if (mouseMode !== lease) return Promise.resolve();
  if (lease.stopPromise) return lease.stopPromise;
  lease.stopRequested = true;
  clearCaptureFor(lease.tabId);
  stopBrowserAction(lease.tabId, reason || 'AI mouse stopped. Do not continue the browser action.');
  lease.stopPromise = (async () => {
    // Pair a press already sent with its release before detaching. A movement
    // or click not yet sent will fail its action guard instead.
    await lease.attached?.catch(() => {});
    await lease.inputDone;
    const warning = await releaseDebugger(lease);
    if (!warning) finishMouseMode(lease, reason);
    else mouseModeWarning = { tabId: lease.tabId, message: warning };
  })().finally(() => { lease.stopPromise = null; });
  return lease.stopPromise;
}

async function startMouseMode(tabId, expectedRevision) {
  const generation = mouseModeGeneration;
  const { tab, binding } = await requireTarget(tabId);
  if (expectedRevision !== undefined && binding.revision !== expectedRevision) throw new Error('The pinned target changed before AI mouse started.');
  if (generation !== mouseModeGeneration) throw new Error('AI mouse was stopped before it started.');
  if (!tab.active || tab.status === 'loading') throw new Error('Activate the pinned tab and wait for it to finish loading before starting AI mouse.');
  if (browserActions.has(tabId)) throw new Error('Wait for the current browser action to finish before starting AI mouse.');
  if (mouseMode) throw new Error('Stop the current AI mouse session before starting another.');
  const epoch = activationEpochs.get(tab.windowId) ?? 0;
  const lease = { tabId, windowId: tab.windowId, bindingRevision: binding.revision };
  mouseMode = lease;
  mouseModeGeneration++;
  mouseModeWarning = null;
  clearCaptureFor(tabId);
  try {
    lease.attached = attachDebugger(lease);
    await lease.attached;
    const live = await chrome.tabs.get(tabId);
    await assertSamePin(binding);
    if (mouseMode !== lease || lease.stopRequested || lease.detached || !live.active || !isWebTab(live) ||
        live.windowId !== tab.windowId || (activationEpochs.get(tab.windowId) ?? 0) !== epoch) {
      throw new Error('AI mouse was stopped or the active pinned tab changed.');
    }
    lease.ready = true;
    return mouseModeState(tabId);
  } catch (error) {
    await stopMouseMode(lease);
    throw error;
  }
}

async function dispatchCoordinates(tabId, action, coordinate, delivery, moveOnly = false) {
  const binding = await readTarget();
  const paused = (await chrome.storage.session.get(MOUSE_PAUSE_KEY))[MOUSE_PAUSE_KEY];
  action.check();
  if (binding?.id === tabId && (paused === binding.revision || pausedMouseRevision === binding.revision)) {
    throw new Error('AI mouse was stopped. Pin the tab again before sending pointer input.');
  }
  const keep = mouseMode?.tabId === tabId ? mouseMode : null;
  if (keep && (!keep.ready || keep.stopRequested)) throw new Error('AI mouse is starting or stopping. Recheck its status before sending input.');
  const lease = keep ?? { tabId };
  if (!keep) await attachDebugger(lease);
  let finishInput;
  let releaseNeeded = false;
  let sentMove = false;
  const send = (type, buttons) => chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    ...coordinate.point, type, buttons, ...(type === 'mouseMoved' ? { button: 'none' } : { button: 'left', clickCount: 1 }),
  });
  try {
    await coordinate.validate({ attached: true, justAttached: !keep });
    action.check();
    if (lease.detached || ownedDebuggers.get(tabId) !== lease) throw new Error('Chrome detached the debugger before input.');
    lease.inputDone = new Promise((resolve) => { finishInput = resolve; });
    if (moveOnly) {
      sentMove = true;
      try { await send('mouseMoved', 0); }
      catch (error) { throw new Error(`The pointer may have moved. Inspect the page or take a fresh screenshot; do not retry automatically. Chrome reported: ${error.message}`); }
      delivery.moved = true;
    } else {
      delivery.dispatched = 'possible';
      releaseNeeded = true;
      await send('mousePressed', 1);
      // Once a press is in flight, always finish its pair, even after Stop.
      releaseNeeded = false;
      await send('mouseReleased', 0);
      delivery.dispatched = true;
    }
  } finally {
    if (releaseNeeded && !lease.detached) await send('mouseReleased', 0).catch(() => {});
    if (sentMove || delivery.dispatched) clearCaptureFor(tabId);
    finishInput?.();
    if (!keep) {
      const warning = await releaseDebugger(lease);
      if (warning) delivery.cleanupWarning = warning;
    }
  }
  if (!action.controller.signal.aborted && (!keep || mouseMode === keep)) {
    const cursorUpdate = cursorUpdates = cursorUpdates.then(async () => {
      const binding = await readTarget();
      if (action.controller.signal.aborted || binding?.id !== tabId) return;
      const theme = await readCursorTheme();
      await inject(tabId, pageActivity, { cursor: { ...coordinate.point, kind: moveOnly ? 'move' : 'click' }, cursorDurationMs: 1500, pinnedCursor: 'update', cursorTheme: theme, cursorImage: await readCursorArt(theme) }, coordinate.before);
    }).catch(() => {});
    if (keep) {
      keep.cursorDocument = coordinate.before;
      keep.cursorUpdate = cursorUpdate;
    }
    await cursorUpdate;
  }
  delivery.mouseMode = Boolean(keep && mouseMode === keep && !keep.stopRequested);
}

async function moveAction(target, args, action) {
  await action.show('Moving AI mouse…');
  const coordinate = await coordinates(target, args, action);
  const delivery = { target: 'viewport point', point: coordinate.point };
  try {
    await dispatchCoordinates(target.tab.id, action, coordinate, delivery, true);
    return delivery;
  } catch (error) {
    if (delivery.cleanupWarning) throw new Error(`${error.message} ${delivery.cleanupWarning}`);
    throw error;
  }
}

function showCursorFeedback(tabId, action, cursor, frame) {
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return;
  if (action?.allowBackground || action?.controller?.signal?.aborted) return;
  if (frame && frame.frameId !== undefined && frame.frameId !== 0) return;
  cursorUpdates = cursorUpdates.then(async () => {
    const binding = await readTarget();
    if (action?.controller?.signal?.aborted || binding?.id !== tabId) return;
    const theme = await readCursorTheme();
    await inject(tabId, pageActivity, { cursor, cursorDurationMs: 1500, pinnedCursor: "update", cursorTheme: theme, cursorImage: await readCursorArt(theme) }, frame);
  }).catch(() => {});
}

async function clickAction(target, args, action) {
  const { tab } = target;
  const delivery = { outcome: 'unverified' };
  let before;
  let mainDocument;
  validateCondition(args.verify, true);
  if (args.verify) boundedTime(args.verify.timeoutMs, 3500, 10000);
  try {
    const pointMode = [args.x, args.y, args.captureId, args.coordinateSpace, args.imageWidth, args.imageHeight].some((v) => v !== undefined);
    let proceed;
    if (pointMode) {
      await action.show('Preparing click…');
      const coordinate = await coordinates(target, args, action);
      mainDocument = coordinate.before.documentId;
      delivery.target = 'screenshot or viewport point';
      proceed = async () => {
        try { await dispatchCoordinates(tab.id, action, coordinate, delivery); }
        finally { if (delivery.dispatched) clearCaptureFor(tab.id); }
        await action.show(null, coordinate.before, coordinate.point);
      };
    } else {
      if (![args.ref, args.selector, args.text].some((value) => typeof value === 'string' && value.trim())) throw new Error('Supply a snapshot ref, CSS selector, exact text, or a coordinate point.');
      const key = action.actionId;
      const hit = await readiness(tab.id, action, args, async (live) => {
        const { rows } = await scanFrames(tab.id, pageClick, { ref: args.ref, selector: args.selector, text: args.text, key, phase: 'locate' }, false, action.check);
        return rows.find(({result}) => result?.found && !result?.disabled) && { live, row: rows.find(({result}) => result?.found && !result?.disabled), main: rows[0] };
      }, args.ref ? 'a connected snapshot ref; take a fresh snapshot if stale' : 'an accessible DOM match. If the target is visible inside an inaccessible frame, take a fresh screenshot and click its coordinates', tab.status === 'loading' ? undefined : tab.url);
      const { row } = hit;
      mainDocument = hit.main.documentId;
      await action.guard(true);
      clearCaptureFor(tab.id);
      const candidate = { key, expectedUrl: row.result.url, allowBackground: action.allowBackground === true };
      await inject(tab.id, pageClick, { ...candidate, phase: 'reveal' }, row);
      delivery.target = row.result.target;
      proceed = async () => {
        await action.guard(true);
        delivery.dispatched = 'possible';
        const { result } = await inject(tab.id, pageClick, { ...candidate, phase: 'dispatch' }, row);
        if (!result?.point) {
          delete delivery.dispatched;
          throw new Error(result?.blocked ? 'The DOM target is covered or outside the frame. Inspect the current page before retrying.' : 'The DOM target changed before the click. Take a fresh snapshot.');
        }
        delivery.dispatched = true;
        await action.show(null, row, result.point);
        showCursorFeedback(tab.id, action, { ...result.point, kind: 'click' }, row);
      };
    }
    before = await action.guard();
    const baseline = args.verify ? await evidence(tab.id, args.verify, action) : [];
    await proceed();
    await action.show('Checking click outcome…');
    Object.assign(delivery, await verifyClick(tab.id, action, args.verify, baseline, before, mainDocument));
    const after = await action.guard();
    delivery.navigated = Boolean(delivery.navigated || after.url !== before.url || after.status === 'loading');
    if (after.status === 'loading') await readiness(tab.id, action, { timeoutMs: 5000 }, () => true, 'navigation to finish');
    action.check();
    delivery.page = await readAfterAction(tab.id, action);
  } catch (error) {
    if (!delivery.dispatched) {
      if (delivery.cleanupWarning) throw new Error(`${error.message} ${delivery.cleanupWarning}`);
      throw error;
    }
    if (delivery.outcome !== 'verified') delivery.evidence = `${error.message} Inspect the current state before trying again.`;
  }
  return delivery;
}

// --------------------------------------------------- eval & durable tasks

async function cdpEvalInTab(tabId, code, timeoutMs = 10_000) {
  const api = chrome.debugger;
  if (!api?.attach || !api?.sendCommand) {
    throw new Error("Page CSP blocked script execution and Chrome debugger fallback is unavailable.");
  }
  const existing = ownedDebuggers.get(tabId);
  const lease = existing ?? { tabId };
  if (!existing) await attachDebugger(lease);
  const helpers = `
    const dshQueryAll = (selector, root = document) => {
      const out = [], seen = new Set();
      const visit = (node) => {
        if (!node || typeof node.querySelectorAll !== "function") return;
        for (const el of node.querySelectorAll(selector)) { if (!seen.has(el)) { seen.add(el); out.push(el); } }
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
  const source = String(code ?? "").trim();
  const expr = source.replace(/;+\s*$/, "");
  const evaluate = (body) => api.sendCommand({ tabId }, "Runtime.evaluate", {
    expression: `(async () => {${helpers}\n"use strict";\n${body}\n})()`,
    awaitPromise: true,
    returnByValue: true,
    timeout: timeoutMs,
  });
  try {
    // Try expression form first (matches pageEval), stripping trailing semicolons
    // so IIFEs like `(() => ({ ready: true }))();` return their value.
    let res = await evaluate(`return (\n${expr || source}\n);`);
    if (res?.exceptionDetails) {
      const cls = res.exceptionDetails.exception?.className || "";
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "";
      if (cls === "SyntaxError" || /SyntaxError/i.test(desc)) {
        res = await evaluate(`${source}\n`);
      }
    }
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "CDP evaluation threw an exception.";
      return { error: msg };
    }
    return { value: res?.result?.value };
  } finally {
    if (!existing) await releaseDebugger(lease).catch(() => {});
  }
}

async function runEvalInFrame(tabId, frame, args) {
  const world = args.world === "ISOLATED" ? "ISOLATED" : "MAIN";
  const target = frame?.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame?.frameId ?? 0] };
  const [entry] = await chrome.scripting.executeScript({
    target,
    world,
    func: pageEval,
    args: [{
      code: args.code ?? "",
      mode: args.mode ?? "eval",
      timeoutMs: args.timeoutMs ?? 10_000,
      taskId: args.taskId ?? "",
      monitorId: args.monitorId ?? "",
    }],
  });
  const result = entry?.result;
  if (result?.cspBlocked && (frame?.frameId ?? 0) === 0 && world === "MAIN" && (args.mode ?? "eval") === "eval") {
    const fallback = await cdpEvalInTab(tabId, args.code, args.timeoutMs ?? 10_000);
    return { frameId: 0, frameUrl: frame?.url || "", mode: "eval", ...fallback };
  }
  return {
    frameId: frame?.frameId ?? 0,
    frameUrl: frame?.url || result?.url || "",
    ...(result ?? { error: entry?.error || "Target document unavailable." }),
  };
}

async function runEvalCommand(tabId, args) {
  const inventory = await chrome.webNavigation?.getAllFrames({ tabId }).catch(() => []) ?? [];
  const activeFrames = inventory.filter((frame) => frame.documentLifecycle !== "prerender" && frame.documentLifecycle !== "cached");
  if (args.allFrames === true) {
    const root = activeFrames.find((frame) => frame.frameId === 0) ?? { frameId: 0 };
    const children = activeFrames.filter((frame) => frame.frameId !== 0);
    let inaccessibleFrames = Math.max(0, children.length - 32);
    const frames = [];
    for (const frame of [root, ...children.slice(0, 32)]) {
      try {
        const res = await runEvalInFrame(tabId, frame, args);
        frames.push({ frameId: res.frameId, url: res.frameUrl || frame.url || "", value: res.value, ...(res.error ? { error: res.error } : {}), ...(res.monitorStatus ? { monitorStatus: res.monitorStatus } : {}) });
      } catch (error) {
        if (frame.frameId === 0) throw error;
        inaccessibleFrames += 1;
      }
    }
    return { mode: args.mode ?? "eval", frames, inaccessibleFrames };
  }
  const targetFrameId = Number.isInteger(args.frameId) ? args.frameId : 0;
  const frame = activeFrames.find((item) => item.frameId === targetFrameId) ?? { frameId: targetFrameId };
  return await runEvalInFrame(tabId, frame, args);
}

async function resolveTaskTab({ tabId, pageUrl, pageOrigin }) {
  if (isTabId(tabId)) {
    const direct = await chrome.tabs.get(tabId).catch(() => null);
    if (direct && isWebTab(direct)) return direct;
  }
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const webTabs = allTabs.filter((tab) => isTabId(tab.id) && isWebTab(tab));
  if (typeof pageUrl === "string" && pageUrl) {
    const exact = webTabs.find((tab) => tab.url === pageUrl);
    if (exact) return exact;
    const baseNoHash = pageUrl.split("#")[0];
    const noHash = webTabs.find((tab) => tab.url.split("#")[0] === baseNoHash);
    if (noHash) return noHash;
    try {
      const targetUrl = new URL(pageUrl);
      const samePath = webTabs.filter((tab) => {
        try {
          const candidate = new URL(tab.url);
          return candidate.origin === targetUrl.origin && candidate.pathname === targetUrl.pathname;
        } catch {
          return false;
        }
      });
      if (samePath.length === 1) return samePath[0];
    } catch {}
    return null;
  }
  if (typeof pageOrigin === "string" && pageOrigin) {
    const sameOrigin = webTabs.filter((tab) => {
      try { return new URL(tab.url).origin === pageOrigin; } catch { return false; }
    });
    if (sameOrigin.length === 1) return sameOrigin[0];
  }
  return null;
}

async function runTaskCheckCommand(args) {
  const tab = await resolveTaskTab(args);
  if (!tab) {
    return { tabMissing: true, message: "بانتظار التبويب — target page tab is not open yet." };
  }
  if (tab.status === "loading") {
    return { tabId: tab.id, url: tab.url, title: tab.title, value: { ready: false, summary: "Page is still loading.", statusText: "بانتظار تحميل الصفحة" } };
  }
  const evalResult = await runEvalCommand(tab.id, {
    code: args.code ?? "",
    mode: args.monitorId && !String(args.code ?? "").trim() ? "poll_monitor" : "eval",
    frameId: args.frameId,
    allFrames: args.allFrames,
    world: args.world ?? "MAIN",
    timeoutMs: args.timeoutMs ?? 10_000,
    taskId: args.taskId ?? "",
    monitorId: args.monitorId ?? "",
  });
  let monitorStatus = evalResult.monitorStatus;
  if (args.monitorId && !monitorStatus && String(args.code ?? "").trim()) {
    const polled = await runEvalCommand(tab.id, {
      code: "",
      mode: "poll_monitor",
      frameId: args.frameId,
      world: args.world ?? "MAIN",
      taskId: args.taskId ?? "",
      monitorId: args.monitorId,
    }).catch(() => null);
    if (polled?.monitorStatus) monitorStatus = polled.monitorStatus;
  }
  const value = Array.isArray(evalResult.frames)
    ? { frames: evalResult.frames, ready: evalResult.frames.some((f) => f.value === true || f.value?.ready === true || f.value?.done === true) }
    : evalResult.value;
  return {
    tabId: tab.id,
    url: tab.url,
    title: tab.title,
    value,
    ...(evalResult.error ? { error: evalResult.error } : {}),
    ...(monitorStatus ? { monitorStatus } : {}),
  };
}

async function syncTaskAlarms(tasks, { sessionId } = {}) {
  if (!Array.isArray(tasks)) return;
  let merged = tasks;
  if (typeof sessionId === "string" && sessionId) {
    const existing = await loadCachedTasks();
    const otherSessions = existing.filter((task) => task?.sessionId !== sessionId);
    merged = [...otherSessions, ...tasks];
  }
  activeTasksCache = merged;
  await chrome.storage.local.set?.({ [TASKS_STORAGE_KEY]: merged })?.catch?.(() => {});
  if (!chrome.alarms?.getAll) return;
  try {
    const desired = new Map();
    for (const task of merged) {
      if ((task.status === "waiting" || task.status === "waiting_for_tab") && Number.isFinite(task.nextCheckAt)) {
        // Schedule the Chrome alarm slightly after the host's primary timer so it
        // acts as a sleep/restart backup instead of racing every scheduled check.
        desired.set(`${TASK_ALARM_PREFIX}${task.id}:${task.generation}`, Math.max(Date.now() + 2_500, task.nextCheckAt + 2_500));
      }
    }
    const existing = await chrome.alarms.getAll();
    for (const alarm of existing) {
      if (alarm.name.startsWith(TASK_ALARM_PREFIX) && !desired.has(alarm.name)) {
        await chrome.alarms.clear(alarm.name).catch(() => {});
      }
    }
    for (const [name, when] of desired) {
      chrome.alarms.create(name, { when });
    }
  } catch {
    // Ignore alarms API unavailability in lightweight mock environments.
  }
}

async function loadCachedTasks() {
  if (activeTasksCache.length > 0) return activeTasksCache;
  try {
    const stored = (await chrome.storage.local.get(TASKS_STORAGE_KEY))[TASKS_STORAGE_KEY];
    if (Array.isArray(stored)) activeTasksCache = stored;
  } catch {}
  return activeTasksCache;
}

async function postTaskWake(taskId, generation, reason = "alarm") {
  const config = await readConfig();
  if (!config.paired) return;
  try {
    await fetch(`${config.origin}${BASE_PATH}/task-wake`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", "x-dsh-token": config.token },
      body: JSON.stringify({ taskId, generation, reason }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Reconnect loop will reconcile once bridge is reachable.
  }
}

async function notifyTaskPageEvent(tabId, reason = "page_event") {
  const tasks = await loadCachedTasks();
  for (const task of tasks) {
    if ((task.status === "waiting" || task.status === "waiting_for_tab") && task.tabId === tabId) {
      void postTaskWake(task.id, task.generation, reason);
    }
  }
}

async function requireCommandTarget(args, deadlineAt) {
  if (args?.allowBackground === true && isTabId(args?.tabId)) {
    const binding = await readTarget();
    if (binding?.id === args.tabId) {
      const target = await requireTarget(args.tabId);
      await assertSamePin(target.binding, deadlineAt);
      return target;
    }
    const tasks = await loadCachedTasks();
    const ownedByTask = tasks.some((task) => task.tabId === args.tabId);
    if (ownedByTask) {
      const tab = await chrome.tabs.get(args.tabId).catch(() => null);
      if (!tab) throw new Error("The task tab is closed.");
      if (!isWebTab(tab)) throw new Error("The task tab is not an HTTP(S) page.");
      assertDeadline(deadlineAt);
      return { binding: null, targetState: "ready", tab };
    }
  }
  const target = await requireTarget(args?.tabId);
  await assertSamePin(target.binding, deadlineAt);
  return target;
}

function describeExtension(item) {
  if (!item || typeof item.id !== "string") return null;
  return {
    id: item.id,
    name: item.name ?? item.id,
    version: item.version ?? "",
    enabled: item.enabled === true,
    type: item.type ?? "",
    mayDisable: item.mayDisable === true,
    description: typeof item.description === "string" ? item.description.slice(0, 240) : "",
  };
}

// Manage installed extensions through chrome.management. This is the supported
// path for what the chrome://extensions page does by hand.
async function runExtensionCommand(args) {
  if (!chrome.management?.getAll) throw new Error("The management permission is missing; reload the extension.");
  const action = typeof args.action === "string" ? args.action : "list";
  if (action === "list") {
    const all = await chrome.management.getAll();
    const extensions = all
      .filter((item) => item.type !== "theme" || args.includeThemes === true)
      .map(describeExtension)
      .filter(Boolean)
      .sort((left, right) => left.name.localeCompare(right.name));
    return { action, count: extensions.length, extensions };
  }
  if (action !== "enable" && action !== "disable") throw new Error(`unknown extensions action: ${action}`);
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) throw new Error("Pass the extension id from the list.");
  const current = await chrome.management.get(id).catch(() => null);
  if (!current) throw new Error(`No installed extension has id ${id}.`);
  if (current.mayDisable !== true) throw new Error(`Chrome does not allow changing "${current.name}".`);
  const wanted = action === "enable";
  if (current.enabled !== wanted) await chrome.management.setEnabled(id, wanted);
  const updated = await chrome.management.get(id).catch(() => current);
  return { action, extension: describeExtension(updated) };
}

async function executeCommand(op, args, deadlineAt, remote) {
  assertDeadline(deadlineAt);
  if (op === "status") {
    const target = await getTargetStatus(args.tabId);
    const windows = await chrome.windows.getAll({ populate: false });
    let viewport;
    if (target.targetState === 'ready' && target.tab.active && target.tab.status !== 'loading') {
      viewport = await getViewport(target.tab.id).then(({state}) => viewportSummary(target.tab.id, state)).catch(() => undefined);
    }
    if (target.binding) await assertSamePin(target.binding, deadlineAt);
    return { ...publicTarget(target), protocol: PROTOCOL, windowCount: windows.length,
      version: chrome.runtime.getManifest().version, viewport, mouseMode: mouseModeState(target.tab?.id) };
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

  if (op === "task_check") {
    return await runTaskCheckCommand(args ?? {});
  }

  // Chrome's own pages cannot be scripted, so extension management uses the
  // privileged API instead of driving chrome://extensions.
  if (op === "extensions") return await runExtensionCommand(args ?? {});

  const target = await requireCommandTarget(args, deadlineAt);
  const { tab } = target;
  const allowBackground = args.allowBackground === true;
  if (op === "eval") {
    return await runEvalCommand(tab.id, args);
  }
  if (op === "navigate") {
    if (!isWebUrl(args.url)) throw new Error("Navigation requires an absolute HTTP(S) URL.");
    validateCondition(args.waitFor);
    boundedTime(args.timeoutMs, 5000, 15000);
    return await browserAction(target, deadlineAt, remote, async (action) => {
      await action.show('Opening page…');
      await action.guard(true);
      clearCaptureFor(tab.id);
      const epoch = navigationEpochs.get(tab.id) ?? 0;
      const update = await chrome.tabs.update(tab.id, { url: args.url });
      const loaded = await readiness(tab.id, action, { timeoutMs: args.timeoutMs ?? (args.waitFor ? 5000 : 15000) }, async (live) => {
        // Never match the departing page or accept a child frame's navigation
        // as evidence. A fragment change is valid without a new document ID.
        if ((navigationEpochs.get(tab.id) ?? 0) <= epoch || (live.pendingUrl && live.pendingUrl !== live.url)) return false;
        return !args.waitFor || (await evidence(tab.id, args.waitFor, action)).some(({result}) => result?.match) ? live : null;
      }, args.waitFor ? 'the requested content after navigation' : 'navigation to finish');
      const page = await readAfterAction(tab.id, action);
      return { url: loaded.url ?? update.url ?? args.url, title: loaded.title ?? '', page, snapshot: await takeSnapshot(tab.id, {}, action) };
    }, { allowBackground });
  }
  if (op === "snapshot") {
    validateCondition(args.waitFor);
    if (!args.waitFor && !args.scroll) return await takeSnapshot(tab.id, { maxElements: args.maxElements, selector: args.selector });
    if (!args.waitFor) throw new Error('A snapshot search scroll requires waitFor.');
    return await browserAction(target, deadlineAt, remote, async (action) => {
      await readiness(tab.id, action, args, async () => (await evidence(tab.id, args.waitFor, action, Boolean(args.scroll))).some(({result}) => result?.match), 'the requested snapshot target');
      return await takeSnapshot(tab.id, { maxElements: args.maxElements, selector: args.selector }, action);
    }, { allowBackground });
  }
  if (op === "click") {
    const pointMode = [args.x, args.y, args.captureId, args.coordinateSpace, args.imageWidth, args.imageHeight].some((v) => v !== undefined);
    return await browserAction(target, deadlineAt, remote, (action) => clickAction(target, args, action), { allowBackground: allowBackground && !pointMode });
  }
  if (op === "move") return await browserAction(target, deadlineAt, remote, (action) => moveAction(target, args, action));
  if (op === "type") {
    return await browserAction(target, deadlineAt, remote, async (action) => {
      await action.show('Typing…');
      await action.guard(true);
      clearCaptureFor(tab.id);
      const onlyMain = !args.ref && !args.selector;
      const { rows } = await scanFrames(tab.id, pageType, { ref: args.ref, selector: args.selector, phase: "locate" }, onlyMain, action.check);
      const matched = rows.find(({ result }) => result?.found === true);
      if (matched?.result?.invalid) throw new Error(matched.result.invalid);
      const allMissed = rows.length > 0 && rows.every(({ result }) => result?.found === false);
      if (!matched && allMissed) {
        throw new Error(args.ref ? "Snapshot ref is stale or missing. Take a fresh DOM snapshot." : "element not found");
      }
      const targetFrame = matched ?? rows[0];
      await action.guard(true);
      const { result: payload } = await inject(tab.id, pageType, {
        ref: args.ref, selector: args.selector, text: args.text, submit: args.submit === true, clear: args.clear !== false,
      }, targetFrame);
      if (payload?.rect) {
        const { x, y, width, height } = payload.rect;
        showCursorFeedback(tab.id, action, { x: Math.round(x + width / 2), y: Math.round(y + height / 2), kind: "type", rect: payload.rect }, targetFrame);
      }
      const after = await settleAfterAction(tab.id, tab.url);
      action.check();
      return { ...(payload ?? {}), page: after === null ? null : await readAfterAction(tab.id, action) };
    }, { allowBackground });
  }
  if (op === "scroll") {
    validateCondition(args.waitFor);
    boundedTime(args.timeoutMs, 5000, 15000);
    return await browserAction(target, deadlineAt, remote, async (action) => {
      await action.show('Scrolling…');
      const payload = await readiness(tab.id, action, args, () => scrollOnce(tab.id, args, action, true).then((result) => result.found && result), 'the scroll target');
      if (payload?.point) {
        showCursorFeedback(tab.id, action, { ...payload.point, kind: "scroll", direction: args.direction });
      }
      if (args.waitFor) {
        await readiness(tab.id, action, args, async () => (await evidence(tab.id, args.waitFor, action)).some(({result}) => result?.match), 'the requested content after scrolling');
      } else await sleep(150, action.controller.signal);
      await action.guard();
      const snapshot = await takeSnapshot(tab.id, {}, action);
      return { ...payload, snapshot, page: await readAfterAction(tab.id, action) };
    }, { allowBackground });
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
      signal: AbortSignal.timeout(10_000),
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
    const targetSummary = publicTarget(target);
    const targetKey = JSON.stringify([targetSummary.targetTabId, targetSummary.targetState, targetSummary.tab?.url ?? "", targetSummary.tab?.active ?? false]);
    const needsHello = workerRestartPending || lastHelloAt === 0 || targetKey !== lastHelloKey || (Date.now() - lastHelloAt >= HELLO_REFRESH_MS);
    if (needsHello) {
      const windows = await chrome.windows.getAll({ populate: false }).catch(() => []);
      const hello = await fetch(`${config.origin}${BASE_PATH}/hello`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", "x-dsh-token": config.token },
        body: JSON.stringify({
          ...targetSummary,
          protocol: PROTOCOL,
          version: chrome.runtime.getManifest().version,
          windowCount: windows.length,
          includeTasks: true,
          ...(workerRestartPending ? { workerRestarted: true } : {}),
        }),
        signal: controller.signal,
      });
      if (!hello.ok) throw new Error(`bridge responded ${hello.status}`);
      workerRestartPending = false;
      lastHelloAt = Date.now();
      lastHelloKey = targetKey;
      const helloData = await hello.json().catch(() => ({}));
      lastCommandStatus = helloData?.commandStatus === true;
      if (Array.isArray(helloData?.tasks)) void syncTaskAlarms(helloData.tasks);
    }
    const response = await fetch(`${config.origin}${BASE_PATH}/poll?protocol=${PROTOCOL}`, { redirect: "error", headers: { "x-dsh-token": config.token }, signal: controller.signal });
    if (!response.ok) {
      lastHelloAt = 0;
      throw new Error(`bridge responded ${response.status}`);
    }
    const payload = await response.json();
    if (payload.type !== "command" || controller.signal.aborted) return;
    clearTimeout(timer);
    const remote = lastCommandStatus ? Object.assign(async () => {
      const response = await fetch(`${config.origin}${BASE_PATH}/command-status?id=${encodeURIComponent(payload.id)}`, {
        redirect: 'error', headers: { 'x-dsh-token': config.token }, signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) throw new Error('DSH command status unavailable.');
      return (await response.json()).active === true;
    }, { stop: async () => {
      await fetch(`${config.origin}${BASE_PATH}/command-stop`, {
        method: 'POST', redirect: 'error', headers: { 'x-dsh-token': config.token, 'content-type': 'application/json' },
        body: JSON.stringify({ id: payload.id }), signal: AbortSignal.timeout(1500),
      });
    } }) : undefined;
    try {
      const data = await executeCommand(payload.op, payload.args ?? {}, payload.deadlineAt, remote);
      await postResult(config, payload.id, true, data, undefined);
    } catch (error) {
      await postResult(config, payload.id, false, undefined, error instanceof Error ? error.message : String(error));
    }
  } catch (error) {
    if (error?.name !== "AbortError") lastHelloAt = 0;
    throw error;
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
  workerRestartPending = true;
  void loadCachedTasks().then((tasks) => syncTaskAlarms(tasks));
  void ensurePollLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "dsh-keepalive") {
    void ensurePollLoop();
    return;
  }
  if (alarm.name.startsWith(TASK_ALARM_PREFIX)) {
    const rest = alarm.name.slice(TASK_ALARM_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    const taskId = sep > 0 ? rest.slice(0, sep) : rest;
    const generation = sep > 0 ? Number.parseInt(rest.slice(sep + 1), 10) : undefined;
    void ensurePollLoop();
    void postTaskWake(taskId, Number.isInteger(generation) ? generation : undefined, "alarm");
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (message?.type === 'browser-action-stop') {
    const fromPanel = sender.url === chrome.runtime.getURL("sidepanel.html");
    const targetId = fromPanel
      ? (isTabId(message.tabId) ? message.tabId : browserActions.keys().next().value)
      : sender.tab?.id;
    const action = isTabId(targetId) ? browserActions.get(targetId) : null;
    if ((!fromPanel && sender.frameId !== 0) || !action || (message.actionId && action.actionId !== message.actionId) || action.controller.signal.aborted) {
      sendResponse({ ok: false });
      return false;
    }
    action.controller.abort(new Error('Stopped by the user. Do not continue the browser workflow.'));
    if (mouseMode?.tabId === targetId) {
      pauseAutoMouse(mouseMode);
      void stopMouseMode(mouseMode);
    }
    void action.stopRemote?.().catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  // The pin is an explicit choice in the extension UI, never an agent action.
  if (sender.url !== chrome.runtime.getURL("sidepanel.html")) return false;
  (async () => {
    try {
      if (message?.type === "pair") {
        const origin = String(message.origin ?? "").trim().replace(/\/+$/, "");
        const token = String(message.token ?? "").trim();
        if (!LOCAL_BRIDGE_ORIGIN.test(origin) || token.length < 32) throw new Error("Enter the local bridge URL and token from the DSH pairing file.");
        await chrome.storage.local.set({ origin, token });
        lastHelloAt = 0;
        pollController?.abort();
        void ensurePollLoop();
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === 'mouse-mode-start') {
        if (!isTabId(message.tabId)) throw new Error('Select the active target tab before starting AI mouse.');
        await requireTarget(message.tabId);
        await reconcileAutoMouse();
        sendResponse({ ok: true, mouseMode: mouseModeState(message.tabId) });
        return;
      }
      if (message?.type === 'mouse-mode-stop') {
        mouseModeGeneration++;
        if (mouseMode && (message.tabId === undefined || mouseMode.tabId === message.tabId)) {
          pauseAutoMouse(mouseMode);
          await stopMouseMode(mouseMode);
        }
        sendResponse({ ok: true, mouseMode: mouseModeState(message.tabId) });
        return;
      }
      if (message?.type === 'mouse-mode-status') {
        const target = await readTarget();
        sendResponse({ ok: true, mouseMode: mouseModeState(target?.id) });
        return;
      }
      if (message?.type === "target-list") {
        const [tabs, state] = await Promise.all([chrome.tabs.query({}), getTargetStatus()]);
        const rows = tabs.filter((tab) => isTabId(tab.id))
          .sort((left, right) => left.windowId - right.windowId || left.index - right.index);
        const available = rows.filter(isWebTab).map(describeTab);
        const blockedTabs = rows.filter((tab) => !isWebTab(tab))
          .slice(0, 20)
          .map((tab) => ({ ...describeTab(tab), reason: blockedTabReason(tab.url) }));
        sendResponse({ ok: true, ...publicTarget(state), groupState: targetGroupState(state), tabs: available, blockedTabs, mouseMode: mouseModeState(state.tab?.id), actionActivity: currentActionActivity(state.tab?.id), cursorTheme: await readCursorTheme() });
        void ensurePollLoop();
        return;
      }
      if (message?.type === "target-set") {
        const data = await setTarget(message.tabId);
        // Publish the changed target promptly without creating a second poller.
        lastHelloAt = 0;
        pollController?.abort();
        await reconcileAutoMouse();
        sendResponse({ ok: true, ...data });
        return;
      }
      if (message?.type === "target-activate") {
        await executeCommand("tabs", { action: "activate", tabId: message.tabId });
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === "tasks-sync") {
        await syncTaskAlarms(Array.isArray(message.tasks) ? message.tasks : [], {
          sessionId: typeof message.sessionId === "string" && message.sessionId ? message.sessionId : undefined,
        });
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === "cursor-theme") {
        cursorTheme = normalizeCursorTheme(message.theme);
        await chrome.storage.local.set({ cursorTheme }).catch(() => {});
        // Repaint an already-mounted pinned cursor without waiting for the next action.
        await updatePinnedCursor();
        sendResponse({ ok: true, cursorTheme });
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
void updatePinnedCursor();
void reconcileAutoMouse();
void ensurePollLoop();
