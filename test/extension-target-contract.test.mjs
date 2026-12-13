import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { test } from 'node:test';

const worker = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace('import { pageActivity } from "./activity.js";', '')
  .replace('import { pageWorkOverlay } from "./work-overlay.js";', '')
  .replace(/import\s*\{[\s\S]*?\}\s*from\s*"\.\/worker\/dom-scripts\.js";/, '');
const domScripts = (await readFile(new URL('../extension/worker/dom-scripts.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '');
const activity = (await readFile(new URL('../extension/activity.js', import.meta.url), 'utf8'))
  .replace('export function pageActivity', 'function pageActivity');
const workOverlay = (await readFile(new URL('../extension/work-overlay.js', import.meta.url), 'utf8'))
  .replace('export function pageWorkOverlay', 'function pageWorkOverlay');
const panelI18n = (await readFile(new URL('../extension/panel/i18n.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '');
const panelMarkdown = (await readFile(new URL('../extension/panel/markdown.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '')
  .replace(/^function appendProse\b/m, 'function _panelMarkdownAppendProse')
  .replace(/^function appendInlineMarkdown\b/m, 'function _panelMarkdownAppendInlineMarkdown');
const panelPresets = (await readFile(new URL('../extension/panel/presets.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '');
const panelWork = (await readFile(new URL('../extension/panel/work.js', import.meta.url), 'utf8'))
  .replace(/^export /gm, '');
const panelRaw = (await readFile(new URL('../extension/sidepanel.js', import.meta.url), 'utf8'))
  .replace(/^import\s+[\s\S]*?from\s+"\.\/panel\/[^"]+";\r?\n/gm, '');
const panel = `${panelI18n}\n${panelMarkdown}\n${panelPresets}\n${panelWork}\n${panelRaw}`;
const html = await readFile(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));

function event() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].map((listener) => listener(...args)),
  };
}

function mockWorker() {
  const entries = new Map([
    [11, { id: 11, windowId: 3, active: true, index: 0, title: 'Selected', url: 'https://example.test/', status: 'complete' }],
    [12, { id: 12, windowId: 3, active: false, index: 1, title: 'Not selected', url: 'https://other.test/', status: 'complete' }],
    [21, { id: 21, windowId: 8, active: true, index: 0, title: 'Another window', url: 'https://another.test/', status: 'complete' }],
  ]);
  const session = {};
  const groups = new Map();
  let nextGroupId = 100;
  const sidePanels = { behavior: null, global: null, tabs: new Map(), opens: [] };
  const called = { captures: [], scripts: [], tabWrites: [], grouped: [], ungrouped: [], debugger: [] };
  let debugHook = () => {};
  let captureSerial = 0;
  const hitBox = [1, 0, 0, 80, 80];
  const viewport = [640, 480, 0, 0, 2, 640, 480, 0, 0, 1];
  const captureHeader = Buffer.from('89504e470d0a1a0a0000000d4948445200000500000003c0', 'hex');
  let onCapture = () => {};
  let onFetch = null;
  let onGet = () => {};
  let documentId = 'document-a';
  const localStore = {};
  const alarmsStore = new Map();
  const managedExtensions = new Map([
    ['dsh-ext', { id: 'dsh-ext', name: 'DSH in Chrome', version: '0.7.8', enabled: true, type: 'extension', mayDisable: false, description: 'Side panel bridge' }],
    ['adblock', { id: 'adblock', name: 'Adblock', version: '2.3', enabled: true, type: 'extension', mayDisable: true, description: 'Blocks ads' }],
    ['dark-theme', { id: 'dark-theme', name: 'Dark Theme', version: '1.0', enabled: true, type: 'theme', mayDisable: true, description: '' }],
  ]);
  const chrome = {
    tabs: {
      onActivated: event(), onRemoved: event(), onDetached: event(), onUpdated: event(), onReplaced: event(), onZoomChange: event(),
      async query(query) {
        return [...entries.values()].filter((tab) => (query.active === undefined || query.active === tab.active) &&
          (query.windowId === undefined || query.windowId === tab.windowId) &&
          (query.groupId === undefined || query.groupId === tab.groupId)).map((tab) => ({ ...tab }));
      },
      async group({ tabIds, createProperties: { windowId } }) {
        const tab = entries.get(tabIds);
        assert.equal(tab.windowId, windowId);
        const id = nextGroupId++;
        groups.set(id, { id, windowId, title: '', color: 'grey', collapsed: false });
        tab.groupId = id;
        called.grouped.push({ tabId: tabIds, groupId: id, windowId });
        return id;
      },
      async ungroup(id) {
        const tab = entries.get(id);
        const groupId = tab.groupId;
        tab.groupId = -1;
        if (![...entries.values()].some((other) => other.groupId === groupId)) groups.delete(groupId);
        called.ungrouped.push(id);
      },
      async get(id) {
        await onGet(id);
        if (!entries.has(id)) throw new Error('No tab with that ID');
        return { ...entries.get(id) };
      },
      async update(id, update) {
        called.tabWrites.push({ id, update });
        Object.assign(entries.get(id), update);
        return { ...entries.get(id) };
      },
      async remove(id) { called.tabWrites.push({ id, closed: true }); entries.delete(id); },
      async captureVisibleTab(windowId, options) {
        called.captures.push({ windowId, options });
        await onCapture();
        return `data:image/png;base64,${captureHeader.toString('base64')}`;
      },
    },
    tabGroups: {
      async get(id) {
        if (!groups.has(id)) throw new Error('No group with that ID');
        return { ...groups.get(id) };
      },
      async update(id, patch) { return { ...Object.assign(groups.get(id), patch) }; },
    },
    windows: { onRemoved: event(), getAll: async () => [{ id: 3 }, { id: 8 }], update: async () => {} },
    webNavigation: { onCommitted: event(), getAllFrames: async () => [{ frameId: 0, documentId }] },
    debugger: {
      onDetach: event(),
      async attach(target, version) { called.debugger.push({ op: 'attach', target, version }); await debugHook('attach'); },
      async sendCommand(target, method, params) { called.debugger.push({ op: params.type, target, method, params }); await debugHook(params.type); },
      async detach(target) { called.debugger.push({ op: 'detach', target }); await debugHook('detach'); },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        called.scripts.push({ target, name: func.name, args });
        if (target.documentIds && target.documentIds[0] !== documentId) throw new Error('Document gone');
        const url = entries.get(target.tabId)?.url;
        const result = { pageViewport: [...viewport], pageRead: { url, text: 'Current fixture' },
          pageCaptureState: { layout: 0, scroll: captureSerial, resize: 0, text: 0 }, pageFrameInfo: [], pageCoordinateHit: [...hitBox],
          pageSnapshot: { elements: [], url }, pageClick: { found: true, target: 'mock element', url, point: { x: 10, y: 20 } },
          pageScroll: { found: true, moved: true, url }, pageEvidence: { match: false } }[func.name];
        return [{ documentId, result }];
      },
    },
    storage: {
      session: { get: async (key) => ({ [key]: session[key] }), set: async (value) => Object.assign(session, value) },
      local: {
        get: async (key) => Array.isArray(key) ? Object.fromEntries(key.map((k) => [k, localStore[k]])) : { [key]: localStore[key] },
        set: async (value) => Object.assign(localStore, value),
      },
    },
    runtime: {
      id: 'extension-id', onInstalled: event(), onStartup: event(), onMessage: event(),
      getURL: (file) => `chrome-extension://extension-id/${file}`, getManifest: () => manifest,
    },
    action: { onClicked: event() },
    sidePanel: {
      async setPanelBehavior(behavior) { sidePanels.behavior = { ...behavior }; },
      async setOptions(options) {
        if (options.tabId === undefined) sidePanels.global = { ...options };
        else sidePanels.tabs.set(options.tabId, { ...options });
      },
      async open(options) { sidePanels.opens.push({ ...options }); },
    },
    alarms: {
      onAlarm: event(),
      create: (name, info) => alarmsStore.set(name, { name, ...info }),
      getAll: async () => [...alarmsStore.values()],
      clear: async (name) => alarmsStore.delete(name),
    },
    management: {
      async getAll() { return [...managedExtensions.values()].map((item) => ({ ...item })); },
      async get(id) {
        const item = managedExtensions.get(id);
        if (!item) throw new Error('not found');
        return { ...item };
      },
      async setEnabled(id, enabled) {
        const item = managedExtensions.get(id);
        if (!item) throw new Error('not found');
        if (!item.mayDisable) throw new Error('cannot disable');
        item.enabled = enabled === true;
      },
    },
  };
  const code = `${activity}\n${workOverlay}\n${domScripts}\n${worker}\n;globalThis.commands = { executeCommand, setTarget, pageClick, pageSnapshot, pageRead, pageEval, pageType, pageScroll, cdpEvalInTab, syncTaskAlarms, resolveTaskTab, reconcileOrphanDebuggers };`;
  const globals = {
    chrome, crypto: webcrypto, atob, URL, AbortController,
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    setTimeout: (callback, ms) => setTimeout(callback, ms === 600 ? 0 : ms), clearTimeout,
    async fetch(url) {
      const target = String(url);
      // Extension assets ship with the package; the worker reads them without the network.
      if (target.startsWith('chrome-extension://extension-id/')) {
        const bytes = await readFile(new URL(`../extension/${target.split('/').slice(3).join('/')}`, import.meta.url));
        return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
      }
      if (onFetch) return onFetch(target, arguments[1]);
      assert.fail('An unpaired worker must not probe or contact any bridge');
    },
    AbortSignal,
  };
  vm.runInNewContext(code, globals, { filename: 'background.js' });
  function activate(id) {
    const tab = entries.get(id);
    for (const other of entries.values()) if (other.windowId === tab.windowId) other.active = other.id === id;
    chrome.tabs.onActivated.emit({ tabId: id, windowId: tab.windowId });
  }
  function runtime(message, sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html') }) {
    return new Promise((resolve) => {
      const [listening] = chrome.runtime.onMessage.emit(message, sender, resolve);
      if (listening === false) resolve(null);
    });
  }
  return {
    ...globals.commands, globals, chrome, called, entries, localStore, alarmsStore, groups, sidePanels, viewport, activate, runtime,
    setCaptureHook: (fn) => { onCapture = fn; },
    setFetchHook: (fn) => { onFetch = fn; },
    setGetHook: (fn) => { onGet = fn; },
    setDocument: (id) => { documentId = id; },
    setDebugHook: (fn) => { debugHook = fn; },
    moveHitBox: (top) => { hitBox[2] = top; },
    changeNestedScroll: () => { captureSerial++; },
  };
}

const plain = (value) => JSON.parse(JSON.stringify(value));

function mockPanel({ rich = false, storage = {}, manualDeadlines = false } = {}) {
  const elements = new Map();
  let activeElement = null;
  let activeTab = null;
  function element(tag = 'div') {
    const attributes = {};
    const events = new Map();
    const node = {
      tag, value: '', title: '', children: [], parentNode: null, disabled: false, hidden: false, checked: false, open: false,
      textContent: '', attributes,
      focus() { activeElement = this; },
      setAttribute(name, value) { attributes[name] = value; },
      getAttribute(name) { return attributes[name] ?? null; },
      addEventListener(name, listener) { events.set(name, listener); },
      trigger(name, payload) { return events.get(name)?.(payload); },
      append(...children) {
        for (const child of children) {
          if (child && typeof child === 'object') child.parentNode = this;
          this.children.push(child);
        }
      },
      replaceChildren(...children) {
        for (const prev of this.children) if (prev && typeof prev === 'object') prev.parentNode = null;
        this.children = [];
        this.append(...children);
      },
      ...(rich && {
        insertBefore(child, ref) {
          if (child && typeof child === 'object') child.parentNode = this;
          const idx = this.children.indexOf(ref);
          if (idx === -1) this.children.push(child);
          else this.children.splice(idx, 0, child);
          return child;
        },
        remove() {
          const parent = this.parentNode;
          if (!parent) return;
          const idx = parent.children.indexOf(this);
          if (idx !== -1) parent.children.splice(idx, 1);
          this.parentNode = null;
        },
        replaceWith(next) {
          const parent = this.parentNode;
          if (!parent) return;
          const idx = parent.children.indexOf(this);
          if (idx === -1) return;
          if (next && typeof next === 'object') next.parentNode = parent;
          parent.children[idx] = next;
          this.parentNode = null;
        },
      }),
    };
    return node;
  }
  const requests = [];
  let state = { ok: true, connected: true, extension: { protocol: 2 }, chatEpoch: 'host-a', chatSeq: 9 };
  let stateError = '';
  let sessionBusy = false;
  let workSnapshot = null;
  let workError = '';
  let hostTasks = [];
  let rows = [];
  let historyRows = [];
  let live = [];
  let liveSeq = 0;
  const modelCatalog = [
    {
      provider: 'existing', providerLabel: 'DSH provider', model: 'image', label: 'Vision model', vision: true, contextWindow: 500_000,
      reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] },
    },
    { provider: 'existing', providerLabel: 'DSH provider', model: 'text', label: 'Text model', vision: false, contextWindow: 128_000 },
  ];
  let selection = { provider: 'existing', model: 'image' };
  let cancelAccepted = true;
  const usedBySession = { 'session-a': 208_000, 'session-b': 12_800 };
  let usageSource = 'provider';
  let askError = '';
  const added = [];
  const stalledRoutes = new Set();
  const deadlines = [];
  const signals = manualDeadlines ? {
    any: (signals) => AbortSignal.any(signals),
    timeout(ms) {
      const controller = new AbortController();
      deadlines.push({ ms, expire: () => controller.abort(new DOMException('Request timed out', 'TimeoutError')) });
      return controller.signal;
    },
  } : AbortSignal;
  const globals = {
    crypto: webcrypto, AbortController, AbortSignal: signals, setTimeout, clearTimeout,
    setInterval() { assert.fail('Unit tests drive side panel refresh deterministically'); },
    chrome: { tabs: { query: async () => (activeTab ? [{ ...activeTab }] : []) }, storage: { onChanged: event(), local: {
      get: async () => plain(storage), set: async (patch) => Object.assign(storage, plain(patch)),
    } } },
    URL,
    document: {
      get activeElement() { return activeElement; },
      createElement: (tag) => element(tag),
      ...(rich && {
        createTextNode: (textContent) => ({ tag: '#text', textContent, children: [] }),
        createElementNS: (_ns, tag) => element(tag),
      }),
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
    },
    async fetch(url, options) {
      const parsed = new URL(url);
      const route = parsed.pathname.split('/').at(-1);
      const body = options.body && JSON.parse(options.body);
      requests.push({ route, query: parsed.searchParams, body, headers: options.headers });
      if (stalledRoutes.has(route)) {
        assert.ok(options.signal, `${route} must have a signal`);
        options.signal.throwIfAborted();
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      }
      let result;
      switch (route) {
        case 'state': result = stateError ? { ok: false, error: stateError } : state; break;
        case 'sessions':
          result = { ok: true, models: modelCatalog, sessions: [{ id: 'session-a', title: 'A', selection, busy: sessionBusy }, { id: 'session-b', title: 'B', selection }, ...added] };
          break;
        case 'new-session':
          added.push({ id: 'session-new', title: 'New', selection });
          result = { ok: true, sessionId: 'session-new' };
          break;
        case 'model':
          selection = { provider: body.provider, model: body.model, ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}) };
          result = { ok: true, selection };
          break;
        case 'usage': {
          const used = usedBySession[parsed.searchParams.get('sessionId')] ?? 0;
          result = {
            ok: true, selection: { provider: selection.provider, model: selection.model },
            contextWindow: modelCatalog.find((row) => row.model === selection.model)?.contextWindow ?? null,
            usedTokens: used, source: usageSource, summarized: false,
            breakdown: { system: 1_000, tools: 2_000, messages: used - 3_000, toolResults: 0, attachments: 0 },
          };
          break;
        }
        case 'cancel':
          result = { ok: true, accepted: cancelAccepted };
          break;
        case 'ask':
          result = askError ? { ok: false, error: askError } : { ok: true, requestId: body.requestId, screenshot: body.screenshot };
          break;
        case 'chat': result = { ok: true, rows, chatEpoch: state.chatEpoch, live, liveSeq }; break;
        case 'history': result = { ok: true, rows: historyRows, chatEpoch: state.chatEpoch, chatSeq: state.chatSeq }; break;
        case 'tasks': result = { ok: true, tasks: hostTasks }; break;
        case 'work':
          result = workError ? { ok: false, error: workError } : {
            ok: true, sessionId: parsed.searchParams.get('sessionId'), at: Date.now(), live: false,
            turn: sessionBusy ? { phase: 'thinking', origin: 'dsh', startedAt: Date.now(), lastEventAt: Date.now() } : null,
            last: null, tasks: hostTasks, elsewhere: [], ...workSnapshot,
          };
          break;
        case 'task-interval': result = { ok: true, task: { id: body.taskId, currentIntervalMs: body.intervalMs, checkIntervalMs: body.intervalMs } }; break;
        case 'task-check-now': result = { ok: true, accepted: true, woken: false }; break;
        default: assert.fail(`Unexpected route ${route}`);
      }
      return { ok: true, json: async () => result };
    },
  };
  const source = panel.replace(/\bvoid start\(\);\s*$/, '');
  const ctx = vm.createContext(globals);
  vm.runInContext(source, ctx, { filename: 'sidepanel.js' });
  const run = (code, options) => vm.runInContext(code, ctx, options);
  run(`config = { paired: true, origin: 'http://127.0.0.1:45917', token: 'fixture-token' };`);
  run('target = { targetState: "ready", targetTabId: 11, tab: { id: 11, active: true }, tabs: [] };');
  elements.get('pairForm').hidden = elements.get('settingsBody').hidden = true;
  elements.get('pairForm').contains = node => ['save', 'saveManual', 'bridgeJson', 'origin', 'token', 'toggleTokenVis', 'copyPairPath'].some(id => elements.get(id) === node);
  return {
    elements, requests, run, deadlines,
    stall: (route) => stalledRoutes.add(route),
    recover: (route) => stalledRoutes.delete(route),
    setConnected: (value) => { state = { ...state, connected: value }; },
    setActiveTab: (tab) => { activeTab = tab; },
    setExtensionVersion: (loaded, onDisk) => {
      state = { ...state, extension: { ...(state.extension ?? {}), version: loaded }, extensionVersionOnDisk: onDisk };
    },
    setStateError: (value) => { stateError = value; },
    setSessionBusy: (value) => { sessionBusy = value; },
    setWork: (value) => { workSnapshot = value; },
    setWorkError: (value) => { workError = value; },
    setHostTasks: (value) => { hostTasks = value; },
    setRows: (value) => { rows = value; },
    setHistoryRows: (value) => { historyRows = value; },
    setLive: (value, seq) => { live = value; liveSeq = seq ?? (liveSeq + 1); },
    setAskError: (value) => { askError = value; },
    setCancelAccepted: (value) => { cancelAccepted = value; },
    modelCatalog,
    setUsed: (id, value) => { usedBySession[id] = value; },
    setUsageSource: (value) => { usageSource = value; },
    restart: () => { state = { ...state, chatEpoch: 'host-b', chatSeq: 20 }; },
  };
}

test('extension management runs through chrome.management instead of the chrome:// page', async () => {
  const { executeCommand } = mockWorker();

  const listed = await executeCommand('extensions', { action: 'list' });
  assert.deepEqual(listed.extensions.map((item) => item.id), ['adblock', 'dsh-ext'], 'themes stay out of the default list');
  assert.equal(listed.count, 2);
  assert.equal(listed.extensions.find((item) => item.id === 'dsh-ext').mayDisable, false);

  const themes = await executeCommand('extensions', { action: 'list', includeThemes: true });
  assert.equal(themes.count, 3);

  const off = await executeCommand('extensions', { action: 'disable', id: 'adblock' });
  assert.equal(off.extension.enabled, false);
  const on = await executeCommand('extensions', { action: 'enable', id: 'adblock' });
  assert.equal(on.extension.enabled, true);

  // Chrome-protected extensions cannot be toggled, and unknown ids are refused.
  await assert.rejects(executeCommand('extensions', { action: 'disable', id: 'dsh-ext' }), /does not allow changing/);
  await assert.rejects(executeCommand('extensions', { action: 'disable', id: 'missing' }), /No installed extension has id missing/);
  await assert.rejects(executeCommand('extensions', { action: 'disable' }), /Pass the extension id/);
  await assert.rejects(executeCommand('extensions', { action: 'explode', id: 'adblock' }), /unknown extensions action/);
});

test('Chrome internal tabs are listed as blocked picker entries instead of disappearing', async () => {
  const { runtime, entries } = mockWorker();
  entries.set(13, { id: 13, windowId: 3, active: false, index: 2, title: 'New Tab', url: 'chrome://newtab/', status: 'complete' });
  entries.set(14, { id: 14, windowId: 3, active: false, index: 3, title: 'Settings', url: 'chrome://settings/', status: 'complete' });
  const listed = await runtime({ type: 'target-list' });
  assert.deepEqual(listed.tabs.map((tab) => tab.id), [11, 12, 21], 'only HTTP(S) tabs stay selectable');
  const blocked = new Map(listed.blockedTabs.map((tab) => [tab.id, tab]));
  assert.match(blocked.get(13).reason, /new-tab page — open a website here first/);
  assert.match(blocked.get(14).reason, /Browser internal page/);
  assert.equal(blocked.get(13).url, 'chrome://newtab/');

  // A chrome:// tab can never be pinned even when asked directly.
  const refused = await runtime({ type: 'target-set', tabId: 13 });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Only HTTP\(S\) tabs/);
});

test('the picker shows a blocked active tab with its reason', async () => {
  const { elements, run, setActiveTab } = mockPanel();
  run(`target = {
    targetState: 'unselected', targetTabId: null, tab: null,
    tabs: [{ id: 11, title: 'Example', url: 'https://example.test/', active: false }],
    blockedTabs: [{ id: 13, title: 'New Tab', url: 'chrome://newtab/', active: true, reason: "Chrome's new-tab page — open a website here first" }],
  }; renderTarget();`);
  const options = elements.get('target').children;
  const blockedOption = options.find((item) => String(item.textContent).includes('new-tab page'));
  assert.ok(blockedOption, 'the new-tab page appears in the list');
  assert.equal(blockedOption.disabled, true, 'and cannot be chosen');
  assert.match(elements.get('targetStatus').textContent, /new-tab page.*Chrome does not allow control there/);

  // "Pin active" explains the same reason instead of claiming no tab is open.
  setActiveTab({ id: 13, title: 'New Tab', url: 'chrome://newtab/', active: true });
  await run('pinCurrentActiveTab()');
  assert.match(elements.get('targetStatus').textContent, /Open a website in this tab first/);
});

test('two AI-mouse cursor themes repaint the pinned plane and persist from the panel', async () => {
  const { runtime, called, localStore, setTarget } = mockWorker();
  await setTarget(11);
  const pinned = () => called.scripts.filter(({ args }) => args?.[0]?.pinnedCursor === 'show').at(-1);
  assert.equal(pinned().args[0].cursorTheme, 'orange', 'the amber plane is the default look');
  // The shipped sprite travels to the page as a data URL, so no web-accessible resource is needed.
  assert.match(pinned().args[0].cursorImage, /^data:image\/png;base64,/);
  assert.equal(Buffer.from(pinned().args[0].cursorImage.split(',')[1], 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const orangeArt = Buffer.from(pinned().args[0].cursorImage.split(',')[1], 'base64');
  called.scripts.length = 0;

  const switched = await runtime({ type: 'cursor-theme', theme: 'blue' });
  assert.equal(switched.cursorTheme, 'blue');
  assert.equal(localStore.cursorTheme, 'blue');
  assert.equal(pinned().args[0].cursorTheme, 'blue', 'an already-pinned cursor repaints without a new action');
  const blueArt = Buffer.from(pinned().args[0].cursorImage.split(',')[1], 'base64');
  assert.equal(blueArt.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.notDeepEqual(blueArt, orangeArt, 'the blue sprite replaces the amber one');

  // Unknown values fall back instead of leaving the cursor unstyled.
  const fallback = await runtime({ type: 'cursor-theme', theme: 'chartreuse' });
  assert.equal(fallback.cursorTheme, 'orange');
  assert.equal(localStore.cursorTheme, 'orange');

  // The panel reads the worker's stored choice on refresh.
  const listed = await runtime({ type: 'target-list' });
  assert.equal(listed.cursorTheme, 'orange');
});

test('the panel stores the chosen AI-mouse cursor theme and tells the worker', async () => {
  const storage = {};
  const { elements, run } = mockPanel({ storage });
  const pill = (theme) => ({
    closest: (selector) => selector === '.cursor-theme-pill'
      ? { getAttribute: (name) => (name === 'data-cursor-theme' ? theme : null) }
      : null,
  });
  elements.get('cursorThemePills').trigger('click', { target: pill('blue') });
  await new Promise(setImmediate);
  assert.equal(storage.cursorTheme, 'blue');
  assert.equal(run('cursorTheme'), 'blue');

  // A saved choice is restored when the panel opens, and bad stored values fall back.
  storage.cursorTheme = 'orange';
  await run('loadConfig()');
  assert.equal(run('cursorTheme'), 'orange');
  storage.cursorTheme = 'plaid';
  await run('loadConfig()');
  assert.equal(run('cursorTheme'), 'orange');
});

test('custom panel CSS applies live, saves, pauses from the corner switch, and supports clear with Undo', async () => {
  assert.match(html, /<details id="customCssBox"[\s\S]*id="customCssInput"[\s\S]*id="customCssClear"/);
  const storage = {};
  const { elements, run } = mockPanel({ storage });

  elements.get('customCssInput').value = ':root { --accent: #ff7a1a }';
  elements.get('customCssInput').trigger('input');
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(storage.customCss, ':root { --accent: #ff7a1a }');
  assert.equal(elements.get('dshCustomCss').textContent, ':root { --accent: #ff7a1a }', 'the panel document gets the stylesheet');
  assert.equal(elements.get('customCssOff').hidden, false, 'the recovery switch appears while CSS is active');
  assert.equal(elements.get('customCssActiveBadge').hidden, false);
  assert.equal(elements.get('customCssStatus').textContent, 'Saved.');

  // The header pill pauses CSS without deleting saved styles; Enable restores it.
  elements.get('customCssOff').trigger('click');
  await new Promise(setImmediate);
  assert.equal(storage.customCss, ':root { --accent: #ff7a1a }', 'saved CSS stays preserved when paused');
  assert.equal(storage.customCssEnabled, false);
  assert.equal(elements.get('dshCustomCss').textContent, '');
  assert.equal(elements.get('customCssOff').hidden, true);
  assert.equal(elements.get('customCssEnable').hidden, false);

  elements.get('customCssEnable').trigger('click');
  await new Promise(setImmediate);
  assert.equal(storage.customCssEnabled, true);
  assert.equal(elements.get('dshCustomCss').textContent, ':root { --accent: #ff7a1a }');
  assert.equal(elements.get('customCssOff').hidden, false);

  // Clear wipes CSS and exposes Undo to recover it cleanly.
  elements.get('customCssClear').trigger('click');
  await new Promise(setImmediate);
  assert.equal(storage.customCss, '');
  assert.equal(elements.get('dshCustomCss').textContent, '');
  assert.equal(elements.get('customCssInput').value, '');
  assert.equal(elements.get('customCssUndo').hidden, false);

  elements.get('customCssUndo').trigger('click');
  await new Promise(setImmediate);
  assert.equal(storage.customCss, ':root { --accent: #ff7a1a }');
  assert.equal(elements.get('dshCustomCss').textContent, ':root { --accent: #ff7a1a }');
  assert.equal(elements.get('customCssUndo').hidden, true);

  elements.get('customCssClear').trigger('click');
  await new Promise(setImmediate);

  // Oversized input is refused instead of being applied or stored.
  run(`commitCustomCss(${JSON.stringify('a'.repeat(20_001))})`);
  assert.match(elements.get('customCssStatus').textContent, /characters max/);
  assert.equal(storage.customCss, '');
  assert.equal(elements.get('dshCustomCss').textContent, '');

  // A saved stylesheet is restored when the panel opens.
  storage.customCss = 'body { letter-spacing: 0 }';
  storage.customCssEnabled = true;
  await run('loadConfig()');
  assert.equal(elements.get('dshCustomCss').textContent, 'body { letter-spacing: 0 }');
  assert.equal(elements.get('customCssInput').value, 'body { letter-spacing: 0 }');
  assert.equal(elements.get('customCssOff').hidden, false);
});

test('the panel warns when Chrome is still running an older unpacked extension build', async () => {
  const { elements, run, setExtensionVersion } = mockPanel();
  setExtensionVersion('0.7.0', '0.7.3');
  await run('refreshBridge()');
  await new Promise(setImmediate);
  assert.match(elements.get('syncStatus').textContent, /0\.7\.0 is loaded; 0\.7\.3 is installed on disk/);
  assert.match(elements.get('syncStatus').textContent, /reload it in chrome:\/\/extensions/);

  // Matching versions (or a host that cannot read the manifest) show no warning.
  setExtensionVersion('0.7.3', '0.7.3');
  await run('refreshBridge()');
  await new Promise(setImmediate);
  assert.equal(elements.get('syncStatus').textContent, '');
  setExtensionVersion('0.7.3', '');
  await run('refreshBridge()');
  await new Promise(setImmediate);
  assert.equal(elements.get('syncStatus').textContent, '');
});

test('pointer appears automatically only on the pinned document and survives reload without debugger', async () => {
  const { setTarget, setDocument, called, chrome, activate } = mockWorker();
  assert.doesNotMatch(html, /mouseModeToggle|mouseModeTime|class="mouse-mode"/);
  await setTarget(11);
  assert.ok(called.scripts.some(({target, args}) => target.tabId === 11 && args?.[0]?.pinnedCursor === 'show'));
  called.scripts.length = 0;
  activate(12);
  chrome.webNavigation.onCommitted.emit({ tabId: 12, frameId: 0, documentId: 'document-a' });
  setDocument('document-b');
  chrome.webNavigation.onCommitted.emit({ tabId: 11, frameId: 0, documentId: 'document-b' });
  await new Promise(setImmediate);
  assert.deepEqual(called.scripts.filter(({args}) => args?.[0]?.pinnedCursor === 'show').map(({target}) => [target.tabId, target.documentIds?.[0]]), [[11, 'document-b']]);
  await setTarget(12);
  assert.ok(called.scripts.some(({target,args}) => target.tabId === 11 && args?.[0]?.clearCursor));
  assert.ok(called.scripts.some(({target,args}) => target.tabId === 12 && args?.[0]?.pinnedCursor === 'show'));
  assert.deepEqual(called.debugger, []);
});

// These tests exercise the worker against a fake browser, not Chrome or DSH.
test('extension display name is exactly DSH in Chrome', () => {
  assert.equal(manifest.name, 'DSH in Chrome');
  assert.equal(manifest.action.default_title, 'DSH in Chrome');
  assert.match(html, /<title>DSH in Chrome<\/title>/);
  assert.match(html, /<strong>DSH in Chrome<\/strong>/);
});

test('operator selects one exact tab; no implicit active-tab fallback or repin', async () => {
  const { executeCommand, called, entries, activate, runtime, chrome } = mockWorker();
  assert.equal((await executeCommand('status', {})).targetState, 'unselected');
  await assert.rejects(executeCommand('click', { selector: 'button' }), /Select a target/);
  assert.equal(await runtime({ type: 'target-set', tabId: 11 }, { id: chrome.runtime.id, url: 'https://untrusted.test/' }), null);
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).ok, true);
  activate(12);
  assert.equal((await runtime({ type: 'target-list' })).tab.title, 'Selected');
  assert.equal((await executeCommand('status', { tabId: 11 })).protocol, 2);
  await executeCommand('snapshot', {});
  await assert.rejects(executeCommand('click', { selector: 'button' }), /must stay active/);
  await assert.rejects(executeCommand('scroll', { direction: 'down' }), /must stay active/);
  activate(11);
  const clickResult = await executeCommand('click', { selector: 'button' });
  assert.equal(clickResult.dispatched, true);
  assert.equal(clickResult.outcome, 'unverified');
  assert.ok(clickResult.page, 'the click hands back its page read in the same command');
  await executeCommand('type', { ref: 'r1-test', text: 'new' });
  const scroll = await executeCommand('scroll', { direction: 'down', amount: 300 });
  assert.equal(scroll.moved, true);
  assert.ok(scroll.snapshot);
  assert.ok(called.scripts.every((entry) => entry.target.tabId === 11));
  await assert.rejects(executeCommand('snapshot', { tabId: 12 }), /not the pinned target/);
  await assert.rejects(executeCommand('tabs', { action: 'close', tabId: 21 }), /not the pinned target/);
  assert.equal(called.tabWrites.length, 0);
  entries.delete(11);
  chrome.tabs.onRemoved.emit(11, { windowId: 3 });
  const status = await executeCommand('status', { tabId: 11 });
  assert.equal(status.targetTabId, 11);
  assert.equal(status.targetState, 'closed');
  await assert.rejects(executeCommand('snapshot', {}), /closed/);
  assert.ok(called.scripts.every((entry) => entry.target.tabId === 11));
});

test('side panel stays bound to the selected target tab instead of following every tab', async () => {
  const { chrome, sidePanels, activate, runtime } = mockWorker();
  assert.equal(manifest.side_panel, undefined);
  assert.deepEqual(sidePanels.behavior, { openPanelOnActionClick: false });
  assert.deepEqual(sidePanels.global, { enabled: false });

  // Clicking the toolbar icon enables and opens a tab-specific panel synchronously.
  chrome.action.onClicked.emit({ id: 11, windowId: 3 });
  assert.deepEqual(sidePanels.tabs.get(11), { tabId: 11, path: 'sidepanel.html', enabled: true });
  assert.deepEqual(sidePanels.opens, [{ tabId: 11 }]);
  assert.equal(sidePanels.tabs.has(12), false);

  await runtime({ type: 'target-set', tabId: 11 });
  assert.equal(sidePanels.tabs.get(11).enabled, true);

  // Switching to tab 12 does not enable a panel on 12; tab 11 keeps its panel.
  activate(12);
  await new Promise(setImmediate);
  assert.equal(sidePanels.tabs.get(11).enabled, true);
  assert.equal(sidePanels.tabs.get(12)?.enabled ?? false, false);

  // Opening the toolbar button on 12 temporarily enables 12; leaving 12 disables it again.
  chrome.action.onClicked.emit({ id: 12, windowId: 3 });
  await new Promise(setImmediate);
  assert.equal(sidePanels.tabs.get(12).enabled, true);
  assert.equal(sidePanels.tabs.get(11).enabled, true);
  activate(11);
  await new Promise(setImmediate);
  assert.equal(sidePanels.tabs.get(12).enabled, false);
  assert.equal(sidePanels.tabs.get(11).enabled, true);

  // Retargeting to 21 enables 21; switching away from 11 disables 11.
  await runtime({ type: 'target-set', tabId: 21 });
  assert.equal(sidePanels.tabs.get(21).enabled, true);
  activate(12);
  await new Promise(setImmediate);
  assert.equal(sidePanels.tabs.get(11).enabled, false);
  assert.equal(sidePanels.tabs.get(21).enabled, true);
});

test('the native blue DSH group marks only each explicitly selected target', async () => {
  const { called, entries, groups, activate, runtime, executeCommand } = mockWorker();
  assert.ok(manifest.permissions.includes('tabGroups'));
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).groupState, 'dsh');
  const first = entries.get(11).groupId;
  assert.equal(groups.get(first).title, 'DSH');
  assert.equal(groups.get(first).color, 'blue');
  activate(12);
  assert.equal((await runtime({ type: 'target-list' })).targetTabId, 11);
  assert.equal(called.grouped.length, 1);
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).groupState, 'dsh');
  assert.equal(called.grouped.length, 1);
  assert.equal((await runtime({ type: 'target-set', tabId: 21 })).groupState, 'dsh');
  assert.equal(called.grouped.at(-1).windowId, 8);
  assert.deepEqual(called.ungrouped, [11]);
  assert.equal(groups.has(first), false);
  assert.equal(entries.get(11).groupId, -1);
  await assert.rejects(executeCommand('snapshot', { tabId: 11 }), /not the pinned target/);
});

test('user-owned groups, browser pins, and split views are not modified', async () => {
  const { called, entries, groups, runtime } = mockWorker();
  groups.set(40, { id: 40, title: 'Claude', color: 'orange', windowId: 3 });
  entries.get(11).groupId = 40;
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).groupState, 'existing');
  entries.get(12).pinned = true;
  assert.equal((await runtime({ type: 'target-set', tabId: 12 })).groupState, 'pinned');
  entries.get(21).splitViewId = 8;
  assert.equal((await runtime({ type: 'target-set', tabId: 21 })).groupState, 'split');
  assert.equal(groups.get(40).title, 'Claude');
  assert.equal(entries.get(11).groupId, 40);
  assert.equal(entries.get(12).pinned, true);
  assert.equal(called.grouped.length + called.ungrouped.length, 0);
});

test('repinning leaves groups that were customized or have other tabs', async () => {
  const { called, entries, groups, runtime, executeCommand } = mockWorker();
  await runtime({ type: 'target-set', tabId: 11 });
  const customized = entries.get(11).groupId;
  groups.get(customized).title = 'My group';
  await runtime({ type: 'target-set', tabId: 21 });
  const sharedWithTab = entries.get(21).groupId;
  entries.set(22, { ...entries.get(21), id: 22, active: false });
  await assert.rejects(executeCommand('snapshot', { tabId: 22 }), /not the pinned target/);
  await runtime({ type: 'target-set', tabId: 12 });
  assert.deepEqual(called.ungrouped, []);
  assert.equal(entries.get(11).groupId, customized);
  assert.equal(entries.get(21).groupId, sharedWithTab);
  assert.equal(entries.get(22).groupId, sharedWithTab);
});

test('manual ungrouping is respected until another explicit selection', async () => {
  const { chrome, called, runtime } = mockWorker();
  await runtime({ type: 'target-set', tabId: 11 });
  await chrome.tabs.ungroup(11);
  const target = await runtime({ type: 'target-list' });
  assert.equal(target.targetState, 'ready');
  assert.equal(target.targetTabId, 11);
  assert.equal(target.groupState, '');
  assert.equal(called.grouped.length, 1);
});

test('simultaneous panel choices leave only the latest untouched marker', async () => {
  const { called, entries, groups, runtime } = mockWorker();
  const results = await Promise.all([
    runtime({ type: 'target-set', tabId: 11 }),
    runtime({ type: 'target-set', tabId: 12 }),
  ]);
  assert.ok(results.every(({ ok }) => ok));
  assert.equal((await runtime({ type: 'target-list' })).targetTabId, 12);
  assert.deepEqual(called.ungrouped, [11]);
  assert.deepEqual([...groups.keys()], [entries.get(12).groupId]);
});

test('Chrome grouping failure does not block or broaden the target pin', async () => {
  const { chrome, entries, runtime, executeCommand } = mockWorker();
  chrome.tabGroups.update = async () => { throw new Error('Chrome refused the group change'); };
  const result = await runtime({ type: 'target-set', tabId: 11 });
  assert.equal(result.ok, true);
  assert.equal(result.groupState, 'unavailable');
  assert.equal(entries.get(11).groupId, -1);
  assert.equal((await runtime({ type: 'target-list' })).groupState, 'unavailable');
  assert.equal((await executeCommand('status', {})).targetState, 'ready');
  await assert.rejects(executeCommand('snapshot', { tabId: 12 }), /not the pinned target/);
});

test('fresh screenshots capture the active target window and normalize CSS viewport size', async () => {
  const { executeCommand, setTarget, called, activate, setDebugHook, moveHitBox, viewport } = mockWorker();
  await setTarget(11);
  activate(12);
  await assert.rejects(executeCommand('screenshot', {}), /must stay active/);
  assert.equal(called.captures.length, 0);
  await setTarget(21);
  const a = await executeCommand('screenshot', { tabId: 21 });
  const b = await executeCommand('screenshot', { tabId: 21 });
  assert.equal(a.tab.id, 21);
  assert.equal(a.width, 1280);
  assert.equal(a.height, 960);
  assert.deepEqual(plain(a.viewport), { width: 640, height: 480, devicePixelRatio: 2, scrollX: 0, scrollY: 0, visualScale: 1, offsetX: 0, offsetY: 0 });
  assert.notEqual(a.captureId, b.captureId);
  assert.deepEqual(plain(called.captures), [{ windowId: 8, options: { format: 'png' } }, { windowId: 8, options: { format: 'png' } }]);
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: a.captureId }), /Take a fresh screenshot/);
  await assert.rejects(executeCommand('click', { x: 640, y: 20, captureId: b.captureId }), /outside/);
  const result = await executeCommand('click', { x: 10, y: 20, captureId: b.captureId, coordinateSpace: 'image', imageWidth: 320, imageHeight: 240 });
  assert.equal(result.outcome, 'unverified');
  assert.deepEqual(plain(called.debugger.map(({op}) => op)), ['attach', 'mousePressed', 'mouseReleased', 'detach']);
  assert.ok(called.debugger.every(({target}) => target.tabId === 21));
  assert.deepEqual(plain(called.debugger[1].params), { x: 20, y: 40, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
  assert.equal(called.debugger[2].params.buttons, 0);
  // A height-only change may still reflow contents, especially in an opaque iframe.
  const fresh = await executeCommand('screenshot', { tabId: 21 });
  setDebugHook((op) => { if (op === 'attach') { viewport[1] -= 40; viewport[6] -= 40; } });
  const presses = called.debugger.filter(({op}) => op === 'mousePressed').length;
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: fresh.captureId }), /No pointer input was sent.*Start AI mouse/);
  assert.equal(called.debugger.filter(({op}) => op === 'mousePressed').length, presses);
  assert.equal(called.debugger.at(-1).op, 'detach');
  const beforeMovedBox = await executeCommand('screenshot', { tabId: 21 });
  setDebugHook((op) => { if (op === 'attach') moveHitBox(5); });
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: beforeMovedBox.captureId }), /viewport or target changed when Chrome attached/);
  assert.equal(called.debugger.filter(({op}) => op === 'mousePressed').length, presses);
  // A width change reflows the page, so the same point is no longer trustworthy.
  const freshAgain = await executeCommand('screenshot', { tabId: 21 });
  setDebugHook((op) => { if (op === 'attach') { viewport[0] -= 20; viewport[5] -= 20; } });
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: freshAgain.captureId, coordinateSpace: 'image', imageWidth: 320, imageHeight: 240 }), /changed when Chrome attached/);
  setDebugHook(() => {});
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: b.captureId }), /Take a fresh screenshot/);
});

test('coordinate clicks surface debugger attach refusals and detach cleanup warnings', async () => {
  const { executeCommand, setTarget, setDebugHook, called } = mockWorker();
  await setTarget(21);
  const shot = await executeCommand('screenshot', {});
  setDebugHook((op) => { if (op === 'attach') throw new Error('Another debugger is already attached'); });
  await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: shot.captureId }),
    /Chrome refused debugger attachment: Another debugger is already attached.*Close DevTools/);
  assert.ok(!called.debugger.some(({ op }) => op === 'mousePressed'), 'no input before a successful attach');
  setDebugHook((op) => { if (op === 'detach') throw new Error('detach failed'); });
  const clicked = await executeCommand('click', { x: 10, y: 20, captureId: shot.captureId });
  assert.equal(clicked.dispatched, true);
  assert.match(clicked.cleanupWarning, /detachment could not be confirmed/);
});

test('AI mouse starts with a panel pin, resumes on return, and respects Chrome Cancel', async () => {
  const { runtime, called, activate, chrome } = mockWorker();
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).ok, true);
  const state = async () => (await runtime({ type: 'mouse-mode-status' })).mouseMode;
  assert.equal((await state()).active, true);
  assert.equal((await state()).expiresAt, undefined);
  activate(12);
  await new Promise(setImmediate);
  assert.equal((await state()).active, false);
  activate(11);
  await new Promise(setImmediate);
  assert.equal((await state()).active, true);
  chrome.debugger.onDetach.emit({ tabId: 11 }, 'canceled_by_user');
  activate(12);
  activate(11);
  await new Promise(setImmediate);
  assert.equal((await state()).active, false);
  assert.deepEqual(called.debugger.map(({op}) => op), ['attach', 'detach', 'attach']);
  assert.equal((await runtime({ type: 'target-set', tabId: 11 })).ok, true);
  assert.equal((await state()).active, true);
});

test('AI mouse reuses a single debugger and detaches on tab switch', async () => {
  const { executeCommand, setTarget, setDebugHook, called, activate, runtime, viewport } = mockWorker();
  await setTarget(11);
  const old = await executeCommand('screenshot', {});
  setDebugHook((op) => { if (op === 'attach') { viewport[1] -= 40; viewport[6] -= 40; } });
  assert.equal((await runtime({ type: 'mouse-mode-start', tabId: 11 })).mouseMode.active, true);
  assert.equal((await executeCommand('status', {})).mouseMode.active, true);
  assert.equal((await executeCommand('status', {})).viewport.height, 440);
  try {
    await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: old.captureId }), /stale/);
    const shot = await executeCommand('screenshot', {});
    const move = await executeCommand('move', { x: 10, y: 20, captureId: shot.captureId });
    assert.equal(move.moved, true);
    assert.equal(move.mouseMode, true);
    await assert.rejects(executeCommand('click', { x: 10, y: 20, captureId: shot.captureId }), /stale/);
    const clicked = await executeCommand('click', { x: 10, y: 20, coordinateSpace: 'css' });
    assert.equal(clicked.dispatched, true);
    assert.deepEqual(called.debugger.map(({op}) => op), ['attach', 'mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.ok(called.scripts.some(({name,args}) => name === 'pageActivity' && args?.[0]?.cursorDurationMs === 0));
    activate(12);
    await new Promise(setImmediate);
    assert.equal((await runtime({ type: 'mouse-mode-status' })).mouseMode.active, false);
    assert.equal(called.debugger.at(-1).op, 'detach');
    assert.ok(called.scripts.some(({name,args}) => name === 'pageActivity' && args?.[0]?.pinnedCursor === 'show'));
    await assert.rejects(executeCommand('move', { x: 10, y: 20, coordinateSpace: 'css' }), /must stay active/);
  } finally {
    await runtime({ type: 'mouse-mode-stop', tabId: 11 });
  }
});

test('capture is discarded after target activation churn, navigation, or repin', async () => {
  const { executeCommand, setTarget, activate, setCaptureHook, setDocument, viewport } = mockWorker();
  await setTarget(11);
  setCaptureHook(() => { activate(12); activate(11); });
  await assert.rejects(executeCommand('screenshot', {}), /must stay active/);
  await new Promise(setImmediate); // Allow the automatic lease to settle on the active pin.
  setCaptureHook(() => { setDocument('document-b'); });
  await assert.rejects(executeCommand('screenshot', {}), /changed during capture/);
  setCaptureHook(() => { viewport[3] += 5; });
  await assert.rejects(executeCommand('screenshot', {}), /changed during capture/);
  setCaptureHook(() => setTarget(21));
  await assert.rejects(executeCommand('screenshot', {}), /pinned target changed/);
});

test('side panel removes manual screenshot toggle and requests automatic screenshots on active vision turns', async () => {
  assert.doesNotMatch(html, /id="screenshot"|Attach screenshot|id="activateInline"/);
  const { elements, requests, run, setRows } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  await new Promise(setImmediate);
  run('target.tab.active = false; els.input.value = "Read the selected page"; updateComposer();');
  assert.equal(elements.get('send').disabled, false);
  run('target.tab.active = true; updateComposer();');
  await run('send()');
  const request = requests.find((entry) => entry.route === 'ask');
  assert.match(request.body.requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.body, { text: 'Read the selected page', sessionId: 'session-a', targetTabId: 11, screenshot: 'auto', requestId: request.body.requestId });
  assert.equal(request.headers['x-dsh-token'], 'fixture-token');
  assert.equal(elements.get('send').disabled, true);
  setRows([{ kind: 'assistant', seq: 10, requestId: request.body.requestId, text: 'The visible title is Selected.' },
    { kind: 'done', seq: 11, requestId: request.body.requestId }]);
  await new Promise(setImmediate);
  await run('pollChat()');
  assert.equal(elements.get('log').children.at(-1).textContent, 'The visible title is Selected.');
  assert.equal(run('activeChat().pending'), null);
  await run(`changeModel(modelKey({ provider: 'existing', model: 'text' }));`);
  assert.deepEqual(requests.find((entry) => entry.route === 'model').body, { sessionId: 'session-a', provider: 'existing', model: 'text' });
  run('target.tab.active = true; els.input.value = "Read the text"; updateComposer();');
  assert.equal(elements.get('send').disabled, false);
  await run('send()');
  assert.equal(requests.filter((entry) => entry.route === 'ask').at(-1).body.screenshot, false);
  assert.ok(requests.filter((entry) => entry.route === 'chat').every((entry) => entry.query.get('sessionId') === 'session-a' && Number(entry.query.get('after')) >= 9));
});

test('settings and setup shortcuts open the right place without selecting a tab or conversation', async () => {
  assert.match(html, /id="openSettings"[^>]*aria-controls="settingsBody"/);
  assert.match(html, /<section\b[^>]*id="setupView"[\s\S]*id="bridgeJson"[\s\S]*id="manualPair"[\s\S]*id="token"[\s\S]*<\/section>/);
  assert.match(html, /<section\b[^>]*id="settingsBody"[\s\S]*id="themePills"[\s\S]*id="togglePair"[\s\S]*<details id="advancedSettings"/);

  const { elements, run, requests } = mockPanel();
  const el = id => elements.get(id);
  run(`config.paired = false; updateComposer();`);
  assert.equal(el('setupAction').textContent, 'Connect to DSH');
  el('setupAction').trigger('click');
  assert.equal(el('settingsBody').hidden, true, 'connecting is not buried in Settings');
  assert.equal(el('setupView').hidden, false);
  assert.equal(el('pairForm').hidden, false);
  assert.equal(el('composer').hidden, true);
  assert.equal(run('document.activeElement'), el('bridgeJson'));

  el('openSettings').trigger('click');
  assert.equal(el('settingsBody').hidden, false);
  assert.equal(el('setupView').hidden, true);
  assert.equal(el('openSettings').attributes['aria-expanded'], 'true');
  el('settingsBody').trigger('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(el('settingsBody').hidden, true);
  assert.equal(run('document.activeElement'), el('openSettings'));
  assert.equal(el('openSettings').attributes['aria-expanded'], 'false');

  run(`config.paired = true; setPairOpen(false);
    globalThis.tab = { id: 11, title: 'Test page', active: true, url: 'https://example.test/a' };
    target = { targetState: 'unselected', targetTabId: null, tab: null, tabs: [tab] }; renderTarget();`);
  assert.equal(el('setupView').hidden, true, 'a returning user stays on the conversation');
  await run('refreshBridge()');
  await new Promise(setImmediate);
  assert.equal(el('setupAction').textContent, 'Choose tab');
  assert.equal(el('quickPrompts').hidden, true);
  el('setupAction').trigger('click');
  assert.equal(el('quickTabPopover').hidden, false);
  assert.equal(el('settingsBody').hidden, true);
  assert.equal(run('target.targetTabId'), null);
  run(`closeQuickPopovers(); target = { targetState: 'ready', targetTabId: 11, tab, tabs: [tab] }; renderTarget();`);
  assert.equal(el('summaryTabHost').textContent, 'example.test');
  assert.equal(el('summaryTabHost').hidden, false);
  assert.equal(el('setupAction').textContent, 'Choose conversation');
  el('setupAction').trigger('click');
  assert.equal(run('document.activeElement'), el('session'));
  assert.equal(run('sessionId'), '');
  run(`selectSession('session-a');`);
  assert.equal(el('setupAction').hidden, true);
  assert.equal(el('quickPrompts').hidden, false);
  assert.ok(requests.every(({ body }) => body === undefined));
});

test('first-time setup asks for one thing at a time and ends once everything is chosen', async () => {
  const storage = {};
  const { elements, run } = mockPanel({ storage });
  const el = id => elements.get(id);
  run(`setupMode = true; globalThis.tab = { id: 11, title: 'Page', active: true, url: 'https://example.test/' };
    target = { targetState: 'unselected', targetTabId: null, tab: null, tabs: [tab] };`);
  await run('refreshBridge()');
  await new Promise(setImmediate);
  const shown = () => ['setupTabStep', 'setupChatStep', 'setupModelStep'].filter(id => !el(id).hidden);
  assert.equal(el('setupProgress').textContent, 'Step 2 of 3');
  assert.equal(el('setupTitle').textContent, 'Choose a tab');
  assert.deepEqual(shown(), ['setupTabStep']);
  assert.equal(el('composer').hidden, true);

  run(`target = { targetState: 'ready', targetTabId: 11, tab, tabs: [tab] }; renderTarget(); updateComposer();`);
  assert.equal(el('setupProgress').textContent, 'Step 3 of 3');
  assert.deepEqual(shown(), ['setupChatStep']);
  assert.deepEqual(el('setupChatList').children.map(node => node.attributes['data-session']), ['session-a', 'session-b']);

  // The conversation already has a valid model, so no model step appears.
  el('setupChatList').trigger('click', { target: { closest: () => el('setupChatList').children[1] } });
  assert.equal(run('sessionId'), 'session-b');
  assert.equal(el('setupView').hidden, true);
  assert.equal(el('composer').hidden, false);
  assert.equal(run('setupMode'), false);
  assert.equal(storage.setupPending, false);
});

test('pairing keeps recovery inline until the configured bridge is confirmed connected', async () => {
  const { elements, run, setConnected, setStateError } = mockPanel();
  setConnected(false);
  run(`setPairOpen(true);
    els.origin.value = 'http://127.0.0.1:45917'; els.token.value = 'a'.repeat(64);
    setTokenVisible(true);
    chrome.runtime = { sendMessage: async ({ type }) => ({ ok: type === 'pair' }) };`);
  await run('savePair()');
  await new Promise(setImmediate);
  assert.equal(elements.get('setupView').hidden, false);
  assert.equal(elements.get('pairForm').hidden, false);
  assert.match(elements.get('pairMsg').textContent, /Settings saved.*Waiting/);
  assert.equal(elements.get('token').value, '');
  assert.equal(elements.get('token').type, 'password');

  setStateError('Pairing was rejected. Check the local bridge URL and token.');
  await run('refreshBridge()');
  assert.equal(elements.get('statusText').textContent, 'Disconnected');
  assert.equal(elements.get('pairStatusBadge').textContent, 'Disconnected');
  assert.match(elements.get('pairMsg').textContent, /Pairing was rejected/);
  assert.equal(elements.get('pairForm').hidden, false);

  setConnected(true);
  setStateError('');
  await run('refreshBridge()');
  assert.equal(elements.get('statusText').textContent, 'Connected');
  assert.equal(elements.get('pairStatusBadge').textContent, 'Connected');
  assert.equal(elements.get('pairForm').hidden, true);
  assert.equal(elements.get('setupView').hidden, true);
  assert.equal(elements.get('composer').hidden, false);
  assert.equal(elements.get('pairMsg').textContent, '');
});

test('drafts stay with their conversation and quick prompts never overwrite them', async () => {
  const { elements, run, requests } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  const input = elements.get('input');
  assert.equal(input.readOnly, true);
  const chipClick = () => elements.get('quickPrompts').trigger('click', {
    target: { closest: () => ({ getAttribute: () => 'Suggested prompt' }) },
  });
  chipClick();
  assert.equal(input.value, '');
  run('selectSession("session-a");');
  input.value = '  مسودة خاصة A  ';
  input.trigger('input');
  chipClick();
  assert.equal(input.value, '  مسودة خاصة A  ');
  run('selectSession("session-b");');
  assert.equal(input.value, '');
  assert.equal(run('sessionId'), 'session-b');
  chipClick();
  assert.equal(input.value, 'Suggested prompt');
  run('selectSession("session-a");');
  assert.equal(input.value, '  مسودة خاصة A  ');
  run('selectSession("session-b");');
  assert.equal(input.value, 'Suggested prompt');
  assert.ok(requests.every(({ route }) => route !== 'ask'));
});

test('composer explains the trimmed limit and leaves IME, modified and blocked Enter alone', async () => {
  const { elements, run, requests, setAskError } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a");');
  const input = elements.get('input');
  const triggerEnter = (overrides = {}) => {
    let prevented = false;
    input.trigger('keydown', { key: 'Enter', preventDefault() { prevented = true; }, ...overrides });
    return prevented;
  };
  input.value = 'س'.repeat(16001);
  input.trigger('input');
  assert.match(elements.get('composerHint').textContent, /Shorten your message/);
  assert.equal(input.attributes['aria-invalid'], 'true');
  assert.equal(triggerEnter(), false);
  input.value = '  ' + 'س'.repeat(16000) + '\n';
  input.trigger('input');
  assert.equal(input.attributes['aria-invalid'], 'false');
  assert.equal(elements.get('charCount').textContent, `${(16000).toLocaleString()} / ${(16000).toLocaleString()}`);
  assert.equal(elements.get('send').disabled, false);
  input.trigger('compositionstart');
  assert.equal(triggerEnter(), false);
  await run('send()');
  input.trigger('compositionend');
  for (const overrides of [{ keyCode: 229 }, { isComposing: true }, { shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    assert.equal(triggerEnter(overrides), false);
  }
  assert.ok(requests.every(({ route }) => route !== 'ask'));
  setAskError('Try again later');
  assert.equal(triggerEnter(), true);
  await new Promise(setImmediate);
  assert.equal(requests.find(({ route }) => route === 'ask').body.text.length, 16000);
  assert.equal(input.value.length, 16003);
  assert.match(elements.get('sendStatus').textContent, /Try again later/);
});

test('Pin active never falls back to another Chrome window', async () => {
  const { run, elements } = mockPanel();
  run(`
    target.tabs = [{ id: 21, title: 'Other window', active: true, url: 'https://example.test/' }];
    chrome.tabs.query = async () => [{ id: 33 }];
    globalThis.pinMessages = [];
    chrome.runtime = { sendMessage: async (message) => { pinMessages.push(message); throw new Error('Unexpected tab change'); } };
  `);
  await run('pinCurrentActiveTab()');
  assert.deepEqual(plain(run('pinMessages')), []);
  assert.match(elements.get('targetStatus').textContent, /this Chrome window/);
});

test('switching Chrome tabs keeps the pinned target visible and tolerates a delayed refresh', async () => {
  const { run, elements } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run(`
    selectSession('session-a');
    globalThis.tabs = [
      { id: 11, title: 'Qwen', active: true, url: 'https://chat.qwen.ai/c/1' },
      { id: 12, title: 'Other', active: false, url: 'https://other.test/' },
    ];
    globalThis.selectedTab = 11;
    globalThis.failList = false;
    chrome.runtime = { sendMessage: async ({ type, tabId }) => {
      if (type === 'target-set') {
        selectedTab = tabId;
        return { ok: true, targetTabId: selectedTab, targetState: 'ready', tab: tabs.find((tab) => tab.id === selectedTab), groupState: 'dsh' };
      }
      if (failList) throw new Error('Worker asleep');
      return { ok: true, targetTabId: selectedTab, targetState: 'ready', tab: tabs.find((tab) => tab.id === selectedTab), groupState: 'dsh', tabs };
    } };
  `);
  await run('refreshTarget()');
  const input = elements.get('input');
  input.value = 'Check pinned page';
  input.trigger('input');
  assert.equal(elements.get('summaryTabText').textContent, 'Qwen');
  assert.equal(elements.get('summaryTabHost').textContent, 'chat.qwen.ai');
  assert.equal(elements.get('summaryTargetState').hidden, false);
  assert.equal(elements.get('summaryTargetState').textContent, 'Pinned');
  assert.equal(elements.get('send').disabled, false);

  // Switch active tab in Chrome; the target stays on Qwen in the background.
  run('tabs[0].active = false; tabs[1].active = true;');
  await run('refreshTarget()');
  assert.equal(elements.get('summaryTabText').textContent, 'Qwen');
  assert.equal(elements.get('summaryTabHost').textContent, 'chat.qwen.ai');
  assert.equal(elements.get('summaryTargetState').textContent, 'Pinned · Background');
  assert.equal(elements.get('target').value, '11');
  assert.equal(elements.get('summaryActivate').hidden, false);
  assert.equal(elements.get('send').disabled, false);

  // A transient worker failure retains identity on screen while blocking Send until confirmed.
  run('failList = true;');
  await run('refreshTarget()');
  assert.equal(elements.get('summaryTabText').textContent, 'Qwen');
  assert.equal(elements.get('summaryTabHost').textContent, 'chat.qwen.ai');
  assert.equal(elements.get('summaryTargetState').textContent, 'Checking target…');
  assert.doesNotMatch(elements.get('summaryTabDot').className, /\bready\b/);
  assert.match(elements.get('targetStatus').textContent, /Couldn’t confirm/);
  assert.equal(elements.get('summaryActivate').hidden, true);
  assert.equal(elements.get('send').disabled, true);

  // Recovery restores readiness without losing the target.
  run('failList = false;');
  await run('refreshTarget()');
  assert.equal(elements.get('summaryTargetState').textContent, 'Pinned · Background');
  assert.match(elements.get('summaryTabDot').className, /\bready\b/);
  assert.equal(elements.get('send').disabled, false);

  // An explicit retarget keeps the newly confirmed tab even if the follow-up list refresh fails.
  run(`
    failList = true;
    tabs = [...tabs, { id: 13, title: 'Fresh tab', active: true, url: 'https://fresh.test/' }];
  `);
  await run('updateTarget("target-set", 13)');
  assert.equal(elements.get('summaryTabText').textContent, 'Fresh tab');
  assert.equal(elements.get('summaryTargetState').textContent, 'Checking target…');
  assert.equal(elements.get('target').value, '13');
  assert.match(elements.get('target').children.find((item) => item.value === '13').textContent, /^Fresh tab \[13\]$/);
});

test('changing the pinned tab reports failures and updates selection after success', async () => {
  const { run, elements } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run(`
    selectSession('session-a');
    globalThis.tabs = [11, 12].map(id => ({ id, title: 'Test ' + id, active: id === 11, url: 'https://example.test/' }));
    globalThis.selectedTab = 11;
    globalThis.rejectPin = true;
    chrome.runtime = { sendMessage: async ({ type, tabId }) => {
      if (type === 'target-set') {
        if (rejectPin) return { ok: false, error: 'Pin refused' };
        selectedTab = tabId;
      }
      return { ok: true, targetTabId: selectedTab, targetState: 'ready', tab: tabs.find(tab => tab.id === selectedTab), tabs };
    } };
  `);
  await run('updateTarget("target-set", 12)');
  assert.match(elements.get('targetStatus').textContent, /Pin refused/);
  assert.equal(elements.get('target').value, '11');
  run('rejectPin = false;');
  await run('updateTarget("target-set", 12)');
  assert.equal(elements.get('target').value, '12');
});

test('explicit new-session action selects exactly the newly returned DSH conversation', async () => {
  const { elements, requests, run } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  await new Promise(setImmediate);
  assert.equal(elements.get('newSession').disabled, false);
  await run('createSession()');
  await new Promise(setImmediate);
  assert.equal(run('sessionId'), 'session-new');
  assert.deepEqual(requests.find((entry) => entry.route === 'new-session').body, {});
  assert.equal(elements.get('session').value, 'session-new');
});

test('snapshot names label-associated fields without exposing their values or mutating the page', () => {
  const { globals, pageSnapshot } = mockWorker();
  class Input {
    constructor(attrs, labels, value) { Object.assign(this, { attrs, labels, value, tagName: 'INPUT', type: 'password' }); }
    getAttribute(key) { return this.attrs[key] ?? null; }
    getBoundingClientRect() { return { width: 80, height: 20 }; }
  }
  const candidates = [
    // Snapshot reads label textContent (no per-element layout); a real label
    // carries both properties.
    new Input({ type: 'password' }, [{ innerText: '  Password label  ', textContent: '  Password label  ' }], 'do not expose'),
    new Input({ 'aria-labelledby': 'id-a id-b', 'aria-label': 'fallback' }, [], 'do not expose'),
    new Input({}, [], 'do not expose'),
  ];
  Object.assign(globals, {
    document: { body: { matches: () => false, querySelectorAll: () => candidates }, getElementById: (id) => ({ textContent: id === 'id-a' ? 'Primary' : 'Name' }), title: 'Fixture' },
    HTMLInputElement: Input, getComputedStyle: () => ({ visibility: 'visible', display: 'block', pointerEvents: 'auto' }),
    location: { href: 'https://example.test/' }, innerWidth: 300, innerHeight: 240,
  });
  const initial = pageSnapshot({});
  assert.deepEqual(Array.from(initial.elements, ({ name }) => name), ['Password label', 'Primary Name', '']);
  assert.deepEqual(Array.from(pageSnapshot({}).elements, ({ ref }) => ref), Array.from(initial.elements, ({ ref }) => ref));
});

test('side panel resets per-session pending state and cursors on Host restart', async () => {
  const { run, restart, requests } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); activeChat().after = 40; activeChat().pending = "old-request";');
  await new Promise(setImmediate);
  restart();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  assert.equal(run('activeChat().pending'), null);
  assert.equal(run('activeChat().after'), 20);
  assert.equal(requests.filter((entry) => entry.route === 'chat').at(-1).query.get('after'), '20');
});

test('stalled panel reads time out and recover without losing the draft, reply cursor, or action feedback', async () => {
  const { run, elements, requests, deadlines, stall, recover, setRows } = mockPanel({ manualDeadlines: true });
  await run('refreshBridge()');
  await new Promise(setImmediate);
  setRows([{ seq: 10, kind: 'assistant', text: 'First reply' }]);
  run('selectSession("session-a"); els.input.value = "Unsent draft"; updateComposer(); setSendStatus("Last action feedback");');
  await new Promise(setImmediate);
  assert.equal(elements.get('send').disabled, false);

  stall('sessions');
  stall('chat');
  const catalog = run('refreshCatalog()');
  const chat = run('pollChat()');
  const [catalogDeadline, chatDeadline] = deadlines.slice(-2);
  assert.equal(catalogDeadline.ms, 8_000);
  assert.ok(chatDeadline.ms > 25_000, 'allow a normal Host long poll to finish');
  catalogDeadline.expire();
  chatDeadline.expire();
  await Promise.all([catalog, chat]);
  assert.match(elements.get('syncStatus').textContent, /updates delayed.*Retrying/);
  assert.equal(elements.get('sendStatus').textContent, 'Last action feedback');
  assert.equal(elements.get('input').value, 'Unsent draft');
  assert.equal(elements.get('log').children.at(-1).textContent, 'First reply');
  assert.equal(run('sessionId'), 'session-a');
  assert.equal(run('activeChat().after'), 10);
  assert.equal(elements.get('send').disabled, true, 'do not send with a stale model catalog');

  recover('sessions');
  recover('chat');
  setRows([{ seq: 10, kind: 'assistant', text: 'First reply' }, { seq: 11, kind: 'assistant', text: 'Next reply' }]);
  await Promise.all([run('refreshCatalog()'), run('pollChat()')]);
  assert.equal(requests.filter(({ route }) => route === 'chat').at(-1).query.get('after'), '10');
  assert.equal(elements.get('syncStatus').textContent, '');
  assert.equal(elements.get('send').disabled, false, 'sending becomes available after the catalog recovers');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => row.textContent), ['First reply', 'Next reply']);
  assert.ok(requests.every(({ route }) => route !== 'ask'));
});

test('switching conversations cancels the previous long poll without a false retry notice', async () => {
  const { run, elements, requests, stall, recover } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a");');
  await new Promise(setImmediate);
  stall('chat');
  const oldPoll = run('pollChat()');
  recover('chat');
  run('selectSession("session-b");');
  await oldPoll;
  await new Promise(setImmediate);
  assert.equal(requests.filter(({ route }) => route === 'chat').at(-1).query.get('sessionId'), 'session-b');
  assert.equal(elements.get('syncStatus').textContent, '');
});

test('unchanged refreshes keep dropdown options and effort buttons mounted', async () => {
  const { run, elements } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run(`selectSession('session-a');
    target.tabs = [{ id: 11, title: 'A tab', active: true, url: 'https://example.test/' }];
    renderTarget(); renderCatalog();`);
  const ids = ['target', 'session', 'quickModelList', 'quickEffortPills'];
  const children = ids.map((id) => elements.get(id).children);
  await run('refreshCatalog()');
  run('renderTarget(); updateComposer();');
  ids.forEach((id, i) => assert.strictEqual(elements.get(id).children, children[i], id));
  await run('changeEffort("high")');
  const pills = elements.get('quickEffortPills').children;
  assert.equal(pills[1].attributes['aria-pressed'], 'false');
  assert.equal(pills[2].attributes['aria-pressed'], 'true');
  run('target.tabs[0].title = "Renamed tab"; renderTarget();');
  assert.match(elements.get('target').children[1].textContent, /Renamed tab/);
  assert.equal(elements.get('target').value, '11');
});

test('expired commands never reach dispatch, including expiry during awaited target lookup', async () => {
  const { executeCommand, setTarget, called, setGetHook } = mockWorker();
  await setTarget(11);
  called.scripts.length = 0; // Ignore the passive overlay installed by the pin.
  await assert.rejects(executeCommand('navigate', { tabId: 11, url: 'https://other.test/' }, Date.now() - 1), /expired/);
  const deadlineAt = Date.now() + 100;
  setGetHook(() => new Promise((resolve) => setTimeout(resolve, 120)));
  await assert.rejects(executeCommand('click', { tabId: 11, selector: 'button' }, deadlineAt), /expired/);
  assert.equal(called.tabWrites.length, 0);
  assert.equal(called.scripts.length, 0);
});

test('side panel switches reasoning effort and stops an active turn', async () => {
  const { elements, requests, run, setRows, setCancelAccepted } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  await new Promise(setImmediate);
  assert.equal(elements.get('quickEffortRow').hidden, false);
  assert.equal(elements.get('quickEffortPills').children.length, 3);
  await run('changeEffort("high")');
  assert.deepEqual(requests.filter((entry) => entry.route === 'model').at(-1).body, {
    sessionId: 'session-a', provider: 'existing', model: 'image', reasoningEffort: 'high',
  });
  run('els.input.value = "Inspect page"; updateComposer();');
  await run('send()');
  const askReq = requests.filter((entry) => entry.route === 'ask').at(-1);
  assert.equal(elements.get('stop').hidden, false);
  assert.equal(elements.get('send').hidden, true);
  setCancelAccepted(false);
  await run('stopTurn()');
  assert.match(elements.get('sendStatus').textContent, /did not accept the stop request/);
  setCancelAccepted(true);
  await run('stopTurn()');
  assert.equal(elements.get('workTitle').textContent, 'Stopping…');
  assert.match(elements.get('workDetail').textContent, /already performed are not undone/);
  assert.equal(elements.get('workStatus').hidden, false);
  assert.equal(elements.get('stop').disabled, true);
  assert.equal(elements.get('sendStatus').textContent, '');
  assert.deepEqual(requests.filter((entry) => entry.route === 'cancel').at(-1).body, { sessionId: 'session-a' });
  setRows([{ kind: 'note', seq: 12, requestId: askReq.body.requestId, text: 'Stopped.' }]);
  await new Promise(setImmediate);
  await run('pollChat()');
  assert.equal(run('activeChat().pending'), null);
  assert.equal(elements.get('stop').hidden, true);
  assert.equal(elements.get('send').hidden, false);
  assert.equal(elements.get('log').children.at(-1).textContent, 'Stopped.');
  await run(`changeModel(modelKey({ provider: 'existing', model: 'text' }));`);
  assert.equal(elements.get('quickEffortRow').hidden, true);
});

test('a stop acknowledgment blocks duplicate requests until idle or retry becomes available', async () => {
  const { elements, requests, run, setSessionBusy } = mockPanel();
  setSessionBusy(true);
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a");');
  elements.get('stop').focus();
  await run('stopTurn()');
  assert.equal(run('document.activeElement'), elements.get('input'));
  assert.equal(elements.get('stop').disabled, true);
  await run('stopTurn()');
  assert.equal(requests.filter(({ route }) => route === 'cancel').length, 1);

  run('stopConfirmations.set(sessionId, Date.now() - 1); updateComposer();');
  assert.equal(elements.get('workTitle').textContent, 'Stop not confirmed');
  assert.equal(elements.get('stop').disabled, false);

  // stopTurn schedules its own catalog refresh without awaiting it.
  await new Promise(setImmediate);
  setSessionBusy(false);
  await run('refreshCatalog()');
  await new Promise(setImmediate);
  assert.equal(elements.get('workTitle').textContent, 'Ready');
  assert.equal(elements.get('stop').hidden, true);
  assert.equal(run('stopConfirmations.has(sessionId)'), false);
});

test('live rows paint while DSH writes and are replaced by the committed reply', async () => {
  const { run, elements, setRows, setLive } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a");');
  await new Promise(setImmediate);
  assert.equal(elements.get('log').children.length, 1, 'only the empty state is mounted');

  setLive([{ id: 'req:live:1:1', kind: 'assistant', text: 'Both tabs' }], 4);
  await run('pollChat()');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => [row.tag, row.className, row.textContent]),
    [['div', 'msg assistant live', 'Both tabs']]);
  assert.equal(elements.get('chatCount').textContent, '1 message');
  assert.equal(run('activeChat().liveSeq'), 4);

  setLive([{ id: 'req:live:1:1', kind: 'assistant', text: 'Both tabs look the same.' }], 5);
  await run('pollChat()');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => row.textContent), ['Both tabs look the same.'],
    'a repaint replaces the live row instead of appending another');

  setRows([{ seq: 10, kind: 'assistant', text: 'Both tabs look the same.' }]);
  setLive([], 6);
  await run('pollChat()');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => [row.className, row.textContent]), [
    ['msg assistant', 'Both tabs look the same.'],
  ]);
  assert.equal(run('activeChat().live.length'), 0);
});

test('thinking rows stay hidden until the panel setting is on, and Copy chat follows it', async () => {
  const storage = {};
  const { run, elements, requests, setRows } = mockPanel({ storage });
  await run('refreshBridge()');
  await new Promise(setImmediate);
  setRows([
    { seq: 10, kind: 'thinking', text: 'Weighing the two tabs' },
    { seq: 11, kind: 'assistant', text: 'Both tabs look the same.' },
  ]);
  run('selectSession("session-a");');
  await new Promise(setImmediate);
  await run('pollChat()');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => row.textContent), ['Both tabs look the same.'],
    'thinking is off by default');
  assert.equal(run('activeChat().rows.length'), 2, 'the row is kept, only hidden');
  assert.equal(elements.get('chatCount').textContent, '1 message');

  await run('setShowThinking(true)');
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => row.tag), ['details', 'div']);
  assert.equal(elements.get('chatCount').textContent, '2 messages');
  assert.equal(storage.showThinking, undefined, 'setShowThinking alone does not persist');

  elements.get('showThinking').checked = false;
  await elements.get('showThinking').trigger('change');
  assert.equal(storage.showThinking, false);
  assert.deepEqual(elements.get('log').children.slice(1).map((row) => row.textContent), ['Both tabs look the same.']);

  elements.get('showThinking').checked = true;
  await elements.get('showThinking').trigger('change');
  assert.equal(storage.showThinking, true);
  assert.ok(requests.every(({ route }) => route !== 'ask'), 'toggling never sends to DSH');
});

test('consecutive thinking rows collapse into one group with separated inner steps', async () => {
  const { run, elements, setRows, setLive } = mockPanel({ rich: true });
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); setShowThinking(true);');
  await new Promise(setImmediate);

  setRows([
    { seq: 10, kind: 'thinking', text: 'First thought', at: 1_700_000_000_000 },
    { seq: 11, kind: 'thinking', text: 'Second thought', at: 1_700_000_060_000 },
    { seq: 12, kind: 'thinking', text: 'Third thought', at: 1_700_000_120_000 },
    { seq: 13, kind: 'assistant', text: 'Final answer' },
    { seq: 14, kind: 'thinking', text: 'Standalone follow-up' },
  ]);
  await run('pollChat()');

  const logItems = elements.get('log').children.slice(1);
  assert.equal(logItems.length, 3, '3 consecutive thinking rows collapse into 1 group + assistant + 1 standalone thinking');
  const [group, reply, standalone] = logItems;
  assert.equal(group.tag, 'details');
  assert.match(group.className, /\bthinking-group\b/);
  assert.equal(group.open, false, 'grouped thinking starts collapsed');
  const [summary, stepsWrap] = group.children;
  assert.equal(summary.children[1].textContent, '3');
  assert.equal(stepsWrap.className, 'thinking-steps');
  assert.equal(stepsWrap.children.length, 3, 'each thinking block stays separated inside the group');
  assert.deepEqual(
    stepsWrap.children.map((step) => step.children[0].children[0].textContent),
    ['Step 1', 'Step 2', 'Step 3'],
  );
  assert.equal(reply.className, 'msg assistant');
  assert.equal(standalone.className, 'msg thinking', 'single standalone thinking row is not wrapped in a group');

  // Streaming a new live thinking row right after the standalone tail thinking merges into that tail group.
  setLive([{ id: 'live-t2', kind: 'thinking', text: 'Streaming second thought' }], 1);
  await run('pollChat()');
  const afterLive = elements.get('log').children.slice(1);
  assert.equal(afterLive.length, 3, 'live thinking merges with adjacent committed thinking instead of spamming');
  assert.match(afterLive[2].className, /\bthinking-group\b.*\blive\b/);
  assert.equal(afterLive[2].children[0].children[1].textContent, '2');
});

test('dead direction card is removed and both chat surfaces stay on Auto despite a saved manual mode', async () => {
  assert.doesNotMatch(html, /class="[^"]*\bdirection-settings\b/);
  assert.match(html, /<textarea\b[^>]*\bid="input"[^>]*\sdir="auto"[^>]*\sdata-smart-bidi="true"/);
  assert.match(html, /<main\b[^>]*\bid="log"[^>]*\sdata-message-dir="auto"[^>]*\sdata-smart-bidi="true"/);

  const chatDirection = { mode: 'rtl', smart: false, alsoText: false };
  const storage = { chatDirection };
  const { elements, run } = mockPanel({ storage });
  const input = elements.get('input');
  const log = elements.get('log');
  // The mock DOM doesn't parse the HTML attributes asserted above.
  Object.assign(input.attributes, { dir: 'auto', 'data-smart-bidi': 'true' });
  Object.assign(log.attributes, { 'data-message-dir': 'auto', 'data-smart-bidi': 'true' });
  await run('loadConfig()');
  assert.deepEqual(input.attributes, { dir: 'auto', 'data-smart-bidi': 'true' });
  assert.deepEqual(log.attributes, { 'data-message-dir': 'auto', 'data-smart-bidi': 'true' });
  assert.deepEqual(storage, { chatDirection: { mode: 'rtl', smart: false, alsoText: false } });
});

test('empty heading markers remain literal and do not stall Markdown rendering', () => {
  const { run } = mockPanel({ rich: true });
  const text = 'Before\n# \n## \t\n### Actual heading\nAfter';
  const msg = run(`rowElement(${JSON.stringify({ kind: 'assistant', text })})`, { timeout: 1000 });
  const [paragraph, heading, ending] = msg.children;
  assert.ok(paragraph.children.some((line) => line.children?.[0]?.textContent === '# '));
  assert.ok(paragraph.children.some((line) => line.children?.[0]?.textContent === '## \t'));
  assert.equal(heading.tag, 'h3');
  assert.equal(heading.children[0].textContent, 'Actual heading');
  assert.equal(ending.children[0].textContent, 'After');
});

test('mixed Arabic and English keep semantic blocks, isolated code, and original table columns', () => {
  const { run } = mockPanel({ rich: true });
  const text = [
    '**الصفحة:** [Pricing Overview](https://example.test/) (50%)',
    'English line: `MiniMax-M3`',
    '| القسم | المحتوى |',
    '| --- | ---: |',
    '| LLM | `a|b` — السعر $0.60 → $0.30 |',
    '| Image | نص \\| إضافي |',
    '---',
    '- *عنصر عربي*',
    '- English item',
    '> اقتباس عربي.',
    '```js',
    'const price = 0.3;',
    '```',
  ].join('\n');
  const render = (text, kind = 'assistant') => run(`rowElement(${JSON.stringify({ kind, text })})`);
  const msg = render(text);
  const [paragraph, scroll, rule, list, quote, code] = msg.children;
  const walk = (el) => [el, ...el.children.flatMap(walk)];
  const content = (el) => walk(el).map((node) => node.textContent).join('');
  assert.equal(msg.attributes.dir, undefined);
  assert.equal(paragraph.attributes.dir, 'auto');
  const objects = walk(paragraph);
  assert.equal(objects.find((node) => node.tag === 'a').href, 'https://example.test/');
  assert.equal(objects.find((node) => node.className === 'ltr-token').textContent, '50%');
  assert.equal(objects.find((node) => node.className === 'message-line').attributes.dir, 'auto');
  assert.equal(objects.find((node) => node.tag === 'code').attributes.dir, 'ltr');
  assert.equal(scroll.tabIndex, 0);
  const [table] = scroll.children;
  const [thead, tbody] = table.children;
  assert.equal(table.attributes.dir, 'ltr');
  assert.deepEqual(thead.children[0].children.map(content), ['القسم', 'المحتوى']);
  assert.deepEqual(tbody.children[0].children.map(content), ['LLM', 'a|b — السعر $0.60 → $0.30']);
  assert.equal(content(tbody.children[1].children[1]), 'نص | إضافي');
  assert.equal(tbody.children[0].children[1].attributes['data-align'], 'right');
  assert.equal(rule.tag, 'hr');
  assert.equal(list.tag, 'ul');
  assert.ok(list.children.every((li) => li.attributes.dir === 'auto'));
  assert.equal(walk(list).find((node) => node.tag === 'em').children[0].textContent, 'عنصر عربي');
  assert.equal(quote.attributes.dir, 'auto');
  assert.equal(code.attributes.dir, 'ltr');
  assert.equal(content(code.children[0]), 'const price = 0.3;');
  assert.equal(render('| A | B |\n| --- | --- |\n| one | two |').children[0].className, 'message-table-scroll');
  assert.equal(render('| A | B |\n| --- |\n| one | two |').children[0].className, 'message-text');
  const raw = 'مرحبا (50%)\nEnglish.\n<img src=x>';
  const user = render(raw, 'user');
  assert.equal(content(user), raw);
  assert.equal(user.children[0].attributes.dir, 'auto');
  assert.ok(!walk(user).some((node) => node.tag === 'img'));
});

test('pageEval executes scripts, traverses open Shadow DOM, and tracks background monitors', async () => {
  const { globals, pageEval } = mockWorker();
  const shadowBtn = { tagName: 'SPAN', id: 'shadowRatio', textContent: '1/2' };
  const shadowRoot = { querySelectorAll: (sel) => sel === '#shadowRatio' ? [shadowBtn] : [] };
  const hostEl = { shadowRoot };
  Object.assign(globals, {
    NodeFilter: { SHOW_ELEMENT: 1 },
    document: {
      body: { innerText: 'Main page' },
      querySelectorAll: () => [],
      createTreeWalker: (root) => {
        const items = root === globals.document ? [hostEl] : [];
        let i = 0;
        return { nextNode: () => items[i++] ?? null };
      },
    },
    location: { href: 'http://127.0.0.1/lessons' },
  });

  const evalRes = await pageEval({ code: '({ ratio: dshQuery("#shadowRatio")?.textContent, sum: 2 + 2 })' });
  assert.deepEqual(plain(evalRes.value), { ratio: '1/2', sum: 4 });

  const started = await pageEval({ mode: 'start_monitor', monitorId: 'm1', taskId: 'task_1', code: 'await new Promise(r => setTimeout(r, 15)); return { done: true };', timeoutMs: 2000 });
  assert.equal(started.monitorStatus, 'running');
  await new Promise((r) => setTimeout(r, 40));
  const polled = await pageEval({ mode: 'poll_monitor', monitorId: 'm1', code: '' });
  assert.equal(polled.monitorStatus, 'completed');
  assert.deepEqual(plain(polled.value), { done: true });
  const stopped = await pageEval({ mode: 'stop_monitor', monitorId: 'm1', code: '' });
  assert.equal(stopped.monitorStatus, 'stopped');
  const missing = await pageEval({ mode: 'poll_monitor', monitorId: 'm1', code: '' });
  assert.equal(missing.monitorStatus, 'missing');
});

test('background task checks work on inactive tabs, recover tabs by URL after restart, and sync Chrome alarms', async () => {
  const { entries, alarmsStore, localStore, executeCommand, setTarget, syncTaskAlarms, resolveTaskTab } = mockWorker();
  await setTarget(11);
  // Switch active tab away from pinned tab 11 -> tab 12 is active now!
  entries.get(11).active = false;
  entries.get(12).active = true;

  // Foreground click still requires active tab, while allowBackground: true works without stealing focus!
  await assert.rejects(executeCommand('click', { selector: 'button' }), /must stay active/);
  const bgClick = await executeCommand('click', { selector: 'button', allowBackground: true });
  assert.equal(bgClick.dispatched, true);
  assert.equal(entries.get(12).active, true, 'background action never steals focus from the active tab');

  // After Chrome restart, old tabId 999 is gone -> resolveTaskTab matches restored tab 11 by URL!
  const matched = await resolveTaskTab({ tabId: 999, pageUrl: 'https://example.test/', pageOrigin: 'https://example.test' });
  assert.equal(matched?.id, 11);
  const missing = await resolveTaskTab({ tabId: 999, pageUrl: 'https://missing.test/', pageOrigin: 'https://missing.test' });
  assert.equal(missing, null);

  // Sync alarms creates task alarm when waiting, and clears it immediately when paused!
  await syncTaskAlarms([{ id: 'task_abc', status: 'waiting', generation: 2, nextCheckAt: Date.now() + 5000, tabId: 11 }]);
  assert.ok(alarmsStore.has('dsh-task:task_abc:2'));
  assert.equal(localStore.browserTasks.length, 1);
  await syncTaskAlarms([{ id: 'task_abc', status: 'paused', generation: 3, nextCheckAt: null, tabId: 11 }]);
  assert.ok(!alarmsStore.has('dsh-task:task_abc:2'));
});

test('side panel task card displays step, waitingFor, lastVerified, and Pause/Resume actions', () => {
  const { run, elements } = mockPanel();
  run(`sessionId = "session-a"; bridgeReady = true; sessionTasks = [{
    id: "task_1", sessionId: "session-a", status: "waiting", step: "Lesson 1 video",
    waitingFor: "بانتظار حفظ التقدّم", lastVerified: "Video ended at 2.2s/2.2s",
    nextCheckAt: Date.now() + 4000, generation: 2
  }]; renderWork();`);
  assert.equal(elements.get('taskCard').hidden, false);
  assert.equal(elements.get('taskStep').textContent, 'Lesson 1 video');
  assert.equal(elements.get('taskWaitingFor').textContent, 'بانتظار حفظ التقدّم');
  assert.equal(elements.get('taskLastVerified').textContent, 'Video ended at 2.2s/2.2s');
  assert.equal(elements.get('taskPause').hidden, false);
  assert.equal(elements.get('taskResume').hidden, true);

  run(`sessionTasks[0].status = "paused"; sessionTasks[0].nextCheckAt = null; renderWork();`);
  assert.equal(elements.get('taskPause').hidden, true);
  assert.equal(elements.get('taskResume').hidden, false);

  run(`sessionTasks[0].status = "completed"; sessionTasks[0].updatedAt = 12345; renderWork();`);
  assert.equal(elements.get('taskDismiss').hidden, false);
  elements.get('taskDismiss').trigger('click');
  assert.equal(elements.get('taskCard').hidden, true, 'completed task card can be dismissed');
});

test('cdpEvalInTab evaluates expressions, statement bodies, trailing comments, and Shadow DOM dshDeepText', async () => {
  const { chrome, cdpEvalInTab } = mockWorker();
  const calls = [];
  chrome.debugger.sendCommand = async (_target, method, params) => {
    assert.equal(method, 'Runtime.evaluate');
    calls.push(params.expression);
    try {
      // Execute the generated expression in a real VM sandbox to prove syntax & Shadow DOM behavior!
      const shadowRoot = { textContent: 'Shadow inner text', querySelectorAll: () => [] };
      const host = { shadowRoot };
      const sandbox = {
        NodeFilter: { SHOW_ELEMENT: 1 },
        document: {
          title: 'CSP Page',
          body: { innerText: 'Light text' },
          querySelectorAll: () => [],
          createTreeWalker: (root) => {
            const items = root === sandbox.document.body || root === sandbox.document ? [host] : [];
            let i = 0;
            return { nextNode: () => items[i++] ?? null };
          },
        },
      };
      const value = await vm.runInNewContext(params.expression, sandbox);
      return { result: { value } };
    } catch (error) {
      return { exceptionDetails: { exception: { className: error.name, description: `${error.name}: ${error.message}` } } };
    }
  };

  // Expression with trailing single-line comment
  const exprRes = await cdpEvalInTab(11, 'document.title // trailing comment');
  assert.deepEqual(plain(exprRes), { value: 'CSP Page' });

  // Statement body with trailing comment (expression attempt fails with SyntaxError, falls back cleanly)
  const stmtRes = await cdpEvalInTab(11, 'const text = dshDeepText(); return text; // done');
  assert.deepEqual(plain(stmtRes), { value: 'Light text\nShadow inner text' });
  assert.ok(calls.length >= 3, 'statement body fell back after expression SyntaxError');
});

test('browser_type searches accessible iframes and pageScroll traverses open Shadow DOM', async () => {
  const { chrome, setTarget, executeCommand, globals, pageScroll } = mockWorker();
  await setTarget(11);
  chrome.webNavigation.getAllFrames = async () => [
    { frameId: 0, documentId: 'doc-main' },
    { frameId: 7, documentId: 'doc-iframe' },
  ];
  const typedFrames = [];
  chrome.scripting.executeScript = async ({ target, func, args }) => {
    const frameId = target.documentIds?.[0] === 'doc-iframe' ? 7 : (target.frameIds?.[0] ?? 0);
    const docId = frameId === 7 ? 'doc-iframe' : 'doc-main';
    if (func.name === 'pageType') {
      if (args[0].phase === 'locate') {
        return [{ documentId: docId, result: { found: frameId === 7 } }];
      }
      typedFrames.push(frameId);
      return [{ documentId: docId, result: { found: true, target: 'Iframe input' } }];
    }
    if (func.name === 'pageRead') return [{ documentId: 'doc-main', result: { url: 'https://example.test/', title: 'Selected', text: 'Done' } }];
    return [{ documentId: docId, result: undefined }];
  };

  const res = await executeCommand('type', { ref: 'r9-iframe', text: 'hello' });
  assert.deepEqual(typedFrames, [7], 'browser_type dispatches into the matched iframe');
  assert.equal(res.target, 'Iframe input');

  // Verify pageScroll finds a scroll container inside open Shadow DOM
  let scrollTop = 0;
  const scrollBox = {
    isConnected: true,
    clientWidth: 300,
    clientHeight: 200,
    get scrollLeft() { return 0; },
    get scrollTop() { return scrollTop; },
    scrollBy({ top }) { scrollTop += top; },
    getBoundingClientRect: () => ({ left: 10, top: 20, right: 310, bottom: 220 }),
  };
  const shadowRoot = { querySelector: (sel) => sel === '#shadow-scroller' ? scrollBox : null };
  const hostEl = { shadowRoot };
  Object.assign(globals, {
    innerWidth: 800,
    innerHeight: 600,
    location: { href: 'https://example.test/' },
    NodeFilter: { SHOW_ELEMENT: 1 },
    document: {
      querySelector: () => null,
      createTreeWalker: (root) => {
        const list = root === globals.document ? [hostEl] : [];
        let i = 0;
        return { nextNode: () => list[i++] ?? null };
      },
    },
  });
  const scrolled = pageScroll({ direction: 'down', amount: 120, selector: '#shadow-scroller' });
  assert.equal(scrolled.found, true);
  assert.equal(scrolled.moved, true);
  assert.equal(scrolled.after.y, 120);
  assert.deepEqual(plain(scrolled.point), { x: 160, y: 120 });
});

test('surgical live updates keep committed nodes and open Thinking intact, render h4 & streaming code copy, and hydrate history', async () => {
  const { elements, run, setLive, setHistoryRows } = mockPanel({ rich: true });
  setHistoryRows([
    { kind: 'user', text: 'Previous question', at: 1000 },
    { kind: 'assistant', text: 'Previous answer', at: 2000 },
  ]);
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a")');
  await new Promise(setImmediate);

  const log = elements.get('log');
  assert.equal(log.children.length, 3, 'empty + 2 hydrated history messages');
  const committedUserNode = log.children[1];
  const committedAssistantNode = log.children[2];

  // Enable thinking and stream a live thinking + assistant chunk with unclosed code fence and h4
  run('setShowThinking(true)');
  const committedAfterToggle = log.children[2];
  setLive([
    { id: 'live-t', kind: 'thinking', text: 'Step 1...' },
    { id: 'live-a', kind: 'assistant', text: '#### Details\n```js\nconst a = 1;' },
  ], 1);
  await run('pollChat()');

  const liveThinkingNode = log.children.find((node) => node.tag === 'details');
  assert.ok(liveThinkingNode, 'live thinking details mounted');
  liveThinkingNode.open = true; // User opens the Thinking block while streaming!

  // Second streaming chunk arrives -> surgical patch preserves committed nodes AND open Thinking!
  setLive([
    { id: 'live-t', kind: 'thinking', text: 'Step 1... Step 2!' },
    { id: 'live-a', kind: 'assistant', text: '#### Details\n```js\nconst a = 1;\nconst b = 2;\n```' },
  ], 2);
  await run('pollChat()');

  assert.equal(log.children[2], committedAfterToggle, 'committed message DOM node is untouched during live streaming');
  const updatedThinking = log.children.find((node) => node.tag === 'details');
  assert.equal(updatedThinking.open, true, 'open Thinking <details> stays open across streaming updates');
  const liveMsg = log.children.at(-1);
  assert.equal(liveMsg.children[0].tag, 'h4');
  const pre = liveMsg.children[1];
  assert.equal(pre.tag, 'pre');
  assert.equal(pre.children[0].tag, 'code');
  assert.ok(pre.children.some((c) => c.className === 'code-lang' && c.textContent === 'js'));
  assert.ok(pre.children.some((c) => c.className === 'code-copy'));
  assert.ok(committedUserNode && committedAssistantNode);
});

test('the worker draws DSH presence on the tab, keeps it out of screenshots and input, and drops it without DSH', async () => {
  const { setTarget, executeCommand, called, localStore, runtime, chrome, setCaptureHook, setDebugHook, setFetchHook } = mockWorker();
  await setTarget(11);
  const overlayCalls = () => called.scripts.filter(({ name }) => name === 'pageWorkOverlay').map(({ target, args }) => ({ tabId: target.tabId, ...args[0] }));
  const until = async (check) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(check(), 'condition was never reached');
  };
  const reply = (body) => ({ ok: true, status: 200, json: async () => body });
  const polls = [];
  const stops = [];
  let dropDsh;
  setFetchHook(async (url, options) => {
    if (url.endsWith('/hello')) return reply({ ok: true });
    if (url.endsWith('/stop-work')) {
      stops.push(JSON.parse(options.body));
      return reply({ ok: true, stopped: true });
    }
    assert.match(url, /\/poll\?protocol=2&presence=-?\d+$/);
    polls.push(url);
    if (polls.length === 1) return reply({ type: 'idle', working: { revision: 4, tabs: [{ tabId: 11, state: 'working' }] } });
    return new Promise((_resolve, reject) => { dropDsh = () => reject(new Error('connection refused')); });
  });
  Object.assign(localStore, { origin: 'http://127.0.0.1:45917', token: 't'.repeat(32) });
  chrome.runtime.onStartup.emit();
  await until(() => polls.length === 2 && overlayCalls().length > 0);
  assert.match(polls[0], /presence=-1$/);
  assert.match(polls[1], /presence=4$/);
  assert.deepEqual(overlayCalls().at(-1), { tabId: 11, show: 'working' });

  let atCapture;
  setCaptureHook(() => { atCapture = overlayCalls().at(-1); });
  called.scripts.length = 0;
  await executeCommand('screenshot', {});
  assert.deepEqual(atCapture, { tabId: 11, hidden: true });
  assert.deepEqual(overlayCalls().at(-1), { tabId: 11, hidden: false });

  let atInput;
  setDebugHook((type) => { if (type === 'mouseMoved') atInput = overlayCalls().at(-1); });
  await executeCommand('move', { x: 10, y: 10, coordinateSpace: 'css' });
  assert.deepEqual(atInput, { tabId: 11, pass: true });
  assert.equal(overlayCalls().filter((call) => 'pass' in call).at(-1).pass, false);

  const page = (tabId, frameId = 0) => ({ id: chrome.runtime.id, frameId, tab: { id: tabId }, url: 'https://example.test/' });
  assert.deepEqual(plain(await runtime({ type: 'dsh-stop-work' }, page(12))), { ok: false });
  assert.deepEqual(plain(await runtime({ type: 'dsh-stop-work' }, page(11, 2))), { ok: false });
  assert.deepEqual(stops, []);
  assert.deepEqual(plain(await runtime({ type: 'dsh-stop-work' }, page(11))), { ok: true });
  assert.deepEqual(stops, [{ tabId: 11 }]);

  called.scripts.length = 0;
  delete localStore.token; // lets the loop end after the failed poll
  dropDsh();
  await until(() => overlayCalls().some((call) => call.remove === true));
});

test('browser action status appears in the chat panel instead of injecting an in-page activity banner', async () => {
  const { setTarget, executeCommand, called, chrome } = mockWorker();
  await setTarget(11);
  const broadcasts = [];
  chrome.runtime.sendMessage = async (msg) => { broadcasts.push(msg); };
  called.scripts.length = 0;

  await executeCommand('click', { selector: 'button' });

  // No pageActivity call may inject an in-page activity status card on the website.
  assert.equal(
    called.scripts.some(({ name, args }) => name === 'pageActivity' && typeof args?.[0]?.status === 'string' && args[0].status.length > 0),
    false,
    'browser actions must not inject the floating activity banner on the webpage',
  );
  // Activity updates are published to the chat panel (with concise status text) and cleared when done.
  assert.ok(broadcasts.some((m) => m.type === 'browser-action-activity' && m.activity?.active === true && m.activity?.status === 'Waiting for an accessible DOM match…'));
  assert.deepEqual(plain(broadcasts.at(-1)), { type: 'browser-action-activity', activity: null });

  // Verify the side panel renders the live browser action in its status area with its Stop button.
  const { elements, run } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  run('browserActionActivity = { active: true, actionId: "act-1", tabId: 11, status: "Waiting for an accessible DOM match…" }; updateComposer();');
  assert.equal(elements.get('workTitle').textContent, 'Waiting');
  assert.equal(elements.get('workDetail').textContent, 'Waiting for the element to appear');
  assert.equal(elements.get('activityStop').hidden, false);

  run('browserActionActivity = null; updateComposer();');
  assert.equal(elements.get('workTitle').textContent, 'Ready');
  assert.equal(elements.get('activityStop').hidden, true);
});

test('pageEval and cdpEvalInTab preserve IIFE return values with trailing semicolons and task card controls wait interval', async () => {
  const { pageEval, cdpEvalInTab, chrome, globals } = mockWorker();
  globals.document = { body: { innerText: 'Qwen replied!' }, querySelectorAll: () => [] };
  globals.location = { href: 'https://chat.qwen.ai/' };

  // IIFE with trailing semicolon — previously fell back to statement mode and returned undefined!
  const iifeCode = `(() => {\n  const text = document.body.innerText;\n  return { ready: text.includes('Qwen'), summary: text };\n})();`;
  const evalResult = await pageEval({ code: iifeCode, mode: 'eval', timeoutMs: 2000 });
  assert.deepEqual(plain(evalResult.value), { ready: true, summary: 'Qwen replied!' });

  // Same for cdpEvalInTab CSP fallback
  chrome.debugger.sendCommand = async (_target, _method, params) => {
    const value = await vm.runInNewContext(params.expression, {
      document: { body: { innerText: 'Qwen replied!' }, querySelectorAll: () => [] },
      NodeFilter: { SHOW_ELEMENT: 1 },
    });
    return { result: { value } };
  };
  const cdpResult = await cdpEvalInTab(11, iifeCode);
  assert.deepEqual(plain(cdpResult.value), { ready: true, summary: 'Qwen replied!' });

  // Side panel task card exposes wait-interval controls and Check now button
  const { elements, requests, run } = mockPanel();
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run(`sessionId = "session-a"; sessionTasks = [{
    id: "task_qwen", sessionId: "session-a", status: "waiting", step: "Wait for Qwen",
    waitingFor: "رد Qwen", checkIntervalMs: 3000, currentIntervalMs: 15000,
    nextCheckAt: Date.now() + 15000, generation: 1
  }]; renderWork();`);
  assert.equal(elements.get('taskCheckNow').hidden, false);
  assert.equal(elements.get('taskIntervalRow').hidden, false);

  elements.get('taskIntervalInput').value = '8';
  await elements.get('taskIntervalSet').trigger('click');
  await new Promise(setImmediate);
  assert.deepEqual(requests.find((r) => r.route === 'task-interval')?.body, { taskId: 'task_qwen', intervalMs: 8000 });

  run(`sessionTasks = [{
    id: "task_qwen", sessionId: "session-a", status: "waiting", step: "Wait for Qwen",
    waitingFor: "رد Qwen", checkIntervalMs: 8000, currentIntervalMs: 8000,
    nextCheckAt: Date.now() + 8000, generation: 2
  }]; renderWork();`);
  await elements.get('taskCheckNow').trigger('click');
  await new Promise(setImmediate);
  assert.deepEqual(requests.find((r) => r.route === 'task-check-now')?.body, { taskId: 'task_qwen' });
});

test('nested Shadow DOM text, circular pageEval serialization, and session-scoped syncTaskAlarms preserve other sessions', async () => {
  const { pageRead, pageEval, syncTaskAlarms, alarmsStore, globals } = mockWorker();
  const deepShadow = { textContent: 'Deep nested shadow text' };
  const innerHost = { shadowRoot: deepShadow };
  const outerShadow = { textContent: 'Outer shadow text' };
  const outerHost = { shadowRoot: outerShadow };
  Object.assign(globals, {
    NodeFilter: { SHOW_ELEMENT: 1 },
    location: { href: 'https://example.test/app' },
    document: {
      title: 'Shadow App',
      body: { innerText: 'Top light text' },
      querySelectorAll: () => [],
      createTreeWalker: (root) => {
        const list = root === globals.document.body ? [outerHost]
          : root === outerShadow ? [innerHost] : [];
        let i = 0;
        return { nextNode: () => list[i++] ?? null };
      },
    },
  });

  const readRes = pageRead({ maxChars: 2000 });
  assert.equal(readRes.text, 'Top light text\nOuter shadow text\nDeep nested shadow text');

  const evalDeep = await pageEval({ code: 'dshDeepText()' });
  assert.equal(evalDeep.value, 'Top light text\nOuter shadow text\nDeep nested shadow text');

  const circular = await pageEval({ code: 'const a = { ok: true }; a.self = a; return a;' });
  assert.deepEqual(plain(circular.value), { ok: true, self: '[Circular]' });

  // Session-scoped syncTaskAlarms merges instead of clobbering another session's alarms,
  // and schedules the backup alarm after nextCheckAt so it does not race the host timer.
  const future = Date.now() + 30_000;
  await syncTaskAlarms([
    { id: 'task_a', sessionId: 'session-a', status: 'waiting', nextCheckAt: future, generation: 1 },
    { id: 'task_b', sessionId: 'session-b', status: 'waiting', nextCheckAt: future, generation: 1 },
  ]);
  assert.equal(alarmsStore.has('dsh-task:task_a:1'), true);
  assert.equal(alarmsStore.has('dsh-task:task_b:1'), true);
  assert.ok(alarmsStore.get('dsh-task:task_a:1').when >= future + 2_500, 'backup alarm waits past primary host timer');

  await syncTaskAlarms([], { sessionId: 'session-a' });
  assert.equal(alarmsStore.has('dsh-task:task_a:1'), false, 'cleared session-a alarm');
  assert.equal(alarmsStore.has('dsh-task:task_b:1'), true, 'preserved session-b alarm');

  // Trusted Types evaluation blocks throw TypeError and must be flagged as cspBlocked so runEvalInFrame falls back to CDP.
  const ttError = await pageEval({
    code: 'throw new TypeError("Evaluating a string as JavaScript violates this document\'s Trusted Type assignment requirements.");',
  });
  assert.equal(ttError.cspBlocked, true);
});

test('panel guards task-card actions, empty interval submit, token aria-label, Markdown h4 after table, and fence trailing whitespace', async () => {
  const { elements, requests, run } = mockPanel({ rich: true });
  await run('refreshBridge()');
  await new Promise(setImmediate);

  // 1) toggleTokenVis updates both aria-pressed and aria-label
  run('setTokenVisible(true)');
  assert.equal(elements.get('toggleTokenVis').attributes['aria-pressed'], 'true');
  assert.equal(elements.get('toggleTokenVis').attributes['aria-label'], 'Hide token');
  run('setTokenVisible(false)');
  assert.equal(elements.get('toggleTokenVis').attributes['aria-label'], 'Show token');

  // 2) Empty custom task interval does not emit an error or request
  run(`sessionId = "session-a"; sessionTasks = [{
    id: "task_1", sessionId: "session-a", status: "waiting", step: "Step 1",
    waitingFor: "Done", checkIntervalMs: 5000, currentIntervalMs: 5000, nextCheckAt: Date.now() + 5000, generation: 1
  }]; renderWork();`);
  elements.get('taskIntervalInput').value = '   ';
  await elements.get('taskIntervalSet').trigger('click');
  await new Promise(setImmediate);
  assert.equal(elements.get('sendStatus').textContent, '');
  assert.equal(requests.some((r) => r.route === 'task-interval'), false);

  // 3) controlTask targets visibleTask() (the displayed recent task), not a hidden older failed task
  run(`sessionTasks = [
    { id: "task_new", sessionId: "session-a", status: "completed", step: "Newest", updatedAt: 200 },
    { id: "task_old", sessionId: "session-a", status: "failed", step: "Old failed", updatedAt: 100 },
  ]; renderWork();`);
  await run('controlTask("resume")');
  assert.equal(requests.find((r) => r.route === 'task-resume')?.body?.taskId, 'task_new');

  // 4) Markdown h4 terminates table and code fence strips trailing spaces on language tag
  const rendered = run(`rowElement(${JSON.stringify({
    kind: 'assistant',
    text: '| A | B |\n| --- | --- |\n| 1 | 2 |\n#### After Table\n```js   \nconst x = 1;\n```',
  })})`);
  assert.equal(rendered.children[0].className, 'message-table-scroll');
  assert.equal(rendered.children[1].tag, 'h4');
  assert.equal(rendered.children[1].children[0].textContent, 'After Table');
  assert.equal(rendered.children[2].tag, 'pre');
  assert.ok(rendered.children[2].children.some((c) => c.className === 'code-lang' && c.textContent === 'js'));
  const codeText = rendered.children[2].children[0].children.map((n) => n.textContent).join('');
  assert.equal(codeText, 'const x = 1;');
});

test('pinned cursor hides after 5s idle and reappears when used', () => {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.at <= target && (!earliest || timer.at < earliest.at)) earliest = timer;
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.at;
      earliest.fn();
    }
    now = target;
  };
  const makeEl = (tag) => {
    const el = {
      tag,
      children: [],
      attributes: {},
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; } },
      isConnected: false,
      hidden: false,
      textContent: '',
      className: '',
      setAttribute(k, v) { this.attributes[k] = String(v); },
      append(...nodes) {
        for (const n of nodes) {
          this.children.push(n);
          if (n && typeof n === 'object') n.isConnected = this.isConnected;
        }
      },
      remove() {
        this.isConnected = false;
      },
      attachShadow() {
        return { adoptedStyleSheets: [], append(...nodes) { el.children.push(...nodes); } };
      },
      animate() {
        return {
          effect: { getComputedTiming: () => ({ progress: 1 }) },
          cancel() {},
          finished: Promise.resolve(),
        };
      },
    };
    return el;
  };
  const rootEl = makeEl('html');
  rootEl.isConnected = true;
  const ctx = {
    innerWidth: 1000,
    innerHeight: 700,
    navigator: { language: 'en-US' },
    CSSStyleSheet: class { replaceSync() {} },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    document: {
      visibilityState: 'visible',
      documentElement: rootEl,
      createElement: makeEl,
      createElementNS: (_ns, tag) => makeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { id, fn, at: now + ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(activity, ctx);

  // Results come from the VM realm, so normalize them before prototype-sensitive deep equality.
  const shown = (result) => JSON.parse(JSON.stringify(result));
  // Symbol-keyed globals do not forward to the sandbox object, so read page state inside the context.
  const inspect = () => JSON.parse(vm.runInContext(`(() => {
    const state = globalThis[Symbol.for("dsh.browser-control.page-activity")];
    const cursor = state?.cursor;
    return JSON.stringify({
      pinnedHidden: state?.pinnedHidden === true,
      cursor: cursor ? { state: cursor.anchor.dataset.state, label: cursor.label.textContent,
        theme: cursor.anchor.dataset.theme ?? null, effectsTheme: cursor.effects.dataset.theme ?? null,
        artSrc: cursor.art?.src ?? null, artHidden: cursor.art?.hidden ?? null, dotHidden: cursor.fallback?.hidden ?? null,
        connected: cursor.host.isConnected, pinned: cursor.pinned === true } : null,
    });
  })()`, ctx));
  const cursorState = () => {
    const { cursor } = inspect();
    assert.ok(cursor?.connected, 'cursor should be visible');
    return [cursor.state, cursor.label];
  };
  // 1) Initial pinned show starts idle and hides after 5000ms.
  assert.deepEqual(shown(ctx.pageActivity({ pinnedCursor: 'show', cursorDurationMs: 0 })), { cursorShown: true, arrived: true });
  assert.deepEqual(cursorState(), ['idle', 'Idle']);
  advance(4999);
  assert.ok(inspect().cursor?.connected, 'still visible before 5s idle');
  advance(1);
  assert.equal(inspect().cursor, null, 'hidden after 5s idle');

  // 2) Passive pinnedCursor: "show" does not pop the hidden cursor back up.
  assert.deepEqual(shown(ctx.pageActivity({ pinnedCursor: 'show', cursorDurationMs: 0 })), { cursorShown: false });
  assert.equal(inspect().cursor, null);

  // 2b) The plane theme defaults to amber and repaints in place without a new action.
  ctx.pageActivity({ cursor: { x: 100, y: 100, kind: 'move' }, cursorDurationMs: 0, pinnedCursor: 'update' });
  assert.equal(inspect().cursor.theme, 'orange');
  assert.equal(inspect().cursor.effectsTheme, 'orange');
  assert.deepEqual(shown(ctx.pageActivity({ pinnedCursor: 'show', cursorTheme: 'blue', cursorDurationMs: 0 })), { cursorShown: true });
  assert.equal(inspect().cursor.theme, 'blue', 'theme change reaches an already-mounted pinned cursor');
  assert.equal(inspect().cursor.effectsTheme, 'blue');
  ctx.pageActivity({ cursor: { x: 400, y: 300, kind: 'move' }, cursorDurationMs: 0, pinnedCursor: 'update', cursorTheme: 'orange' });
  assert.equal(inspect().cursor.theme, 'orange');
  ctx.pageActivity({ clearCursor: true });
  assert.equal(inspect().cursor, null);

  // 2c) The supplied sprite is drawn when the worker ships it; a page that cannot
  // load it keeps a CSS dot at the same point instead of losing the pointer.
  const ORANGE_ART = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=';
  const BLUE_ART = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAI=';
  const point = { x: 120, y: 120, kind: 'move' };
  ctx.pageActivity({ cursor: point, cursorDurationMs: 0, pinnedCursor: 'update', cursorTheme: 'orange', cursorImage: ORANGE_ART });
  assert.equal(inspect().cursor.artSrc, ORANGE_ART);
  assert.equal(inspect().cursor.artHidden, false, 'the raster plane is shown');
  assert.equal(inspect().cursor.dotHidden, true, 'the fallback dot stays hidden');
  ctx.pageActivity({ cursor: point, cursorDurationMs: 0, pinnedCursor: 'update', cursorTheme: 'blue', cursorImage: BLUE_ART });
  assert.equal(inspect().cursor.artSrc, BLUE_ART, 'theme switch swaps the sprite');
  // A pinned "show" repaint without a new action keeps the sprite in place.
  assert.deepEqual(shown(ctx.pageActivity({ pinnedCursor: 'show', cursorTheme: 'blue', cursorDurationMs: 0 })), { cursorShown: true });
  assert.equal(inspect().cursor.artSrc, BLUE_ART);
  ctx.pageActivity({ cursor: point, cursorDurationMs: 0, pinnedCursor: 'update', cursorImage: '' });
  assert.equal(inspect().cursor.artHidden, true, 'no art shows the dot instead');
  assert.equal(inspect().cursor.dotHidden, false);
  ctx.pageActivity({ cursor: point, cursorDurationMs: 0, pinnedCursor: 'update', cursorImage: 'javascript:alert(1)' });
  assert.equal(inspect().cursor.artHidden, true, 'non-image values are ignored');
  ctx.pageActivity({ clearCursor: true });
  assert.equal(inspect().cursor, null);

  // 3) Using the cursor makes it reappear in active state, then idle after 1.5s, then hidden after 5s idle.
  assert.deepEqual(shown(ctx.pageActivity({ cursor: { x: 200, y: 150, kind: 'click' }, cursorDurationMs: 1500, pinnedCursor: 'update' })), { cursorShown: true, arrived: true });
  assert.deepEqual(cursorState(), ['active', 'Clicking']);
  advance(1500);
  assert.deepEqual(cursorState(), ['idle', 'Idle']);
  advance(3000);
  assert.ok(inspect().cursor?.connected, 'still visible at 3s idle');

  // 4) Using it again during idle cancels the hide timer and returns to active.
  ctx.pageActivity({ cursor: { x: 300, y: 200, kind: 'move' }, cursorDurationMs: 1500, pinnedCursor: 'update' });
  assert.deepEqual(cursorState(), ['active', 'Moving']);
  advance(1500);
  assert.deepEqual(cursorState(), ['idle', 'Idle']);
  advance(4999);
  assert.ok(inspect().cursor?.connected, 'full 5s idle countdown after latest use');
  advance(1);
  assert.equal(inspect().cursor, null, 'hidden after 5s idle');

  // 5) Explicit clearCursor resets hidden latch so re-pinning can show it again.
  ctx.pageActivity({ clearCursor: true });
  assert.deepEqual(shown(ctx.pageActivity({ pinnedCursor: 'show', cursorDurationMs: 0 })), { cursorShown: true, arrived: true });
  assert.deepEqual(cursorState(), ['idle', 'Idle']);
});

test('package.json and extension manifest share the same version', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, manifest.version);
});

test('password field typing is blocked by default and domain blocklist blocks tabs and navigation', async () => {
  const { setTarget, runtime, pageType, executeCommand, globals } = mockWorker();

  // Password field guard (pageType runs in the worker VM context)
  class FakeHTMLInputElement {
    constructor(type) { this.type = type; this.isConnected = true; this.value = ''; }
    closest() { return null; }
    getAttribute() { return ''; }
    scrollIntoView() {}
    focus() {}
    dispatchEvent() { return true; }
    getBoundingClientRect() { return { x: 1, y: 1, width: 100, height: 24 }; }
  }
  const pwdField = new FakeHTMLInputElement('password');
  globals.HTMLInputElement = FakeHTMLInputElement;
  globals.document = { activeElement: pwdField, querySelector: () => pwdField };
  globals.InputEvent = class { constructor(type) { this.type = type; } };
  globals.Event = class { constructor(type) { this.type = type; } };
  const blockedRes = pageType({ selector: 'input[type="password"]', text: 'secret', phase: 'locate' });
  assert.match(blockedRes.invalid ?? '', /password fields is blocked/i);
  const allowedRes = pageType({ selector: 'input[type="password"]', text: 'secret', phase: 'locate', allowPasswordFields: true });
  assert.equal(allowedRes.found, true);
  assert.equal(allowedRes.invalid, undefined);

  // Domain blocklist
  const saved = await runtime({ type: 'safety-preferences', blockedDomains: ['other.test'] });
  assert.deepEqual(plain(saved.blockedDomains), ['other.test']);
  const listed = await runtime({ type: 'target-list' });
  assert.ok(!listed.tabs.some((tab) => tab.id === 12), 'blocked domain tab removed from selectable tabs');
  assert.ok(listed.blockedTabs.some((tab) => tab.id === 12 && /Blocked domain \(other\.test\)/i.test(tab.reason)));
  await assert.rejects(setTarget(12), /domain blocklist/i);
  await setTarget(11);
  await assert.rejects(executeCommand('navigate', { url: 'https://sub.other.test/login' }), /domain blocklist/i);
});

test('reconcileOrphanDebuggers detaches leftover attached tabs on startup', async () => {
  const { chrome, reconcileOrphanDebuggers } = mockWorker();
  const detached = [];
  chrome.debugger.getTargets = async () => [
    { tabId: 11, attached: true, type: 'page' },
    { tabId: 12, attached: false, type: 'page' },
  ];
  const origDetach = chrome.debugger.detach;
  chrome.debugger.detach = async (target) => {
    detached.push(target.tabId);
    return origDetach(target);
  };
  await reconcileOrphanDebuggers();
  assert.deepEqual(detached, [11]);
});

test('panel supports screenshot toggle, read-only mode, inline Activate, AI mouse notice, i18n RTL, restore history, nested Markdown, and tool traces', async () => {
  const { elements, requests, run } = mockPanel({ rich: true });
  await run('refreshBridge({ force: true })');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  await new Promise(setImmediate);

  // Inline Activate mirrors background pinned tab state; AI mouse warning shows notice
  run('target.tab.active = false; target.mouseMode = { active: false, warning: "AI mouse was stopped." }; renderTarget();');
  assert.equal(elements.get('summaryActivate').hidden, false);
  assert.equal(elements.get('mouseNotice').hidden, false);
  assert.equal(elements.get('mouseNoticeText').textContent, 'AI mouse was stopped.');

  // Screenshot Off + Read-only mode propagate into /ask payload
  run('target.tab.active = true; renderTarget();');
  elements.get('screenshotModeBtn').trigger('click');
  elements.get('readOnlyBtn').trigger('click');
  elements.get('input').value = 'Inspect this safely';
  run('updateComposer()');
  await run('send()');
  const askReq = requests.filter((r) => r.route === 'ask').at(-1);
  assert.equal(askReq.body.screenshot, false);
  assert.equal(askReq.body.readOnly, true);

  // Clear view exposes Restore history
  elements.get('clearChat').trigger('click');
  assert.equal(elements.get('restoreHistory').hidden, false);

  // Arabic i18n sets lang=ar and dir=rtl
  run('document.documentElement = { lang: "en", dir: "ltr", dataset: {} }; applyLanguage("ar")');
  assert.equal(run('document.documentElement.lang'), 'ar');
  assert.equal(run('document.documentElement.dir'), 'rtl');
  run('applyLanguage("en")');
  assert.equal(run('document.documentElement.dir'), 'ltr');

  // Nested inline Markdown, strikethrough, bare URL, 4-backtick fence, and tool traces
  const richMsg = run(`rowElement(${JSON.stringify({ kind: 'assistant', text: 'Check **`code`** and ~~old~~ at https://example.test/docs\n````md\n```js\nx = 1\n```\n````' })})`);
  const walk = (el) => [el, ...(el.children ?? []).flatMap(walk)];
  const nodes = walk(richMsg);
  assert.ok(nodes.some((n) => n.tag === 'strong' && walk(n).some((c) => c.tag === 'code' && c.textContent === 'code')));
  assert.ok(nodes.some((n) => n.tag === 'del' && n.children[0]?.textContent === 'old'));
  assert.ok(nodes.some((n) => n.tag === 'a' && n.href === 'https://example.test/docs'));
  assert.ok(nodes.some((n) => n.tag === 'pre' && walk(n).map((c) => c.textContent).join('').includes('```js')));

  const traceNode = run(`rowElement(${JSON.stringify({ kind: 'tool-trace', items: [{ tool: 'browser_read', summary: 'Read visible page', ok: true }] })})`);
  assert.equal(traceNode.tag, 'details');
  assert.match(traceNode.className, /\btool-trace\b/);
});

test('quick inline popovers switch tabs and models without covering chat, and Arabic mode localizes dynamic strings', async () => {
  assert.match(html, /id="quickTabBtn"[^>]*aria-controls="quickTabPopover"/);
  assert.match(html, /id="quickModelBtn"[^>]*aria-controls="quickModelPopover"/);
  const { elements, run, requests } = mockPanel({ rich: true });
  await run('refreshBridge({ force: true })');
  await new Promise(setImmediate);
  run('selectSession("session-a"); renderCatalog();');
  await new Promise(setImmediate);

  // Open quick tab popover while Settings stays closed
  elements.get('quickTabPopover').hidden = true;
  elements.get('quickModelPopover').hidden = true;
  elements.get('quickTabBtn').trigger('click');
  assert.equal(elements.get('quickTabPopover').hidden, false);
  assert.equal(elements.get('settingsBody').hidden, true);
  assert.equal(elements.get('quickTabBtn').attributes['aria-expanded'], 'true');
  assert.ok(elements.get('quickTabList').children.length >= 1, 'quick tab list renders available tabs');

  // Opening quick model popover closes tab popover and renders models
  elements.get('quickModelBtn').trigger('click');
  assert.equal(elements.get('quickTabPopover').hidden, true);
  assert.equal(elements.get('quickModelPopover').hidden, false);
  assert.equal(elements.get('settingsBody').hidden, true);
  assert.ok(elements.get('quickModelList').children.length >= 2, 'quick model list renders available models');

  // Clicking a model inside the quick popover switches the model and closes the popover
  const textModelBtn = elements.get('quickModelList').children.find((node) => node.attributes?.['data-model-key'] === JSON.stringify(['existing', 'text']));
  assert.ok(textModelBtn, 'text model option exists in quick popover');
  elements.get('quickModelList').trigger('click', { target: { closest: () => textModelBtn } });
  await new Promise(setImmediate);
  assert.equal(elements.get('quickModelPopover').hidden, true);
  assert.equal(requests.filter((r) => r.route === 'model').at(-1)?.body?.model, 'text');

  // Switching to Arabic localizes dynamic status, summary, composer guidance, and chat count
  run('document.documentElement = { lang: "en", dir: "ltr", dataset: {} }; applyLanguage("ar")');
  assert.equal(elements.get('statusText').textContent, 'متصل');
  assert.equal(elements.get('summaryTargetState').textContent, 'مثبّت');
  run('activeChat().pending = "req-ar"; updateComposer();');
  assert.equal(elements.get('workDetail').textContent, 'بانتظار رد DSH…');
  run('activeChat().pending = null; activeChat().rows = [{ kind: "user", text: "مرحبا" }]; updateChatToolbar();');
  assert.equal(elements.get('chatCount').textContent, 'رسالة واحدة');

  // Arabic Copy chat keeps Arabic button labels and Arabic speaker headings, and custom CSS status is localized
  let copiedMarkdown = '';
  run('globalThis.navigator = { clipboard: { writeText: async (txt) => { globalThis.__copied = txt; } } };');
  await elements.get('copyChat').trigger('click');
  copiedMarkdown = run('globalThis.__copied');
  assert.match(copiedMarkdown, /^\*\*أنت:\*\*\nمرحبا$/);
  assert.equal(elements.get('copyChat').textContent, 'تم النسخ');
  await run('customCss = "body { color: red; }"; customCssEnabled = true; saveCustomCss()');
  assert.equal(elements.get('customCssStatus').textContent, 'تم الحفظ.');
});

test('work status ignores older replies and conversations, survives reconnecting and restores on reopen', async () => {
  const { elements, run, setWork, setConnected, setHostTasks } = mockPanel();
  const text = (id) => elements.get(id).textContent;
  const flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

  // Reopening the panel during work restores it from the Host.
  setWork({ turn: { phase: 'tool', origin: 'panel', startedAt: Date.now() - 65_000, lastEventAt: Date.now(), tool: { name: 'browser_read' } } });
  await run('refreshBridge()');
  await flush();
  run('selectSession("session-a");');
  await run('refreshTasks()');
  assert.equal(text('workTitle'), 'Working in the browser');
  assert.equal(text('workDetail'), 'Reading the page');
  assert.equal(text('workTime'), '1:05');
  assert.equal(elements.get('stop').hidden, false);

  // A response requested for the previous conversation must not paint this one.
  const stale = run('refreshTasks()');
  setWork({ turn: null });
  run('selectSession("session-b");');
  await stale;
  await run('refreshTasks()');
  assert.equal(text('workTitle'), 'Ready');
  assert.equal(elements.get('stop').hidden, true);

  setWork({ turn: { phase: 'thinking', origin: 'panel', startedAt: Date.now(), lastEventAt: Date.now() } });
  await run('refreshTasks()');
  setConnected(false);
  await run('refreshBridge()');
  assert.equal(text('workTitle'), 'Status unknown');
  assert.match(text('workDetail'), /may still be running/);
  assert.equal(elements.get('stop').hidden, true);

  setConnected(true);
  setWork({ turn: null, last: { outcome: 'completed', message: '', startedAt: Date.now() - 2_000, at: Date.now() } });
  setHostTasks([{ id: 'task_w', status: 'waiting', step: 'Report', waitingFor: 'the report', nextCheckAt: Date.now() + 30_000, updatedAt: Date.now() }]);
  await run('refreshBridge()');
  await flush();
  assert.equal(text('workTitle'), 'Waiting', 'a finished reply does not finish the task');
  assert.equal(text('workDetail'), 'the report');
  assert.match(text('workMeta'), /Next check in 0:/);
  assert.equal(elements.get('taskCancel').hidden, false);
});

test('an older Host without a work route still reports tasks and the busy flag', async () => {
  const { elements, run, setWorkError, setSessionBusy } = mockPanel();
  setWorkError('Unknown bridge route.');
  setSessionBusy(true);
  await run('refreshBridge()');
  await new Promise(setImmediate);
  run('selectSession("session-a");');
  await run('refreshTasks()');
  assert.equal(elements.get('workTitle').textContent, 'Working');
  assert.equal(elements.get('stop').hidden, false);
});

test('pasting the bridge file connects in one step and never leaves the token on screen', async () => {
  const { elements, run } = mockPanel();
  const token = 'f'.repeat(64);
  run(`config.paired = false; setPairOpen(true);
    globalThis.sent = []; chrome.runtime = { sendMessage: async (message) => { sent.push(message); return { ok: true }; } };`);
  elements.get('bridgeJson').value = 'not the file';
  await run('savePair()');
  assert.match(elements.get('pairMsg').textContent, /Copy everything/);
  assert.equal(run('sent.length'), 0);
  elements.get('bridgeJson').value = JSON.stringify({ origin: 'http://127.0.0.1:45917', token });
  await run('savePair()');
  assert.equal(run('sent.find((message) => message.type === "pair").token'), token);
  assert.equal(elements.get('bridgeJson').value, '');
  assert.equal(elements.get('token').value, '');
  const shown = [...elements.values()].map((node) => `${node.textContent} ${node.title}`).join(' ');
  assert.ok(!shown.includes(token));
});

test('markdown.js renderRichMessage renders prose, fenced code blocks, and single-column tables cleanly', async () => {
  const { renderRichMessage } = await import('../extension/panel/markdown.js');
  const prevDoc = globalThis.document;
  const makeNode = (tag) => {
    const node = {
      tag,
      className: '',
      textContent: '',
      children: [],
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      append(...items) {
        for (const item of items) {
          this.children.push(item);
          this.textContent += typeof item === 'string' ? item : (item.textContent ?? '');
        }
      },
      addEventListener() {},
    };
    return node;
  };
  globalThis.document = {
    createElement: makeNode,
    createTextNode: (text) => ({ tag: '#text', textContent: String(text) }),
  };
  try {
    const root = makeNode('div');
    renderRichMessage(root, 'Hello **world**\n\n| Item |\n| --- |\n| Alpha |\n\n```js\nconst x = 1;\n```');
    const pre = root.children.find((c) => c.tag === 'pre');
    const tableWrap = root.children.find((c) => c.className === 'message-table-scroll');
    const para = root.children.find((c) => c.tag === 'p');
    assert.ok(para && para.textContent.includes('Hello world'), 'prose segment is rendered');
    assert.ok(tableWrap && tableWrap.textContent.includes('Item') && tableWrap.textContent.includes('Alpha'), 'single-column table is parsed');
    assert.ok(pre && pre.textContent.includes('const x = 1;') && pre.textContent.includes('js'), 'code block and language badge are rendered');
  } finally {
    globalThis.document = prevDoc;
  }
});

// ------------------------------------------------------- composer bar & context

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

async function composerPanel() {
  const panel = mockPanel();
  await panel.run('refreshBridge()');
  await settle();
  panel.run('els.quickModelPopover.hidden = els.contextPopover.hidden = els.quickTabPopover.hidden = true;');
  panel.run('selectSession("session-a"); renderCatalog();');
  await settle();
  return panel;
}

const menuText = (node) => [node.textContent, ...node.children.map(menuText)].filter(Boolean).join(' | ');

test('model picker and context percentage live only in the bar below the input', () => {
  const bar = html.slice(html.indexOf('id="composerBar"'), html.indexOf('class="composer-meta"'));
  assert.ok(html.indexOf('<textarea id="input"') < html.indexOf('id="composerBar"'));
  for (const id of ['quickModelBtn', 'contextBtn', 'contextPercent', 'send', 'quickModelPopover', 'contextPopover']) {
    assert.match(bar, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /id="model"|id="summaryModel"|id="effortPills"/);
  assert.equal(html.match(/id="quickModelBtn"/g).length, 1);
});

test('switching models recalculates against the new limit and keeps the draft and history', async () => {
  const { run, elements, requests } = await composerPanel();
  const percent = () => elements.get('contextPercent').textContent;
  assert.equal(elements.get('composerModelName').textContent, 'Vision model');
  assert.equal(percent(), '42%', 'visible without opening anything');
  assert.equal(elements.get('contextPopover').hidden, true);

  run('addChatRow("session-a", { kind: "user", text: "Earlier", at: 1 }); els.input.value = "Unsent draft"; updateComposer();');
  assert.equal(percent(), '~42%', 'a draft makes the figure an estimate');

  await run(`changeModel(modelKey({ provider: 'existing', model: 'text' }))`);
  await settle();
  assert.equal(elements.get('composerModelName').textContent, 'Text model');
  assert.equal(percent(), '~163%', 'the same history against the smaller limit');
  assert.deepEqual(requests.filter((entry) => entry.route === 'model').at(-1).body,
    { sessionId: 'session-a', provider: 'existing', model: 'text' });
  assert.equal(elements.get('input').value, 'Unsent draft');
  assert.equal(run('activeChat().rows.length'), 1);

  run('els.input.value = ""; selectSession("session-b");');
  assert.equal(percent(), '—', 'another conversation never shows the previous figure');
  await settle();
  assert.equal(percent(), '10%');
});

test('the menu shows capacities, marks the active model and says when one is unknown', async () => {
  const panel = await composerPanel();
  const { run, elements, modelCatalog } = panel;
  delete modelCatalog[1].contextWindow;
  await run('refreshCatalog()');
  elements.get('quickModelBtn').trigger('click');
  assert.equal(elements.get('quickModelPopover').hidden, false);
  const [first, second] = elements.get('quickModelList').children;
  assert.match(menuText(first), /Vision model.*500K context.*✓/);
  assert.match(menuText(second), /Text model.*Context limit unavailable/);
  assert.equal(first.attributes['aria-selected'], 'true');

  await run(`changeModel(modelKey({ provider: 'existing', model: 'text' }))`);
  await settle();
  assert.equal(elements.get('contextPercent').textContent, '—');
  elements.get('contextBtn').trigger('click');
  assert.equal(elements.get('quickModelPopover').hidden, true, 'one popup at a time');
  assert.match(elements.get('contextHeadline').textContent, /Context limit unavailable/);
  assert.match(elements.get('contextNote').textContent, /does not report one/);
});

test('the context popover shows usage, breakdown, estimate and over-limit states', async () => {
  const { run, elements, setUsed, setUsageSource } = await composerPanel();
  elements.get('contextBtn').trigger('click');
  await settle();
  assert.equal(elements.get('contextHeadline').textContent, '42% used');
  assert.equal(elements.get('contextTokens').textContent,
    `${(208_000).toLocaleString()} / ${(500_000).toLocaleString()} tokens`);
  assert.equal(elements.get('contextBadge').textContent, 'Reported by provider');
  assert.equal(elements.get('contextBreakdown').children.length, 5);

  setUsageSource('estimate');
  setUsed('session-a', 600_000);
  await run('refreshUsage()');
  assert.equal(elements.get('contextPercent').textContent, '~120%');
  assert.equal(elements.get('contextBadge').textContent, 'Over limit');
  assert.match(elements.get('contextNote').textContent, /Over the limit by/);
});

test('both popups close on Escape and outside click, returning focus on Escape', async () => {
  const panel = mockPanel();
  const { elements, run } = panel;
  await run('refreshBridge()');
  await settle();
  run('selectSession("session-a"); renderCatalog();');
  await settle();
  for (const [trigger, popup] of [['quickModelBtn', 'quickModelPopover'], ['contextBtn', 'contextPopover']]) {
    run('closeQuickPopovers()');
    elements.get(popup).hidden = true;
    elements.get(trigger).trigger('click');
    assert.equal(elements.get(popup).hidden, false, popup);
    assert.equal(elements.get(trigger).attributes['aria-expanded'], 'true');
    run('closeQuickPopovers({ restoreFocus: true })');
    assert.equal(elements.get(popup).hidden, true);
    assert.equal(elements.get(trigger).attributes['aria-expanded'], 'false');
    assert.equal(run('document.activeElement'), elements.get(trigger));
  }
});

test('a click outside closes the popups even though the event path ends in window', () => {
  const { elements, run } = mockPanel();
  const source = panel.slice(panel.indexOf('document.addEventListener?.("click"'));
  const handler = source.slice(source.indexOf('(event)'), source.search(/\r?\n\}\);/)) + '\n}';
  const onClick = run(`(${handler})`);
  const contains = (node) => {
    if (!node || node.tag === undefined) throw new TypeError('parameter 1 is not of type Node');
    return false;
  };
  for (const id of ['contextPopover', 'quickModelPopover', 'contextBtn']) elements.get(id) ?? run(`document.getElementById('${id}')`);
  elements.get('contextPopover').contains = contains;
  elements.get('contextPopover').hidden = false;
  const outside = { tag: 'main' };
  onClick({ target: outside, composedPath: () => [outside, { notANode: true }] });
  assert.equal(elements.get('contextPopover').hidden, true);

  elements.get('contextPopover').hidden = false;
  const detached = { tag: 'button' };
  onClick({ target: detached, composedPath: () => [detached, elements.get('contextPopover')] });
  assert.equal(elements.get('contextPopover').hidden, false);
});
