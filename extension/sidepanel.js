// DSH's Chrome surface. Sessions, model choices and messages are owned by DSH.
import { applyDomTranslations, createTranslator, resolveUiLanguage } from "./panel/i18n.js";
import { highlightCodeInto, splitCodeFences } from "./panel/markdown.js";
import { CUSTOM_CSS_PRESETS } from "./panel/presets.js";
import { STALE_AFTER_MS, deriveWork, formatDuration, pickTask, taskWaitingText, workTimes } from "./panel/work.js";

const BASE_PATH = "/api/dsh/browser-control";
const LOCAL_BRIDGE_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const MAX_PROMPT_CHARS = 16_000;
const STATE_TIMEOUT_MS = 4_000;
const CATALOG_TIMEOUT_MS = 8_000;
const STOP_TIMEOUT_MS = 8_000;
const STOP_CONFIRM_MS = 12_000;
const CHAT_TIMEOUT_MS = 32_000; // The Host normally holds a chat poll for up to 25 seconds.
const SVG_NS = "http://www.w3.org/2000/svg";

const els = Object.fromEntries([
  "log", "empty", "input", "send", "stop", "dot", "statusText", "pairForm", "origin", "token", "save", "saveManual", "bridgeJson", "manualPair", "pairMsg", "togglePair", "pairStatusBadge", "pairOriginPreview",
  "target", "targetStatus", "summaryActivate", "session", "newSession", "quickNewSession", "sendStatus", "retrySend",
  "quickTabBtn", "quickModelBtn", "quickTabPopover", "quickTabList", "quickPinActive", "quickModelPopover", "quickModelList", "quickEffortRow", "quickEffortPills",
  "composerBar", "composerModelName", "modelMenuNote", "contextBtn", "contextRing", "contextPercent", "contextPopover",
  "contextBadge", "contextModel", "contextHeadline", "contextTokens", "contextMeter", "contextMeterFill",
  "contextBreakdownBlock", "contextBreakdown", "contextNote",
  "showThinking", "thinkingHint",
  "refreshAll", "themePills", "langPills", "cursorThemePills", "copyPairPath", "importPairFile", "pairFileInput", "pairFilePath", "toggleTokenVis",
  "customCssInput", "customCssClear", "customCssUndo", "customCssEnable", "customCssPresets", "customCssCount", "customCssStatus", "customCssBox", "customCssActiveBadge", "customCssOff",
  "readOnlyToggle", "readOnlyBtn", "allowPasswordsToggle", "blockedDomainsInput", "blockedDomainsStatus", "screenshotModeBtn",
  "mouseNotice", "mouseNoticeText", "mouseRestart",
  "openSettings", "closeSettings", "settingsBody", "summaryTabDot", "summaryTabText", "summaryTabHost", "summaryTargetState", "pinActive",
  "chatToolbar", "chatCount", "copyChat", "clearChat", "restoreHistory", "quickPrompts", "jumpBottom", "syncStatus",
  "charCount", "keyboardHint", "composerHint", "setupAction",
  "contextShell", "composer", "setupView", "setupProgress", "setupTitle", "setupText", "setupTabStep", "setupChatStep", "setupChatList", "setupChatOr",
  "setupModelStep", "setupModelList", "setupError", "setupBack", "extensionVersion",
  "workStatus", "workTitle", "workTime", "workDetail", "workMeta", "workAnnounce", "workDismiss", "workElsewhere", "activityStop",
  "taskCard", "taskStatusBadge", "taskStep", "taskPause", "taskResume", "taskCancel", "taskDismiss", "taskOthers",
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
let modelMenuKey = "";
// Last context measurement, and the conversation + model it belongs to.
let usage = null;
let usageRequest = null;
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
let lastSentPrompt = "";
let lastFailedPrompt = "";
let clearedViewSessions = new Set();
let lastCatalogRevision = 0;
let lastTasksRevision = 0;
let sseController = null;
let sseActive = false;
let sessionTasks = [];
let taskActionPending = false;
let taskAction = "";
let focusedTaskId = "";
// The Host's last work snapshot for one conversation, and when it arrived.
let work = null;
let workSequence = 0;
let workTimer = null;
let workDueRefresh = 0;
let everConnected = false;
let sendCapturing = false;
const dismissedOutcomes = new Map();
// First-run guide: connect, tab, conversation (and a model only if one is missing).
let setupMode = false;
let setupListKey = "";
let otherTasksKey = "";
let elsewhereKey = "";
let browserActionActivity = null;
let extensionUpdate = null;
const dismissedTasks = new Map();
const liveElements = new Map();
let tailThinkingEl = null;
let tailThinkingRows = [];
let tailThinkingHasLive = false;
const historyLoaded = new Set();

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
  const label = config.paired ? t("setupChangeConnection") : t("setupConnectTitle");
  if (els.togglePair.textContent !== label) els.togglePair.textContent = label;
  els.togglePair.setAttribute("aria-expanded", String(open));
}

function closeQuickPopovers({ restoreFocus = false } = {}) {
  let trigger = null;
  for (const [popover, button] of [
    [els.quickTabPopover, els.quickTabBtn],
    [els.quickModelPopover, els.quickModelBtn],
    [els.contextPopover, els.contextBtn],
  ]) {
    if (popover && !popover.hidden) {
      popover.hidden = true;
      trigger = button;
    }
    button?.setAttribute?.("aria-expanded", "false");
  }
  if (restoreFocus) trigger?.focus?.();
}

function renderQuickTabPopover() {
  if (!els.quickTabList || els.quickTabPopover?.hidden) return;
  const tabs = Array.isArray(target.tabs) ? target.tabs : [];
  const blocked = Array.isArray(target.blockedTabs) ? target.blockedTabs : [];
  const items = [];
  if (tabs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "quick-popover-empty";
    empty.textContent = t("quickPickerNoTabs");
    items.push(empty);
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
    for (const item of blocked.slice(0, 6)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "quick-popover-item";
      btn.disabled = true;
      const main = document.createElement("span");
      main.className = "quick-popover-item-main";
      main.textContent = `${titleOf(item)} — ${item.reason}`;
      btn.append(main);
      items.push(btn);
    }
  }
  els.quickTabList.replaceChildren(...items);
  if (els.quickPinActive) els.quickPinActive.hidden = els.pinActive?.hidden === true;
}

function formatCapacity(tokens) {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}K` : String(tokens);
}

function modelOptions() {
  return [...(els.quickModelList?.children ?? [])].filter((node) => node.getAttribute?.("data-model-key"));
}

function renderQuickModelPopover() {
  if (!els.quickModelList || els.quickModelPopover?.hidden) return;
  const session = currentSession();
  const selectedModel = currentModel();
  const selectedKey = session?.selection ? modelKey(session.selection) : "";
  const busy = Boolean(session) && conversationBusy();
  const locked = !bridgeReady || catalogDelayed || !session || busy || modelPending || sendPending || stopPending;

  const efforts = effortsOf(selectedModel);
  const currentEffort = activeEffortOf(selectedModel)?.id ?? "";
  els.modelMenuNote.hidden = !busy;
  els.modelMenuNote.textContent = busy ? t("modelMenuBusy") : "";

  // Rebuilding an unchanged menu would drop keyboard focus on every refresh.
  const key = JSON.stringify([models, selectedKey, currentEffort, locked, currentUiLang()]);
  if (key === modelMenuKey) return;
  modelMenuKey = key;
  const focused = document.activeElement;
  const focusedModel = focused?.getAttribute?.("data-model-key");
  const focusedEffort = focused?.getAttribute?.("data-effort");

  if (els.quickEffortRow && els.quickEffortPills) {
    els.quickEffortRow.hidden = efforts.length === 0;
    els.quickEffortPills.replaceChildren(...efforts.map((effort) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `effort-pill${effort.id === currentEffort ? " active" : ""}`;
      btn.textContent = effort.name || effort.id;
      btn.title = effort.description || effort.name || effort.id;
      btn.setAttribute("data-effort", effort.id);
      btn.setAttribute("aria-pressed", String(effort.id === currentEffort));
      btn.disabled = locked;
      return btn;
    }));
  }

  const items = [];
  if (models.length === 0) {
    const empty = document.createElement("div");
    empty.className = "quick-popover-empty";
    empty.textContent = t("quickPickerNoModels");
    items.push(empty);
  } else {
    for (const item of models) {
      const itemKey = modelKey(item);
      const active = itemKey === selectedKey;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `quick-popover-item model-option${active ? " active" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(active));
      btn.setAttribute("data-model-key", itemKey);
      btn.title = item.label || item.model;
      btn.disabled = locked;
      const copy = document.createElement("span");
      copy.className = "model-option-copy";
      const main = document.createElement("bdi");
      main.className = "quick-popover-item-main";
      main.textContent = item.label || item.model;
      const sub = document.createElement("span");
      sub.className = "quick-popover-item-sub";
      sub.textContent = [item.providerLabel || item.provider, item.vision ? t("visionBadge") : ""].filter(Boolean).join(" · ");
      copy.append(main, sub);
      const capacity = document.createElement("span");
      capacity.className = `model-option-capacity${item.contextWindow ? "" : " is-unknown"}`;
      capacity.textContent = item.contextWindow
        ? t("modelCapacity", { size: formatCapacity(item.contextWindow) })
        : t("modelCapacityUnknown");
      const check = document.createElement("span");
      check.className = "model-option-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = active ? "✓" : "";
      btn.append(copy, capacity, check);
      items.push(btn);
    }
  }
  els.quickModelList.replaceChildren(...items);

  if (focusedModel) modelOptions().find((node) => node.getAttribute("data-model-key") === focusedModel)?.focus?.();
  else if (focusedEffort) {
    [...els.quickEffortPills.children].find((node) => node.getAttribute("data-effort") === focusedEffort)?.focus?.();
  }
}

// --------------------------------------------------------------- context usage

const RING_LENGTH = 2 * Math.PI * 6;

/** Everything a measurement depends on besides the conversation's own history. */
function usageKey() {
  const selection = currentSession()?.selection;
  return selection ? JSON.stringify([sessionId, selection.provider, selection.model, readOnlyMode]) : "";
}

/** The unsent draft travels with the next request, at the Harness's own text density. */
function draftTokens() {
  const length = els.input.value.trim().length;
  return length ? Math.ceil(length / 4) + 8 : 0;
}

async function refreshUsage() {
  renderContext();
  const key = usageKey();
  if (!bridgeReady || !key || modelPending) return;
  if (usageRequest) {
    if (usageRequest.key === key) {
      usageRequest.again = true;
      return;
    }
    usageRequest.controller.abort();
  }
  const request = { key, controller: new AbortController(), again: false };
  usageRequest = request;
  const revision = configRevision;
  let modelMoved = false;
  try {
    const result = await api(`/usage?sessionId=${encodeURIComponent(sessionId)}${readOnlyMode ? "&readOnly=1" : ""}`,
      { signal: request.controller.signal, timeoutMs: STATE_TIMEOUT_MS });
    if (revision !== configRevision || usageKey() !== key) return;
    // The model may have been switched from DSH itself since the last catalog.
    modelMoved = Boolean(result.selection) && modelKey(result.selection) !== modelKey(currentSession().selection);
    if (!modelMoved) usage = { key, data: result };
  } catch {
    // Keep the last good figure for this conversation and model.
    if (revision === configRevision && usageKey() === key && usage?.key !== key) usage = { key, data: null };
  } finally {
    if (usageRequest === request) {
      usageRequest = null;
      renderContext();
      if (modelMoved) void refreshCatalog();
      else if (request.again) void refreshUsage();
    }
  }
}

function contextView() {
  const key = usageKey();
  const data = bridgeReady && key && usage?.key === key ? usage.data : undefined;
  const limit = data?.contextWindow ?? null;
  const draft = data?.usedTokens == null ? 0 : draftTokens();
  const used = data?.usedTokens == null ? null : data.usedTokens + draft;
  const ratio = used === null || !limit ? null : used / limit;
  const estimated = data?.source !== "provider" || draft > 0;
  let percent = "—";
  if (ratio !== null) {
    const whole = ratio > 1 ? Math.max(101, Math.round(ratio * 100)) : Math.round(ratio * 100);
    percent = `${estimated ? "~" : ""}${used > 0 && whole === 0 ? "<1" : whole}%`;
  }
  return { key, data, limit, draft, used, ratio, estimated, percent, over: ratio !== null && ratio > 1 };
}

function renderContext() {
  if (!els.contextBtn) return;
  const { key, data, limit, draft, used, ratio, estimated, percent, over } = contextView();
  if (els.contextPercent.textContent !== percent) els.contextPercent.textContent = percent;
  const filled = ratio === null ? 0 : Math.min(ratio, 1);
  els.contextRing.setAttribute("stroke-dasharray", `${(filled * RING_LENGTH).toFixed(2)} ${RING_LENGTH.toFixed(2)}`);
  toggleClass(els.contextBtn, "is-over", over);
  toggleClass(els.contextBtn, "is-high", !over && ratio !== null && ratio >= 0.8);
  const label = ratio === null ? t("contextAriaUnavailable")
    : t(over ? "contextAriaOver" : estimated ? "contextAriaEstimated" : "contextAria", { percent: percent.replace("~", "") });
  els.contextBtn.setAttribute("aria-label", label);
  els.contextBtn.title = label;
  if (els.contextPopover.hidden) return;

  const session = currentSession();
  const model = currentModel();
  els.contextModel.textContent = model?.label || model?.model || session?.selection?.model || t("noModel");
  els.contextBadge.hidden = used === null;
  els.contextBadge.textContent = used === null ? "" : t(over ? "contextOver" : estimated ? "contextEstimated" : "contextReported");
  els.contextBadge.className = `badge ${over ? "is-bad" : estimated ? "text-only" : "is-ok"}`;
  els.contextHeadline.textContent = ratio !== null ? t("contextPercentUsed", { percent })
    : data && used !== null ? t("contextNoLimit")
    : key && data === undefined && bridgeReady ? t("contextCalculating") : t("contextNoUsage");
  const count = (value) => value.toLocaleString();
  els.contextTokens.textContent = data
    ? t("contextTokens", {
      used: used === null ? "—" : `${estimated ? "~" : ""}${count(used)}`,
      limit: limit ? count(limit) : "—",
    })
    : "";
  els.contextMeter.hidden = ratio === null;
  els.contextMeter.setAttribute("aria-valuenow", String(Math.round(filled * 100)));
  els.contextMeterFill.style?.setProperty("width", `${(filled * 100).toFixed(1)}%`);
  toggleClass(els.contextMeter, "is-over", over);

  const parts = used === null ? [] : [
    ["contextSystem", data.breakdown.system],
    ["contextToolDefinitions", data.breakdown.tools],
    ["contextMessages", data.breakdown.messages],
    ["contextToolResults", data.breakdown.toolResults],
    ["contextAttachments", data.breakdown.attachments],
    ["contextDraft", draft || undefined],
    ["contextOther", data.breakdown.other],
  ].filter(([, tokens]) => tokens !== undefined);
  els.contextBreakdownBlock.hidden = parts.length === 0;
  els.contextBreakdown.replaceChildren(...parts.map(([name, tokens]) => {
    const row = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = t(name);
    const value = document.createElement("span");
    value.className = "context-breakdown-value";
    value.textContent = count(tokens);
    row.append(text, value);
    return row;
  }));

  const notes = [];
  if (!bridgeReady) notes.push(t("contextDisconnected"));
  else if (!session) notes.push(t("contextNeedsConversation"));
  else if (!session.selection) notes.push(t("contextNeedsModel"));
  else if (data === null) notes.push(t("contextUnreachable"));
  else if (data) {
    if (used === null) notes.push(t("contextUsageMissing"));
    if (!limit) notes.push(t("contextLimitMissing"));
    if (over) notes.push(t("contextOverNote", { n: count(used - limit) }));
    if (data.summarized) notes.push(t("contextSummarized"));
    if (used !== null) {
      if (estimated) notes.push(t("contextEstimateNote"));
      notes.push(t("contextSendNote"));
    }
  }
  els.contextNote.textContent = notes.join(" ");
}

/** Keep an upward popup on screen, and the context popover over its indicator. */
function placeComposerPopup(popover, anchor) {
  const bar = els.composerBar;
  if (!popover.style || !bar?.getBoundingClientRect) return;
  popover.style.maxHeight = `${Math.max(140, bar.getBoundingClientRect().top - 12)}px`;
  if (!anchor) return;
  const centered = anchor.offsetLeft + anchor.offsetWidth / 2 - popover.offsetWidth / 2;
  popover.style.left = `${Math.max(0, Math.min(centered, bar.offsetWidth - popover.offsetWidth))}px`;
}

function toggleQuickPopover(kind) {
  const [popover, trigger] = kind === "tab" ? [els.quickTabPopover, els.quickTabBtn]
    : kind === "model" ? [els.quickModelPopover, els.quickModelBtn]
      : [els.contextPopover, els.contextBtn];
  if (!popover) return;
  const willOpen = popover.hidden;
  closeQuickPopovers();
  if (!willOpen) return;
  if (!settingsCollapsed) {
    settingsCollapsed = true;
    renderDrawers();
  }
  popover.hidden = false;
  trigger?.setAttribute?.("aria-expanded", "true");
  if (kind === "tab") {
    renderQuickTabPopover();
  } else if (kind === "model") {
    modelMenuKey = "";
    renderQuickModelPopover();
    placeComposerPopup(popover);
    const options = modelOptions().filter((node) => !node.disabled);
    (options.find((node) => node.getAttribute("aria-selected") === "true") ?? options[0] ?? popover).focus?.();
  } else {
    renderContext();
    placeComposerPopup(popover, trigger);
    popover.focus?.();
    void refreshUsage();
  }
}

function renderDrawers() {
  const settingsOpen = !settingsCollapsed;
  if (settingsOpen) closeQuickPopovers();
  els.settingsBody.hidden = !settingsOpen;
  els.openSettings?.setAttribute("aria-expanded", String(settingsOpen));
  renderPairToggleLabel();
  renderSetup();
}

// ------------------------------------------------------------- first-time setup

/** The one step the panel is asking for, or "" for the everyday view. */
function setupStep() {
  if (!els.pairForm.hidden) return "connect";
  if (!setupMode) return "";
  if (!config.paired || !bridgeReady) return "waiting";
  if (target.targetState !== "ready") return "tab";
  if (!currentSession()) return "chat";
  if (!currentModel() && models.length) return "model";
  return "";
}

function finishSetup() {
  setupMode = false;
  void chrome.storage?.local?.set?.({ setupPending: false })?.catch?.(() => {});
}

function setupButtons(container, items) {
  container.replaceChildren(...items.map(([attribute, value, label, detail]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "setup-option";
    button.setAttribute(attribute, value);
    const main = document.createElement("bdi");
    main.textContent = label;
    button.append(main);
    if (detail) {
      const sub = document.createElement("span");
      sub.className = "quick-popover-item-sub";
      sub.textContent = detail;
      button.append(sub);
    }
    return button;
  }));
}

function renderSetup() {
  if (!els.setupView) return;
  // Everything is confirmed: leave the guide for good.
  if (setupMode && els.pairForm.hidden && catalogLoaded && config.paired && bridgeReady
    && target.targetState === "ready" && currentModel()) finishSetup();
  const step = settingsCollapsed ? setupStep() : "";
  els.setupView.hidden = !step;
  if (els.contextShell) els.contextShell.hidden = Boolean(step);
  if (els.composer) els.composer.hidden = Boolean(step);
  if (!step) return;
  closeQuickPopovers();
  const number = { connect: 1, waiting: 1, tab: 2, chat: 3 }[step];
  els.setupProgress.hidden = !number || !setupMode;
  els.setupProgress.textContent = number ? t("setupStep", { n: number }) : "";
  const [title, text] = ({
    connect: ["setupConnectTitle", "setupConnectText"],
    waiting: ["setupConnectTitle", "setupWaitingText"],
    tab: ["setupTabTitle", "setupTabText"],
    chat: ["setupChatTitle", catalogLoaded ? "setupChatText" : "setupLoading"],
    model: ["setupModelTitle", "setupModelText"],
  })[step];
  els.setupTitle.textContent = t(title);
  els.setupText.textContent = t(text);
  els.setupTabStep.hidden = step !== "tab";
  els.setupChatStep.hidden = step !== "chat" || !catalogLoaded;
  els.setupModelStep.hidden = step !== "model";
  els.setupBack.hidden = step !== "waiting" && !(step === "connect" && config.paired);
  els.setupBack.textContent = t(step === "waiting" ? "setupChangeConnection" : "back");
  const error = step === "waiting" ? bridgeIssue : step === "tab" ? targetError : "";
  els.setupError.textContent = error;
  els.setupError.hidden = !error;

  const key = JSON.stringify([step, sessions.map((row) => [row.id, row.title]), models.map(modelKey), currentUiLang()]);
  if (key === setupListKey) return;
  setupListKey = key;
  if (step === "chat") {
    els.setupChatOr.hidden = !sessions.length;
    setupButtons(els.setupChatList, sessions.map((row) => ["data-session", row.id, row.title?.trim() || t("untitledConversation")]));
  }
  if (step === "model") {
    setupButtons(els.setupModelList, models.map((row) => ["data-model-key", modelKey(row), row.label || row.model, row.providerLabel || row.provider]));
  }
}

function setTokenVisible(visible) {
  els.token.type = visible ? "text" : "password";
  els.toggleTokenVis.setAttribute("aria-pressed", String(visible));
  els.toggleTokenVis.setAttribute("aria-label", visible ? "Hide token" : "Show token");
}

function setPairOpen(open, { focusToggle = true } = {}) {
  const returnFocus = !open && focusToggle && els.pairForm.contains?.(document.activeElement);
  els.pairForm.hidden = !open;
  if (open) {
    settingsCollapsed = true;
    els.token.placeholder = config.paired ? "Paste a new token to replace the saved one" : "Paste the token";
  } else {
    els.token.value = "";
    els.bridgeJson.value = "";
    setTokenVisible(false);
    pairAwaitingConnection = false;
    setPairMsg("");
  }
  renderDrawers();
  if (returnFocus) els.openSettings?.focus?.();
}

function setSettingsCollapsed(collapsed) {
  settingsCollapsed = collapsed;
  // Settings replaces an open connection form; it is reachable from there again.
  if (!collapsed && !els.pairForm.hidden && config.paired) {
    els.pairForm.hidden = true;
    els.token.value = "";
    els.bridgeJson.value = "";
    setTokenVisible(false);
    pairAwaitingConnection = false;
    setPairMsg("");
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
    els.bridgeJson.focus?.();
    return;
  }
  if (setupDestination === "quickModelBtn" || setupDestination === "quickTabBtn") {
    const kind = setupDestination === "quickTabBtn" ? "tab" : "model";
    if ((kind === "tab" ? els.quickTabPopover : els.quickModelPopover).hidden) toggleQuickPopover(kind);
    return;
  }
  els[setupDestination].focus?.();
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
    renderWork();
    updateChatToolbar();
    renderSyncStatus();
    renderQuickTabPopover();
    renderQuickModelPopover();
    setupListKey = otherTasksKey = elsewhereKey = "";
    renderSetup();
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
    "origin", "token", "uiTheme", "uiLang", "setupPending", "showThinking",
    "cursorTheme", "customCss", "customCssEnabled", "screenshotAuto", "readOnlyMode",
    "allowPasswordFields", "blockedDomains",
  ]);
  const {
    origin, token, uiTheme: savedTheme, uiLang: savedLang, setupPending,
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
  // The panel always opens on the conversation. Setup shows until it was finished once.
  setupMode = !config.paired || setupPending === true;
  if (els.extensionVersion) {
    const version = chrome.runtime?.getManifest?.().version;
    els.extensionVersion.textContent = version ? t("extensionVersion", { v: version }) : "";
  }
  renderDrawers();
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
  const pastedText = els.bridgeJson.value.trim();
  const pasted = tryParseBridgeJson(pastedText);
  if (pastedText && !pasted) {
    setPairMsg(t("pasteInvalid"), true);
    return;
  }
  const parsed = pasted || tryParseBridgeJson(els.token.value) || tryParseBridgeJson(els.origin.value);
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
  els.save.disabled = els.saveManual.disabled = els.bridgeJson.disabled = els.origin.disabled = els.token.disabled = els.toggleTokenVis.disabled = true;
  setPairMsg("Connecting to the local DSH bridge…");
  updateComposer();
  try {
    await runtime({ type: "pair", origin, token });
    if (!config.paired || config.origin !== origin || config.token !== token) {
      ++configRevision;
      chatRequest?.abort();
      catalogRequest?.abort();
      chats.clear();
      usage = null;
      liveElements.clear();
      tailThinkingEl = null;
      tailThinkingRows = [];
      tailThinkingHasLive = false;
      historyLoaded.clear();
      stopConfirmations.clear();
      dismissedTasks.clear();
      chatCursor = null;
      chatEpoch = null;
      chatDelayed = catalogDelayed = catalogLoaded = false;
      sessions = [];
      models = [];
      sessionTasks = [];
      work = null;
      everConnected = false;
      dismissedOutcomes.clear();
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
      renderCatalog();
    }
    // Connecting for the first time: remember that setup is still under way.
    if (!config.paired) {
      setupMode = true;
      void chrome.storage?.local?.set?.({ setupPending: true })?.catch?.(() => {});
    }
    config = { origin, token, paired: true };
    renderPairToggleLabel();
    els.origin.value = origin;
    els.token.value = "";
    els.bridgeJson.value = "";
    setTokenVisible(false);
    els.token.placeholder = "Paste a new token to replace the saved one";
    pairAwaitingConnection = !els.pairForm.hidden;
    setPairMsg("Settings saved. Waiting for Chrome to connect to DSH…");
  } catch (error) {
    setPairMsg(messageOf(error), true);
  } finally {
    els.save.disabled = els.saveManual.disabled = els.bridgeJson.disabled = els.origin.disabled = els.token.disabled = els.toggleTokenVis.disabled = false;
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
  const name = model?.label || model?.model || session?.selection?.model || t("noModel");
  const detail = effort ? `${name} · ${effort.name || effort.id}` : name;
  els.composerModelName.textContent = name;
  els.quickModelBtn.title = detail;
  els.quickModelBtn.setAttribute("aria-label", `${t("model")}: ${detail}`);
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
  els.summaryActivate.hidden = targetDelayed || targetState !== "ready" || tab.active;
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
  if (focused === els.summaryActivate || focused === els.pinActive || focused === els.target) els.quickTabBtn.focus?.();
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

/** The Host's snapshot of the open conversation, if one has arrived. */
function currentWork() {
  return work && work.sessionId === sessionId ? work.data : null;
}

function conversationBusy() {
  if (!sessionId) return false;
  const snapshot = currentWork();
  const turnActive = snapshot ? Boolean(snapshot.turn) : Boolean(currentSession()?.busy);
  return turnActive || Boolean(chats.get(sessionId)?.pending);
}

function activeChat(id = sessionId) {
  if (!chats.has(id)) chats.set(id, { after: chatCursor ?? 0, rows: [], live: [], liveSeq: 0, pending: null });
  return chats.get(id);
}

// ------------------------------------------------------------------ work status

function focusedTask() {
  return pickTask(sessionTasks, { focusedId: focusedTaskId, dismissed: dismissedTasks });
}

const TASK_STATUS_KEYS = {
  running: "taskStatusRunning", waiting: "taskStatusWaiting", waiting_for_tab: "taskStatusWaitingTab",
  paused: "taskStatusPaused", completed: "taskStatusCompleted", failed: "taskStatusFailed", cancelled: "taskStatusCancelled",
};
const taskStatusLabel = (status) => TASK_STATUS_KEYS[status] ? t(TASK_STATUS_KEYS[status]) : status;

/** The collapsed details of the task the status area is speaking for. */
function renderTaskDetails(current) {
  if (!els.taskCard) return;
  if (!current || !sessionId) {
    els.taskCard.hidden = true;
    return;
  }
  els.taskCard.hidden = false;
  const badgeClass = current.status === "waiting" || current.status === "waiting_for_tab" ? "is-waiting"
    : current.status === "paused" ? "is-paused"
      : current.status === "completed" ? "is-completed"
        : current.status === "failed" || current.status === "cancelled" ? "is-failed" : "";
  els.taskStatusBadge.className = `task-status-badge${badgeClass ? ` ${badgeClass}` : ""}`;
  els.taskStatusBadge.textContent = taskStatusLabel(current.status);
  els.taskStep.textContent = current.step || current.id;
  els.taskStep.title = `${current.id} — ${current.step || ""}`;
  els.taskWaitingLabel.textContent = t("taskWaitingLabel");
  els.taskVerifiedLabel.textContent = t("taskVerifiedLabel");
  els.taskNextLabel.textContent = t("taskNextLabel");
  const waitingText = taskWaitingText(t, current);
  els.taskWaitingRow.hidden = !waitingText;
  els.taskWaitingFor.textContent = waitingText;
  const verified = current.lastVerified || current.stopReason || "";
  els.taskVerifiedRow.hidden = !verified;
  els.taskLastVerified.textContent = verified;
  const isWaiting = ["waiting", "waiting_for_tab"].includes(current.status);
  const hasNext = isWaiting && Number.isFinite(current.nextCheckAt);
  els.taskNextRow.hidden = !hasNext;
  if (hasNext) {
    const left = current.nextCheckAt - Date.now();
    els.taskNextCheck.textContent = left > 0 ? `${formatTime(current.nextCheckAt)} (${formatDuration(left)})` : t("workChecking");
  }
  els.taskIntervalRow.hidden = !["waiting", "waiting_for_tab", "paused"].includes(current.status);
  els.taskIntervalLabel.textContent = t("checkEvery");
  els.taskIntervalSet.textContent = t("setInterval");
  els.taskIntervalSet.disabled = els.taskIntervalInput.disabled = taskActionPending || !bridgeReady;
  const activeMs = Number(current.currentIntervalMs || current.checkIntervalMs || 0);
  if (document.activeElement !== els.taskIntervalInput && activeMs > 0) {
    els.taskIntervalInput.placeholder = `${Math.round(activeMs / 1000)}s`;
  }
  for (const pill of els.taskIntervalPills?.querySelectorAll?.(".task-interval-pill") ?? []) {
    const ms = Number(pill.getAttribute?.("data-ms"));
    toggleClass(pill, "active", ms === activeMs);
    pill.setAttribute?.("aria-pressed", String(ms === activeMs));
    pill.disabled = taskActionPending || !bridgeReady;
  }
}

function linkButtons(container, items) {
  container.replaceChildren(...items.map(([attribute, value, label]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "work-link";
    button.setAttribute(attribute, value);
    button.textContent = label;
    return button;
  }));
}

/** Active work must not hide behind the task or conversation being shown. */
function renderOtherWork(current) {
  const others = current ? sessionTasks.filter((task) => task.id !== current.id && ["running", "waiting", "waiting_for_tab", "paused"].includes(task.status)) : [];
  const taskKey = JSON.stringify(others.map((task) => [task.id, task.status, task.step]));
  if (els.taskOthers && taskKey !== otherTasksKey) {
    otherTasksKey = taskKey;
    linkButtons(els.taskOthers, others.map((task) => ["data-task", task.id, `${taskStatusLabel(task.status)} · ${task.step || task.id}`]));
  }
  const elsewhere = bridgeReady ? currentWork()?.elsewhere ?? [] : [];
  const rows = elsewhere.slice(0, 3).map((item) => {
    const title = sessions.find((row) => row.id === item.sessionId)?.title?.trim() || t("untitledConversation");
    const key = item.state === "input" ? "workElsewhereInput" : item.state === "waiting" ? "workElsewhereWaiting" : "workElsewhereWorking";
    return ["data-session", item.sessionId, t(key, { title })];
  });
  const key = JSON.stringify(rows);
  if (els.workElsewhere && key !== elsewhereKey) {
    elsewhereKey = key;
    linkButtons(els.workElsewhere, rows);
  }
  return rows.length > 0;
}

/** The browser action for the pinned tab, as published by the extension worker. */
function targetAction() {
  const active = browserActionActivity;
  if (!active?.active || typeof active.status !== "string") return null;
  return !target.targetTabId || !active.tabId || active.tabId === target.targetTabId ? active : null;
}

function workView() {
  const id = sessionId;
  const stopDeadline = stopConfirmations.get(id);
  const awaitingStop = stopDeadline !== undefined && Date.now() < stopDeadline;
  const lastKnown = currentWork();
  // While disconnected an old snapshot only says that work was running.
  const snapshot = bridgeReady ? lastKnown : null;
  return deriveWork({
    t,
    now: Date.now(),
    paired: config.paired,
    connected: bridgeReady,
    connectionLost: everConnected || Boolean(bridgeIssue),
    hasConversation: Boolean(sessionId),
    snapshot,
    stale: Boolean(snapshot) && Date.now() - work.receivedAt > STALE_AFTER_MS,
    task: focusedTask(),
    action: targetAction(),
    sendPending,
    capturing: sendCapturing,
    failedSend: Boolean(lastFailedPrompt),
    stopPending,
    awaitingStop,
    stopUnconfirmed: stopDeadline !== undefined && !awaitingStop,
    taskPending: taskAction,
    awaitingReply: Boolean(id && chats.get(id)?.pending),
    sessionBusy: Boolean(currentSession()?.busy) || (!bridgeReady && Boolean(lastKnown?.turn)),
    creatingSession: newSessionPending || Boolean(preferredSessionId),
    switchingModel: modelPending,
    dismissedOutcomeAt: dismissedOutcomes.get(id) ?? 0,
  });
}

function show(element, visible, disabled = false) {
  if (!element) return;
  element.hidden = !visible;
  element.disabled = Boolean(disabled);
}

function renderWork() {
  if (!els.workStatus) return;
  clearTimeout(workTimer);
  workTimer = null;
  const view = workView();
  const task = view ? focusedTask() : null;
  renderTaskDetails(task);
  const elsewhere = renderOtherWork(task);
  // Errors and delays stay visible even when there is no work state to name.
  els.workStatus.hidden = !view && !els.sendStatus.textContent && !els.syncStatus.textContent && !elsewhere;
  els.workStatus.setAttribute("data-state", view?.state ?? "none");
  toggleClass(els.workStatus, "is-active", Boolean(view?.animate));
  const title = view?.title ?? "";
  const detail = view?.detail ?? "";
  if (els.workTitle.textContent !== title) els.workTitle.textContent = title;
  if (els.workDetail.textContent !== detail) els.workDetail.textContent = detail;
  els.workDetail.hidden = !detail;
  // Announced on change only; the ticking times are left out.
  const announce = view && view.state !== "ready" ? `${title}. ${detail}` : "";
  if (els.workAnnounce.textContent !== announce) els.workAnnounce.textContent = announce;
  const meta = view ? [view.note, workTimes(t, view, Date.now())].filter(Boolean).join(" · ") : "";
  if (els.workMeta.textContent !== meta) els.workMeta.textContent = meta;
  els.workMeta.hidden = !meta;
  els.workTime.textContent = view?.startedAt ? formatDuration(Date.now() - view.startedAt) : "";

  const controls = view?.controls ?? {};
  const stopDeadline = stopConfirmations.get(sessionId);
  const canStop = Boolean(controls.stop) && bridgeReady && Boolean(currentSession()) && !sendPending && !els.save.disabled;
  const stopHadFocus = !canStop && document.activeElement === els.stop;
  show(els.stop, canStop, stopPending || (stopDeadline !== undefined && Date.now() < stopDeadline));
  // A task's own turn has Pause and Cancel instead of Stop; Send waits either way.
  els.send.hidden = canStop;
  if (stopHadFocus) els.input.focus?.();
  show(els.activityStop, Boolean(controls.actionStop), stopPending);
  const taskLocked = taskActionPending || !bridgeReady;
  show(els.taskPause, Boolean(controls.pause), taskLocked);
  show(els.taskResume, Boolean(controls.resume), taskLocked);
  show(els.taskCancel, Boolean(controls.cancel), taskLocked);
  show(els.taskCheckNow, Boolean(controls.checkNow), taskLocked);
  show(els.taskDismiss, Boolean(controls.dismissTask), taskActionPending);
  show(els.workDismiss, Boolean(controls.dismiss));
  show(els.retrySend, Boolean(controls.retry) && !sendPending);
  els.taskPause.textContent = t("pauseTask");
  els.taskResume.textContent = t("resumeTask");
  els.taskCancel.textContent = t("cancelTask");
  els.taskCheckNow.textContent = t("checkNow");
  els.taskDismiss.textContent = t("dismiss");

  // Keep times moving, and fetch again when a scheduled check is due.
  const ticking = view && (view.startedAt || view.nextCheckAt || view.checkedAt || view.activityAt);
  if (ticking && isRealDom()) {
    workTimer = setTimeout(() => {
      if (view.nextCheckAt && view.nextCheckAt <= Date.now() && Date.now() - workDueRefresh > 2_000) {
        workDueRefresh = Date.now();
        void refreshTasks();
        void pollChat();
      }
      renderWork();
    }, 1_000);
  }
}

function dismissTaskCard() {
  const current = focusedTask();
  if (!current || !["completed", "failed", "cancelled"].includes(current.status)) return;
  dismissedTasks.set(current.id, current.updatedAt ?? 0);
  // The reply that finished the task is the same news.
  const last = currentWork()?.last;
  if (last) dismissedOutcomes.set(sessionId, last.at);
  renderWork();
}

function dismissOutcome() {
  const view = workView();
  if (!view?.outcomeAt) return;
  dismissedOutcomes.set(sessionId, view.outcomeAt);
  renderWork();
}

async function hydrateHistory(id) {
  if (!bridgeReady || !id || historyLoaded.has(id)) return;
  const chat = activeChat(id);
  if (chat.rows.length > 0) {
    historyLoaded.add(id);
    return;
  }
  const revision = configRevision;
  try {
    const result = await api(`/history?sessionId=${encodeURIComponent(id)}&limit=80`, { timeoutMs: STATE_TIMEOUT_MS });
    if (revision !== configRevision) return;
    historyLoaded.add(id);
    if (!Array.isArray(result.rows) || result.rows.length === 0) return;
    const targetChat = activeChat(id);
    const hydrated = [];
    for (const row of result.rows) {
      if (typeof row?.text !== "string" || !row.text) continue;
      hydrated.push({
        kind: row.kind || "assistant",
        text: row.text,
        ...(row.screenshot ? { screenshot: true } : {}),
        at: row.at ?? Date.now(),
      });
    }
    if (!hydrated.length) return;
    if (targetChat.rows.length === 0) {
      targetChat.rows.push(...hydrated);
    } else {
      // If pollChat() appended a live turn while /history was in flight, prepend only earlier history.
      const firstExisting = targetChat.rows[0];
      let cut = hydrated.length;
      for (let i = hydrated.length - 1; i >= 0; i -= 1) {
        if (hydrated[i].kind === firstExisting.kind && hydrated[i].text === firstExisting.text) {
          cut = i;
          break;
        }
      }
      if (cut === 0) return;
      targetChat.rows.unshift(...hydrated.slice(0, cut));
    }
    if (id === sessionId) renderChat();
  } catch {
    // Older Host or mock without /history; ignore quietly.
  }
}

// One read gives the live reply, its tasks and other busy conversations together,
// so they can never disagree. Older responses and other conversations are dropped.
async function refreshTasks() {
  if (!bridgeReady || !sessionId) return;
  const targetSessionId = sessionId;
  const revision = configRevision;
  const sequence = ++workSequence;
  const current = () => revision === configRevision && sessionId === targetSessionId && sequence === workSequence;
  let tasks = null;
  try {
    const result = await api(`/work?sessionId=${encodeURIComponent(targetSessionId)}`, { timeoutMs: STATE_TIMEOUT_MS });
    if (!current() || result.sessionId !== targetSessionId) return;
    work = { sessionId: targetSessionId, data: result, receivedAt: Date.now() };
    tasks = result.tasks;
  } catch (error) {
    if (!current()) return;
    // An older Host has no /work route: tasks alone, with the catalog's busy flag.
    if (!/Unknown bridge route/.test(messageOf(error))) {
      renderWork();
      return;
    }
    try {
      tasks = (await api(`/tasks?sessionId=${encodeURIComponent(targetSessionId)}`, { timeoutMs: STATE_TIMEOUT_MS })).tasks;
    } catch {
      return;
    }
    if (!current()) return;
  }
  if (Array.isArray(tasks)) {
    sessionTasks = tasks;
    void runtime({ type: "tasks-sync", sessionId: targetSessionId, tasks }).catch(() => {});
  }
  updateComposer();
}

async function controlTask(action, extraBody = {}) {
  const current = focusedTask();
  if (!current || taskActionPending || !bridgeReady) return;
  taskActionPending = true;
  // Stays "Stopping…" until the Host confirms the new task state.
  taskAction = action;
  renderWork();
  try {
    await api(`/task-${action}`, { body: { taskId: current.id, ...extraBody }, timeoutMs: STOP_TIMEOUT_MS });
    await refreshTasks();
    void pollChat();
  } catch (error) {
    setSendStatus(messageOf(error), true);
  } finally {
    taskActionPending = false;
    taskAction = "";
    renderWork();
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
  focusedTaskId = "";
  work = null;
  ++workSequence;
  lastFailedPrompt = "";
  composingPrompt = false;
  els.input.value = drafts.get(id) ?? "";
  autoResizeInput();
  setSendStatus("");
  renderChat();
  renderSummary();
  updateComposer();
  void hydrateHistory(id);
  void pollChat();
  void refreshTasks();
  void refreshUsage();
}

function renderCatalog() {
  renderOptions(els.session, [["", sessions.length ? t("chooseConversation") : t("noLiveConversation"), true],
    ...sessions.map((session) => [session.id, `${session.busy ? "● " : ""}${session.title?.trim() || t("untitledConversation")}`])], sessionId);
  renderSummary();
  updateComposer();
  void refreshUsage();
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
    void refreshTasks();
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
  if (!id || !model || modelPending || sendPending || stopPending || conversationBusy()) return;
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
  if (!id || !model || !chosen || modelPending || sendPending || stopPending || conversationBusy()) return;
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
  if (!active?.active) return;
  try {
    await runtime({ type: "browser-action-stop", tabId: active.tabId, actionId: active.actionId });
  } catch { /* action may have already finished */ }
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
  void stopBrowserActionNow();
  try {
    const { accepted } = await api("/cancel", { body: { sessionId: id }, timeoutMs: STOP_TIMEOUT_MS });
    if (revision !== configRevision) return;
    if (accepted === true) {
      const stillRunning = pendingRequest
        ? chats.get(id)?.pending === pendingRequest
        : sessionId === id && conversationBusy();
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
    void refreshTasks();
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
        if (done) break;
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
          } else if (eventName === "tool_trace" && payload?.sessionId === sessionId && payload?.trace) {
            applyToolTraces(sessionId, [payload.trace], payload.traceSeq);
            void refreshUsage();
          } else if (eventName === "work") {
            if (payload?.sessionId === sessionId) void refreshTasks();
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
      usage = null;
      liveElements.clear();
      tailThinkingEl = null;
      tailThinkingRows = [];
      tailThinkingHasLive = false;
      historyLoaded.clear();
      clearedViewSessions.clear();
      stopConfirmations.clear();
      dismissedTasks.clear();
      sessionTasks = [];
      work = null;
      dismissedOutcomes.clear();
      lastCatalogRevision = 0;
      lastTasksRevision = 0;
      chatDelayed = catalogDelayed = catalogLoaded = false;
      chatCursor = state.chatSeq;
      setSendStatus(t("dshRestarted"));
      renderChat();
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
    everConnected = true;
    if (pairAwaitingConnection) setPairOpen(false);
    updateComposer();
    const nextCatRev = Number.isSafeInteger(state.catalogRevision) ? state.catalogRevision : null;
    const nextTaskRev = Number.isSafeInteger(state.tasksRevision) ? state.tasksRevision : null;
    const shouldFetchCatalog = force || !wasReady || !catalogLoaded || catalogDelayed || nextCatRev === null || nextCatRev !== lastCatalogRevision;
    const shouldFetchTasks = force || !wasReady || nextTaskRev === null || nextTaskRev !== lastTasksRevision;
    if (nextCatRev !== null) lastCatalogRevision = nextCatRev;
    if (nextTaskRev !== null) lastTasksRevision = nextTaskRev;
    if (shouldFetchCatalog) void refreshCatalog();
    void hydrateHistory(sessionId);
    // Work state is cheap and must stay current even when nothing was revised.
    if (shouldFetchTasks || Date.now() - (work?.receivedAt ?? 0) > 4_000) void refreshTasks();
    void pollChat();
    void refreshUsage();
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

function makeCodeCopyButton(rawCode) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "code-copy";
  button.title = "Copy code";
  button.setAttribute("aria-label", "Copy code");
  button.append(svgIcon(COPY_PATHS));
  let resetTimer = null;
  button.addEventListener("click", async () => {
    if (!await copyText(rawCode)) return;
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
      pre.append(makeCodeCopyButton(inner));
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

function makeCopyButton(rawText) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "msg-copy";
  button.title = "Copy message";
  button.setAttribute("aria-label", "Copy message");
  button.append(svgIcon(COPY_PATHS));
  let resetTimer = null;
  button.addEventListener("click", async () => {
    if (!await copyText(rawText)) return;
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

function toolTraceElement(row) {
  const details = document.createElement("details");
  details.className = "msg tool-trace";
  const items = Array.isArray(row.items) ? row.items : [{ summary: row.text, ok: row.ok !== false }];
  const summary = document.createElement("summary");
  summary.textContent = items.length === 1 ? t("toolStepsSingular") : t("toolStepsPlural", { n: items.length });
  const list = document.createElement("ul");
  list.className = "tool-trace-list";
  for (const item of items) {
    const li = document.createElement("li");
    li.className = `tool-trace-item${item.ok === false ? " is-error" : ""}`;
    li.textContent = item.summary || item.tool || "";
    list.append(li);
  }
  details.append(summary, list);
  const timeLabel = formatTime(row.at);
  if (timeLabel) details.setAttribute("data-time", timeLabel);
  return details;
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
  return element;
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
  return element;
}

function buildRowNodes(rows) {
  const nodes = [];
  let lastThinkingEl = null;
  let lastThinkingRun = [];
  let run = [];
  const flushRun = (isTail) => {
    if (!run.length) return;
    const node = thinkingGroupElement(run);
    nodes.push(node);
    if (isTail) {
      lastThinkingEl = node;
      lastThinkingRun = [...run];
    }
    run = [];
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "thinking") {
      run.push(row);
    } else {
      flushRun(false);
      nodes.push(rowElement(row));
    }
  }
  flushRun(true);
  return { nodes, lastThinkingEl, lastThinkingRun };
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
  const canRestore = Boolean(sessionId && clearedViewSessions.has(sessionId) && rows.length + live.length === 0);
  if (els.restoreHistory) els.restoreHistory.hidden = !canRestore;
  if (els.chatToolbar) els.chatToolbar.hidden = rows.length + live.length === 0 && !canRestore;
  if (els.chatCount) {
    const count = rows.length + live.length;
    els.chatCount.textContent = count === 1 ? t("oneMessage") : t("manyMessages", { n: count });
  }
}

function applyToolTraces(id, traces, nextTraceSeq) {
  if (!Array.isArray(traces) || !traces.length) return false;
  const chat = activeChat(id);
  if (Number.isSafeInteger(nextTraceSeq)) chat.traceAfter = Math.max(chat.traceAfter ?? 0, nextTraceSeq);
  let changed = false;
  for (const trace of traces) {
    if (!trace || !Number.isSafeInteger(trace.seq) || trace.seq <= (chat.traceAfterSeen ?? 0)) continue;
    chat.traceAfterSeen = trace.seq;
    chat.traceAfter = Math.max(chat.traceAfter ?? 0, trace.seq);
    const last = chat.rows.at(-1);
    const item = { tool: trace.tool, summary: trace.summary || trace.tool, ok: trace.ok !== false };
    if (last && last.kind === "tool-trace" && (!trace.requestId || last.requestId === trace.requestId)) {
      last.items.push(item);
      last.at = trace.at ?? Date.now();
      changed = true;
    } else {
      chat.rows.push({ kind: "tool-trace", requestId: trace.requestId || "", items: [item], text: item.summary, at: trace.at ?? Date.now() });
      changed = true;
    }
  }
  if (changed && id === sessionId) renderChat();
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
    && prevChildren[samePrefix].tagName === nextChildren[samePrefix].tagName
    && prevChildren[samePrefix].className === nextChildren[samePrefix].className
    && prevChildren[samePrefix].textContent === nextChildren[samePrefix].textContent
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
  return { id: typeof row.id === "string" ? row.id : `${kind}:${row.at ?? 0}`, kind, text: row.text, live: true };
}

// The Host re-sends the whole in-flight snapshot, so live rows are replaced, never appended.
function applyLiveRows(chat, live, nextLiveSeq) {
  if (!Array.isArray(live)) return false;
  const rows = live.map(liveRowOf).filter(Boolean);
  const before = (chat.live ?? []).map((row) => `${row.id}\u0000${row.text}`).join("\u0001");
  const after = rows.map((row) => `${row.id}\u0000${row.text}`).join("\u0001");
  if (Number.isSafeInteger(nextLiveSeq)) chat.liveSeq = nextLiveSeq;
  if (before === after) return false;
  chat.live = rows;
  return true;
}

function canPatchLiveDom() {
  return isRealDom() && typeof els.log?.insertBefore === "function";
}

function addChatRow(id, row) {
  const stamped = row.at ? row : { ...row, at: Date.now() };
  const chat = activeChat(id);
  chat.rows.push(stamped);
  if (id !== sessionId) return false;
  const stick = !els.empty.hidden || isNearBottom();
  els.empty.hidden = true;
  if (visibleRows([stamped]).length) {
    const firstLive = canPatchLiveDom() ? liveElements.values().next().value : null;
    if (stamped.kind === "thinking" && tailThinkingEl) {
      if (tailThinkingEl.parentNode === els.log && typeof tailThinkingEl.replaceWith === "function") {
        tailThinkingRows = [...tailThinkingRows, stamped];
        const nextNode = thinkingGroupElement(tailThinkingRows);
        preserveGroupOpenState(tailThinkingEl, nextNode);
        tailThinkingEl.replaceWith(nextNode);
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
      } else {
        tailThinkingEl = null;
        tailThinkingRows = [];
        tailThinkingHasLive = false;
      }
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
    preserveGroupOpenState(tailThinkingEl, nextTail);
    tailThinkingEl.replaceWith(nextTail);
    tailThinkingEl = nextTail;
    tailThinkingHasLive = tailMergedCount > 0;
  }
  for (const entry of liveEntries) {
    const nextNode = entry.build();
    const prevNode = liveElements.get(entry.key);
    if (prevNode && prevNode.parentNode === els.log) {
      if (entry.isThinking) {
        preserveGroupOpenState(prevNode, nextNode);
        prevNode.replaceWith(nextNode);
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
      const key = run.length === 1 ? run[0].id : `thinking-live:${run[0].id}`;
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
  const prevTail = tailThinkingEl;
  liveElements.clear();
  const { nodes: rowNodes, lastThinkingEl, lastThinkingRun } = buildRowNodes(rows);
  tailThinkingEl = lastThinkingEl;
  tailThinkingRows = lastThinkingRun;
  const { entries: liveEntries, tailMergedCount } = buildLiveEntries(live, tailThinkingRows);
  tailThinkingHasLive = tailMergedCount > 0 && Boolean(tailThinkingEl);
  if (tailThinkingHasLive) {
    const mergedNode = thinkingGroupElement([...tailThinkingRows, ...live.slice(0, tailMergedCount)]);
    preserveGroupOpenState(prevTail, mergedNode);
    rowNodes[rowNodes.length - 1] = mergedNode;
    tailThinkingEl = mergedNode;
  }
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

function updateComposer() {
  const session = currentSession();
  const model = currentModel();
  const busy = Boolean(session) && conversationBusy();
  const targetReady = !targetDelayed && target.targetState === "ready";
  const visionActive = model?.vision === true;
  const autoScreenshot = visionActive && screenshotAutoEnabled && targetReady && target.tab?.active === true;
  const length = els.input.value.trim().length;
  const tooLong = length > MAX_PROMPT_CHARS;
  const pairing = els.save.disabled;
  const controlsLocked = sendPending || pairing;
  const editingContext = controlsLocked || modelPending || newSessionPending || stopPending;

  els.target.disabled = controlsLocked || targetPending || target.tabs.length === 0;
  els.summaryActivate.disabled = controlsLocked || targetPending;
  els.pinActive.disabled = controlsLocked || targetPending;
  els.session.disabled = !bridgeReady || !sessions.length || editingContext;
  els.newSession.disabled = !bridgeReady || catalogDelayed || !catalogLoaded || editingContext || Boolean(preferredSessionId);
  if (els.quickNewSession) els.quickNewSession.disabled = els.newSession.disabled;
  if (els.screenshotModeBtn) {
    els.screenshotModeBtn.hidden = !visionActive;
    els.screenshotModeBtn.disabled = controlsLocked;
  }
  if (els.readOnlyBtn) els.readOnlyBtn.disabled = controlsLocked;
  if (els.quickTabBtn) els.quickTabBtn.disabled = controlsLocked || targetPending;
  // Stays focusable while a switch is saving; the menu items themselves lock.
  if (els.quickModelBtn) els.quickModelBtn.disabled = !bridgeReady || catalogDelayed || !session || !models.length;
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
      ? [reason || t("guidePinTab"), "quickTabBtn", t("guideChooseTab")]
      : [targetError || t("guideOpenWeb", { prefix: reason ? `${reason} ` : "" }), "", "", Boolean(targetError)];
  } else if (!catalogLoaded && !catalogDelayed) guide = [t("guideLoadingCatalog")];
  else if (!catalogDelayed && !newSessionPending && !preferredSessionId && !session) guide = sessions.length
    ? [t("guideChooseConv"), "session", t("guideChooseConvBtn")]
    : [t("guideNoConvs"), "quickNewSession", t("guideSetupConvBtn")];
  else if (!catalogDelayed && session && !model) guide = models.length
    ? [t("guideChooseModel"), "quickModelBtn", t("guideChooseModelBtn")]
    : [t("guideNoModels")];
  renderComposerGuide(guide[0] ?? "", ...guide.slice(1));

  els.send.disabled = Boolean(guide.length || !catalogLoaded || catalogDelayed || preferredSessionId || busy || editingContext || composingPrompt || !length);
  const canSuggest = bridgeReady && catalogLoaded && !catalogDelayed && targetReady && Boolean(model);
  els.quickPrompts.hidden = !canSuggest;
  for (const chip of els.quickPrompts.querySelectorAll?.(".prompt-chip") ?? []) {
    chip.disabled = !canSuggest || els.input.readOnly || composingPrompt || Boolean(els.input.value);
  }

  if (!busy) stopConfirmations.delete(sessionId);

  els.charCount.hidden = length < 2000;
  if (length >= 2000) {
    els.charCount.textContent = `${length.toLocaleString()} / ${MAX_PROMPT_CHARS.toLocaleString()}`;
    toggleClass(els.charCount, "warn", length >= 14_000 && length <= MAX_PROMPT_CHARS);
    toggleClass(els.charCount, "over", tooLong);
  }

  renderQuickModelPopover();
  renderContext();
  renderSyncStatus();
  renderWork();
  renderSetup();
}

async function send() {
  if (els.send.disabled) return;
  if (document.activeElement === els.send) els.input.focus?.();
  const text = els.input.value.trim();
  const id = sessionId;
  const requestId = crypto.randomUUID();
  const tabId = target.targetTabId;
  const screenshot = currentModel()?.vision === true && screenshotAutoEnabled && target.tab?.active === true ? "auto" : false;
  const revision = configRevision;
  const chat = activeChat(id);
  // Suspend the chat poll until the accepted user row is in order.
  chatRequest?.abort();
  catalogRequest?.abort();
  sendPending = true;
  sendCapturing = screenshot === "auto";
  lastFailedPrompt = "";
  // The previous snapshot describes the previous reply.
  work = null;
  ++workSequence;
  setSendStatus("");
  updateComposer();
  try {
    const payload = { text, sessionId: id, targetTabId: tabId, screenshot, requestId, ...(readOnlyMode ? { readOnly: true } : {}) };
    const result = await api("/ask", { body: payload });
    if (revision !== configRevision) return;
    lastSentPrompt = text;
    clearedViewSessions.delete(id);
    chat.pending = result.requestId ?? requestId;
    // Anything read while the request was in flight predates this reply.
    work = null;
    ++workSequence;
    chat.live = [];
    addChatRow(id, { kind: "user", text, screenshot: result.screenshot === true, at: Date.now() });
    els.input.value = "";
    drafts.delete(id);
    autoResizeInput();
  } catch (error) {
    if (revision === configRevision) {
      lastFailedPrompt = text;
      setSendStatus(messageOf(error), true);
    }
  } finally {
    sendPending = false;
    updateComposer();
    void refreshTasks();
    void pollChat();
    void refreshUsage();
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
        if (addChatRow(id, { kind, text: row.text, at: row.at ?? Date.now() })) rowsAdded = true;
      }
    }
    // Any new row can change what is running.
    if (rows.length) void refreshTasks();
    if (liveChanged && id === sessionId) renderLiveRows();
    updateComposer();
    if (rows.length || tracesAdded) void refreshUsage();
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

function connectButtonList(container, attribute, handle) {
  container?.addEventListener("click", (event) => {
    const value = event.target?.closest?.(`[${attribute}]`)?.getAttribute?.(attribute);
    if (value) handle(value);
  });
}
function chooseSession(id) {
  preferredSessionId = "";
  selectSession(id);
  renderCatalog();
}
els.togglePair.addEventListener("click", () => {
  setPairOpen(true);
  els.bridgeJson.focus?.();
});
els.setupBack?.addEventListener("click", () => {
  if (els.pairForm.hidden) {
    setPairOpen(true);
    els.bridgeJson.focus?.();
  } else {
    setPairOpen(false);
  }
});
connectButtonList(els.setupChatList, "data-session", chooseSession);
connectButtonList(els.workElsewhere, "data-session", chooseSession);
connectButtonList(els.setupModelList, "data-model-key", (key) => void changeModel(key));
connectButtonList(els.taskOthers, "data-task", (id) => {
  focusedTaskId = id;
  renderWork();
});
els.workDismiss?.addEventListener("click", dismissOutcome);
els.setupAction.addEventListener("click", openSetupDestination);
els.pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void savePair();
});
for (const field of [els.bridgeJson, els.origin, els.token]) {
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
closeDrawerOnEscape(els.pairForm, () => { if (config.paired) setPairOpen(false); }, () => els.openSettings, { stopPropagation: true });
closeDrawerOnEscape(els.settingsBody, () => setSettingsCollapsed(true), () => els.openSettings);
els.origin.addEventListener("paste", (event) => {
  const pasted = event.clipboardData?.getData("text");
  if (pasted && applyPastedBridgeJson(pasted)) event.preventDefault();
});
// Pasting the bridge file is the whole connection step.
els.bridgeJson?.addEventListener("paste", (event) => {
  const parsed = tryParseBridgeJson(event.clipboardData?.getData("text"));
  if (!parsed) return;
  event.preventDefault();
  els.bridgeJson.value = "";
  els.origin.value = parsed.origin;
  els.token.value = parsed.token;
  void savePair();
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
  void refreshUsage();
});
els.readOnlyToggle?.addEventListener("change", () => {
  applyReadOnlyMode(els.readOnlyToggle.checked === true, { save: true });
  updateComposer();
  void refreshUsage();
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
els.contextBtn?.addEventListener("click", () => toggleQuickPopover("context"));
els.quickPinActive?.addEventListener("click", () => {
  closeQuickPopovers();
  void pinCurrentActiveTab();
});
els.quickTabList?.addEventListener("click", (event) => {
  const button = event.target?.closest?.("[data-tab-id]");
  const id = Number(button?.getAttribute?.("data-tab-id"));
  if (!Number.isInteger(id)) return;
  closeQuickPopovers();
  void updateTarget("target-set", id);
});
els.quickModelList?.addEventListener("click", (event) => {
  const button = event.target?.closest?.("[data-model-key]");
  const key = button?.getAttribute?.("data-model-key");
  if (!key) return;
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
  // The dispatch path still names the popup when a re-render has detached the target.
  const path = event.composedPath?.() ?? [clicked];
  const owners = [
    els.quickTabPopover, els.quickModelPopover, els.contextPopover,
    els.quickTabBtn, els.quickModelBtn, els.contextBtn, els.setupAction,
  ];
  // The path ends in `window`, which is not a Node, so compare identities only.
  if (!owners.some((owner) => owner && (path.includes(owner) || owner.contains?.(clicked)))) closeQuickPopovers();
});
document.addEventListener?.("keydown", (event) => {
  const open = [els.quickTabPopover, els.quickModelPopover, els.contextPopover].some((popover) => popover && !popover.hidden);
  if (event?.key === "Escape" && open) {
    event.preventDefault?.();
    closeQuickPopovers({ restoreFocus: true });
  }
});
els.quickModelList?.addEventListener("keydown", (event) => {
  const options = modelOptions().filter((node) => !node.disabled);
  const at = options.indexOf(document.activeElement);
  const next = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: options.length - 1 })[event.key];
  if (next === undefined || !options.length) return;
  event.preventDefault();
  options[(next + options.length) % options.length].focus();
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
  if (!lastFailedPrompt || sendPending) return;
  els.input.value = lastFailedPrompt;
  autoResizeInput();
  updateComposer();
  void send();
});
els.openSettings?.addEventListener("click", () => setSettingsCollapsed(!els.settingsBody.hidden));
els.closeSettings?.addEventListener("click", () => {
  setSettingsCollapsed(true);
  els.openSettings?.focus?.();
});
els.pinActive?.addEventListener("click", () => void pinCurrentActiveTab());
els.showThinking?.addEventListener("change", () => {
  setShowThinking(els.showThinking.checked === true);
  void chrome.storage?.local?.set?.({ showThinking })?.catch?.(() => {});
});
els.target.addEventListener("change", () => els.target.value && void updateTarget("target-set", Number(els.target.value)));
els.session.addEventListener("change", () => { preferredSessionId = ""; selectSession(els.session.value); renderCatalog(); });
els.newSession.addEventListener("click", () => void createSession());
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
  if (event.key === "ArrowUp" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
      && !els.input.value && lastSentPrompt && !els.input.readOnly) {
    event.preventDefault();
    els.input.value = lastSentPrompt;
    autoResizeInput();
    updateComposer();
    return;
  }
  if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
      event.isComposing || event.keyCode === 229 || composingPrompt || els.send.disabled) return;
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
  const prompt = button?.getAttribute?.("data-prompt");
  if (!prompt || els.quickPrompts.hidden || els.input.readOnly || composingPrompt || els.input.value) return;
  els.input.value = prompt;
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
  })[kind] ?? "DSH";
  const formatted = rows
    .map((row) => `**${speaker(row.kind)}:**\n${row.text}`)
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
  activeChat().rows = [];
  activeChat().live = [];
  clearedViewSessions.add(sessionId);
  renderChat();
});
els.restoreHistory?.addEventListener("click", () => {
  if (!sessionId) return;
  clearedViewSessions.delete(sessionId);
  historyLoaded.delete(sessionId);
  updateChatToolbar();
  void hydrateHistory(sessionId);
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

// Pair without any copying: the extension asks the local DSH bridge for its token.
let autoPairRequest = null;
function requestAutoPair() {
  autoPairRequest ??= (async () => {
    try {
      const result = await runtime({ type: "auto-pair" });
      if (!result.paired || !result.changed) return;
      if (!config.paired) setupMode = true;
      config = { origin: result.origin, token: result.token, paired: true };
      els.origin.value = result.origin;
      renderPairToggleLabel();
      void refreshBridge({ force: true });
    } catch {
      /* DSH is not running yet; the next tick tries again */
    }
  })().finally(() => { autoPairRequest = null; });
  return autoPairRequest;
}

async function start() {
  await loadConfig();
  if (!config.paired) {
    setupMode = true;
    bridgeUnavailable("idle", t("statusConnecting"), "statusConnecting");
    renderSetup();
    await requestAutoPair();
  } else {
    void refreshBridge({ force: true });
  }
  await refreshTarget();
  await autoPinActiveTab();
  setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    // Not paired yet, or DSH came back with a new token or port: pair again by itself.
    if (!config.paired || (!bridgeReady && bridgeIssue)) void requestAutoPair();
    void refreshBridge();
    if (bridgeReady || targetDelayed) void refreshTarget();
  }, 5000);
  setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!sseActive) void pollChat();
    // Follow running work closely; the 5 s state poll covers the idle case.
    if (conversationBusy()) void refreshTasks();
    else renderWork();
  }, 1500);
}
void start();
