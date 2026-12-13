// Opt-in integration test: isolated Chromium + an already running DSH Host.
// Use a fresh canvas fixture. No Chrome user profile data is read or modified.
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { DSH_TEST_CHROME, DSH_TEST_PLAYWRIGHT, DSH_TEST_FIXTURE, DSH_TEST_ORACLE } = process.env;
assert(DSH_TEST_CHROME && DSH_TEST_PLAYWRIGHT && DSH_TEST_FIXTURE && DSH_TEST_ORACLE,
  'Set DSH_TEST_CHROME, DSH_TEST_PLAYWRIGHT, DSH_TEST_FIXTURE and DSH_TEST_ORACLE.');
const fixture = new URL(DSH_TEST_FIXTURE);
assert.equal(fixture.hostname, '127.0.0.1');
assert.equal(fixture.protocol, 'http:');
assert.equal(fixture.pathname, '/a/');
const extensionDir = fileURLToPath(new URL('../extension', import.meta.url));
const bridge = JSON.parse(await readFile(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'browser-bridge.json'), 'utf8'));
assert.equal(new URL(bridge.origin).hostname, '127.0.0.1');
assert.equal(resolve(bridge.extensionPath).toLowerCase(), resolve(extensionDir).toLowerCase());
const { chromium } = createRequire(import.meta.url)(DSH_TEST_PLAYWRIGHT);
const profile = await mkdtemp(join(tmpdir(), 'dsh-in-chrome-test-'));
let context;
try {
  context = await chromium.launchPersistentContext(profile, { executablePath: DSH_TEST_CHROME, headless: false,
    viewport: null, args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`,
      '--window-size=1280,900', '--no-first-run', '--force-renderer-accessibility'] });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 12000 });
  assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().name), 'DSH in Chrome');
  const origin = new URL(worker.url()).origin === 'null' ? worker.url().split('/').slice(0, 3).join('/') : new URL(worker.url()).origin;
  const target = context.pages()[0] ?? await context.newPage();
  await target.goto(fixture.href);
  await target.getByText('Swatch ready.', { exact: true }).waitFor();
  const control = await context.newPage();
  await control.goto(origin + '/sidepanel.html');
  // One real user gesture opens Chrome's tab-specific docked side panel for the fixture tab.
  // This test-only button is placed in a disposable helper tab, never in the docked panel.
  await control.evaluate(async (fixtureUrl) => {
    const [fixtureTab] = await chrome.tabs.query({ url: fixtureUrl });
    const tabId = fixtureTab.id;
    await chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true });
    const button = document.createElement('button');
    button.textContent = 'Open docked panel for test';
    button.addEventListener('click', () => chrome.sidePanel.open({ tabId }));
    document.body.prepend(button);
  }, fixture.href);
  await control.getByRole('button', { name: 'Open docked panel for test' }).click();
  const cdp = await context.newCDPSession(target);
  const controlCdp = await context.newCDPSession(control);
  const { targetInfo: controlInfo } = await controlCdp.send('Target.getTargetInfo');
  const targets = (await cdp.send('Target.getTargets')).targetInfos;
  const docked = targets.find(info => info.url === origin + '/sidepanel.html' && info.targetId !== controlInfo.targetId);
  console.log(JSON.stringify({ phase: 'panel-open', targetTypes: targets.filter(info => info.url === origin + '/sidepanel.html').map(info => info.type), docked: Boolean(docked), claudeExtensionPresent: targets.some(info => info.url.startsWith('chrome-extension://fcoeoabgfenejglbffodgkkbkcdhcgfn/')) }));
  assert(docked, 'Chrome did not expose a docked panel target.');
  await control.close();
  await target.bringToFront();
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: docked.targetId, flatten: false });
  let id = 0;
  const replies = new Map();
  cdp.on('Target.receivedMessageFromTarget', event => {
    if (event.sessionId !== sessionId) return;
    const msg = JSON.parse(event.message);
    const complete = replies.get(msg.id);
    if (complete) { replies.delete(msg.id); complete(msg); }
  });
  async function panelEval(fn, arg) {
    const msgId = ++id;
    const response = new Promise((res, rej) => {
      const timer = setTimeout(() => { replies.delete(msgId); rej(new Error('docked panel evaluation timeout')); }, 7000);
      replies.set(msgId, (msg) => { clearTimeout(timer); res(msg); });
    });
    await cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: msgId, method: 'Runtime.evaluate',
      params: { expression: `(${fn.toString()})(${JSON.stringify(arg ?? null)})`, awaitPromise: true, returnByValue: true } }) });
    const reply = await response;
    assert(!reply.error, reply.error?.message);
    assert(!reply.result.exceptionDetails, reply.result.result?.description ?? 'panel script error');
    return reply.result.result.value;
  }
  async function until(fn, arg, timeout = 25000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const value = await panelEval(fn, arg);
      if (value) return value;
      await new Promise(r => setTimeout(r, 350));
    }
    throw new Error('Panel did not reach expected state: ' + JSON.stringify(await panelEval(() => ({
      title: document.title, connection: document.getElementById('statusText')?.textContent,
      hint: document.getElementById('sendStatus')?.textContent, target: document.getElementById('targetStatus')?.textContent,
    }))));
  }
  await until(() => document.title === 'DSH in Chrome' && document.getElementById('save'));
  await panelEval(({ origin, token }) => {
    document.getElementById('origin').value = origin;
    document.getElementById('token').value = token;
    document.getElementById('save').click();
  }, bridge);
  await until(() => document.getElementById('statusText').textContent.toLowerCase() === 'connected');
  const choose = ({ id, label, value }) => {
    const select = document.getElementById(id);
    if (!select || select.disabled) return false;
    const opt = Array.from(select.options).find(option => value ? option.value === value : option.textContent.includes(label));
    if (!opt || opt.disabled) return false;
    select.value = opt.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return opt.value;
  };
  const apiSessions = async () => {
    const body = await panelEval(async ({ origin, token }) => {
      const response = await fetch(origin + '/api/dsh/browser-control/sessions', { headers: { 'x-dsh-token': token } });
      const json = await response.json();
      const mine = json.sessions.find((row) => row.id === document.getElementById('session').value);
      return mine ? { busy: mine.busy, model: mine.selection?.model } : null;
    }, { origin: bridge.origin, token: bridge.token });
    return body;
  };
  await until(choose, { id: 'target', label: 'Canvas Fixture A' });
  await until(() => document.getElementById('targetStatus').textContent.startsWith('Pinned: Canvas Fixture A'));
  await until(() => {
    const button = Array.from(document.querySelectorAll('button')).find(element => element.textContent.trim() === 'New DSH conversation');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  });
  const conversation = await until(() => document.getElementById('session').value);
  const route = JSON.stringify([process.env.DSH_TEST_PROVIDER || 'codex', process.env.DSH_TEST_MODEL || 'gpt-6.2-sol']);
  await until(route => {
    if (document.getElementById('quickModelPopover').hidden) document.getElementById('quickModelBtn').click();
    const option = document.querySelector(`#quickModelList [data-model-key='${route}']`);
    if (!option || option.disabled) return false;
    option.click();
    return true;
  }, route);
  await until(() => !document.getElementById('screenshot').disabled);
  assert.equal(await panelEval(() => document.getElementById('screenshot').checked), false, 'Screenshot attachment must be off by default.');
  await panelEval(() => document.getElementById('screenshot').click());
  await until(() => document.getElementById('screenshot').checked);
  console.log(JSON.stringify({ phase: 'ready', conversationSuffix: conversation.slice(-8), route: JSON.parse(route), target: 'Canvas Fixture A' }));
  const send = async (text) => until(text => {
    const field = document.getElementById('input');
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const button = document.getElementById('send');
    if (button.disabled) return false;
    button.click();
    return true;
  }, text);
  await send('What do you see on this page? Use only the viewport image attached to this message. What basic English color is the large canvas swatch? Reply with only the color word. Do not use tools, inspect files or source, or act on the page.');
  const answerTimeout = Number(process.env.DSH_TEST_ANSWER_TIMEOUT || 300_000);
  const answer = await until(() => {
    const rows = Array.from(document.querySelectorAll('#log .assistant, #log .error'));
    return rows[0]?.textContent.trim() || false;
  }, null, answerTimeout).catch(async (error) => {
    const busy = await apiSessions();
    throw new Error(error.message + ' | conversation busy=' + String(busy) + ' | log=' +
      JSON.stringify(await panelEval(() => document.getElementById('log')?.innerText)));
  });
  assert.match(answer, /^[a-z]+$/i, 'First answer must be exactly a color word: ' + answer);
  console.log(JSON.stringify({ phase: 'vision-answer', answer }));
  await until(() => {
    const checkbox = document.getElementById('screenshot');
    if (checkbox.disabled) return false;
    if (checkbox.checked) checkbox.click();
    return !checkbox.checked;
  });
  await send('Type that answer into the field and click Submit. Use browser_snapshot to identify Observed text and Submit, and browser_scroll if needed. Enter exactly the color word from your previous reply, click Submit, then use browser_read to verify and report what the page displays. Do not use the shell, read files, or inspect page source.');
  const submitted = target.locator('#submitted-text');
  await target.waitForFunction(() => document.querySelector('#submitted-text')?.textContent.trim() !== 'No submission yet.', undefined, { timeout: 150000 });
  await submitted.waitFor({ state: 'visible', timeout: 10000 });
  const actual = (await submitted.textContent()).trim();
  const final = await until(() => {
    const rows = Array.from(document.querySelectorAll('#log .assistant, #log .error'));
    return rows.length > 1 && Array.from(rows.slice(1)).reverse().find(row => /submit|record/i.test(row.textContent))?.textContent.trim();
  }, null, answerTimeout);
  const oracle = JSON.parse(await readFile(DSH_TEST_ORACLE, 'utf8'));
  assert.equal(answer.toLowerCase(), oracle.tabs.a.expectedColor.toLowerCase());
  assert.equal(actual, answer);
  assert.equal(oracle.tabs.a.lastSubmission.text, answer);
  assert.equal(oracle.tabs.a.submissionCount, 1);
  assert.equal(oracle.tabs.b.submissionCount, 0);
  console.log(JSON.stringify({ phase: 'passed', answer, visible: actual, submittedToA: 1, submittedToB: 0, final }));
} finally {
  if (context) await context.close();
  // mkdtemp returned the exact private test directory under the chosen temp root.
  if (profile.startsWith(join(tmpdir(), 'dsh-in-chrome-test-'))) await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 });
}
