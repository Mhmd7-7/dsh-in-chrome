// DSH's Chrome surface. Sessions, model choices and messages are owned by DSH.
import { applyDomTranslations, createTranslator, resolveUiLanguage } from "./panel/i18n.js";
import { highlightCodeInto, splitCodeFences } from "./panel/markdown.js";
import { CUSTOM_CSS_PRESETS } from "./panel/presets.js";
import { pickerMatches, replacePickerItems, wirePickerSearch } from "./panel/pickers.js";

const BASE_PATH = "/api/dsh/browser-control";
const LOCAL_BRIDGE_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const MAX_PROMPT_CHARS = 16_000;
const STATE_TIMEOUT_MS = 4_000;
const CATALOG_TIMEOUT_MS = 8_000;
const STOP_TIMEOUT_MS = 8_000;
const STOP_CONFIRM_MS = 12_000;
const CHAT_TIMEOUT_MS = 32_000; // The Host normally holds a chat poll for up to 25 seconds.
const ASK_TIMEOUT_MS = 120_000; // Includes tab checks, optional capture, page context and DSH admission.
const SVG_NS = "http://www.w3.org/2000/svg";

const els = Object.fromEntries([
  "log", "empty", "input", "send", "stop", "dot", "statusText", "pairForm", "origin", "token", "save", "pairMsg", "togglePair", "pairStatusBadge", "pairOriginPreview",
  "target", "targetStatus", "activate", "summaryActivate", "session", "newSession", "quickNewSession", "model", "effortRow", "effortPills", "sendStatus", "retrySend",
  "quickTabBtn", "quickModelBtn", "quickTabPopover", "quickTabList", "quickPinActive", "quickModelPopover", "quickModelList", "quickEffortRow", "quickEffortPills",
  "quickTabSearch", "quickModelSearch",
  "showThinking", "thinkingHint",
  "refreshAll", "themePills", "langPills", "cursorThemePills", "copyPairPath", "importPairFile", "pairFileInput", "pairFilePath", "toggleTokenVis",
  "customCssInput", "customCssClear", "customCssUndo", "customCssEnable", "customCssPresets", "customCssCount", "customCssStatus", "customCssBox", "customCssActiveBadge", "customCssOff",
  "readOnlyToggle", "readOnlyBtn", "allowPasswordsToggle", "blockedDomainsInput", "blockedDomainsStatus", "screenshotModeBtn",
  "mouseNotice", "mouseNoticeText", "mouseRestart",
  "openSettings", "closeSettings", "settingsBody", "toggleSettings", "summaryTabDot", "summaryTabText", "summaryTabHost", "summaryTargetState", "summaryModelText", "pinActive", "visionBadge",
  "chatToolbar", "chatCount", "copyChat", "clearChat", "restoreHistory", "quickPrompts", "jumpBottom", "syncStatus",
  "activityBar", "activityText", "activityStop", "charCount", "keyboardHint", "composerHint", "setupAction",
  "composerDestination", "composerSessionTitle",
  "taskCard", "taskStatusBadge", "taskStep", "taskPause", "taskResume", "taskCancel", "taskDismiss",
  "taskWaitingRow", "taskWaitingLabel", "taskWaitingFor", "taskVerifiedRow", "taskVerifiedLabel", "taskLastVerified",
  "taskNextRow", "taskNextLabel", "taskNextCheck", "taskCheckNow",
  "taskIntervalRow", "taskIntervalLabel", "taskIntervalPills", "taskIntervalInput", "taskIntervalSet",
].map((id) => [id, document.getElementById(id)]));

let config = { origin: "", token: "", paired: false };
let bridgeReady = false;
let bridgeIssue = "";
let catalogLoaded = false;
const chats = new Map();
const drafts = new Map();
let chatCursor = null;
let chatEpoch = null;
let chatRequest = null;
let catalogRequest = null;
let chatDelayed = false;
let catalogDelayed = false;
const renderedOptions = new WeakMap();
let effortKey = "";
let effortButtons = [];
let configRevision = 0;
let targetRefresh = 0;
let targetPending = false;
let targetDelayed = false;
let targetError = "";
let target = { tab: null, targetTabId: null, targetState: "unselected", tabs: [] };
let sessions = [];
let models = [];
let sessionId = "";
let modelPending = false;
let newSessionPending = false;
let preferredSessionId = "";
let sendPending = false;
let composingPrompt = false;
let stopPending = false;
const stopConfirmations = new Map();
let pairAwaitingConnection = false;
let statusPending = false;
let settingsCollapsed = true;
let settingsOpenedForPair = false;
let settingsOpener = null;
let setupDestination = "";
let uiTheme = "";
let uiLangPref = "";
let cursorTheme = "orange";
let customCss = "";
let customCssEnabled = true;
let customCssUndoValue = "";
let customCssUndoTimer = null;
let customCssTimer = null;
let showThinking = false;
let screenshotAutoEnabled = true;
let readOnlyMode = false;
let allowPasswordFields = false;
let blockedDomainsText = "";
let blockedDomainsTimer = null;
let lastCatalogRevision = 0;
let lastTasksRevision = 0;
let sseController = null;
let sseActive = false;
let sessionTasks = [];
let taskActionPending = false;
let browserActionActivity = null;
let extensionUpdate = null;
const dismissedTasks = new Map();
let taskCountdownTimer = null;
const liveElements = new Map();
const disclosureNodes = new WeakMap();
let tailThinkingEl = null;
let tailThinkingRows = [];
let tailThinkingHasLive = false;

const currentUiLang = () => resolveUiLanguage(uiLangPref);
const t = createTranslator(currentUiLang);
const isWindowsPlatform = () => /win/i.test(String(globalThis.navigator?.platform || globalThis.navigator?.userAgent || "Windows"));
const defaultPairingPath = () => isWindowsPlatform() ? "%USERPROFILE%\\.dsh\\browser-bridge.json" : "~/.dsh/browser-bridge.json";

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function toggleClass(element, name, force) {
  element?.classList?.toggle(name, Boolean(force));
}

function isRealDom() {
  return typeof document.createTextNode === "function" && typeof document.createElementNS === "function";
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

async function copyText(text) {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

let lastStatusState = "idle";
let lastStatusKey = "statusStarting";
let lastStatusDetail = "";

function setStatus(state, text, detail = text, key = "") {
  lastStatusState = state;
  lastStatusKey = key;
  lastStatusDetail = detail;
  els.dot.className = `dot ${state === "ok" ? "ok" : state === "bad" ? "bad" : ""}`;
  if (els.statusText.textContent !== text) els.statusText.textContent = text;
  els.statusText.title = detail;
  if (els.pairStatusBadge) {
    if (els.pairStatusBadge.textContent !== text) els.pairStatusBadge.textContent = text;
    els.pairStatusBadge.className = `badge ${state === "ok" ? "is-ok" : state === "bad" ? "is-bad" : "text-only"}`;
    els.pairStatusBadge.title = detail;
  }
}

function renderSyncStatus() {
  let text = "";
  if (bridgeReady && (catalogDelayed || chatDelayed)) {
    text = catalogDelayed && chatDelayed ? t("syncBothDelayed")
      : chatDelayed ? t("syncReplyDelayed")
        : t("syncCatalogDelayed");
  }
  // An unpacked extension keeps running its loaded build until Chrome reloads it.
  if (!text && extensionUpdate) {
    text = t("syncExtUpdate", { loaded: extensionUpdate.loaded, onDisk: extensionUpdate.onDisk });
  }
  if (els.syncStatus.textContent !== text) els.syncStatus.textContent = text;
}

function setSendStatus(text, isError = false) {
  if (els.sendStatus.textContent !== text) els.sendStatus.textContent = text;
  toggleClass(els.sendStatus, "is-error", isError && Boolean(text));
}

function setPairMsg(text, isError = false) {
  if (els.pairMsg.textContent !== text) els.pairMsg.textContent = text;
  toggleClass(els.pairMsg, "is-error", isError && Boolean(text));
}

function bridgeUnavailable(state, text, key = "") {
  bridgeReady = false;
  extensionUpdate = null;
  bridgeIssue = state === "bad" ? text : "";
  setStatus(state, bridgeIssue ? t("statusDisconnected") : text, text, bridgeIssue ? "statusDisconnected" : key);
  if (pairAwaitingConnection) {
    setPairMsg(bridgeIssue || t("pairSavedWaiting"), Boolean(bridgeIssue));
  }
  updateComposer();
}

function renderPairToggleLabel() {
  if (els.pairOriginPreview) {
    const preview = config.paired && config.origin
      ? config.origin.replace(/^https?:\/\//, "")
      : t("bridgeNotConfigured");
    if (els.pairOriginPreview.textContent !== preview) els.pairOriginPreview.textContent = preview;
  }
  if (!els.togglePair) return;
  const open = !els.pairForm.hidden;
  const label = open ? t("hide") : (config.paired ? t("edit") : t("configure"));
  if (els.togglePair.textContent !== label) els.togglePair.textContent = label;
  els.togglePair.setAttribute("aria-expanded", String(open));
}

function closeQuickPopovers({ restoreFocus = false } = {}) {
  const tabOpen = els.quickTabPopover && !els.quickTabPopover.hidden;
  const modelOpen = els.quickModelPopover && !els.quickModelPopover.hidden;
  if (els.quickTabPopover) els.quickTabPopover.hidden = true;
  if (els.quickModelPopover) els.quickModelPopover.hidden = true;
  els.quickTabBtn?.setAttribute?.("aria-expanded", "false");
  els.quickModelBtn?.setAttribute?.("aria-expanded", "false");
  if (restoreFocus) {
    if (tabOpen) els.quickTabBtn?.focus?.();
    else if (modelOpen) els.quickModelBtn?.focus?.();
  }
}

function renderQuickTabPopover() {
  if (!els.quickTabList || els.quickTabPopover?.hidden) return;
  const query = els.quickTabSearch.value.trim();
  const matches = pickerMatches(query);
  const matchTab = item => matches(titleOf(item), hostOf(item.url));
  const tabs = (target.tabs ?? []).filter(matchTab);
  const blocked = (target.blockedTabs ?? []).filter(matchTab);
  const items = [];
  if (tabs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "quick-popover-empty";
    empty.textContent = t(query ? "noMatchingTabs" : "quickPickerNoTabs");
    if (!query || !blocked.length) items.push(empty);
  } else {
    for (const item of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `quick-popover-item${item.id === target.targetTabId ? " active" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(item.id === target.targetTabId));
      btn.setAttribute("data-tab-id", String(item.id));
      const main = document.createElement("span");
      main.className = "quick-popover-item-main";
      main.textContent = titleOf(item);
      const sub = document.createElement("span");
      sub.className = "quick-popover-item-sub";
      const host = hostOf(item.url);
      sub.textContent = `${host || ""}${item.active ? t("activeSuffix") : ""}`;
      btn.append(main, sub);
      items.push(btn);
    }
  }
  if (blocked.length > 0) {
    const heading = document.createElement("div");
    heading.className = "quick-popover-heading";
    heading.textContent = t("quickPickerBlockedHeading");
    items.push(heading);
    for (const item of (query ? blocked : blocked.slice(0, 6))) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quick-popover-item";
      btn.disabled = true;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", "false");
      const main = document.createElement("span");
      main.className = "quick-popover-item-main";
      main.textContent = `${titleOf(item)} — ${item.reason}`;
      btn.append(main);
      items.push(btn);
    }
  }
  replacePickerItems(els.quickTabList, items, "data-tab-id", els.quickTabSearch);
  if (els.quickPinActive) els.quickPinActive.hidden = els.pinActive?.hidden === true;
}

function renderQuickModelPopover() {
  if (!els.quickModelList || els.quickModelPopover?.hidden) return;
  const session = currentSession();
  const selectedModel = currentModel();
  const selectedKey = session?.selection ? modelKey(session.selection) : "";
  const busy = Boolean(session?.busy || (sessionId && chats.get(sessionId)?.pending));
  const locked = !bridgeReady || catalogDelayed || !session || busy || modelPending || sendPending || stopPending;

  const efforts = effortsOf(selectedModel);
  const currentEffort = activeEffortOf(selectedModel)?.id ?? "";
  if (els.quickEffortRow && els.quickEffortPills) {
    els.quickEffortRow.hidden = efforts.length === 0;
    replacePickerItems(els.quickEffortPills, efforts.map((effort) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `effort-pill${effort.id === currentEffort ? " active" : ""}`;
      btn.textContent = effort.name || effort.id;
      btn.setAttribute("data-effort", effort.id);
      btn.setAttribute("aria-pressed", String(effort.id === currentEffort));
      btn.disabled = locked;
      return btn;
    }), "data-effort", els.quickModelSearch);
  }

  const items = [];
  const query = els.quickModelSearch.value.trim();
  const matches = pickerMatches(query);
  const filtered = models.filter(item => matches(item.model, item.label, item.provider, item.providerLabel));
  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "quick-popover-empty";
    empty.textContent = t(query ? "noMatchingModels" : "quickPickerNoModels");
    items.push(empty);
  } else {
    for (const item of filtered) {
      const key = modelKey(item);
      const active = key === selectedKey;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `quick-popover-item${active ? " active" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(active));
      btn.setAttribute("data-model-key", key);
      btn.disabled = locked;
      const main = document.createElement("span");
      main.className = "quick-popover-item-main";
      main.textContent = item.label || item.model;
      const sub = document.createElement("span");
      sub.className = "quick-popover-item-sub";
      sub.textContent = [item.providerLabel || item.provider, item.vision ? t("visionBadge") : ""].filter(Boolean).join(" · ");
      btn.append(main, sub);
      items.push(btn);
    }
  }
  replacePickerItems(els.quickModelList, items, "data-model-key", els.quickModelSearch);
}

function toggleQuickPopover(kind) {
  const isTab = kind === "tab";
  const targetPopover = isTab ? els.quickTabPopover : els.quickModelPopover;
  const targetBtn = isTab ? els.quickTabBtn : els.quickModelBtn;
  if (!targetPopover) return;
  const willOpen = targetPopover.hidden;
  closeQuickPopovers();
  if (!willOpen) return;
  if (!settingsCollapsed) {
    settingsCollapsed = true;
    renderDrawers();
  }
  targetPopover.hidden = false;
  targetBtn?.setAttribute?.("aria-expanded", "true");
  const search = isTab ? els.quickTabSearch : els.quickModelSearch;
  search.value = "";
  if (isTab) renderQuickTabPopover();
  else renderQuickModelPopover();
  (isTab ? els.quickTabList : els.quickModelList).scrollTop = 0;
  search.focus();
}

function renderDrawers() {
  const settingsOpen = !settingsCollapsed;
  if (settingsOpen) closeQuickPopovers();
  els.settingsBody.hidden = !settingsOpen;
  els.toggleSettings?.setAttribute("aria-expanded", String(settingsOpen));
  els.openSettings?.setAttribute("aria-expanded", String(settingsOpen));
  renderPairToggleLabel();
}

function setTokenVisible(visible) {
  els.token.type = visible ? "text" : "password";
  els.toggleTokenVis.setAttribute("aria-pressed", String(visible));
  els.toggleTokenVis.setAttribute("aria-label", visible ? "Hide token" : "Show token");
}

function setPairOpen(open, { focusToggle = true, autoCloseSettings = false } = {}) {
  const returnFocus = !open && focusToggle && els.pairForm.contains?.(document.activeElement);
  els.pairForm.hidden = !open;
  if (open) {
    if (settingsCollapsed) {
      settingsCollapsed = false;
      settingsOpenedForPair = true;
    }
    els.token.placeholder = config.paired ? "Paste a new token to replace the saved one" : "Paste hex token or bridge JSON";
  } else {
    els.token.value = "";
    setTokenVisible(false);
    pairAwaitingConnection = false;
    setPairMsg("");
    if (autoCloseSettings && settingsOpenedForPair) {
      settingsCollapsed = true;
      settingsOpenedForPair = false;
    }
  }
  renderDrawers();
  if (open) els.pairForm.scrollIntoView?.({ block: "nearest" });
  if (returnFocus && !els.settingsBody.hidden) els.togglePair?.focus?.();
}

function setSettingsCollapsed(collapsed) {
  settingsCollapsed = collapsed;
  if (collapsed) {
    settingsOpenedForPair = false;
    if (!els.pairForm.hidden) {
      els.pairForm.hidden = true;
      els.token.value = "";
      setTokenVisible(false);
      pairAwaitingConnection = false;
      setPairMsg("");
    }
  }
  renderDrawers();
}

// Thinking rows stay in the transcript; this only controls what is drawn.
function setShowThinking(enabled) {
  const next = enabled === true;
  const changed = next !== showThinking;
  showThinking = next;
  if (els.showThinking) els.showThinking.checked = next;
  if (changed) {
    renderChat();
    updateChatToolbar();
  }
}

function visibleRows(rows) {
  return showThinking ? rows : rows.filter((row) => row.kind !== "thinking");
}

function openSetupDestination() {
  if (!setupDestination) return;
  if (setupDestination === "pair") {
    setPairOpen(true);
    els.token.focus?.();
    return;
  }
  settingsOpenedForPair = false;
  setSettingsCollapsed(false);
  const field = els[setupDestination];
  const fallback = els.openSettings || els.toggleSettings;
  (field.disabled ? fallback : field).focus?.();
}

function applyTheme(theme) {
  uiTheme = theme === "dark" || theme === "light" ? theme : "";
  const root = document.documentElement;
  if (root) {
    if (uiTheme) root.setAttribute("data-theme", uiTheme);
    else root.removeAttribute?.("data-theme");
  }
  for (const button of els.themePills?.querySelectorAll?.(".theme-pill") ?? []) {
    const choice = button.getAttribute("data-theme-choice") ?? "";
    const active = choice === uiTheme;
    toggleClass(button, "active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function normalizeCursorTheme(value) {
  return value === "orange" || value === "blue" ? value : "orange";
}

const CUSTOM_CSS_LIMIT = 20_000;

function customCssElement() {
  let style = document.getElementById?.("dshCustomCss");
  if (!style) {
    style = document.createElement("style");
    style.id = "dshCustomCss";
    (document.head ?? document.documentElement)?.append?.(style);
  }
  return style;
}

// Panel-only stylesheet. CSS is inert data, so it cannot run script; the
// recovery pill at the corner clears it if a rule hides the panel's own UI.
function updateCustomCssCount(value = customCss) {
  if (!els.customCssCount) return;
  const len = typeof value === "string" ? value.length : 0;
  els.customCssCount.textContent = `${len.toLocaleString()} / ${CUSTOM_CSS_LIMIT.toLocaleString()}`;
  toggleClass(els.customCssCount, "over", len > CUSTOM_CSS_LIMIT);
}

function applyCustomCss(css) {
  customCss = typeof css === "string" ? css : "";
  const hasCss = customCss.trim() !== "";
  const active = hasCss && customCssEnabled;
  const style = customCssElement();
  const effectiveCss = active ? customCss : "";
  if (style && style.textContent !== effectiveCss) style.textContent = effectiveCss;
  if (els.customCssActiveBadge) {
    els.customCssActiveBadge.hidden = !hasCss;
    els.customCssActiveBadge.textContent = active ? t("customCssActive") : t("customCssPaused");
  }
  if (els.customCssOff) els.customCssOff.hidden = !active;
  if (els.customCssEnable) els.customCssEnable.hidden = !(hasCss && !customCssEnabled);
  if (els.customCssInput && document.activeElement !== els.customCssInput && els.customCssInput.value !== customCss) {
    els.customCssInput.value = customCss;
  }
  updateCustomCssCount(customCss);
  return active;
}

function setCustomCssStatus(text) {
  if (els.customCssStatus && els.customCssStatus.textContent !== text) els.customCssStatus.textContent = text;
}

async function saveCustomCss() {
  try {
    await chrome.storage?.local?.set?.({ customCss, customCssEnabled });
  } catch {
    setCustomCssStatus(t("customCssSaveFailed"));
    return;
  }
  if (!customCss.trim()) setCustomCssStatus("");
  else setCustomCssStatus(customCssEnabled ? t("saved") : t("pausedCssStatus"));
}

function commitCustomCss(raw) {
  const text = typeof raw === "string" ? raw : "";
  updateCustomCssCount(text);
  if (text.length > CUSTOM_CSS_LIMIT) {
    setCustomCssStatus(t("customCssTooLong", { max: CUSTOM_CSS_LIMIT.toLocaleString() }));
    return false;
  }
  if (text.trim()) customCssEnabled = true;
  applyCustomCss(text);
  return true;
}

function queueCustomCssSave() {
  clearTimeout(customCssTimer);
  customCssTimer = setTimeout(() => {
    customCssTimer = null;
    void saveCustomCss();
  }, 400);
}

function applyLanguage(pref, { save = false, rerender = true } = {}) {
  uiLangPref = pref === "en" || pref === "ar" ? pref : "";
  const lang = currentUiLang();
  for (const button of els.langPills?.querySelectorAll?.(".lang-pill") ?? []) {
    const active = (button.getAttribute("data-lang-choice") ?? "") === uiLangPref;
    toggleClass(button, "active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  applyDomTranslations(document, lang, t);
  if (els.pairFilePath) els.pairFilePath.textContent = defaultPairingPath();
  if (lastStatusKey) setStatus(lastStatusState, t(lastStatusKey), lastStatusDetail || t(lastStatusKey), lastStatusKey);
  applyScreenshotMode(screenshotAutoEnabled);
  applyReadOnlyMode(readOnlyMode);
  if (rerender) {
    renderPairToggleLabel();
    renderTarget();
    renderCatalog();
    renderTaskCard();
    renderChat();
    renderSyncStatus();
  }
  if (save) void chrome.storage?.local?.set?.({ uiLang: uiLangPref })?.catch?.(() => {});
}

function applyScreenshotMode(enabled, { save = false } = {}) {
  screenshotAutoEnabled = enabled !== false;
  if (els.screenshotModeBtn) {
    toggleClass(els.screenshotModeBtn, "active", screenshotAutoEnabled);
    els.screenshotModeBtn.setAttribute?.("aria-pressed", String(screenshotAutoEnabled));
    els.screenshotModeBtn.textContent = screenshotAutoEnabled ? t("screenshotAuto") : t("screenshotOff");
  }
  if (save) void chrome.storage?.local?.set?.({ screenshotAuto: screenshotAutoEnabled })?.catch?.(() => {});
}

function applyReadOnlyMode(enabled, { save = false } = {}) {
  readOnlyMode = enabled === true;
  if (els.readOnlyToggle) els.readOnlyToggle.checked = readOnlyMode;
  if (els.readOnlyBtn) {
    toggleClass(els.readOnlyBtn, "active", readOnlyMode);
    toggleClass(els.readOnlyBtn, "is-warn", readOnlyMode);
    els.readOnlyBtn.setAttribute?.("aria-pressed", String(readOnlyMode));
  }
  if (save) void chrome.storage?.local?.set?.({ readOnlyMode })?.catch?.(() => {});
}

async function saveSafetyPreferences() {
  const domains = blockedDomainsText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  try {
    const res = await runtime({ type: "safety-preferences", blockedDomains: domains, allowPasswordFields });
    const count = Array.isArray(res?.blockedDomains) ? res.blockedDomains.length : domains.length;
    if (els.blockedDomainsStatus) {
      els.blockedDomainsStatus.textContent = count > 0
        ? t("domainsSaved", { n: count, s: count === 1 ? "" : "s" })
        : t("domainsCleared");
    }
    void refreshTarget();
  } catch {
    await chrome.storage?.local?.set?.({ blockedDomains: domains, allowPasswordFields })?.catch?.(() => {});
  }
}

// Two AI-mouse looks: the amber plane with a black beak, or the blue plane with a
// pale beak. Only the panel stores this; the worker repaints the live cursor.
function applyCursorTheme(theme, { save = false } = {}) {
  cursorTheme = normalizeCursorTheme(theme);
  for (const button of els.cursorThemePills?.querySelectorAll?.(".cursor-theme-pill") ?? []) {
    const active = button.getAttribute("data-cursor-theme") === cursorTheme;
    toggleClass(button, "active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (save) void chrome.storage?.local?.set?.({ cursorTheme })?.catch?.(() => {});
}

function tryParseBridgeJson(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.origin === "string" && typeof parsed?.token === "string") {
      return { origin: parsed.origin.trim().replace(/\/+$/, ""), token: parsed.token.trim() };
    }
  } catch {
    return null;
  }
  return null;
}

function applyPastedBridgeJson(raw) {
  const parsed = tryParseBridgeJson(raw);
  if (!parsed) return false;
  pairAwaitingConnection = false;
  els.origin.value = parsed.origin;
  els.token.value = parsed.token;
  setPairMsg("Parsed bridge URL and token from JSON.");
  return true;
}

async function loadConfig() {
  // Direction is fixed to Auto by the panel markup. Ignore legacy manual choices.
  const stored = await chrome.storage.local.get([
    "origin", "token", "uiTheme", "uiLang", "settingsCollapsed", "showThinking",
    "cursorTheme", "customCss", "customCssEnabled", "screenshotAuto", "readOnlyMode",
    "allowPasswordFields", "blockedDomains",
  ]);
  const {
    origin, token, uiTheme: savedTheme, uiLang: savedLang, settingsCollapsed: savedCollapsed,
    showThinking: savedThinking, cursorTheme: savedCursorTheme, customCss: savedCustomCss,
    customCssEnabled: savedCssEnabled, screenshotAuto: savedShotAuto, readOnlyMode: savedReadOnly,
    allowPasswordFields: savedAllowPwd, blockedDomains: savedDomains,
  } = stored;
  const nextOrigin = typeof origin === "string" ? origin.replace(/\/+$/, "") : "";
  const nextToken = typeof token === "string" ? token : "";
  config = { origin: nextOrigin, token: nextToken, paired: LOCAL_BRIDGE_ORIGIN.test(nextOrigin) && nextToken.length >= 32 };
  els.origin.value = config.origin || "http://127.0.0.1:45917";
  if (els.pairFilePath) els.pairFilePath.textContent = defaultPairingPath();
  applyTheme(savedTheme === "dark" || savedTheme === "light" ? savedTheme : "");
  applyCursorTheme(savedCursorTheme);
  customCssEnabled = savedCssEnabled !== false;
  applyCustomCss(typeof savedCustomCss === "string" ? savedCustomCss : "");
  applyScreenshotMode(savedShotAuto !== false);
  applyReadOnlyMode(savedReadOnly === true);
  allowPasswordFields = savedAllowPwd === true;
  if (els.allowPasswordsToggle) els.allowPasswordsToggle.checked = allowPasswordFields;
  if (Array.isArray(savedDomains)) {
    blockedDomainsText = savedDomains.join("\n");
    if (els.blockedDomainsInput) els.blockedDomainsInput.value = blockedDomainsText;
  }
  applyLanguage(savedLang === "en" || savedLang === "ar" ? savedLang : "", { rerender: false });
  if (typeof savedCollapsed === "boolean") setSettingsCollapsed(savedCollapsed);
  else renderDrawers();
  setShowThinking(savedThinking === true);
}

function cleanTokenInput(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  const kv = text.match(/^"?token"?\s*:\s*"?([0-9a-f]{32,})"?\s*,?$/i);
  if (kv) return kv[1];
  return text.replace(/^["']|["'],?$/g, "").trim();
}

async function savePair() {
  if (els.save.disabled) return;
  if (sendPending) {
    setPairMsg("Wait until DSH receives the pending message before changing the pairing.", true);
    return;
  }
  const parsedToken = tryParseBridgeJson(els.token.value);
  const parsedOrigin = tryParseBridgeJson(els.origin.value);
  const parsed = parsedToken || parsedOrigin;
  if (parsed) {
    els.origin.value = parsed.origin;
    els.token.value = parsed.token;
  }
  const origin = els.origin.value.trim().replace(/^["']|["'],?$/g, "").replace(/\/+$/, "");
  const enteredToken = cleanTokenInput(els.token.value);
  const token = enteredToken || (config.paired ? config.token : "");
  if (!LOCAL_BRIDGE_ORIGIN.test(origin)) {
    setPairMsg("Use an http://127.0.0.1:<port> URL.", true);
    return;
  }
  if (token.length < 32) {
    setPairMsg("Enter the token from the DSH pairing file.", true);
    return;
  }
  pairAwaitingConnection = false;
  if (els.pairForm.contains(document.activeElement)) els.togglePair.focus();
  els.save.disabled = els.origin.disabled = els.token.disabled = els.toggleTokenVis.disabled = true;
  setPairMsg("Connecting to the local DSH bridge…");
  updateComposer();
  try {
    await runtime({ type: "pair", origin, token });
    if (!config.paired || config.origin !== origin || config.token !== token) {
      ++configRevision;
      stopSseStream();
      chatRequest?.abort();
      catalogRequest?.abort();
      chats.clear();
      liveElements.clear();
      tailThinkingEl = null;
      tailThinkingRows = [];
      tailThinkingHasLive = false;
      stopConfirmations.clear();
      dismissedTasks.clear();
      chatCursor = null;
      chatEpoch = null;
      lastCatalogRevision = lastTasksRevision = 0;
      chatDelayed = catalogDelayed = catalogLoaded = false;
      sessions = [];
      models = [];
      sessionTasks = [];
      browserActionActivity = null;
      sessionId = "";
      preferredSessionId = "";
      drafts.clear();
      composingPrompt = false;
      els.input.value = "";
      autoResizeInput();
      setSendStatus("");
      bridgeUnavailable("idle", "Connecting…");
      renderChat();
      renderTaskCard();
      renderCatalog();
    }
    config = { origin, token, paired: true };
    renderPairToggleLabel();
    els.origin.value = origin;
    els.token.value = "";
    setTokenVisible(false);
    els.token.placeholder = "Paste a new token to replace the saved one";
    pairAwaitingConnection = !els.pairForm.hidden;
    setPairMsg("Settings saved. Waiting for Chrome to connect to DSH…");
  } catch (error) {
    setPairMsg(messageOf(error), true);
  } finally {
    els.save.disabled = els.origin.disabled = els.token.disabled = els.toggleTokenVis.disabled = false;
    updateComposer();
  }
  void refreshBridge();
}

async function runtime(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (result?.ok !== true) throw new Error(result?.error ?? "The extension worker did not respond.");
  return result;
}

async function api(path, { body, signal, timeoutMs } = {}) {
  if (!config.paired) throw new Error("Pair the side panel with DSH first.");
  if (timeoutMs !== undefined) {
    const deadline = AbortSignal.timeout(timeoutMs);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  const headers = { "x-dsh-token": config.token };
  if (body !== undefined) headers["content-type"] = "application/json";
  let response;
  try {
    response = await fetch(`${config.origin}${BASE_PATH}${path}`, {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", cache: "no-store", signal,
    });
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
    throw new Error(`Could not reach DSH bridge at ${config.origin}. Make sure DSH is running.`);
  }
  const result = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (response.status === 401 || response.status === 403) throw new Error("Pairing token rejected. Re-import browser-bridge.json and pair again.");
  if (!response.ok || result?.ok !== true) throw new Error(result?.error ?? `Bridge error (${response.status}).`);
  return result;
}

function renderOptions(select, choices, selected) {
  // Rebuilding identical options can interrupt an open native dropdown.
  const key = JSON.stringify(choices);
  if (renderedOptions.get(select) !== key) {
    select.replaceChildren(...choices.map(([value, label, disabled = false]) => {
      const item = document.createElement("option");
      item.value = value;
      item.textContent = label;
      item.disabled = disabled;
      return item;
    }));
    renderedOptions.set(select, key);
  }
  if (select.value !== selected) select.value = selected;
}

function titleOf(tab) {
  return tab?.title?.trim() || tab?.url || t("untitledTab");
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function renderSummary() {
  const { tab, targetState } = target;
  const session = currentSession();
  const destination = session ? (session.title?.trim() || t("untitledConversation")) : "";
  els.composerDestination.hidden = !session;
  els.composerSessionTitle.textContent = destination;
  els.composerSessionTitle.title = destination;

  const host = targetState === "ready" ? hostOf(tab?.url) : "";
  const tabLabel = targetState === "ready" ? (tab?.title?.trim() || host || t("untitledTab")) : ({
    closed: t("tabClosed"),
    unsupported: t("unsupportedTab"),
  })[targetState] || t("noTabPinned");
  els.summaryTabHost.textContent = host;
  els.summaryTabHost.hidden = !host || tabLabel === host;
  els.summaryTabText.textContent = tabLabel;
  els.summaryTabText.title = host && !tabLabel.includes(host) ? `${tabLabel} — ${host}` : tabLabel;
  const pinStatus = targetDelayed ? t("checkingTarget")
    : targetState === "ready" ? (tab?.active ? t("pinned") : t("pinnedBackground"))
    : "";
  els.summaryTargetState.hidden = !pinStatus;
  els.summaryTargetState.textContent = pinStatus;
  els.summaryTabDot.className = `pill-dot ${targetDelayed ? "" : targetState === "ready" ? "ready" : targetState === "unselected" ? "" : "bad"}`;

  const model = currentModel();
  const effort = activeEffortOf(model);
  const base = model?.label || model?.model || session?.selection?.model || t("noModel");
  const modelLabel = effort ? `${base} · ${effort.name || effort.id}` : base;
  els.summaryModelText.textContent = modelLabel;
  els.summaryModelText.title = modelLabel;
}

function renderTarget() {
  const { tab, targetTabId, targetState, tabs, groupState } = target;
  const blocked = Array.isArray(target.blockedTabs) ? target.blockedTabs : [];
  const selected = targetTabId === null ? "" : String(targetTabId);
  const heading = targetState === "closed" ? t("pinnedTabClosed") : t("pinnedTabUnavailable");
  const choices = [["", t("chooseTab"), true]];
  if (selected && !tabs.some((item) => item.id === targetTabId)) {
    choices.push([selected, `${targetState === "ready" ? titleOf(tab) : heading} [${selected}]`, true]);
  }
  for (const item of tabs) {
    const host = hostOf(item.url);
    const domainSuffix = host && !titleOf(item).includes(host) ? ` (${host})` : "";
    const suffix = `${domainSuffix} [${item.id}]${item.active ? t("activeSuffix") : ""}`;
    choices.push([String(item.id), `${titleOf(item)}${suffix}`]);
  }
  // Chrome's own pages cannot be scripted, so they are listed but cannot be pinned.
  for (const item of blocked) {
    const suffix = item.active ? t("activeSuffix") : "";
    choices.push([`blocked:${item.id}`, `${titleOf(item)} — ${item.reason} [${item.id}]${suffix}`, true]);
  }
  renderOptions(els.target, choices, selected);
  const groupHint = ({
    dsh: t("groupDsh"),
    existing: t("groupExisting"),
    pinned: t("groupPinned"),
    split: t("groupSplit"),
    unavailable: t("groupUnavailable"),
  })[groupState] || "";
  const blockedActive = blocked.find((item) => item.active);
  const status = targetError || (targetDelayed ? t("targetRetrying") : ({
    ready: t("targetLabel", { title: titleOf(tab), group: groupHint }),
    closed: t("targetClosedMsg"),
    unsupported: t("targetUnsupportedMsg"),
    unselected: tabs.length
      ? (blockedActive ? t("targetBlockedHere", { reason: blockedActive.reason }) : t("targetChooseMsg"))
      : blockedActive
        ? t("targetBlockedHere", { reason: blockedActive.reason })
        : t("targetOpenWebMsg"),
  })[targetState]);
  if (els.targetStatus.textContent !== status) els.targetStatus.textContent = status;
  toggleClass(els.targetStatus, "is-error", Boolean(targetError || targetDelayed || targetState === "closed" || targetState === "unsupported"));
  els.targetStatus.title = targetState === "ready" ? tab.url : "";
  els.activate.hidden = targetDelayed || targetState !== "ready" || tab.active;
  if (els.summaryActivate) els.summaryActivate.hidden = els.activate.hidden;
  if (els.mouseNotice && els.mouseNoticeText) {
    const mm = target.mouseMode;
    const notice = mm?.needsStop
      ? (mm.warning || t("mouseCleanupNotice"))
      : (typeof mm?.warning === "string" && mm.warning ? mm.warning : "");
    els.mouseNotice.hidden = !notice || targetState !== "ready";
    if (notice) els.mouseNoticeText.textContent = notice;
    if (els.mouseRestart) els.mouseRestart.hidden = !notice || targetState !== "ready" || !tab?.active;
  }
  const activeWebTabs = tabs.filter((item) => item.active);
  const singleAlreadyPinned = activeWebTabs.length === 1 && activeWebTabs[0].id === targetTabId;
  els.pinActive.hidden = activeWebTabs.length === 0 || singleAlreadyPinned;
  renderSummary();
  renderQuickTabPopover();
  updateComposer();
}

async function refreshTarget({ afterUpdate = false, operationError = "" } = {}) {
  if (targetPending && !afterUpdate) return;
  const generation = ++targetRefresh;
  try {
    const result = await runtime({ type: "target-list" });
    if (generation !== targetRefresh) return;
    target = result;
    if ("actionActivity" in result) browserActionActivity = result.actionActivity ?? null;
    if ("cursorTheme" in result && normalizeCursorTheme(result.cursorTheme) !== cursorTheme) applyCursorTheme(result.cursorTheme, { save: true });
    targetDelayed = false;
    targetError = operationError;
    renderTarget();
  } catch {
    if (generation !== targetRefresh) return;
    // Keep the last confirmed identity on screen, but don't use it until revalidated.
    targetDelayed = true;
    targetError = operationError;
    renderTarget();
  }
}

async function pinCurrentActiveTab() {
  if (targetPending || sendPending || els.save.disabled) return;
  try {
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    const blockedActive = (Array.isArray(target.blockedTabs) ? target.blockedTabs : []).find((item) => item.id === current?.id);
    if (!current || blockedActive) {
      throw new Error(blockedActive
        ? `${blockedActive.reason}. Open a website in this tab first.`
        : "Open a web page in this Chrome window, or choose a tab from the list.");
    }
    if (!target.tabs.some((item) => item.id === current.id)) {
      throw new Error("Open a web page in this Chrome window, or choose a tab from the list.");
    }
    if (current.id !== target.targetTabId) await updateTarget("target-set", current.id);
  } catch (error) {
    targetError = messageOf(error);
    renderTarget();
  }
}

// First open with nothing pinned: adopt the tab the user is already on.
// An existing pin is never replaced by whatever tab becomes active later.
async function autoPinActiveTab() {
  if (target.targetTabId || target.targetState !== "unselected") return;
  if (targetPending || sendPending || els.save.disabled) return;
  let current = null;
  try {
    [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return;
  }
  if (!current || !Number.isSafeInteger(current.id)) return;
  if (!target.tabs.some((item) => item.id === current.id)) return;
  await updateTarget("target-set", current.id);
}

function prepareTargetPanel(tabId) {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return;
  chrome.sidePanel?.setOptions?.({ tabId, path: "sidepanel.html", enabled: true })?.catch?.(() => {});
  chrome.sidePanel?.open?.({ tabId })?.catch?.(() => {});
}

async function updateTarget(type, tabId) {
  if (targetPending || sendPending || els.save.disabled || !Number.isSafeInteger(tabId) || tabId < 0) return;
  // Chrome's own pages cannot be scripted; refuse them with the reason.
  const blockedEntry = (Array.isArray(target.blockedTabs) ? target.blockedTabs : []).find((item) => item.id === tabId);
  if (blockedEntry) {
    targetError = `${blockedEntry.reason}. Open a website in this tab first.`;
    renderTarget();
    return;
  }
  if (type === "target-set" || type === "target-activate") prepareTargetPanel(tabId);
  const focused = document.activeElement;
  if (focused === els.activate || focused === els.pinActive || focused === els.target) els.toggleSettings.focus?.();
  ++targetRefresh;
  targetPending = true;
  targetError = "";
  updateComposer();
  let failure = "";
  try {
    const result = await runtime({ type, tabId });
    if (type === "target-set") {
      // Keep the newly confirmed selection even if the following inventory refresh fails.
      target = { ...target, ...result };
    }
  } catch (error) {
    failure = messageOf(error);
  } finally {
    await refreshTarget({ afterUpdate: true, operationError: failure });
    targetPending = false;
    updateComposer();
  }
}

function currentSession() {
  return sessions.find((session) => session.id === sessionId);
}

function modelKey(model) {
  return JSON.stringify([model.provider, model.model]);
}

function currentModel() {
  const selection = currentSession()?.selection;
  return selection && models.find((model) => modelKey(model) === modelKey(selection));
}

function effortsOf(model) {
  return Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : [];
}

function activeEffortOf(model, selection = currentSession()?.selection) {
  const list = effortsOf(model);
  if (!list.length) return null;
  const explicit = selection?.reasoningEffort;
  if (explicit) {
    return list.find((item) => item.id === explicit) ?? { id: explicit, name: explicit };
  }
  const fallback = model?.reasoning?.defaultEffort;
  return (fallback && list.find((item) => item.id === fallback)) || list[0] || null;
}

function renderEffort() {
  if (!els.effortRow || !els.effortPills) return;
  const session = currentSession();
  const model = currentModel();
  const efforts = effortsOf(model);
  els.effortRow.hidden = efforts.length === 0;
  const defaultId = model?.reasoning?.defaultEffort;
  const choices = efforts.map(({ id, name, description }) => [id, name || id,
    `${description || name || id}${id === defaultId ? " (default)" : ""}`]);
  const key = JSON.stringify(choices);
  if (key !== effortKey) {
    effortButtons = choices.map(([id, label, title]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.setAttribute("data-effort", id);
      return button;
    });
    els.effortPills.replaceChildren(...effortButtons);
    effortKey = key;
  }
  const busy = Boolean(session?.busy || (sessionId && chats.get(sessionId)?.pending));
  const disabled = !bridgeReady || catalogDelayed || !session || busy || sendPending || modelPending || newSessionPending || stopPending;
  const active = activeEffortOf(model, session?.selection);
  effortButtons.forEach((button, i) => {
    const isActive = active?.id === efforts[i].id;
    const className = `effort-pill${isActive ? " active" : ""}`;
    if (button.className !== className) {
      button.className = className;
      button.setAttribute("aria-pressed", String(isActive));
    }
    if (button.disabled !== disabled) button.disabled = disabled;
  });
}

function activeChat(id = sessionId) {
  if (!chats.has(id)) chats.set(id, { after: chatCursor ?? 0, rows: [], live: [], liveSeq: 0, pending: null });
  return chats.get(id);
}

function taskUiStrings() {
  const isArabic = currentUiLang() === "ar";
  if (isArabic) {
    return {
      pause: "إيقاف",
      resume: "استئناف",
      cancel: "إلغاء",
      dismiss: "إخفاء",
      checkNow: "افحص الآن",
      checking: "جارٍ الفحص…",
      intervalLabel: "مدة الانتظار:",
      setInterval: "تطبيق",
      waitingLabel: "ينتظر:",
      verifiedLabel: "آخر تحقق:",
      nextLabel: "الفحص القادم:",
      waitingForTab: "بانتظار التبويب",
      statuses: {
        running: "قيد التنفيذ",
        waiting: "قيد الانتظار",
        waiting_for_tab: "بانتظار التبويب",
        paused: "متوقفة",
        completed: "مكتملة",
        failed: "توقفت",
        cancelled: "ملغاة",
      },
    };
  }
  return {
    pause: "Pause",
    resume: "Resume",
    cancel: "Cancel",
    dismiss: "Dismiss",
    checkNow: "Check now",
    checking: "Checking…",
    intervalLabel: "Wait:",
    setInterval: "Set",
    waitingLabel: "Waiting:",
    verifiedLabel: "Last verified:",
    nextLabel: "Next check:",
    waitingForTab: "Waiting for tab",
    statuses: {
      running: "Running",
      waiting: "Waiting",
      waiting_for_tab: "Waiting for tab",
      paused: "Paused",
      completed: "Completed",
      failed: "Stopped",
      cancelled: "Cancelled",
    },
  };
}

function stopTaskCountdown() {
  if (taskCountdownTimer !== null) {
    clearTimeout(taskCountdownTimer);
    taskCountdownTimer = null;
  }
}

function visibleTask() {
  const active = sessionTasks.find((t) => ["running", "waiting", "waiting_for_tab", "paused"].includes(t.status));
  if (active) return active;
  const recent = sessionTasks[0] ?? null;
  if (!recent) return null;
  if (dismissedTasks.get(recent.id) === (recent.updatedAt ?? 0)) return null;
  return recent;
}

function updateTaskCountdownText(task, ui = taskUiStrings()) {
  if (!els.taskNextCheck || !Number.isFinite(task?.nextCheckAt)) return 0;
  const remainingSec = Math.max(0, Math.ceil((task.nextCheckAt - Date.now()) / 1000));
  els.taskNextCheck.textContent = remainingSec > 0
    ? `${formatTime(task.nextCheckAt)} (${remainingSec}s)`
    : ui.checking;
  return remainingSec;
}

function renderTaskCard() {
  if (!els.taskCard) return;
  stopTaskCountdown();
  const current = visibleTask();
  if (!current || !sessionId) {
    els.taskCard.hidden = true;
    return;
  }
  const ui = taskUiStrings();
  els.taskCard.hidden = false;
  const badgeClass = current.status === "waiting" || current.status === "waiting_for_tab" ? "is-waiting"
    : current.status === "paused" ? "is-paused"
      : current.status === "completed" ? "is-completed"
        : current.status === "failed" || current.status === "cancelled" ? "is-failed" : "";
  if (els.taskStatusBadge) {
    els.taskStatusBadge.className = `task-status-badge${badgeClass ? ` ${badgeClass}` : ""}`;
    els.taskStatusBadge.textContent = ui.statuses[current.status] ?? current.status;
  }
  if (els.taskStep) {
    els.taskStep.textContent = current.step || current.id;
    els.taskStep.title = `${current.id} — ${current.step || ""}`;
  }
  if (els.taskWaitingLabel) els.taskWaitingLabel.textContent = ui.waitingLabel;
  if (els.taskVerifiedLabel) els.taskVerifiedLabel.textContent = ui.verifiedLabel;
  if (els.taskNextLabel) els.taskNextLabel.textContent = ui.nextLabel;
  const localizedByCode = current.waitingForCode === "waiting_for_tab" ? t("waitingForTab")
    : current.waitingForCode === "needs_user" ? t("waitingForUser")
      : current.waitingForCode === "turn_interrupted" ? t("turnInterrupted")
        : current.waitingForCode === "reconciling_restart" ? t("reconcilingRestart")
          : "";
  const waitingText = localizedByCode || (current.status === "waiting_for_tab"
    ? (current.waitingFor || ui.waitingForTab)
    : (current.waitingFor || ""));
  if (els.taskWaitingRow && els.taskWaitingFor) {
    els.taskWaitingRow.hidden = !waitingText;
    els.taskWaitingFor.textContent = waitingText;
  }
  if (els.taskVerifiedRow && els.taskLastVerified) {
    const verified = current.lastVerified || current.stopReason || "";
    els.taskVerifiedRow.hidden = !verified;
    els.taskLastVerified.textContent = verified;
  }
  const isWaiting = ["waiting", "waiting_for_tab"].includes(current.status);
  if (els.taskNextRow && els.taskNextCheck) {
    const hasNext = Number.isFinite(current.nextCheckAt) && isWaiting;
    els.taskNextRow.hidden = !hasNext;
    if (hasNext) {
      const remaining = updateTaskCountdownText(current, ui);
      if (isRealDom()) {
        let zeroRetries = 0;
        const tick = () => {
          const live = visibleTask();
          if (!live || live.id !== current.id || !["waiting", "waiting_for_tab"].includes(live.status) || !Number.isFinite(live.nextCheckAt)) {
            stopTaskCountdown();
            return;
          }
          const left = updateTaskCountdownText(live, ui);
          if (left <= 0) {
            // Refresh shortly after 0s, then re-poll with gentle backoff while the check finishes.
            const delay = zeroRetries === 0 ? 700 : Math.min(5_000, 1_500 * zeroRetries);
            zeroRetries += 1;
            taskCountdownTimer = setTimeout(() => {
              void refreshTasks();
              void pollChat();
              if (zeroRetries < 6) tick();
            }, delay);
            return;
          }
          zeroRetries = 0;
          taskCountdownTimer = setTimeout(tick, 1_000);
        };
        taskCountdownTimer = setTimeout(tick, remaining > 0 ? 1_000 : 700);
      }
    }
  }
  if (els.taskCheckNow) {
    els.taskCheckNow.textContent = ui.checkNow;
    els.taskCheckNow.hidden = !isWaiting;
    els.taskCheckNow.disabled = taskActionPending || !bridgeReady;
  }
  const canAdjustWait = ["waiting", "waiting_for_tab", "paused"].includes(current.status);
  if (els.taskIntervalRow) {
    els.taskIntervalRow.hidden = !canAdjustWait;
    if (els.taskIntervalLabel) els.taskIntervalLabel.textContent = ui.intervalLabel;
    if (els.taskIntervalSet) {
      els.taskIntervalSet.textContent = ui.setInterval;
      els.taskIntervalSet.disabled = taskActionPending || !bridgeReady;
    }
    const activeMs = Number(current.currentIntervalMs || current.checkIntervalMs || 0);
    if (els.taskIntervalInput) {
      els.taskIntervalInput.disabled = taskActionPending || !bridgeReady;
      if (document.activeElement !== els.taskIntervalInput && activeMs > 0) {
        els.taskIntervalInput.placeholder = `${Math.round(activeMs / 1000)}s`;
      }
    }
    for (const pill of els.taskIntervalPills?.querySelectorAll?.(".task-interval-pill") ?? []) {
      const ms = Number(pill.getAttribute?.("data-ms"));
      const active = ms === activeMs;
      toggleClass(pill, "active", active);
      pill.setAttribute?.("aria-pressed", String(active));
      pill.disabled = taskActionPending || !bridgeReady;
    }
  }
  const isTerminal = ["completed", "failed", "cancelled"].includes(current.status);
  const canPause = ["running", "waiting", "waiting_for_tab"].includes(current.status);
  const canResume = ["paused", "failed", "waiting_for_tab"].includes(current.status);
  const canCancel = !["completed", "cancelled"].includes(current.status);
  if (els.taskPause) {
    els.taskPause.textContent = ui.pause;
    els.taskPause.hidden = !canPause;
    els.taskPause.disabled = taskActionPending || !bridgeReady;
  }
  if (els.taskResume) {
    els.taskResume.textContent = ui.resume;
    els.taskResume.hidden = !canResume;
    els.taskResume.disabled = taskActionPending || !bridgeReady;
  }
  if (els.taskCancel) {
    els.taskCancel.textContent = ui.cancel;
    els.taskCancel.hidden = !canCancel;
    els.taskCancel.disabled = taskActionPending || !bridgeReady;
  }
  if (els.taskDismiss) {
    els.taskDismiss.textContent = ui.dismiss;
    els.taskDismiss.hidden = !isTerminal;
    els.taskDismiss.disabled = taskActionPending;
  }
}

function dismissTaskCard() {
  const current = visibleTask();
  if (!current || !["completed", "failed", "cancelled"].includes(current.status)) return;
  dismissedTasks.set(current.id, current.updatedAt ?? 0);
  renderTaskCard();
}

function sameChatRow(a, b, allowTextMatch = false) {
  if (a.kind !== b.kind) return false;
  if (Number.isSafeInteger(a.eventSeq) && Number.isSafeInteger(b.eventSeq)) return a.eventSeq === b.eventSeq;
  if (Number.isSafeInteger(a.seq) && Number.isSafeInteger(b.seq)) return a.seq === b.seq;
  if (a.kind === "user" && a.requestId && b.requestId) return a.requestId === b.requestId;
  return allowTextMatch && a.text === b.text; // Older Hosts omit event IDs from history.
}

async function hydrateHistory(id, { restore = false } = {}) {
  if (!bridgeReady || !id) return;
  const chat = activeChat(id);
  if (chat.historyRequest || chat.historyLoaded || (chat.viewCleared && !restore)) return;
  const revision = configRevision;
  const controller = new AbortController();
  chat.historyRequest = controller;
  try {
    const result = await api(`/history?sessionId=${encodeURIComponent(id)}&limit=80`, { signal: controller.signal, timeoutMs: STATE_TIMEOUT_MS });
    if (controller.signal.aborted || revision !== configRevision || (result.chatEpoch && result.chatEpoch !== chatEpoch) || !Array.isArray(result.rows)) return;
    // A poll or send may already have placed some of this snapshot in the view.
    let position = 0;
    let inserted = false;
    for (const row of result.rows) {
      if (typeof row?.text !== "string" || !row.text) continue;
      const entry = { ...row, kind: row.kind || "assistant", at: row.at ?? Date.now() };
      const match = chat.rows.findIndex((other, i) => i >= position && sameChatRow(entry, other, true));
      if (match >= 0) {
        position = match + 1;
      } else {
        chat.rows.splice(position++, 0, entry);
        inserted = true;
      }
    }
    chat.historyLoaded = true;
    chat.viewCleared = false;
    if (id === sessionId && (inserted || restore)) renderChat();
  } catch {
    if (restore && !controller.signal.aborted && revision === configRevision && id === sessionId) setSendStatus(t("historyRetry"), true);
  } finally {
    if (chat.historyRequest === controller) chat.historyRequest = null;
  }
}

async function refreshTasks() {
  if (!bridgeReady || !sessionId || !els.taskCard) return;
  const targetSessionId = sessionId;
  const revision = configRevision;
  try {
    const result = await api(`/tasks?sessionId=${encodeURIComponent(targetSessionId)}`, { timeoutMs: STATE_TIMEOUT_MS });
    if (revision !== configRevision || sessionId !== targetSessionId) return;
    if (Array.isArray(result.tasks)) {
      sessionTasks = result.tasks;
      renderTaskCard();
      void runtime({ type: "tasks-sync", sessionId: targetSessionId, tasks: sessionTasks }).catch(() => {});
    }
  } catch {
    // Older Host or mock panel without /tasks route; ignore quietly.
  }
}

async function controlTask(action, extraBody = {}) {
  const current = visibleTask();
  if (!current || taskActionPending || !bridgeReady) return;
  taskActionPending = true;
  renderTaskCard();
  try {
    await api(`/task-${action}`, { body: { taskId: current.id, ...extraBody }, timeoutMs: STOP_TIMEOUT_MS });
    await refreshTasks();
    void pollChat();
  } catch (error) {
    setSendStatus(messageOf(error), true);
  } finally {
    taskActionPending = false;
    renderTaskCard();
  }
}

async function setTaskIntervalMs(intervalMs) {
  if (taskActionPending || !bridgeReady) return;
  const ms = Math.round(Number(intervalMs));
  if (!Number.isFinite(ms) || ms < 500 || ms > 600_000) {
    setSendStatus("Enter a wait time between 1 and 600 seconds.", true);
    return;
  }
  setSendStatus("");
  if (els.taskIntervalInput) els.taskIntervalInput.value = "";
  await controlTask("interval", { intervalMs: ms });
}

function selectSession(id) {
  if (id === sessionId) return;
  if (sessionId) {
    if (els.input.value) drafts.set(sessionId, els.input.value);
    else drafts.delete(sessionId);
  }
  chatRequest?.abort();
  chatRequest = null;
  chatDelayed = false;
  sessionId = id;
  sessionTasks = [];
  composingPrompt = false;
  els.input.value = drafts.get(id) ?? "";
  autoResizeInput();
  setSendStatus("");
  renderChat();
  renderSummary();
  renderTaskCard();
  updateComposer();
  void hydrateHistory(id);
  void pollChat();
  void refreshTasks();
}

function renderCatalog() {
  renderOptions(els.session, [["", sessions.length ? t("chooseConversation") : t("noLiveConversation"), true],
    ...sessions.map((session) => [session.id, `${session.busy ? "● " : ""}${session.title?.trim() || t("untitledConversation")}`])], sessionId);
  const selection = currentSession()?.selection;
  const selectedModel = currentModel();
  const selectedKey = selection ? modelKey(selection) : "";
  const choices = models.map((model) => [modelKey(model), `${model.label || model.model}${model.vision ? ` · ${t("visionBadge")}` : ""} — ${model.providerLabel || model.provider}`]);
  if (!selectedModel) choices.unshift([selectedKey, selection ? `Unavailable: ${selection.model}` : t("chooseModel"), true]);
  renderOptions(els.model, choices, selectedKey);
  if (els.visionBadge) {
    if (selectedModel) {
      els.visionBadge.hidden = false;
      els.visionBadge.textContent = selectedModel.vision ? t("visionBadge") : (currentUiLang() === "ar" ? "نص فقط" : "Text only");
      toggleClass(els.visionBadge, "text-only", !selectedModel.vision);
    } else {
      els.visionBadge.hidden = true;
    }
  }
  renderSummary();
  renderQuickModelPopover();
  updateComposer();
}

async function refreshCatalog() {
  if (!bridgeReady || catalogRequest || modelPending || newSessionPending || sendPending || stopPending) return;
  const controller = new AbortController();
  catalogRequest = controller;
  try {
    const result = await api("/sessions", { signal: controller.signal, timeoutMs: CATALOG_TIMEOUT_MS });
    if (controller.signal.aborted) return;
    if (!Array.isArray(result.sessions) || !Array.isArray(result.models)) throw new Error("Unexpected conversation catalog.");
    sessions = result.sessions.filter((row) => typeof row?.id === "string" && row.id !== "");
    models = result.models.filter((row) => typeof row?.model === "string" && typeof row.provider === "string");
    for (const id of stopConfirmations.keys()) {
      if (!sessions.some((row) => row.id === id && (row.busy || chats.get(id)?.pending))) stopConfirmations.delete(id);
    }
    catalogLoaded = true;
    catalogDelayed = false;
    if (preferredSessionId && sessions.some((row) => row.id === preferredSessionId)) {
      selectSession(preferredSessionId);
      preferredSessionId = "";
    } else if (!preferredSessionId) {
      if (sessionId && !currentSession()) selectSession("");
      if (!sessionId && sessions.length === 1) selectSession(sessions[0].id);
    }
    renderCatalog();
  } catch {
    if (!controller.signal.aborted) {
      catalogDelayed = true;
      updateComposer();
    }
  } finally {
    if (catalogRequest === controller) catalogRequest = null;
  }
}

async function createSession() {
  if (els.newSession.disabled) return;
  const revision = configRevision;
  catalogRequest?.abort();
  catalogRequest = null;
  newSessionPending = true;
  setSendStatus("");
  updateComposer();
  try {
    const { sessionId: id } = await api("/new-session", { body: {} });
    if (revision !== configRevision) return;
    if (typeof id !== "string" || !id) throw new Error("DSH did not return a conversation ID.");
    preferredSessionId = id;
    selectSession("");
  } catch (error) {
    if (revision === configRevision) setSendStatus(messageOf(error), true);
  } finally {
    newSessionPending = false;
    renderCatalog();
    void refreshCatalog();
  }
}

async function changeModel(key) {
  const id = sessionId;
  const model = models.find((item) => modelKey(item) === key);
  if (!id || !model || modelPending || sendPending || stopPending || currentSession()?.busy) return;
  catalogRequest?.abort();
  const revision = configRevision;
  modelPending = true;
  setSendStatus("");
  updateComposer();
  try {
    const { selection } = await api("/model", { body: { sessionId: id, provider: model.provider, model: model.model } });
    if (revision !== configRevision) return;
    sessions = sessions.map((row) => row.id === id ? { ...row, selection } : row);
  } catch (error) {
    if (revision === configRevision) setSendStatus(messageOf(error), true);
  } finally {
    modelPending = false;
    renderCatalog();
  }
}

async function changeEffort(effortId) {
  const id = sessionId;
  const model = currentModel();
  const chosen = effortsOf(model).find((item) => item.id === effortId);
  if (!id || !model || !chosen || modelPending || sendPending || stopPending || currentSession()?.busy) return;
  if (currentSession()?.selection?.reasoningEffort === chosen.id) return;
  catalogRequest?.abort();
  const revision = configRevision;
  modelPending = true;
  setSendStatus("");
  updateComposer();
  try {
    const { selection } = await api("/model", {
      body: { sessionId: id, provider: model.provider, model: model.model, reasoningEffort: chosen.id },
    });
    if (revision !== configRevision) return;
    sessions = sessions.map((row) => row.id === id ? { ...row, selection } : row);
  } catch (error) {
    if (revision === configRevision) setSendStatus(messageOf(error), true);
  } finally {
    modelPending = false;
    renderCatalog();
  }
}

async function stopBrowserActionNow() {
  const active = browserActionActivity;
  if (!active?.active || !active.actionId || active.tabId !== target.targetTabId) return;
  try {
    await runtime({ type: "browser-action-stop", tabId: active.tabId, actionId: active.actionId });
  } catch {
    await refreshTarget();
    if (browserActionActivity?.actionId === active.actionId) setSendStatus(t("actionStopUnconfirmed"), true);
  }
}

async function stopTurn() {
  const id = sessionId;
  if (!id || els.stop.disabled || els.stop.hidden) return;
  const revision = configRevision;
  const pendingRequest = chats.get(id)?.pending;
  if (document.activeElement === els.stop) els.input.focus?.();
  stopPending = true;
  setSendStatus("");
  updateComposer();
  // The Host aborts commands owned by this session. The tab's current action
  // may belong to another conversation, even when this one is busy.
  try {
    const { accepted } = await api("/cancel", { body: { sessionId: id }, timeoutMs: STOP_TIMEOUT_MS });
    if (revision !== configRevision) return;
    if (accepted === true) {
      const stillRunning = pendingRequest
        ? chats.get(id)?.pending === pendingRequest
        : sessions.some((row) => row.id === id && row.busy);
      if (stillRunning) stopConfirmations.set(id, Date.now() + STOP_CONFIRM_MS);
    } else {
      setSendStatus("DSH did not accept the stop request. Check the conversation for its current state.", true);
    }
  } catch (error) {
    if (revision === configRevision) setSendStatus(messageOf(error), true);
  } finally {
    stopPending = false;
    updateComposer();
    void refreshCatalog();
    void pollChat();
  }
}

function stopSseStream() {
  if (sseController) {
    sseController.abort();
    sseController = null;
  }
  sseActive = false;
}

function ensureSseStream() {
  if (sseController || !bridgeReady || !config.paired || typeof ReadableStream === "undefined") return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const controller = new AbortController();
  sseController = controller;
  const revision = configRevision;
  void (async () => {
    try {
      const res = await fetch(`${config.origin}${BASE_PATH}/events`, {
        headers: { "x-dsh-token": config.token, accept: "text/event-stream" },
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res?.ok || !res.body || typeof res.body.getReader !== "function") return;
      sseActive = true;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!controller.signal.aborted && revision === configRevision) {
        const { done, value } = await reader.read();
        if (done || controller.signal.aborted || revision !== configRevision) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let eventName = "";
          let dataText = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataText += line.slice(5).trim();
          }
          if (!eventName || !dataText) continue;
          let payload = null;
          try { payload = JSON.parse(dataText); } catch { continue; }
          if (eventName === "catalog") {
            if (Number.isSafeInteger(payload?.catalogRevision)) lastCatalogRevision = payload.catalogRevision;
            void refreshCatalog();
          } else if (eventName === "tasks") {
            if (Number.isSafeInteger(payload?.tasksRevision)) lastTasksRevision = payload.tasksRevision;
            if (!payload?.sessionId || payload.sessionId === sessionId) void refreshTasks();
          } else if (eventName === "live" && payload?.sessionId === sessionId) {
            const chat = activeChat(sessionId);
            if (applyLiveRows(chat, payload.live, payload.liveSeq)) {
              renderLiveRows();
              updateComposer();
            }
          } else if (eventName === "chat" && payload?.sessionId === sessionId) {
            void pollChat();
          } else if (eventName === "tool_trace" && payload?.sessionId === sessionId) {
            // /chat returns the ordered backlog, including traces missed during reconnect.
            void pollChat();
          } else if (eventName === "state") {
            void refreshBridge();
          }
        }
      }
    } catch {
      // Fallback to regular polling seamlessly.
    } finally {
      if (sseController === controller) {
        sseController = null;
        sseActive = false;
      }
    }
  })();
}

async function refreshBridge({ force = false } = {}) {
  if (statusPending || !config.paired) return;
  const revision = configRevision;
  statusPending = true;
  try {
    const state = await api("/state", { timeoutMs: STATE_TIMEOUT_MS });
    if (revision !== configRevision) return;
    if (!Number.isSafeInteger(state.chatSeq) || state.chatSeq < 0 || typeof state.chatEpoch !== "string") throw new Error("The DSH bridge needs to be updated.");
    if (chatEpoch !== null && state.chatEpoch !== chatEpoch) {
      // A restarted Host has a new chat cursor even if its sequence is higher.
      ++configRevision;
      stopSseStream();
      chatRequest?.abort();
      catalogRequest?.abort();
      chats.clear();
      liveElements.clear();
      tailThinkingEl = null;
      tailThinkingRows = [];
      tailThinkingHasLive = false;
      stopConfirmations.clear();
      dismissedTasks.clear();
      sessionTasks = [];
      lastCatalogRevision = 0;
      lastTasksRevision = 0;
      chatDelayed = catalogDelayed = catalogLoaded = false;
      chatCursor = state.chatSeq;
      setSendStatus(t("dshRestarted"));
      renderChat();
      renderTaskCard();
    }
    chatEpoch = state.chatEpoch;
    chatCursor = state.chatSeq;
    const wasReady = bridgeReady;
    bridgeReady = state.connected === true && state.extension?.protocol === 2;
    if (!bridgeReady) {
      stopSseStream();
      bridgeUnavailable("idle", t("statusConnecting"), "statusConnecting");
      return;
    }
    bridgeIssue = "";
    const loadedExtension = typeof state.extension?.version === "string" ? state.extension.version : "";
    const diskExtension = typeof state.extensionVersionOnDisk === "string" ? state.extensionVersionOnDisk : "";
    extensionUpdate = loadedExtension && diskExtension && loadedExtension !== diskExtension
      ? { loaded: loadedExtension, onDisk: diskExtension }
      : null;
    renderSyncStatus();
    setStatus("ok", t("statusConnected"), t("statusConnected"), "statusConnected");
    if (pairAwaitingConnection) setPairOpen(false, { autoCloseSettings: true });
    updateComposer();
    const nextCatRev = Number.isSafeInteger(state.catalogRevision) ? state.catalogRevision : null;
    const nextTaskRev = Number.isSafeInteger(state.tasksRevision) ? state.tasksRevision : null;
    const shouldFetchCatalog = force || !wasReady || !catalogLoaded || catalogDelayed || nextCatRev === null || nextCatRev !== lastCatalogRevision;
    const shouldFetchTasks = force || !wasReady || nextTaskRev === null || nextTaskRev !== lastTasksRevision;
    if (nextCatRev !== null) lastCatalogRevision = nextCatRev;
    if (nextTaskRev !== null) lastTasksRevision = nextTaskRev;
    if (shouldFetchCatalog) void refreshCatalog();
    void hydrateHistory(sessionId);
    if (shouldFetchTasks) void refreshTasks();
    void pollChat();
    ensureSseStream();
  } catch (error) {
    if (revision === configRevision) {
      stopSseStream();
      bridgeUnavailable("bad", messageOf(error));
    }
  } finally {
    statusPending = false;
    if (revision !== configRevision) void refreshBridge({ force: true });
  }
}

// ------------------------------------------------------------ safe markdown & message rendering

function svgIcon(paths) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "ico");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.4");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
  }
  return svg;
}

const COPY_PATHS = ["M5.5 5.5v-2a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2", "M3.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z"];
const CHECK_PATHS = ["M3.5 8.5 6.5 11.5 12.5 4.5"];

const RULE = /^[ \t]*(?:-\s*){3,}$/;
const HEADING = /^[ \t]*(#{1,4})[ \t]+(\S.*)$/;

function tableCells(line) {
  // Delimiters inside inline code and escaped pipes are literal text.
  const cells = [];
  let cell = "";
  let sawPipe = false;
  const source = line.trim();
  for (const [part] of source.matchAll(/`[^`\n]+`|\\\||\||[^`\\|]+|./g)) {
    if (part === "|") {
      sawPipe = true;
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += part.replace(/\\\|/g, "|");
    }
  }
  if (!sawPipe) return null;
  cells.push(cell.trim());
  if (source.startsWith("|")) cells.shift();
  if (cell === "" && source.endsWith("|")) cells.pop();
  return cells;
}

function tableAt(lines, i) {
  const separator = lines[i + 1];
  if (!separator?.includes("|") || !/^[ \t|:-]+$/.test(separator)) return null;
  const align = tableCells(separator);
  if (!align?.length || !align.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  const headers = tableCells(lines[i]);
  if (headers?.length !== align.length) return null;
  return { headers, align };
}

function hasMarkdown(text) {
  if (/```|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<!\*)\*[^*\s][^*\n]*\*(?!\*)|^[ \t]*(?:#{1,4}\s+|>\s?|[-*]\s+|\d+\.\s+|-{3,}[ \t]*$)|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>)\]]+/m.test(text)) return true;
  const lines = text.split(/\r?\n/);
  return lines.some((_, i) => tableAt(lines, i));
}

// In Smart bidi, protect common LTR notation whose neutral punctuation can
// otherwise move in Arabic prose. The original message and clipboard stay intact.
function appendProse(parent, text) {
  const tokens = /https?:\/\/[^\s<>]*[^\s<>.,!?;:،؛؟)\]]|[$€£][0-9]+(?:[.,][0-9]+)*(?:[ \t]*→[ \t]*[$€£][0-9]+(?:[.,][0-9]+)*)?|[0-9]+(?:[.,][0-9]+)*%?/g;
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    // Consume plain numbers in one match without wrapping them.
    if (/^\d/.test(match[0]) && !match[0].endsWith("%")) continue;
    if (match.index > cursor) parent.append(document.createTextNode(text.slice(cursor, match.index)));
    const span = document.createElement("span");
    span.className = "ltr-token";
    span.textContent = match[0];
    parent.append(span);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function appendInlineMarkdown(parent, text, depth = 0) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<!\*)\*[^*\s][^*\n]*\*(?!\*)|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>)\]]+)/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) appendProse(parent, text.slice(cursor, index));
    const token = match[0];
    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.setAttribute("dir", "ltr");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith("**")) {
      const strong = document.createElement("strong");
      if (depth < 2) appendInlineMarkdown(strong, token.slice(2, -2), depth + 1);
      else appendProse(strong, token.slice(2, -2));
      parent.append(strong);
    } else if (token.startsWith("~~")) {
      const del = document.createElement("del");
      if (depth < 2) appendInlineMarkdown(del, token.slice(2, -2), depth + 1);
      else appendProse(del, token.slice(2, -2));
      parent.append(del);
    } else if (token.startsWith("*")) {
      const emphasis = document.createElement("em");
      if (depth < 2) appendInlineMarkdown(emphasis, token.slice(1, -1), depth + 1);
      else appendProse(emphasis, token.slice(1, -1));
      parent.append(emphasis);
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const href = token.slice(split + 2, -1);
      try {
        const parsed = new URL(href);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          const link = document.createElement("a");
          link.href = parsed.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          if (depth < 2) appendInlineMarkdown(link, label, depth + 1);
          else appendProse(link, label);
          parent.append(link);
        } else {
          parent.append(document.createTextNode(token));
        }
      } catch {
        parent.append(document.createTextNode(token));
      }
    } else if (token.startsWith("http://") || token.startsWith("https://")) {
      const clean = token.replace(/[.,!?;:،؛؟]+$/, "");
      const trail = token.slice(clean.length);
      try {
        const parsed = new URL(clean);
        const link = document.createElement("a");
        link.href = parsed.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.setAttribute("dir", "ltr");
        link.textContent = clean;
        parent.append(link);
        if (trail) parent.append(document.createTextNode(trail));
      } catch {
        appendProse(parent, token);
      }
    }
    cursor = index + token.length;
  }
  if (cursor < text.length) appendProse(parent, text.slice(cursor));
}

function bidiBlock(tag) {
  const block = document.createElement(tag);
  block.setAttribute("data-bidi-block", "");
  block.setAttribute("dir", "auto");
  return block;
}

function appendMarkdownLines(parent, lines) {
  // Keep the first line in the parent so an Auto quote's border can follow it.
  appendInlineMarkdown(parent, lines[0]);
  for (const line of lines.slice(1)) {
    const block = bidiBlock("span");
    block.className = "message-line";
    appendInlineMarkdown(block, line);
    parent.append(block);
  }
}

function appendTable(parent, spec, lines, start) {
  const scroll = document.createElement("div");
  scroll.className = "message-table-scroll";
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", "Message table");
  scroll.tabIndex = 0;
  const table = document.createElement("table");
  table.setAttribute("dir", "ltr"); // Direction affects cell text, not column order.
  const thead = document.createElement("thead");
  const tbody = document.createElement("tbody");
  table.append(thead, tbody);
  scroll.append(table);
  parent.append(scroll);

  function addRow(section, cells, header) {
    const row = document.createElement("tr");
    for (let col = 0; col < spec.headers.length; col++) {
      const cell = bidiBlock(header ? "th" : "td");
      const align = spec.align[col];
      if (header) cell.setAttribute("scope", "col");
      if (align.startsWith(":")) cell.setAttribute("data-align", align.endsWith(":") ? "center" : "left");
      else if (align.endsWith(":")) cell.setAttribute("data-align", "right");
      appendInlineMarkdown(cell, cells[col] ?? "");
      row.append(cell);
    }
    section.append(row);
  }

  addRow(thead, spec.headers, true);
  let i = start + 2;
  while (i < lines.length && !/^[ \t]*(?:#{1,4}\s+|>|[-*]\s+|\d+\.\s+)/.test(lines[i]) && !RULE.test(lines[i]) && !tableAt(lines, i)) {
    const cells = tableCells(lines[i]);
    if (!cells) break;
    addRow(tbody, cells, false);
    i++;
  }
  return i;
}

function makeCopyButton(text, code = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = code ? "code-copy" : "msg-copy";
  button.title = t(code ? "copyCode" : "copyMessage");
  button.setAttribute("aria-label", button.title);
  button.append(svgIcon(COPY_PATHS));
  let resetTimer = null;
  button.addEventListener("click", async () => {
    if (!await copyText(text)) return;
    clearTimeout(resetTimer);
    button.replaceChildren(svgIcon(CHECK_PATHS));
    toggleClass(button, "copied", true);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      button.replaceChildren(svgIcon(COPY_PATHS));
      toggleClass(button, "copied", false);
    }, 1500);
  });
  return button;
}

function renderRichText(container, text) {
  const segments = splitCodeFences(text);
  for (const segment of segments) {
    if (!segment.content && segment.type !== "code") continue;
    if (segment.type === "code") {
      const language = segment.language || "";
      const inner = String(segment.content ?? "").replace(/\n$/, "");
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      highlightCodeInto(code, inner, language);
      pre.setAttribute("dir", "ltr");
      pre.className = "has-code-tools";
      pre.append(code);
      if (language) {
        const label = document.createElement("span");
        label.className = "code-lang";
        label.setAttribute("aria-hidden", "true");
        label.textContent = language;
        pre.append(label);
      }
      pre.append(makeCopyButton(inner, true));
      container.append(pre);
      continue;
    }
    const lines = segment.content.split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      const spec = tableAt(lines, i);
      if (spec) {
        i = appendTable(container, spec, lines, i);
        continue;
      }
      if (RULE.test(line)) {
        container.append(document.createElement("hr"));
        i++;
        continue;
      }
      const heading = line.match(HEADING);
      if (heading) {
        const tag = `h${heading[1].length}`;
        const h = bidiBlock(tag);
        appendInlineMarkdown(h, heading[2].trim());
        container.append(h);
        i += 1;
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        const quote = bidiBlock("blockquote");
        appendMarkdownLines(quote, quoteLines);
        container.append(quote);
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = document.createElement("ul");
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = bidiBlock("li");
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ""));
          ul.append(li);
          i += 1;
        }
        container.append(ul);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = document.createElement("ol");
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = bidiBlock("li");
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
          ol.append(li);
          i += 1;
        }
        container.append(ol);
        continue;
      }
      const paraLines = [];
      while (i < lines.length && lines[i].trim() && !HEADING.test(lines[i]) && !/^[ \t]*(?:>|[-*]\s+|\d+\.\s+)/.test(lines[i]) && !RULE.test(lines[i]) && !tableAt(lines, i)) {
        paraLines.push(lines[i]);
        i += 1;
      }
      // An unrecognized block marker is literal text. Always consume a line.
      if (!paraLines.length) paraLines.push(lines[i++]);
      const p = bidiBlock("p");
      appendMarkdownLines(p, paraLines);
      container.append(p);
    }
  }
}

function traceItemElement(item) {
  const li = document.createElement("li");
  li.className = `tool-trace-item${item.ok === false ? " is-error" : ""}`;
  li.textContent = item.summary || item.tool || "";
  return li;
}

function traceCount(count) {
  return count === 1 ? t("toolStepsSingular") : t("toolStepsPlural", { n: count });
}

function trackDisclosure(row, node) {
  preserveGroupOpenState(disclosureNodes.get(row), node);
  disclosureNodes.set(row, node);
  return node;
}

function toolTraceElement(row) {
  const details = document.createElement("details");
  details.className = "msg tool-trace";
  const items = Array.isArray(row.items) ? row.items : [{ summary: row.text, ok: row.ok !== false }];
  const summary = document.createElement("summary");
  summary.textContent = traceCount(items.length);
  const list = document.createElement("ul");
  list.className = "tool-trace-list";
  list.append(...items.map(traceItemElement));
  details.append(summary, list);
  const timeLabel = formatTime(row.at);
  if (timeLabel) details.setAttribute("data-time", timeLabel);
  return trackDisclosure(row, details);
}

function rowElement(row) {
  if (row.kind === "thinking") return thinkingElement(row);
  if (row.kind === "tool-trace") return toolTraceElement(row);
  const element = document.createElement("div");
  const rich = row.kind === "assistant" && isRealDom() && hasMarkdown(row.text);
  element.className = `msg ${row.kind}${rich ? " rich" : ""}${row.live ? " live" : ""}`;
  if (rich) {
    renderRichText(element, row.text);
  } else if (isRealDom() && (row.kind === "user" || row.kind === "assistant")) {
    const body = bidiBlock("div");
    body.className = "message-text";
    appendProse(body, row.text);
    element.append(body);
  } else {
    element.textContent = row.text;
  }
  const timeLabel = formatTime(row.at);
  if (timeLabel) element.setAttribute("data-time", timeLabel);
  if ((row.kind === "assistant" || row.kind === "user") && isRealDom()) {
    // SVG-only icon button adds zero text nodes so element.textContent stays pure.
    element.append(makeCopyButton(row.text));
  }
  if (row.screenshot) {
    const badge = document.createElement("small");
    badge.className = "attachment";
    badge.textContent = t("viewportAttached");
    element.append(badge);
  }
  return element;
}

function thinkingBodyElement(text) {
  if (isRealDom()) {
    const body = bidiBlock("div");
    body.className = "thinking-text";
    appendProse(body, text);
    return body;
  }
  const body = document.createElement("div");
  body.textContent = text;
  return body;
}

function thinkingElement(row) {
  const element = document.createElement("details");
  element.className = `msg thinking${row.live ? " live" : ""}`;
  const summary = document.createElement("summary");
  summary.textContent = row.live ? t("thinkingLive") : t("thinking");
  element.append(summary, thinkingBodyElement(row.text));
  const timeLabel = formatTime(row.at);
  if (timeLabel) element.setAttribute("data-time", timeLabel);
  return trackDisclosure(row, element);
}

function thinkingGroupElement(items) {
  if (items.length === 1) return thinkingElement(items[0]);
  const element = document.createElement("details");
  const hasLive = items.some((row) => row.live);
  element.className = `msg thinking thinking-group${hasLive ? " live" : ""}`;
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "thinking-group-label";
  label.textContent = hasLive ? t("thinkingLive") : t("thinking");
  const count = document.createElement("span");
  count.className = "thinking-group-count";
  count.textContent = String(items.length);
  summary.append(label, count);
  element.append(summary);

  const list = document.createElement("div");
  list.className = "thinking-steps";
  items.forEach((row, index) => {
    const step = document.createElement("details");
    step.className = `thinking-step${row.live ? " live" : ""}`;
    step.open = true;
    const stepSummary = document.createElement("summary");
    const stepTitle = document.createElement("span");
    stepTitle.className = "thinking-step-title";
    stepTitle.textContent = row.live ? t("thinkingStepLive", { n: index + 1 }) : t("thinkingStep", { n: index + 1 });
    stepSummary.append(stepTitle);
    const stepTime = formatTime(row.at);
    if (stepTime) {
      const timeEl = document.createElement("span");
      timeEl.className = "thinking-step-time";
      timeEl.textContent = stepTime;
      stepSummary.append(timeEl);
    }
    step.append(stepSummary, thinkingBodyElement(row.text));
    list.append(step);
  });
  element.append(list);

  const lastAt = [...items].reverse().find((row) => Number.isFinite(row.at))?.at;
  const timeLabel = formatTime(lastAt);
  if (timeLabel) element.setAttribute("data-time", timeLabel);
  return trackDisclosure(items[0], element);
}

function buildRowNodes(rows, live) {
  const nodes = [];
  let groupIndex = -1;
  let run = [];
  for (const row of rows) {
    if (row.kind === "thinking") {
      // Reserve the position of the first stage. Tool activity stays in its own row.
      if (!run.length) groupIndex = nodes.push(null) - 1;
      run.push(row);
    } else {
      if (run.length && row.kind !== "tool-trace") {
        nodes[groupIndex] = thinkingGroupElement(run);
        run = [];
        groupIndex = -1;
      }
      nodes.push(rowElement(row));
    }
  }
  const { entries, tailMergedCount } = buildLiveEntries(live, run);
  if (run.length) nodes[groupIndex] = thinkingGroupElement([...run, ...live.slice(0, tailMergedCount)]);
  return { nodes, lastThinkingEl: nodes[groupIndex] ?? null, lastThinkingRun: run, entries, tailMergedCount };
}

function preserveGroupOpenState(prevNode, nextNode) {
  if (!prevNode || !nextNode) return;
  if (prevNode.open) nextNode.open = true;
  if (typeof prevNode.querySelectorAll !== "function" || typeof nextNode.querySelectorAll !== "function") return;
  const prevSteps = [...prevNode.querySelectorAll(".thinking-step")];
  const nextSteps = [...nextNode.querySelectorAll(".thinking-step")];
  for (let i = 0; i < prevSteps.length && i < nextSteps.length; i++) {
    nextSteps[i].open = prevSteps[i].open;
  }
}

function replaceThinkingNode(previous, next) {
  preserveGroupOpenState(previous, next);
  const focused = document.activeElement;
  const index = previous.contains?.(focused) ? [...previous.querySelectorAll("summary")].indexOf(focused) : -1;
  previous.replaceWith(next);
  if (index >= 0) (next.querySelectorAll("summary")[index] ?? next.firstElementChild).focus({ preventScroll: true });
}

function isNearBottom() {
  if (!Number.isFinite(els.log?.scrollHeight) || !Number.isFinite(els.log?.clientHeight)) return true;
  return els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 64;
}

function updateJumpButton() {
  if (!els.jumpBottom) return;
  const hasOverflow = Number.isFinite(els.log?.scrollHeight) && Number.isFinite(els.log?.clientHeight)
    && els.log.scrollHeight > els.log.clientHeight + 24;
  els.jumpBottom.hidden = !els.empty.hidden || !hasOverflow || isNearBottom();
}

function scrollLogToBottom() {
  els.log.scrollTop = els.log.scrollHeight;
  updateJumpButton();
}

function updateChatToolbar() {
  const chat = sessionId ? activeChat() : { rows: [], live: [] };
  const live = (chat.live ?? []).filter((row) => showThinking || row.kind !== "thinking");
  const rows = visibleRows(chat.rows);
  const canRestore = Boolean(chat.viewCleared);
  if (els.restoreHistory) els.restoreHistory.hidden = !canRestore;
  if (els.chatToolbar) els.chatToolbar.hidden = rows.length + live.length === 0 && !canRestore;
  if (els.chatCount) {
    const count = rows.length + live.length;
    els.chatCount.textContent = count === 1 ? t("oneMessage") : t("manyMessages", { n: count });
  }
}

function applyToolTraces(id, traces, nextTraceSeq) {
  if (!Array.isArray(traces)) return false;
  const chat = activeChat(id);
  let changed = false;
  for (const trace of traces) {
    if (!trace || !Number.isSafeInteger(trace.seq) || trace.seq <= (chat.traceAfter ?? 0)) continue;
    chat.traceAfter = trace.seq;
    const last = chat.rows.at(-1);
    const item = { tool: trace.tool, summary: trace.summary || trace.tool, ok: trace.ok !== false };
    if (last?.kind === "tool-trace" && last.requestId === (trace.requestId || "")) {
      last.items.push(item);
      last.at = trace.at ?? Date.now();
      const details = disclosureNodes.get(last);
      if (id === sessionId && details?.parentNode === els.log) {
        const stick = isNearBottom();
        details.children[0].textContent = traceCount(last.items.length);
        details.children[1].append(traceItemElement(item));
        details.setAttribute("data-time", formatTime(last.at));
        if (stick) scrollLogToBottom();
        else updateJumpButton();
      }
    } else {
      addChatRow(id, { kind: "tool-trace", requestId: trace.requestId || "", items: [item], text: item.summary, at: trace.at ?? Date.now() });
    }
    changed = true;
  }
  if (Number.isSafeInteger(nextTraceSeq)) chat.traceAfter = Math.max(chat.traceAfter ?? 0, nextTraceSeq);
  return changed;
}

function patchLiveNodeInPlace(prevNode, nextNode) {
  if (!prevNode || !nextNode || prevNode.tagName !== nextNode.tagName || typeof prevNode.replaceChildren !== "function") {
    return false;
  }
  // Keep outer element mounted and skip touching unchanged leading blocks so
  // text selected on earlier paragraphs survives live streaming updates.
  prevNode.className = nextNode.className;
  const prevChildren = [...(prevNode.children ?? [])];
  const nextChildren = [...(nextNode.children ?? [])];
  let samePrefix = 0;
  while (
    samePrefix < prevChildren.length - 1
    && samePrefix < nextChildren.length - 1
    && prevChildren[samePrefix].isEqualNode?.(nextChildren[samePrefix])
  ) {
    samePrefix += 1;
  }
  if (samePrefix === 0) {
    prevNode.replaceChildren(...nextChildren);
  } else {
    for (let i = prevChildren.length - 1; i >= samePrefix; i -= 1) {
      prevChildren[i].remove?.();
    }
    prevNode.append(...nextChildren.slice(samePrefix));
  }
  return true;
}

function liveRowOf(row) {
  if (!row || typeof row.text !== "string" || row.text === "") return null;
  const kind = row.kind === "thinking" ? "thinking" : "assistant";
  return { id: typeof row.id === "string" ? row.id : `${kind}:${row.at ?? 0}`, kind, text: row.text, at: row.at, live: true };
}

// The Host re-sends the whole in-flight snapshot, so live rows are replaced, never appended.
function applyLiveRows(chat, live, nextLiveSeq) {
  if (!Array.isArray(live)) return false;
  // Polling and SSE deliver the same snapshots and can arrive in either order.
  if (Number.isSafeInteger(nextLiveSeq) && nextLiveSeq <= chat.liveSeq) return false;
  const rows = live.map(liveRowOf).filter(Boolean);
  if (Number.isSafeInteger(nextLiveSeq)) chat.liveSeq = nextLiveSeq;
  if (rows.length === chat.live.length && rows.every((row, i) => {
    const prev = chat.live[i];
    return row.id === prev.id && row.kind === prev.kind && row.text === prev.text;
  })) return false;
  chat.live = rows;
  return true;
}

function canPatchLiveDom() {
  return isRealDom() && typeof els.log?.insertBefore === "function";
}

function addChatRow(id, row) {
  const stamped = row.at ? row : { ...row, at: Date.now() };
  const chat = activeChat(id);
  if (chat.rows.some((other) => sameChatRow(stamped, other))) return false;
  if (row.kind === "user" && row.requestId) {
    const replyIndex = chat.rows.findIndex((other) => other.requestId === row.requestId);
    if (replyIndex >= 0) {
      chat.rows.splice(replyIndex, 0, stamped);
      if (id === sessionId) renderChat();
      return true;
    }
  }
  chat.rows.push(stamped);
  if (id !== sessionId) return false;
  if (!showThinking && stamped.kind === "thinking") return true;
  const stick = !els.empty.hidden || isNearBottom();
  els.empty.hidden = true;
  const firstLive = canPatchLiveDom() ? liveElements.values().next().value : null;
  if (stamped.kind === "thinking" && tailThinkingEl) {
    if (tailThinkingEl.parentNode === els.log && typeof tailThinkingEl.replaceWith === "function") {
      tailThinkingRows = [...tailThinkingRows, stamped];
      const nextNode = thinkingGroupElement(tailThinkingRows);
      replaceThinkingNode(tailThinkingEl, nextNode);
      tailThinkingEl = nextNode;
      tailThinkingHasLive = false;
    } else {
      renderChat();
      return true;
    }
  } else {
    const node = rowElement(stamped);
    if (stamped.kind === "thinking" && (firstLive?.tagName === "DETAILS" || firstLive?.tag === "details") && firstLive.open) {
      node.open = true;
    }
    if (firstLive && firstLive.parentNode === els.log) els.log.insertBefore(node, firstLive);
    else els.log.append(node);
    if (stamped.kind === "thinking") {
      tailThinkingEl = node;
      tailThinkingRows = [stamped];
      tailThinkingHasLive = false;
    } else if (stamped.kind !== "tool-trace") {
      tailThinkingEl = null;
      tailThinkingRows = [];
      tailThinkingHasLive = false;
    }
  }
  updateChatToolbar();
  if (stick) scrollLogToBottom();
  else updateJumpButton();
  return true;
}

function renderLiveRows() {
  if (!canPatchLiveDom()) {
    renderChat();
    return;
  }
  const chat = sessionId ? activeChat() : { rows: [], live: [] };
  const live = showThinking ? chat.live ?? [] : (chat.live ?? []).filter((row) => row.kind !== "thinking");
  const rows = visibleRows(chat.rows);
  const stick = els.empty.hidden ? isNearBottom() : true;
  const { entries: liveEntries, tailMergedCount } = buildLiveEntries(live, tailThinkingRows);
  const desiredKeys = new Set(liveEntries.map((entry) => entry.key));
  for (const [key, node] of [...liveElements.entries()]) {
    if (!desiredKeys.has(key)) {
      node.remove?.();
      liveElements.delete(key);
    }
  }
  if ((tailMergedCount > 0 || tailThinkingHasLive) && tailThinkingEl && tailThinkingEl.parentNode === els.log && typeof tailThinkingEl.replaceWith === "function") {
    const combinedTail = tailMergedCount > 0 ? [...tailThinkingRows, ...live.slice(0, tailMergedCount)] : tailThinkingRows;
    const nextTail = thinkingGroupElement(combinedTail);
    replaceThinkingNode(tailThinkingEl, nextTail);
    tailThinkingEl = nextTail;
    tailThinkingHasLive = tailMergedCount > 0;
  }
  for (const entry of liveEntries) {
    const nextNode = entry.build();
    const prevNode = liveElements.get(entry.key);
    if (prevNode && prevNode.parentNode === els.log) {
      if (entry.isThinking) {
        replaceThinkingNode(prevNode, nextNode);
        liveElements.set(entry.key, nextNode);
      } else if (patchLiveNodeInPlace(prevNode, nextNode)) {
        liveElements.set(entry.key, prevNode);
      } else {
        prevNode.replaceWith(nextNode);
        liveElements.set(entry.key, nextNode);
      }
    } else {
      els.log.append(nextNode);
      liveElements.set(entry.key, nextNode);
    }
  }
  els.empty.hidden = rows.length + live.length > 0;
  updateChatToolbar();
  if (rows.length + live.length) {
    if (stick) scrollLogToBottom();
    else updateJumpButton();
  } else {
    els.log.scrollTop = 0;
    updateJumpButton();
  }
}

function buildLiveEntries(live, committedTailThinking) {
  let start = 0;
  if (committedTailThinking.length > 0) {
    while (start < live.length && live[start].kind === "thinking") start++;
  }
  const entries = [];
  let i = start;
  while (i < live.length) {
    if (live[i].kind === "thinking") {
      const run = [];
      while (i < live.length && live[i].kind === "thinking") run.push(live[i++]);
      const key = `thinking-live:${run[0].id}`;
      entries.push({ key, isThinking: true, build: () => thinkingGroupElement(run) });
    } else {
      const row = live[i++];
      entries.push({ key: row.id, isThinking: false, build: () => rowElement(row) });
    }
  }
  return { entries, tailMergedCount: start };
}

function renderChat() {
  const chat = sessionId ? activeChat() : { rows: [], live: [] };
  const live = (showThinking ? chat.live ?? [] : (chat.live ?? []).filter((row) => row.kind !== "thinking"));
  const rows = visibleRows(chat.rows);
  const stick = els.empty.hidden ? isNearBottom() : true;
  const prevLiveStates = new Map();
  for (const [key, node] of liveElements) {
    if (node) prevLiveStates.set(key, node);
  }
  liveElements.clear();
  const { nodes: rowNodes, lastThinkingEl, lastThinkingRun, entries: liveEntries, tailMergedCount } = buildRowNodes(rows, live);
  tailThinkingEl = lastThinkingEl;
  tailThinkingRows = lastThinkingRun;
  tailThinkingHasLive = tailMergedCount > 0;
  const liveNodes = liveEntries.map((entry) => {
    const node = entry.build();
    const prevNode = prevLiveStates.get(entry.key);
    if (entry.isThinking && prevNode) preserveGroupOpenState(prevNode, node);
    liveElements.set(entry.key, node);
    return node;
  });
  els.empty.hidden = rows.length + live.length > 0;
  els.log.replaceChildren(els.empty, ...rowNodes, ...liveNodes);
  updateChatToolbar();
  if (rows.length + live.length) {
    if (stick) scrollLogToBottom();
    else updateJumpButton();
  } else {
    els.log.scrollTop = 0;
    updateJumpButton();
  }
}

function autoResizeInput() {
  if (!els.input?.style) return;
  els.input.style.height = "auto";
  const next = Math.max(38, Math.min(els.input.scrollHeight || 38, 150));
  els.input.style.height = `${next}px`;
}

function renderComposerGuide(hint, destination = "", label = "", isError = false) {
  setupDestination = destination && !els[destination]?.disabled ? destination : "";
  if (els.composerHint.textContent !== hint) els.composerHint.textContent = hint;
  toggleClass(els.composerHint, "is-error", isError);
  els.setupAction.hidden = !setupDestination;
  const actionLabel = setupDestination ? label : "";
  if (els.setupAction.textContent !== actionLabel) els.setupAction.textContent = actionLabel;
}

function sendContextKey() {
  const selection = currentSession()?.selection;
  return JSON.stringify([target.targetTabId, selection?.provider, selection?.model,
    selection?.reasoningEffort, screenshotForSend(), readOnlyMode]);
}

function screenshotForSend() {
  return currentModel()?.vision === true && screenshotAutoEnabled && target.tab?.active === true ? "auto" : false;
}

function retryForDraft() {
  const failed = chats.get(sessionId)?.failedSend;
  return failed && failed.text === els.input.value.trim() && failed.context === sendContextKey() ? failed : null;
}

function updateComposer() {
  const session = currentSession();
  const model = currentModel();
  const awaitingReply = Boolean(sessionId && chats.get(sessionId)?.pending);
  const busy = Boolean(session?.busy || awaitingReply);
  const targetReady = !targetDelayed && target.targetState === "ready";
  const visionActive = model?.vision === true;
  const autoScreenshot = visionActive && screenshotAutoEnabled && targetReady && target.tab?.active === true;
  const length = els.input.value.trim().length;
  const tooLong = length > MAX_PROMPT_CHARS;
  const pairing = els.save.disabled;
  const controlsLocked = sendPending || pairing;
  const editingContext = controlsLocked || modelPending || newSessionPending || stopPending;

  els.target.disabled = controlsLocked || targetPending || target.tabs.length === 0;
  els.activate.disabled = controlsLocked || targetPending;
  if (els.summaryActivate) els.summaryActivate.disabled = els.activate.disabled;
  els.pinActive.disabled = controlsLocked || targetPending;
  els.session.disabled = !bridgeReady || !sessions.length || editingContext;
  els.newSession.disabled = !bridgeReady || catalogDelayed || !catalogLoaded || editingContext || Boolean(preferredSessionId);
  if (els.quickNewSession) els.quickNewSession.disabled = els.newSession.disabled;
  if (els.screenshotModeBtn) {
    els.screenshotModeBtn.hidden = !visionActive;
    els.screenshotModeBtn.disabled = controlsLocked;
  }
  if (els.readOnlyBtn) els.readOnlyBtn.disabled = controlsLocked;
  els.model.disabled = !bridgeReady || catalogDelayed || !session || !models.length || busy || editingContext;
  if (els.quickTabBtn) els.quickTabBtn.disabled = controlsLocked || targetPending;
  if (els.quickModelBtn) els.quickModelBtn.disabled = !bridgeReady || catalogDelayed || !session || !models.length || editingContext;
  els.input.readOnly = !session || controlsLocked;
  els.input.setAttribute("aria-invalid", String(tooLong));
  els.keyboardHint.hidden = els.input.readOnly;

  // This guide explains what blocks Send and offers a shortcut to the next input.
  let guide = [];
  if (tooLong) guide = [t("guideTooLong", { max: MAX_PROMPT_CHARS.toLocaleString() }), "", "", true];
  else if (pairing) guide = [t("guideSavingPair")];
  else if (!config.paired) guide = [t("guidePairStart"), "pair", t("connectToDsh")];
  else if (!bridgeReady) guide = bridgeIssue
    ? [bridgeIssue, "pair", t("guideCheckPairing"), true]
    : [t("guideWaitingDsh"), "pair", t("guideCheckPairing")];
  else if (targetPending) guide = [t("guideUpdatingTarget")];
  else if (targetDelayed) guide = [t("guideCheckingTarget")];
  else if (target.targetState !== "ready") {
    const reason = ({ closed: t("guideTabClosed"), unsupported: t("guideTabUnsupported") })[target.targetState];
    guide = target.tabs.length
      ? [reason || t("guidePinTab"), "target", t("guideChooseTab")]
      : [targetError || t("guideOpenWeb", { prefix: reason ? `${reason} ` : "" }), "", "", Boolean(targetError)];
  } else if (!catalogLoaded && !catalogDelayed) guide = [t("guideLoadingCatalog")];
  else if (!catalogDelayed && !newSessionPending && !preferredSessionId && !session) guide = sessions.length
    ? [t("guideChooseConv"), "session", t("guideChooseConvBtn")]
    : [t("guideNoConvs"), "newSession", t("guideSetupConvBtn")];
  else if (!catalogDelayed && session && !model) guide = models.length
    ? [t("guideChooseModel"), "model", t("guideChooseModelBtn")]
    : [t("guideNoModels")];
  renderComposerGuide(guide[0] ?? "", ...guide.slice(1));

  els.send.disabled = Boolean(guide.length || !catalogLoaded || catalogDelayed || preferredSessionId || busy || editingContext || composingPrompt || !length);
  if (els.retrySend) els.retrySend.hidden = els.send.disabled || !retryForDraft();
  const canSuggest = bridgeReady && catalogLoaded && !catalogDelayed && targetReady && Boolean(model);
  els.quickPrompts.hidden = !canSuggest;
  for (const chip of els.quickPrompts.querySelectorAll?.(".prompt-chip") ?? []) {
    chip.disabled = !canSuggest || els.input.readOnly || composingPrompt || Boolean(els.input.value);
  }

  const canStop = bridgeReady && Boolean(session) && busy && !controlsLocked;
  const restoreInputFocus = !canStop && document.activeElement === els.stop;
  els.send.hidden = canStop;
  els.stop.hidden = !canStop;
  if (!busy) stopConfirmations.delete(sessionId);
  const stopDeadline = stopConfirmations.get(sessionId);
  const awaitingStop = stopDeadline !== undefined && Date.now() < stopDeadline;
  els.stop.disabled = stopPending || awaitingStop || !canStop;
  if (restoreInputFocus) els.input.focus?.();

  els.charCount.hidden = length < 2000;
  if (length >= 2000) {
    els.charCount.textContent = `${length.toLocaleString()} / ${MAX_PROMPT_CHARS.toLocaleString()}`;
    toggleClass(els.charCount, "warn", length >= 14_000 && length <= MAX_PROMPT_CHARS);
    toggleClass(els.charCount, "over", tooLong);
  }

  const stopUnconfirmed = stopDeadline !== undefined && !awaitingStop;
  const activeBrowserAction = browserActionActivity?.active && typeof browserActionActivity.status === "string"
    && browserActionActivity.tabId === target.targetTabId
    ? browserActionActivity : null;
  const activity = stopPending ? t("actStopping")
    : awaitingStop ? t("actStopRequested")
    : stopUnconfirmed ? t("actStopUnconfirmed")
    : sendPending ? (autoScreenshot ? t("actCapturing") : t("actSending"))
    : activeBrowserAction ? activeBrowserAction.status
    : newSessionPending ? t("actCreatingSession")
    : preferredSessionId ? t("actLoadingSession")
    : modelPending ? t("actUpdatingModel")
    : awaitingReply ? t("actWaitingReply")
    : busy ? t("actTurnRunning")
    : "";
  const showBrowserAction = Boolean(activeBrowserAction && activity === activeBrowserAction.status);
  els.activityBar.hidden = !activity || (!showBrowserAction && Boolean(els.sendStatus.textContent));
  toggleClass(els.activityBar, "is-browser-action", showBrowserAction);
  if (els.activityText.textContent !== activity) {
    els.activityText.textContent = activity;
    els.activityText.title = activity;
  }
  if (els.activityStop) {
    els.activityStop.hidden = !showBrowserAction;
    els.activityStop.disabled = stopPending;
  }
  renderEffort();
  renderSyncStatus();
}

async function send() {
  if (els.send.disabled) return;
  if (document.activeElement === els.send) els.input.focus?.();
  const text = els.input.value.trim();
  const id = sessionId;
  const tabId = target.targetTabId;
  const screenshot = screenshotForSend();
  const revision = configRevision;
  const chat = activeChat(id);
  const retry = retryForDraft();
  const attempt = retry ?? { requestId: crypto.randomUUID(), context: sendContextKey(), text, at: Date.now() };
  const { requestId } = attempt;
  // Suspend the chat poll until the accepted user row is in order.
  chatRequest?.abort();
  catalogRequest?.abort();
  sendPending = true;
  setSendStatus("");
  updateComposer();
  try {
    const payload = { text, sessionId: id, targetTabId: tabId, screenshot, requestId, ...(readOnlyMode ? { readOnly: true } : {}), ...(retry ? { retry: true } : {}) };
    const result = await api("/ask", { body: payload, timeoutMs: ASK_TIMEOUT_MS });
    if (revision !== configRevision) return;
    chat.failedSend = null;
    chat.pending = result.pending === false ? null : result.requestId ?? requestId;
    if (!result.replayed) chat.live = [];
    addChatRow(id, { kind: "user", requestId, text, screenshot: result.screenshot === true, at: attempt.at });
    if (sessionId === id) els.input.value = "";
    drafts.delete(id);
    autoResizeInput();
  } catch (error) {
    if (revision === configRevision) {
      chat.failedSend = attempt;
      if (sessionId === id) setSendStatus(error?.name === "TimeoutError" ? t("sendUnconfirmed") : messageOf(error), true);
    }
  } finally {
    sendPending = false;
    updateComposer();
    void pollChat();
  }
}

async function pollChat() {
  if (!bridgeReady || !sessionId || chatCursor === null || chatRequest || sendPending) return;
  const id = sessionId;
  const chat = activeChat(id);
  const controller = new AbortController();
  chatRequest = controller;
  try {
    const traceParam = Number.isSafeInteger(chat.traceAfter) ? `&traceAfter=${chat.traceAfter}` : "&traceAfter=0";
    const { rows, chatEpoch: epoch, live, liveSeq, traces, traceSeq } = await api(
      `/chat?after=${chat.after}&sessionId=${encodeURIComponent(id)}&epoch=${encodeURIComponent(chatEpoch)}&liveSeq=${chat.liveSeq ?? 0}${traceParam}`,
      { signal: controller.signal, timeoutMs: CHAT_TIMEOUT_MS });
    if (controller.signal.aborted || sessionId !== id) return;
    if (!Array.isArray(rows) || typeof epoch !== "string") throw new Error("Unexpected reply data.");
    if (epoch !== chatEpoch) {
      void refreshBridge({ force: true });
      return;
    }
    chatDelayed = false;
    const liveChanged = applyLiveRows(chat, live, liveSeq);
    const tracesAdded = applyToolTraces(id, traces, traceSeq);
    let rowsAdded = false;
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.seq) || row.seq <= chat.after) continue;
      chat.after = row.seq;
      if (row.kind === "done" || row.kind === "error" || row.kind === "note") {
        if (row.requestId && row.requestId === chat.pending) {
          chat.pending = null;
          stopConfirmations.delete(id);
          setSendStatus("");
        }
      }
      if (row.kind !== "done" && typeof row.text === "string" && row.text) {
        const kind = row.kind === "error" ? "error"
          : row.kind === "note" ? "note"
            : row.kind === "task_event" ? "task-event"
              : row.kind === "thinking" ? "thinking" : "assistant";
        if (addChatRow(id, { kind, requestId: row.requestId, eventSeq: row.eventSeq, seq: row.seq, text: row.text, at: row.at ?? Date.now() })) rowsAdded = true;
        if (row.kind === "task_event") void refreshTasks();
      }
    }
    if (liveChanged && id === sessionId) renderLiveRows();
    updateComposer();
    // Keep the long poll attached while text is still arriving.
    if (liveChanged || rowsAdded || tracesAdded) setTimeout(() => void pollChat(), 60);
  } catch {
    if (!controller.signal.aborted && sessionId === id) {
      chatDelayed = true;
      renderSyncStatus();
    }
  } finally {
    if (chatRequest === controller) chatRequest = null;
  }
}

els.togglePair.addEventListener("click", () => {
  setPairOpen(els.pairForm.hidden);
  if (!els.pairForm.hidden) els.token.focus?.();
});
els.setupAction.addEventListener("click", openSetupDestination);
els.pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void savePair();
});
for (const field of [els.origin, els.token]) {
  field.addEventListener("input", () => {
    pairAwaitingConnection = false;
    setPairMsg("");
  });
}
function closeDrawerOnEscape(drawer, close, opener, { stopPropagation = false } = {}) {
  drawer.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    event.preventDefault();
    if (stopPropagation) event.stopPropagation?.();
    close();
    const target = typeof opener === "function" ? opener() : opener;
    target?.focus?.();
  });
}
closeDrawerOnEscape(els.pairForm, () => setPairOpen(false), () => els.togglePair, { stopPropagation: true });
closeDrawerOnEscape(els.settingsBody, () => {
  setSettingsCollapsed(true);
  void chrome.storage?.local?.set?.({ settingsCollapsed: true })?.catch?.(() => {});
}, () => settingsOpener || els.openSettings || els.toggleSettings);
els.origin.addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text");
  if (pasted && applyPastedBridgeJson(pasted)) event.preventDefault();
});
els.token.addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text");
  if (pasted && applyPastedBridgeJson(pasted)) event.preventDefault();
});

let copyPairPathTimer = null;
els.copyPairPath?.addEventListener("click", async () => {
  if (!await copyText(defaultPairingPath())) return;
  clearTimeout(copyPairPathTimer);
  els.copyPairPath.textContent = t("copied");
  copyPairPathTimer = setTimeout(() => {
    copyPairPathTimer = null;
    els.copyPairPath.textContent = t("copyPath");
  }, 1400);
});
els.importPairFile?.addEventListener("click", () => {
  els.pairFileInput?.click?.();
});
els.pairFileInput?.addEventListener("change", async () => {
  const file = els.pairFileInput.files?.[0];
  els.pairFileInput.value = "";
  if (!file) return;
  try {
    const raw = await file.text();
    const parsed = tryParseBridgeJson(raw);
    if (!parsed) {
      setPairMsg(t("fileImportFailed"), true);
      return;
    }
    els.origin.value = parsed.origin;
    els.token.value = parsed.token;
    setPairMsg(t("fileImported"));
    void savePair();
  } catch {
    setPairMsg(t("fileImportFailed"), true);
  }
});
els.toggleTokenVis?.addEventListener("click", () => {
  setTokenVisible(els.token.type === "password");
});
els.langPills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".lang-pill");
  if (!button) return;
  const choice = button.getAttribute("data-lang-choice") ?? "";
  applyLanguage(choice, { save: true });
});
els.themePills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".theme-pill");
  if (!button) return;
  const choice = button.getAttribute("data-theme-choice") ?? "";
  applyTheme(choice);
  void chrome.storage?.local?.set?.({ uiTheme })?.catch?.(() => {});
});
els.cursorThemePills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".cursor-theme-pill");
  if (!button) return;
  const choice = button.getAttribute("data-cursor-theme") ?? "";
  applyCursorTheme(choice, { save: true });
  // Repaint the pinned cursor now instead of waiting for the next browser action.
  void runtime({ type: "cursor-theme", theme: cursorTheme }).catch(() => {});
});
els.customCssPresets?.addEventListener("click", (event) => {
  const button = event.target?.closest?.("[data-css-preset]");
  const key = button?.getAttribute?.("data-css-preset");
  const preset = key ? CUSTOM_CSS_PRESETS[key] : null;
  if (!preset) return;
  customCssEnabled = true;
  if (!commitCustomCss(preset.css)) return;
  if (els.customCssInput) els.customCssInput.value = preset.css;
  void saveCustomCss();
});
els.customCssInput?.addEventListener("input", () => {
  if (!commitCustomCss(els.customCssInput.value)) return;
  setCustomCssStatus("");
  queueCustomCssSave();
});
const pauseCustomCss = () => {
  customCssEnabled = false;
  applyCustomCss(customCss);
  setCustomCssStatus(t("pausedCssStatus"));
  void saveCustomCss();
};
const enableCustomCss = () => {
  customCssEnabled = true;
  applyCustomCss(customCss);
  void saveCustomCss();
};
const clearCustomCss = () => {
  const previous = customCss;
  customCssEnabled = true;
  commitCustomCss("");
  if (els.customCssInput) els.customCssInput.value = "";
  void saveCustomCss();
  if (previous.trim()) {
    customCssUndoValue = previous;
    if (els.customCssUndo) els.customCssUndo.hidden = false;
    setCustomCssStatus(t("clearedCssStatus"));
    clearTimeout(customCssUndoTimer);
    customCssUndoTimer = setTimeout(() => {
      customCssUndoTimer = null;
      customCssUndoValue = "";
      if (els.customCssUndo) els.customCssUndo.hidden = true;
    }, 6_000);
    customCssUndoTimer.unref?.();
  }
};
els.customCssClear?.addEventListener("click", clearCustomCss);
els.customCssOff?.addEventListener("click", pauseCustomCss);
els.customCssEnable?.addEventListener("click", enableCustomCss);
els.customCssUndo?.addEventListener("click", () => {
  if (!customCssUndoValue) return;
  const restored = customCssUndoValue;
  customCssUndoValue = "";
  clearTimeout(customCssUndoTimer);
  customCssUndoTimer = null;
  if (els.customCssUndo) els.customCssUndo.hidden = true;
  customCssEnabled = true;
  commitCustomCss(restored);
  if (els.customCssInput) els.customCssInput.value = restored;
  setCustomCssStatus(t("restoredCssStatus"));
  void saveCustomCss();
});
els.screenshotModeBtn?.addEventListener("click", () => {
  applyScreenshotMode(!screenshotAutoEnabled, { save: true });
  updateComposer();
});
els.readOnlyBtn?.addEventListener("click", () => {
  applyReadOnlyMode(!readOnlyMode, { save: true });
  updateComposer();
});
els.readOnlyToggle?.addEventListener("change", () => {
  applyReadOnlyMode(els.readOnlyToggle.checked === true, { save: true });
  updateComposer();
});
els.allowPasswordsToggle?.addEventListener("change", () => {
  allowPasswordFields = els.allowPasswordsToggle.checked === true;
  void saveSafetyPreferences();
});
els.blockedDomainsInput?.addEventListener("input", () => {
  blockedDomainsText = els.blockedDomainsInput.value;
  clearTimeout(blockedDomainsTimer);
  blockedDomainsTimer = setTimeout(() => {
    blockedDomainsTimer = null;
    void saveSafetyPreferences();
  }, 500);
});
// A second panel on another tab should follow the same stylesheet.
chrome.storage?.onChanged?.addListener?.((changes, area) => {
  if (area !== "local") return;
  if (changes?.customCssEnabled) {
    customCssEnabled = changes.customCssEnabled.newValue !== false;
    applyCustomCss(customCss);
  }
  if (changes?.customCss) {
    const next = typeof changes.customCss.newValue === "string" ? changes.customCss.newValue : "";
    if (next !== customCss) applyCustomCss(next);
  }
});
els.refreshAll?.addEventListener("click", async () => {
  toggleClass(els.refreshAll, "spinning", true);
  try {
    await Promise.all([refreshTarget(), refreshBridge({ force: true }), refreshCatalog()]);
  } finally {
    setTimeout(() => toggleClass(els.refreshAll, "spinning", false), 350);
  }
});
els.quickNewSession?.addEventListener("click", () => void createSession());
els.summaryActivate?.addEventListener("click", () => void updateTarget("target-activate", target.targetTabId));
els.quickTabBtn?.addEventListener("click", () => toggleQuickPopover("tab"));
els.quickModelBtn?.addEventListener("click", () => toggleQuickPopover("model"));
wirePickerSearch(els.quickTabSearch, els.quickTabList, renderQuickTabPopover);
wirePickerSearch(els.quickModelSearch, els.quickModelList, renderQuickModelPopover);
els.quickPinActive?.addEventListener("click", () => {
  closeQuickPopovers({ restoreFocus: true });
  void pinCurrentActiveTab();
});
els.quickTabList?.addEventListener("click", (event) => {
  const button = event.target?.closest?.("[data-tab-id]");
  if (!button || button.disabled) return;
  const id = Number(button?.getAttribute?.("data-tab-id"));
  if (!Number.isInteger(id)) return;
  closeQuickPopovers({ restoreFocus: true });
  void updateTarget("target-set", id);
});
els.quickModelList?.addEventListener("click", (event) => {
  const button = event.target?.closest?.("[data-model-key]");
  const key = button?.getAttribute?.("data-model-key");
  if (!key || button.disabled) return;
  closeQuickPopovers({ restoreFocus: true });
  void changeModel(key);
});
els.quickEffortPills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".effort-pill");
  const effort = button?.getAttribute?.("data-effort");
  if (!effort) return;
  void changeEffort(effort);
});
document.addEventListener?.("click", (event) => {
  const clicked = event?.target;
  if (!clicked) return;
  const inQuick = els.quickTabPopover?.contains?.(clicked)
    || els.quickModelPopover?.contains?.(clicked)
    || els.quickTabBtn?.contains?.(clicked)
    || els.quickModelBtn?.contains?.(clicked);
  if (!inQuick) closeQuickPopovers();
});
document.addEventListener?.("keydown", (event) => {
  if (event?.key === "Escape" && ((els.quickTabPopover && !els.quickTabPopover.hidden) || (els.quickModelPopover && !els.quickModelPopover.hidden))) {
    event.preventDefault?.();
    closeQuickPopovers({ restoreFocus: true });
  }
});
els.mouseRestart?.addEventListener("click", async () => {
  if (!Number.isInteger(target.targetTabId)) return;
  try {
    await runtime({ type: "mouse-mode-start", tabId: target.targetTabId, force: true });
    await refreshTarget();
  } catch (error) {
    setSendStatus(messageOf(error), true);
  }
});
els.retrySend?.addEventListener("click", () => {
  if (retryForDraft()) void send();
});
function toggleUnifiedSettings(opener) {
  const next = !els.settingsBody.hidden;
  if (!next) settingsOpener = opener || null;
  settingsOpenedForPair = false;
  setSettingsCollapsed(next);
  void chrome.storage?.local?.set?.({ settingsCollapsed: next })?.catch?.(() => {});
}
els.openSettings?.addEventListener("click", () => toggleUnifiedSettings(els.openSettings));
els.toggleSettings?.addEventListener("click", () => toggleUnifiedSettings(els.toggleSettings));
els.closeSettings?.addEventListener("click", () => {
  setSettingsCollapsed(true);
  void chrome.storage?.local?.set?.({ settingsCollapsed: true })?.catch?.(() => {});
  (settingsOpener || els.openSettings || els.toggleSettings)?.focus?.();
});
els.pinActive?.addEventListener("click", () => void pinCurrentActiveTab());
els.showThinking?.addEventListener("change", () => {
  setShowThinking(els.showThinking.checked === true);
  void chrome.storage?.local?.set?.({ showThinking })?.catch?.(() => {});
});
els.target.addEventListener("change", () => els.target.value && void updateTarget("target-set", Number(els.target.value)));
els.activate.addEventListener("click", () => void updateTarget("target-activate", target.targetTabId));
els.session.addEventListener("change", () => { preferredSessionId = ""; selectSession(els.session.value); renderCatalog(); });
els.newSession.addEventListener("click", () => void createSession());
els.model.addEventListener("change", () => void changeModel(els.model.value));
els.effortPills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".effort-pill");
  const effort = button?.getAttribute?.("data-effort");
  if (effort) void changeEffort(effort);
});
els.stop?.addEventListener("click", () => void stopTurn());
els.activityStop?.addEventListener("click", () => void stopBrowserActionNow());
els.taskPause?.addEventListener("click", () => void controlTask("pause"));
els.taskResume?.addEventListener("click", () => void controlTask("resume"));
els.taskCancel?.addEventListener("click", () => void controlTask("cancel"));
els.taskDismiss?.addEventListener("click", dismissTaskCard);
els.taskCheckNow?.addEventListener("click", () => void controlTask("check-now"));
els.taskIntervalPills?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".task-interval-pill");
  const ms = Number(button?.getAttribute?.("data-ms"));
  if (Number.isFinite(ms)) void setTaskIntervalMs(ms);
});
function submitCustomTaskInterval() {
  const raw = String(els.taskIntervalInput?.value ?? "").trim();
  if (!raw) {
    els.taskIntervalInput?.focus?.();
    return;
  }
  const secs = Number(raw);
  void setTaskIntervalMs(secs * 1000);
}
els.taskIntervalSet?.addEventListener("click", submitCustomTaskInterval);
els.taskIntervalInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    submitCustomTaskInterval();
  }
});

els.input.addEventListener("input", () => {
  autoResizeInput();
  updateComposer();
});
els.input.addEventListener("compositionstart", () => {
  composingPrompt = true;
  updateComposer();
});
els.input.addEventListener("compositionend", () => {
  composingPrompt = false;
  updateComposer();
});
els.input.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229 || composingPrompt) return;
  if (event.key === "ArrowUp" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
      && !els.input.value && !els.input.readOnly) {
    const previous = chats.get(sessionId)?.rows.findLast((row) => row.kind === "user");
    if (!previous) return;
    event.preventDefault();
    els.input.value = previous.text;
    autoResizeInput();
    updateComposer();
    return;
  }
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
      els.send.disabled) return;
  event.preventDefault();
  if (!event.repeat) void send();
});
document.addEventListener?.("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && String(event.key).toLowerCase() === "c") {
    const rows = sessionId ? visibleRows(activeChat().rows) : [];
    const lastAssistant = [...rows].reverse().find((row) => row.kind === "assistant" && row.text);
    if (!lastAssistant) return;
    event.preventDefault();
    void copyText(lastAssistant.text).then((ok) => {
      if (ok) setSendStatus(t("copied"));
    });
  }
});
els.send.addEventListener("click", () => void send());
els.log.addEventListener("scroll", updateJumpButton);
els.jumpBottom?.addEventListener("click", scrollLogToBottom);
els.quickPrompts?.addEventListener("click", (event) => {
  const button = event.target?.closest?.(".prompt-chip");
  const key = button?.getAttribute?.("data-prompt");
  if (!key || els.quickPrompts.hidden || els.input.readOnly || composingPrompt || els.input.value) return;
  els.input.value = t(key);
  autoResizeInput();
  updateComposer();
  els.input.focus?.();
});
let copyChatTimer = null;
els.copyChat?.addEventListener("click", async () => {
  const rows = sessionId ? visibleRows(activeChat().rows) : [];
  if (!rows.length) return;
  const speaker = (kind) => ({
    user: t("speakerUser"),
    error: t("speakerError"),
    thinking: t("speakerThinking"),
    note: t("speakerNote"),
    "task-event": t("speakerTask"),
    "tool-trace": t("speakerTools"),
  })[kind] ?? "DSH";
  const formatted = rows
    .map((row) => {
      const body = row.kind === "tool-trace" && row.items
        ? row.items.map(item => `- ${item.summary || item.tool}`).join("\n") : row.text;
      return `**${speaker(row.kind)}:**\n${body}`;
    })
    .join("\n\n---\n\n");
  if (!await copyText(formatted)) return;
  clearTimeout(copyChatTimer);
  els.copyChat.textContent = t("copied");
  copyChatTimer = setTimeout(() => {
    copyChatTimer = null;
    els.copyChat.textContent = t("copyChat");
  }, 1400);
});
els.clearChat?.addEventListener("click", () => {
  if (!sessionId) return;
  const chat = activeChat();
  chat.historyRequest?.abort();
  chat.historyRequest = null;
  chat.historyLoaded = false;
  chat.viewCleared = true;
  chat.rows = [];
  chat.live = [];
  renderChat();
});
els.restoreHistory?.addEventListener("click", () => {
  if (!sessionId) return;
  void hydrateHistory(sessionId, { restore: true });
});

let targetTimer = null;
function onTabsChanged() {
  clearTimeout(targetTimer);
  targetTimer = setTimeout(() => void refreshTarget(), 100);
}
for (const event of [chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onUpdated, chrome.tabs.onActivated,
  chrome.tabs.onAttached, chrome.tabs.onDetached, chrome.tabs.onReplaced]) event?.addListener(onTabsChanged);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.browserTarget) onTabsChanged();
  if (area === "session" && changes.browserActionActivity) {
    browserActionActivity = changes.browserActionActivity.newValue ?? null;
    updateComposer();
  }
});
chrome.runtime?.onMessage?.addListener?.((message) => {
  if (message?.type === "browser-action-activity") {
    browserActionActivity = message.activity ?? null;
    updateComposer();
  }
});

document.addEventListener?.("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    stopSseStream();
    return;
  }
  if (config.paired) void refreshBridge({ force: true });
  void refreshTarget();
});

async function start() {
  await loadConfig();
  if (!config.paired) {
    bridgeUnavailable("idle", t("statusNotPaired"), "statusNotPaired");
    setPairOpen(true);
  } else {
    void refreshBridge({ force: true });
  }
  await refreshTarget();
  await autoPinActiveTab();
  setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    void refreshBridge();
    if (bridgeReady || targetDelayed) void refreshTarget();
  }, 5000);
  setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!sseActive) void pollChat();
  }, 1500);
}
void start();
