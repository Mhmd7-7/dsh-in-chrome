// Opt-in real Chrome/Chromium integration, with no DSH Host or personal profile.
// node test/browser-workflow-live.mjs
// DSH_TEST_PLAYWRIGHT: Playwright/playwright-core module or absolute package path.
// DSH_TEST_CHROME: optional absolute executable (Chrome for Testing or Chromium).
import assert from 'node:assert/strict';
import { openDockedPanel } from './docked-panel.mjs';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DSH_TEST_PLAYWRIGHT || 'playwright');
const executablePath = process.env.DSH_TEST_CHROME || undefined;
assert(!executablePath || isAbsolute(executablePath), 'DSH_TEST_CHROME must be absolute.');
const extensionDir = fileURLToPath(new URL('../extension', import.meta.url));
const base = '/api/dsh/browser-control';
const protocol = 2;
const report = (phase, facts = {}) => console.log(JSON.stringify({ phase, ...facts }));
const options = { timeout: 6_000 };
const receipt = { selector: '#receipt.confirmed', timeoutMs: 4_000 };

function send(res, status, data, type = 'application/json') {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}
async function json(req, limit = 16 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    assert(size <= limit, 'Fixture request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function listen(handler, hostname) {
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      send(res, 500, { error: error.message });
      console.error('Loopback server:', error.message);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, hostname, resolve);
  });
  return {
    origin: `http://${hostname}:${server.address().port}`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

function createBridge() {
  const token = randomUUID();
  let target;
  let pending;
  const statuses = [];
  const stopRequests = [];
  let nextId = 0;
  const deliver = res => {
    if (res.destroyed || !pending || pending.delivered) return false;
    pending.delivered = true;
    send(res, 200, pending.packet);
    return true;
  };
  return {
    token, statuses, stopRequests,
    get target() { return target; },
    async handle(req, res, url) {
      if (req.headers['x-dsh-token'] !== token) return send(res, 401, { error: 'Test token required' });
      if (req.method === 'POST' && url.pathname === `${base}/hello`) {
        target = await json(req);
        assert.equal(target.protocol, protocol);
        return send(res, 200, { ok: true, commandStatus: true });
      }
      if (req.method === 'GET' && url.pathname === `${base}/poll`) {
        assert.equal(url.searchParams.get('protocol'), String(protocol));
        if (deliver(res)) return;
        // Leave the long poll open briefly, so becoming ready isn't sensitive to a race.
        const timer = setInterval(() => { if (deliver(res)) finish(); }, 25);
        const finish = () => { clearInterval(timer); clearTimeout(idle); };
        const idle = setTimeout(() => { finish(); send(res, 200, { type: 'idle' }); }, 700);
        res.once('close', finish);
        return;
      }
      if (req.method === 'GET' && url.pathname === `${base}/command-status`) {
        const id = url.searchParams.get('id');
        const active = pending?.packet.id === id && pending.delivered && !pending.stopped &&
          pending.packet.deadlineAt > Date.now();
        statuses.push({ id, active });
        return send(res, 200, { active });
      }
      if (req.method === 'POST' && url.pathname === `${base}/command-stop`) {
        const { id } = await json(req);
        const pendingOnArrival = pending?.packet.id === id;
        // Delay the Host so a racing /result would settle the command too early.
        await delay(100);
        const accepted = pending?.packet.id === id && pending.delivered;
        stopRequests.push({ id, pendingOnArrival, accepted });
        if (accepted) pending.stopped = true;
        return send(res, 200, { ok: true, accepted });
      }
      if (req.method === 'POST' && url.pathname === `${base}/result`) {
        const reply = await json(req);
        const matched = pending?.packet.id === reply.id;
        if (matched) pending.resolve(reply);
        return send(res, 200, { ok: true, matched });
      }
      return send(res, 404, { error: 'Route not supported by the loopback bridge' });
    },
    async command(op, args, timeout = 14_000) {
      assert(!pending, 'Only one bridge command may be pending');
      assert.equal(target?.targetState, 'ready', 'Extension must announce its pinned target first');
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          pending = { resolve, packet: { type: 'command', id: `${++nextId}_${randomUUID()}`, op,
            args: { tabId: target.targetTabId, ...args }, deadlineAt: Date.now() + timeout - 1_000 } };
          timer = setTimeout(() => reject(new Error(`No ${op} result received through the bridge`)), timeout);
        });
      } finally { clearTimeout(timer); pending = undefined; }
    },
  };
}

const html = (res, body) => send(res, 200, `<!doctype html><meta charset="UTF-8">${body}`, 'text/html; charset=UTF-8');
const post = `const record = (id, e) => fetch('/record', { method: 'POST', headers: {'content-type':'application/json'},
  body: JSON.stringify({ id, type: e.type, trusted: e.isTrusted }) });`;

async function fixtures(bridge) {
  const events = [];
  const released = new Set();
  async function record(req, res, site) {
    const event = await json(req, 2_048);
    assert(typeof event.id === 'string' && typeof event.trusted === 'boolean');
    events.push({ site, ...event });
    send(res, 200, { ok: true });
  }
  const child = await listen((req, res) => {
    if (req.method === 'POST' && req.url === '/record') return record(req, res, 'child');
    if (req.url !== '/frame') return send(res, 404, {});
    return html(res, `<title>Cross-site fixture</title>
      <style>body{margin:0;background:#24354c} button{position:absolute;left:22px;top:24px;width:215px;height:70px;
      background:rgb(241,39,139);padding:0;border:0;color:black;font:bold 18px sans-serif}
      #css-child{top:110px;background:rgb(57,225,143)}</style>
      <button id="child-action">Frame image action</button><button id="css-child">Frame CSS action</button>
      <script>${post}
        for (const button of document.querySelectorAll('button')) {
          button.addEventListener('mousemove', e => { button.dataset.trustedHover = String(e.isTrusted); }, { once: true });
          button.addEventListener('pointerdown', e => record(button.id, e));
          button.addEventListener('click', async e => {
            await record(button.id, e);
            parent.postMessage({ kind:'workflow-receipt', id:button.id }, '*');
          });
        }
      </script>`);
  }, 'localhost');
  let main;
  try {
    main = await listen((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith(`${base}/`)) return bridge.handle(req, res, url);
      if (req.method === 'POST' && url.pathname === '/record') return record(req, res, 'main');
      if (url.pathname === '/oracle') return send(res, 200, events);
      if (url.pathname === '/release' && req.method === 'POST') {
        released.add(url.searchParams.get('case'));
        return send(res, 200, { ok: true });
      }
      if (url.pathname === '/gate') return send(res, 200, { released: released.has(url.searchParams.get('case')) });
      if (url.pathname === '/start') return html(res, '<title>Workflow start</title><h1>Workflow start</h1>');
      if (url.pathname === '/playback') return html(res, `<title>Playback fixture</title>
        <button id="start-video">Start test video</button><video id="video" width="160" height="90" muted playsinline></video>
        <script>${post}
          const video = document.querySelector('#video');
          const canvas = document.createElement('canvas');
          canvas.width = 160; canvas.height = 90;
          const ctx = canvas.getContext('2d');
          let timer;
          document.querySelector('#start-video').addEventListener('click', e => {
            record('start-video', e);
            const draw = () => {
              ctx.fillStyle = Math.floor(performance.now() / 80) % 2 ? 'navy' : 'orange';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
            };
            video.srcObject = canvas.captureStream(30);
            draw();
            timer = setInterval(draw, 33);
            video.play();
          }, { once: true });
          addEventListener('pagehide', () => {
            clearInterval(timer);
            video.srcObject?.getTracks().forEach(track => track.stop());
          });
        </script>`);
      if (url.pathname === '/menu') return html(res, `<title>Menu fixture</title>
        <button id="menu-button" aria-expanded="false" aria-controls="menu">Open test menu</button>
        <a id="hash-link" href="#same-document">Change the fragment</a>
        <div id="menu" hidden><button id="menu-item">Ready menu item</button></div>
        <script>${post}
          document.querySelector('#menu-button').addEventListener('click', e => {
            record('menu-button', e);
            setTimeout(() => {
              document.querySelector('#menu').hidden = false;
              document.querySelector('#menu-button').setAttribute('aria-expanded', 'true');
            }, 350);
          });
        </script>`);
      if (!['/normal', '/frames', '/cancel'].includes(url.pathname)) return send(res, 404, {});
      return html(res, `<title>Workflow ${url.pathname.slice(1)}</title>
        <style>body{margin:16px;font:18px sans-serif} .fixture-btn{margin:8px;min-height:37px}
        #outer{overflow:auto;width:520px;height:330px;border:2px solid #444}
        #inner{overflow:auto;width:440px;height:190px;border:2px solid #aaa}
        #frame{display:block;margin:25px 0 0 425px;width:275px;height:204px;border:3px solid #8c7f71}</style>
        <h1>Browser workflow fixture</h1><output id="receipt" aria-live="polite">No receipt</output>
        <p id="distant-update" style="position:fixed;top:5px;right:10px;margin:0">Waiting for update</p>
        ${url.pathname === '/normal' ? `<div id="normal"></div><section id="outer" aria-label="Outer scroller">
          <div id="inner" aria-label="Inner scroller"><div style="height:790px"></div><div id="sentinel">Lazy boundary</div></div>
          <div style="height:720px"></div></section>` : ''}
        ${url.pathname === '/frames' ? `<iframe id="frame" title="Cross-site fixture" src="${child.origin}/frame"></iframe>` : ''}
        <script>${post}
          const receipt = document.querySelector('#receipt');
          const showReceipt = id => { receipt.textContent = 'Recorded: ' + id; receipt.classList.add('confirmed'); };
          const addButton = (parent, id, text) => {
            const button = document.createElement('button');
            button.id = id; button.className = 'fixture-btn'; button.textContent = text;
            button.addEventListener('pointerdown', e => record(id, e));
            button.addEventListener('click', async e => { await record(id, e); showReceipt(id); });
            parent.append(button);
          };
          if (location.pathname === '/normal') {
            setTimeout(() => addButton(document.querySelector('#normal'), 'normal-action', 'Ordinary DOM action'), 450);
            const inner = document.querySelector('#inner');
            const io = new IntersectionObserver(([entry]) => {
              if (!entry.isIntersecting) return;
              io.disconnect();
              setTimeout(() => addButton(document.querySelector('#sentinel'), 'lazy-action', 'Lazy scroll action'), 350);
            }, { root: inner });
            io.observe(document.querySelector('#sentinel'));
          }
          addEventListener('message', e => {
            if (e.origin === ${JSON.stringify(child.origin)} && e.source === document.querySelector('#frame')?.contentWindow &&
                e.data?.kind === 'workflow-receipt') showReceipt(e.data.id);
          });
          if (location.pathname === '/cancel') {
            const gate = new URLSearchParams(location.search).get('case');
            async function observeGate() {
              const state = await fetch('/gate?case=' + encodeURIComponent(gate)).then(r => r.json());
              if (state.released) addButton(document.body, 'late-action', 'Must not run after Stop');
              else setTimeout(observeGate, 100);
            }
            observeGate();
          }
        </script>`);
    }, '127.0.0.1');
  } catch (error) { await child.close(); throw error; }
  return { main: main.origin, child: child.origin, close: () => Promise.all([main.close(), child.close()]) };
}

async function waitFor(check, description, timeout = 6_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${description}`);
}

// The Extensions domain only allows triggerAction on the root browser session,
// not a flattened CDP session attached by Playwright. Use only this disposable
// Chrome's ephemeral loopback endpoint, and close the socket immediately.
async function triggerExtensionAction(profile, id, url) {
  const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
  assert.match(port, /^\d+$/);
  assert.match(path, /^\/devtools\/browser\/[\da-f-]+$/i);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  let timer;
  const within = (promise) => Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Disposable Chromium browser CDP deadline exceeded')), 5_000);
  })]).finally(() => clearTimeout(timer));
  try {
    await within(new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    }));
    let seq = 0;
    const sendCommand = (method, params) => within(new Promise((resolve, reject) => {
      const id = ++seq;
      const onMessage = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== id) return;
        ws.removeEventListener('message', onMessage);
        if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
        else resolve(reply.result);
      };
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ method, params, id }));
    }));
    const { targetInfos } = await sendCommand('Target.getTargets', { filter: [{ type: 'tab' }, { exclude: true }] });
    const tabTarget = targetInfos.find(info => info.url === url);
    assert(tabTarget, 'Fixture browser tab target must be selected explicitly');
    await sendCommand('Extensions.triggerAction', { id, targetId: tabTarget.targetId });
  } finally { ws.close(); }
}

async function setup({ root, directory, bridge, sites, restricted }, run) {
  const profile = join(root, restricted ? 'scoped-profile' : 'full-profile');
  const context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: process.env.DSH_TEST_HEADLESS === '1', viewport: null, timeout: 15_000,
    args: [`--disable-extensions-except=${directory}`, `--load-extension=${directory}`,
      ...(restricted ? ['--enable-unsafe-extension-debugging', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'] : []),
      '--site-per-process', '--window-size=1280,900', '--no-first-run', '--no-default-browser-check'],
  });
  try {
    context.setDefaultTimeout(options.timeout);
    const worker = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://')) ??
      await context.waitForEvent('serviceworker', { predicate: w => w.url().startsWith('chrome-extension://'), ...options });
    const name = await worker.evaluate(() => chrome.runtime.getManifest().name);
    assert.equal(name, 'DSH in Chrome');
    const target = context.pages()[0] ?? await context.newPage();
    const initialUrl = sites.main + (restricted ? '/frames' : '/start');
    await target.goto(initialUrl, options);
    const panel = await context.newPage();
    await panel.goto(worker.url().replace(/\/[^/]+$/, '/sidepanel.html'), options);
    // Use the genuine sender and normal runtime messages; do not add a test-only worker RPC.
    const pairAndPin = await panel.evaluate(async ({ origin, token, url }) => {
      const [tab] = await chrome.tabs.query({ url });
      const pin = await chrome.runtime.sendMessage({ type: 'target-set', tabId: tab.id });
      const pair = await chrome.runtime.sendMessage({ type: 'pair', origin, token });
      return { pin, pair };
    }, { origin: sites.main, token: bridge.token, url: initialUrl });
    assert.equal(pairAndPin.pin.ok, true, JSON.stringify(pairAndPin.pin));
    assert.equal(pairAndPin.pair.ok, true, JSON.stringify(pairAndPin.pair));
    await panel.close();
    await target.bringToFront();
    const announced = await waitFor(() => bridge.target?.tab?.url === initialUrl && bridge.target, 'production hello announces the fixture');
    assert.equal(announced.targetTabId, pairAndPin.pin.targetTabId);
    const cdp = await context.newCDPSession(target);
    const id = new URL(worker.url()).hostname;
    const version = await cdp.send('Browser.getVersion');
    report(restricted ? 'scoped-browser' : 'full-browser', { browser: version.product });
    const command = (op, args = {}) => bridge.command(op, args);
    const call = async (op, args) => {
      const reply = await command(op, args);
      assert.equal(reply.ok, true, `${op} ${JSON.stringify(args)}: ${JSON.stringify(reply).slice(0, 1600)}`);
      return reply.data;
    };
    const evidence = async () => {
      const response = await fetch(sites.main + '/oracle', { signal: AbortSignal.timeout(3_000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const frameTarget = async () => waitFor(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return targetInfos.find(info => info.type === 'iframe' && info.url === sites.child + '/frame');
    }, 'independent CDP reports a cross-site iframe renderer');
    const settings = await context.newPage();
    await settings.goto(`chrome-extension://${id}/sidepanel.html`, options);
    await target.bringToFront();
    const panelMouse = (type) => settings.evaluate(({ type, tabId }) => chrome.runtime.sendMessage({ type, tabId }), { type, tabId: announced.targetTabId });
    const switchAway = () => settings.evaluate(async (tabId) => {
      const targetTab = await chrome.tabs.get(tabId);
      const settingsTab = await chrome.tabs.getCurrent();
      if (targetTab.windowId !== settingsTab.windowId) throw new Error('Fixture tabs are not in the same window');
      await chrome.tabs.update(settingsTab.id, { active: true });
    }, announced.targetTabId);
    await run({ target, settings, worker, cdp, profile, id, tabId: announced.targetTabId, command, call, evidence, frameTarget, sites, bridge, panelMouse, switchAway });
  } finally { await context.close(); }
}

function verified(result) {
  assert.equal(result?.dispatched, true, JSON.stringify(result));
  assert.equal(result.outcome, 'verified', JSON.stringify(result));
  assert.match(result.evidence || '', /requested (element|text) appeared/i, JSON.stringify(result));
}
function interacted(events, id, site, { start = 0, trusted = false } = {}) {
  const observed = events.slice(start).filter(event => event.id === id);
  assert.deepEqual(observed, [
    { site, id, type: 'pointerdown', trusted },
    { site, id, type: 'click', trusted },
  ], `Independent fixture must record exactly one press and click for ${id}`);
}

async function fullAccess({ target, settings, cdp, command, call, evidence, frameTarget, sites, bridge }) {
  const nav = await call('navigate', { url: sites.main + '/normal', waitFor: { selector: '#normal-action' }, timeoutMs: 5_000 });
  assert.equal(nav.url, sites.main + '/normal');
  assert.match(JSON.stringify(nav), /Ordinary DOM action/);
  const snapshot = await call('snapshot', { waitFor: { text: 'Ordinary DOM action' }, timeoutMs: 4_000 });
  const normal = snapshot.elements.find(el => el.name === 'Ordinary DOM action');
  assert(normal?.ref, JSON.stringify(snapshot));
  verified(await call('click', { ref: normal.ref, timeoutMs: 4_000, verify: receipt }), 'normal-action');
  assert.equal(await target.locator('#receipt').textContent(), 'Recorded: normal-action');
  interacted(await evidence(), 'normal-action', 'main');
  assert.equal(await target.locator('#lazy-action').count(), 0);

  const lazy = await call('scroll', { selector: '#inner', direction: 'down', amount: 1_000,
    waitFor: { selector: '#lazy-action' }, timeoutMs: 5_000, snapshot: true });
  assert.match(JSON.stringify(lazy.snapshot), /Lazy scroll action/, JSON.stringify(lazy));
  const scroll = await target.evaluate(() => ({ page: scrollY, outer: document.querySelector('#outer').scrollTop,
    inner: document.querySelector('#inner').scrollTop }));
  assert.equal(scroll.page, 0);
  assert.equal(scroll.outer, 0);
  assert(scroll.inner > 500, JSON.stringify(scroll));
  verified(await call('click', { text: 'Lazy scroll action', verify: { text: 'Recorded: lazy-action', timeoutMs: 4_000 } }), 'lazy-action');
  interacted(await evidence(), 'lazy-action', 'main');
  report('normal-and-lazy', { scroll, actions: ['normal-action', 'lazy-action'] });

  await call('navigate', { url: sites.main + '/menu#start' });
  const fragmentURL = sites.main + '/menu#ready';
  const fragmentNav = await call('navigate', { url: fragmentURL, waitFor: { selector: '#menu-button' }, timeoutMs: 3_000 });
  assert.equal(fragmentNav.url, fragmentURL);
  assert.equal(target.url(), fragmentURL);
  const missing = await command('snapshot', { waitFor: { selector: '#menu button:not([id])' }, timeoutMs: 500 });
  assert.equal(missing.ok, false, JSON.stringify(missing));
  assert.match(missing.error, /timed out waiting for the requested snapshot target/i);
  assert.equal(await target.locator('#menu').isVisible(), false);
  verified(await call('click', { selector: '#menu-button', verify: { selector: '#menu-item' } }));
  assert.equal(await target.locator('#menu').isVisible(), true);
  const noNewMenu = await call('click', { selector: '#hash-link', verify: { selector: '#menu-item', timeoutMs: 500 } });
  assert.equal(noNewMenu.dispatched, true);
  assert.equal(noNewMenu.navigated, true);
  assert.equal(noNewMenu.outcome, 'unverified', JSON.stringify(noNewMenu));
  assert.match(noNewMenu.evidence, /already present before the click/i);
  assert.match(target.url(), /#same-document$/);
  report('menu-and-same-document', { delayedOpeningVerified: true, timeoutReported: true, preexistingContentVerified: false });

  const phase = await call('navigate', { url: sites.main + '/frames', waitFor: { selector: '#child-action' }, timeoutMs: 5_000 });
  assert.equal(phase.url, sites.main + '/frames');
  await frameTarget();
  const frames = await call('snapshot', { waitFor: { selector: '#child-action' }, timeoutMs: 4_000 });
  const button = frames.elements.find(el => el.name === 'Frame image action');
  assert(button?.ref && button.frameId > 0, JSON.stringify(frames));
  assert.equal(frames.inaccessibleFrames, 0, JSON.stringify(frames));
  verified(await call('click', { ref: button.ref, verify: receipt, timeoutMs: 4_000 }), 'child-action');
  assert.equal(await target.locator('#receipt').textContent(), 'Recorded: child-action');
  interacted(await evidence(), 'child-action', 'child');
  report('permitted-oopif', { exposedRef: true, dispatchedAndVerified: true, trustedClick: false });

  await call('navigate', { url: sites.main + '/playback', waitFor: { selector: '#start-video' } });
  assert.equal(await target.locator('#video').evaluate(video => video.paused), true);
  const playback = await call('click', { selector: '#start-video', verify: { playback: true, timeoutMs: 5_000 } });
  assert.equal(playback.dispatched, true, JSON.stringify(playback));
  assert.equal(playback.outcome, 'verified', JSON.stringify(playback));
  assert.equal(playback.evidence, 'Playback time advanced.');
  const video = await target.locator('#video').evaluate(el => ({ paused: el.paused, time: el.currentTime }));
  assert.equal(video.paused, false);
  assert(video.time > 0.1, JSON.stringify(video));
  assert.deepEqual((await evidence()).filter(event => event.id === 'start-video'), [
    { site: 'main', id: 'start-video', type: 'click', trusted: false },
  ]);
  report('playback-verified', { mediaTimeSeconds: video.time, evidence: playback.evidence });

  const key = randomUUID();
  await call('navigate', { url: sites.main + '/cancel?case=' + key });
  // Opening a helper tab during the command would cancel it by switching tabs.
  const panel = await openDockedPanel(target, settings, cdp);
  await waitFor(() => panel.evaluate(() => document.visibilityState === 'visible' &&
    !!document.getElementById('activityStop')), 'visible docked panel');
  report('panel-open', { type: panel.type, docked: true });
  const pending = command('click', { selector: '#late-action', timeoutMs: 9_000, verify: receipt });
  try {
    const point = await waitFor(() => panel.evaluate(() => {
      const stop = document.getElementById('activityStop');
      if (stop.disabled || !stop.getClientRects().length) return false;
      stop.scrollIntoView({ block: 'nearest' });
      const box = stop.getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (document.elementFromPoint(x, y) !== stop) return false;
      stop.addEventListener('click', event => { stop.dataset.trusted = String(event.isTrusted); }, { once: true });
      return { x, y };
    }), 'clickable browser action Stop button', 4_000);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await panel.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    assert.equal(await panel.evaluate(() => document.getElementById('activityStop').dataset.trusted), 'true');
    const canceled = await pending;
    assert.equal(canceled.ok, false, JSON.stringify(canceled));
    assert.match(canceled.error, /stopped by the user/i);
    const hostStop = await waitFor(() => bridge.stopRequests.find(({ id }) => id === canceled.id),
      'Stop is forwarded to the loopback bridge for the pending command');
    assert.equal(hostStop.pendingOnArrival, true, 'Command already settled before /command-stop arrived');
    assert.equal(hostStop.accepted, true, 'Command settled while /command-stop was still being handled');
    const release = await fetch(sites.main + '/release?case=' + key, { method: 'POST', signal: AbortSignal.timeout(3_000) });
    assert.equal(release.status, 200);
    await target.locator('#late-action').waitFor({ state: 'visible' });
    await waitFor(() => panel.evaluate(() => document.getElementById('activityStop').hidden), 'Stop hides after cancellation');
    await call('snapshot', { waitFor: { selector: '#late-action' }, timeoutMs: 3_000 });
    assert.equal((await evidence()).some(event => event.id === 'late-action'), false);
    assert.equal(await target.locator('#receipt').textContent(), 'No receipt');
    report('trusted-stop', { ok: canceled.ok, outcome: canceled.data?.outcome ?? canceled.error, lateActions: 0 });
  } finally { await pending.catch(() => {}); }
}

async function imagePoint(target, capture, color) {
  assert.match(capture.dataUrl, /^data:image\/png;base64,/);
  // Decode the worker's real PNG in the browser, independently of extension code and DOM geometry.
  const point = await target.evaluate(async ({ dataUrl, color }) => {
    const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    let minX = bitmap.width, maxX = -1, minY = bitmap.height, maxY = -1, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i] - color[0]) > 2 || Math.abs(data[i + 1] - color[1]) > 2 || Math.abs(data[i + 2] - color[2]) > 2) continue;
      const x = (i / 4) % bitmap.width, y = Math.floor(i / 4 / bitmap.width);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); count++;
    }
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, count, width: bitmap.width, height: bitmap.height };
  }, { dataUrl: capture.dataUrl, color });
  assert.equal(point.width, capture.width);
  assert.equal(point.height, capture.height);
  assert(point.count > 1_000, 'Color-calibration patch in the real iframe was missing from the screenshot.');
  return { x: point.x, y: point.y };
}

async function restrictedAccess({ target, settings, worker, cdp, profile, id, tabId, command, call, evidence, frameTarget, sites, panelMouse, switchAway }) {
  const before = (await evidence()).length;
  await frameTarget();
  assert.equal(await worker.evaluate(() => chrome.permissions.contains({ origins: ['http://localhost/*'] })), false);
  // Invokes the extension's real action on the fixture tab, which grants Chrome's
  // temporary activeTab permission. Scoped host_permissions alone cannot capture.
  await triggerExtensionAction(profile, id, sites.main + '/frames');
  // A regular helper tab has the same URL. Only a native panel can resize the fixture.
  await waitFor(() => worker.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length > 0),
  'extension action opens the fixture side panel');
  await target.bringToFront();

  const snapshot = await call('snapshot');
  assert.equal(snapshot.inaccessibleFrames, 1, JSON.stringify(snapshot));
  assert.equal(snapshot.elements.some(el => /Frame (image|CSS) action/.test(el.name)), false, JSON.stringify(snapshot));
  const unsupported = await command('click', { selector: '#child-action', timeoutMs: 600 });
  assert.equal(unsupported.ok, false, JSON.stringify(unsupported));
  assert.match(unsupported.error, /timed out.*accessible DOM match.*fresh screenshot/i);
  assert.equal((await evidence()).length, before);

  const preNavigation = await call('screenshot');
  const preNavigationPoint = await imagePoint(target, preNavigation, [241, 39, 139]);
  await target.frameLocator('#frame').locator('#child-action').evaluate(node => node.ownerDocument.defaultView.location.hash = 'new-fragment');
  await waitFor(async () => (await cdp.send('Target.getTargets')).targetInfos.some(info =>
    info.type === 'iframe' && info.url === sites.child + '/frame#new-fragment'), 'cross-origin child fragment changes without a box resize');
  const afterChildNav = await command('click', { ...preNavigationPoint, coordinateSpace: 'image', captureId: preNavigation.captureId });
  assert.equal(afterChildNav.ok, false, JSON.stringify(afterChildNav));
  assert.match(afterChildNav.error, /screenshot.*stale/i);
  assert.equal((await evidence()).length, before);
  await delay(Math.max(0, preNavigation.capturedAt + 1_100 - Date.now()));

  const initial = await call('screenshot');
  const point = await imagePoint(target, initial, [241, 39, 139]);
  const dpr = await target.evaluate(() => devicePixelRatio);
  await worker.evaluate(async tabId => { await chrome.tabs.setZoom(tabId, 1.25); }, tabId);
  const zoomedDpr = await waitFor(async () => {
    const next = await target.evaluate(() => devicePixelRatio);
    return next > dpr && next;
  }, 'native browser zoom updates the page device-pixel ratio');
  const stale = await command('click', { ...point, coordinateSpace: 'image', captureId: initial.captureId,
    imageWidth: initial.width, imageHeight: initial.height });
  assert.notEqual(stale.data?.dispatched, true);
  assert.match(JSON.stringify(stale), /capture|viewport|zoom|screenshot/i, JSON.stringify(stale));
  assert.equal((await evidence()).length, before);

  // Keep Chrome's debugger notice/viewport stable through the recheck, just as
  // when the human already has AI mouse enabled on a changing page.
  const started = await panelMouse('mouse-mode-start');
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.mouseMode.active, true);
  const owned = () => worker.evaluate(async id => (await chrome.debugger.getTargets()).some(t => t.tabId === id && t.attached), tabId);
  assert.equal(await owned(), true);
  await delay(1_100);
  const fresh = await call('screenshot');
  const pixel = await imagePoint(target, fresh, [241, 39, 139]);
  // Deliberately report the point in a resized image space, as a vision provider may do.
  const imageWidth = Math.floor(fresh.width / 2), imageHeight = Math.floor(fresh.height / 2);
  const resized = { x: pixel.x * imageWidth / fresh.width, y: pixel.y * imageHeight / fresh.height };
  // Updating only distant text should not invalidate pixels around the real iframe control.
  await target.locator('#distant-update').evaluate(node => { node.firstChild.data = 'Distant text changed'; });
  await delay(Math.max(0, initial.capturedAt + 1_100 - Date.now()));
  verified(await call('click', { ...resized, coordinateSpace: 'image', captureId: fresh.captureId,
    imageWidth, imageHeight, verify: receipt }), 'child-action');
  assert.equal(await target.locator('#receipt').textContent(), 'Recorded: child-action');
  interacted(await evidence(), 'child-action', 'child', { start: before, trusted: true });

  // The pixel recheck used a second capture. Respect Chrome's capture quota.
  await delay(1_100);
  const changedTarget = await call('screenshot');
  const changedPoint = await imagePoint(target, changedTarget, [57, 225, 143]);
  const childCssButton = target.frameLocator('#frame').locator('#css-child');
  await childCssButton.evaluate(node => {
    node.textContent = 'A different action';
    node.style.background = 'rgb(255, 185, 0)';
  });
  // The worker cannot see DOM changes in the opaque iframe. Distant text is
  // enough to trigger the recheck; the actual pixels must still match there.
  await target.locator('#distant-update').evaluate(node => { node.textContent = 'Another distant update'; });
  const rejected = await command('click', { ...changedPoint, coordinateSpace: 'image', captureId: changedTarget.captureId });
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.match(rejected.error, /image around the target point changed.*No pointer input was sent/i);
  assert.equal((await evidence()).length, before + 2);
  await childCssButton.evaluate(node => {
    node.textContent = 'Frame CSS action';
    node.style.removeProperty('background');
  });

  await delay(1_100);
  const cssCapture = await call('screenshot');
  const cssPixel = await imagePoint(target, cssCapture, [57, 225, 143]);
  const cssViewport = await target.evaluate(() => ({ width: visualViewport.width, height: visualViewport.height }));
  const css = { x: cssPixel.x * cssViewport.width / cssCapture.width, y: cssPixel.y * cssViewport.height / cssCapture.height };
  verified(await call('click', { ...css, coordinateSpace: 'css', captureId: cssCapture.captureId,
    verify: { text: 'Recorded: css-child', timeoutMs: 4_000 } }), 'css-child');
  assert.equal(await target.locator('#receipt').textContent(), 'Recorded: css-child');
  interacted(await evidence(), 'css-child', 'child', { start: before, trusted: true });
  report('permission-denied-oopif-coordinate-fallback', { frameDOMExposed: false, dpr, zoomedDpr,
    pixel, resized, css, png: { width: fresh.width, height: fresh.height },
    childNavigationStaleRejected: true, zoomStaleRejected: true, trustedClicks: 2 });

  await delay(Math.max(0, cssCapture.capturedAt + 1_100 - Date.now()));
  const stable = await call('screenshot');
  assert.equal(stable.mouseMode.active, true);
  assert.equal(stable.viewport.zoomFactor, 1.25);
  const mousePoint = await imagePoint(target, stable, [241, 39, 139]);
  const presses = (await evidence()).length;
  const moved = await call('move', { ...mousePoint, coordinateSpace: 'image', captureId: stable.captureId });
  assert.equal(moved.moved, true);
  assert.equal(moved.mouseMode, true);
  const childButton = target.frameLocator('#frame').locator('#child-action');
  await waitFor(async () => await childButton.getAttribute('data-trusted-hover') === 'true', 'native mouseMoved reaches the inaccessible iframe');
  assert.equal((await evidence()).length, presses, 'Move must not press or click');
  const cursor = target.locator('[data-dsh-browser-overlay="cursor"]');
  await cursor.waitFor({ state: 'attached' });
  assert.equal(await cursor.evaluate(node => getComputedStyle(node).pointerEvents), 'none');
  const afterHover = await command('click', { ...mousePoint, coordinateSpace: 'image', captureId: stable.captureId });
  assert.equal(afterHover.ok, false);
  assert.match(afterHover.error, /stale/i);
  assert.equal(await owned(), true, 'the persistent debugger survives hover and capture rejection');
  await switchAway();
  await waitFor(async () => (await panelMouse('mouse-mode-status')).mouseMode.active === false,
    'tab switch releases the extension’s debugger lease');
  // Other CDP clients (including the fixture harness) can still be attached
  // to this tab, so chrome.debugger.getTargets().attached is not an ownership test.
  assert.equal((await panelMouse('mouse-mode-status')).mouseMode.warning, 'AI mouse ended when you switched tabs.');
  assert.equal(await settings.locator('[data-dsh-browser-overlay="cursor"]').count(), 0,
    'the cursor must never follow focus to the unpinned tab');
  // The debugger detaches on switch. The pinned artwork has a separate lifetime
  // of 1.5 s of feedback + 5 s idle, plus background tab timer throttling.
  await cursor.waitFor({ state: 'detached', timeout: 10_000 });
  report('persistent-ai-mouse', { trustedHover: true, clickCountDuringMove: 0, staleAfterHover: true,
    detachedOnTabSwitch: true, cursorHiddenAfterIdle: true });
}

const root = await mkdtemp(join(tmpdir(), 'dsh-browser-workflow-'));
let sites;
try {
  const bridge = createBridge();
  sites = await fixtures(bridge);
  await setup({ root, directory: extensionDir, bridge, sites, restricted: false }, fullAccess);
  const scoped = join(root, 'scoped-extension');
  await cp(extensionDir, scoped, { recursive: true });
  const manifestFile = join(scoped, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
  await setup({ root, directory: scoped, bridge, sites, restricted: true }, restrictedAccess);
  report('passed', { origins: [sites.main, sites.child], commandStatuses: bridge.statuses.length });
} finally {
  try { await sites?.close(); }
  finally {
    assert.match(relative(tmpdir(), root), /^dsh-browser-workflow-[^\\/]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}
