// Opt-in real side-panel / real DSH Host / synthetic loopback model comparison.
// Usage: node test/request-scope-live.mjs <before-git-ref> [after-index.js]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const [before, candidate = join(repo, 'index.js')] = process.argv.slice(2);
assert(before && /^[0-9a-f]{7,40}$/i.test(before), 'Pass the baseline commit hash.');
const { DSH_TEST_CLI, DSH_TEST_PLAYWRIGHT, DSH_TEST_CHROME } = process.env;
assert(DSH_TEST_CLI && DSH_TEST_PLAYWRIGHT && DSH_TEST_CHROME,
  'Set DSH_TEST_CLI (absolute CLI lib/bin.js), DSH_TEST_PLAYWRIGHT and DSH_TEST_CHROME.');
const { chromium } = createRequire(import.meta.url)(DSH_TEST_PLAYWRIGHT);
const browserTools = ['browser_pairing', 'browser_status', 'browser_tabs', 'browser_navigate', 'browser_snapshot',
  'browser_click', 'browser_move', 'browser_type', 'browser_read', 'browser_scroll', 'browser_screenshot', 'browser_prompt'].sort();
const root = await mkdtemp(join(tmpdir(), 'dsh-request-scope-'));
const cwd = join(root, 'workspace');
const model = 'capture-model';
const route = 'capture-local';
const ordinary = 'ORDINARY_SYNTHETIC_PROBE';
const panel = 'PANEL_SYNTHETIC_PROBE';
const marker = 'SYNTHETIC_PAGE_CONTEXT_MARKER';
const paths = { read: '/a/', next: '/b/' };
let modelRecords = [], phase = '', base;

const ok = (res, value) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
const listen = (server) => new Promise((res, rej) => {
  server.once('error', rej);
  server.listen(0, '127.0.0.1', () => res(server.address().port));
});
const freePort = async () => {
  const server = createServer();
  const port = await listen(server);
  await new Promise(done => server.close(done));
  return port;
};
const wait = ms => new Promise(done => setTimeout(done, ms));
async function until(test, label, ms = 35_000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const value = await test(); if (value) return value; }
    catch (error) { last = error; }
    await wait(150);
  }
  throw new Error(`${label} did not settle${last ? `: ${last.message}` : ''}`);
}
function completion(res, action, serial) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = (choices, usage) => res.write(`data: ${JSON.stringify({ id: `capture-${serial}`, object: 'chat.completion.chunk', model,
    created: 1710000000, choices, ...(usage ? { usage } : {}) })}\n\n`);
  chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
  chunk([{ index: 0, delta: action ? { tool_calls: [{ index: 0, id: `call_${serial}`, type: 'function', function: {
    name: action[0], arguments: JSON.stringify(action[1]),
  } }] } : { content: 'synthetic OK' }, finish_reason: null }]);
  chunk([{ index: 0, delta: {}, finish_reason: action ? 'tool_calls' : 'stop' }]);
  // Deliberate constant used to validate usage decoding, NEVER a real token count.
  chunk([], { prompt_tokens: 1000, completion_tokens: 3, total_tokens: 1003 });
  res.end('data: [DONE]\n\n');
}
function captureBody(body, wireBytes) {
  const system = body.messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => m.content);
  const systemText = system.map(content => typeof content === 'string' ? content : JSON.stringify(content)).join('\n');
  const pageText = systemText.match(/<page_context tab=[\s\S]*?<\/page_context>/)?.[0] ?? '';
  const browserGuidance = systemText.split('You are DSH in Chrome:')[1]?.split(/\n(?:<page_context tab=|# DSH in Chrome Page)/)[0] ?? '';
  const decoder = new TextEncoder();
  const measure = v => decoder.encode(v).length;
  const messageBytesByRole = Object.fromEntries([...new Set(body.messages.map(m => m.role))].map(role =>
    [role, measure(JSON.stringify(body.messages.filter(m => m.role === role)))]));
  const toolResultContentBytes = body.messages.filter(m => m.role === 'tool').reduce((sum, m) =>
    sum + measure(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)), 0);
  const toolNames = (body.tools ?? []).map(t => t.function?.name ?? t.name).sort();
  const systemJson = JSON.stringify(system), toolJson = JSON.stringify(body.tools ?? []);
  const input = JSON.stringify({ messages: body.messages, tools: body.tools ?? [] });
  const byteLength = s => Buffer.byteLength(s, 'utf8');
  const has = (s, re) => re.test(s);
  return { phase, wireBytes, bytes: byteLength(input), systemBytes: byteLength(systemJson), toolBytes: byteLength(toolJson),
    messageBytesByRole, nonSystemHistoryBytes: byteLength(JSON.stringify(body.messages.filter(m => !['system', 'developer'].includes(m.role)))),
    toolResultContentBytes, pageContextTextBytes: byteLength(pageText), browserGuidanceTextBytes: browserGuidance ? byteLength('You are DSH in Chrome:' + browserGuidance.trimEnd()) : 0,
    wireDensityEstimatedTokens: Math.ceil(input.length / 4), toolDensityEstimatedTokens: Math.ceil(toolJson.length / 4),
    toolNames, systemHasPage: has(systemJson, /<page_context tab=/), systemHasGuide: systemJson.includes('You are DSH in Chrome:'),
    systemHasMarker: systemJson.includes(marker),
    generalSentinels: Object.fromEntries(['Start independent delegations with', 'The agent integrating the work must review the final diff',
      'Use the read tool', 'Use the workflow tool', 'Only create or modify scheduled tasks', 'Current working directory'].map(s => [s, systemJson.includes(s)])),
    toolResults: body.messages.filter(m => m.role === 'tool').map(m => String(m.content)),
    input, systemJson, toolJson };
}
const server = createServer(async (req, res) => {
  try {
    if (req.url === paths.read) {
      res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
      res.end(`<title>Scope fixture</title><main><p id="marker">${marker}</p><button id="probe" onclick="document.getElementById('result').textContent='SYNTHETIC_CLICK_VERIFIED'">Probe</button><p id="result"></p></main>`);
      return;
    }
    if (req.url === paths.next) {
      res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' });
      res.end('<title>Scope fixture second</title><p>SYNTHETIC_NAV_VERIFIED</p>');
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') return ok(res, { object: 'list', data: [{ id: model, object: 'model' }] });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    // Validate the synthetic key, but never store or print any HTTP headers.
    if (req.headers.authorization !== 'Bearer dsh-scope-synthetic-key') { res.writeHead(401); res.end(); return; }
    const buffers = [];
    let bytes = 0;
    for await (const chunk of req) { buffers.push(chunk); bytes += chunk.length; assert(bytes < 2_000_000, 'Synthetic request exceeded bound'); }
    const body = JSON.parse(Buffer.concat(buffers, bytes).toString('utf8'));
    assert.equal(body.model, model);
    const record = captureBody(body, bytes);
    modelRecords.push(record);
    const actions = [['browser_read', { selector: '#marker', maxChars: 200 }],
      ['browser_click', { selector: '#probe', verify: { text: 'SYNTHETIC_CLICK_VERIFIED' } }],
      ['browser_navigate', { url: base + paths.next, waitFor: { text: 'SYNTHETIC_NAV_VERIFIED' } }]];
    const steps = modelRecords.filter(item => item.phase === phase).length;
    completion(res, phase === 'panel' ? actions[steps - 1] : undefined, modelRecords.length);
  } catch (error) { console.error('Synthetic receiver failure:', error.message); res.writeHead(500); res.end(); }
});

// Test-only Host plugin uses the same DSH controller as a normal Web GUI prompt
// but does not touch the user's Web GUI. Exposed only on a new loopback port.
const ordinaryIngress = `import { createServer } from 'node:http';
export const name = 'scope-test-ordinary';
export const inject = ['sessionController'];
export function apply(ctx, config) {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/ordinary' || request.headers['x-scope-test'] !== config.key) {
        response.writeHead(404); response.end(); return;
      }
      let raw = ''; for await (const part of request) { raw += part; if (raw.length > 2048) throw new Error('too large'); }
      const { sessionId, requestId, text } = JSON.parse(raw);
      const { accepted } = await ctx.sessionController.prompt({ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(5000));
      response.writeHead(accepted ? 200 : 409); response.end();
    } catch (error) { response.writeHead(500); response.end(String(error?.message ?? error)); }
  });
  server.listen(config.port, '127.0.0.1');
  ctx.effect(() => () => server.close());
}
`;

async function run(label, pluginSource) {
  const home = join(root, label), bundle = join(home, 'bundle');
  await mkdir(bundle, { recursive: true });
  await cp(join(repo, 'extension'), join(bundle, 'extension'), { recursive: true });
  await copyFile(join(repo, 'package.json'), join(bundle, 'package.json'));
  // Baseline linked bundle resolves the same Host-owned packages as the CLI.
  const cliPackage = fileURLToPath(new URL('../', pathToFileURL(DSH_TEST_CLI)));
  await symlink(join(cliPackage, 'node_modules'), join(bundle, 'node_modules'), 'junction');
  const plugin = join(bundle, 'index.js'), ingress = join(bundle, 'ordinary.mjs'), overlay = join(home, 'overlay.yml');
  await writeFile(plugin, pluginSource);
  await writeFile(ingress, ordinaryIngress);
  const [webPort, bridgePort, ordinaryPort] = [await freePort(), await freePort(), await freePort()];
  const key = randomUUID();
  await writeFile(overlay, `- id: agent-default-model
  config: { provider: ${route}, model: ${model} }
- id: deepseek-account
  disabled: true
- id: llm-deepseek
  disabled: true
- id: session-title-llm
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: plugin-package-inventory-deepseek
  disabled: true
- id: llm-pi-ai
  config:
    providers:
      ${route}:
        api: openai-completions
        baseURL: ${base}/v1
        apiKeyEnv: SCOPE_TEST_KEY
        models:
          - id: ${model}
            name: Local capture
            contextWindow: 65536
            maxTokens: 1024
- id: web-runtime
  config: { printUrl: false, openBrowser: false }
- insert:
    - id: browser-control
      name: ${JSON.stringify(pathToFileURL(plugin).href)}
      config: { port: ${bridgePort} }
    - id: scope-test-ordinary
      name: ${JSON.stringify(pathToFileURL(ingress).href)}
      config: { port: ${ordinaryPort}, key: ${key} }
`);
  // Explicit allowlist: no provider keys, proxy URLs, app sessions, or existing profile variables.
  const keep = /^(Path|SystemRoot|windir|ComSpec|PATHEXT|SystemDrive|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), SCOPE_TEST_KEY: 'dsh-scope-synthetic-key', DSH_PERMISSION_MODE: 'read-only' });
  const host = spawn(process.execPath, [DSH_TEST_CLI, 'chrome-scope-probe', '--from-default-profile', 'web', '--patch', overlay,
    '--no-open', '--host', '127.0.0.1', '--port', String(webPort)], { cwd, env, windowsHide: true });
  const exited = new Promise(done => { host.on('exit', done); host.on('error', done); });
  let hostLog = '';
  for (const pipe of [host.stdout, host.stderr]) pipe.on('data', part => { hostLog = (hostLog + part).slice(-10_000); });
  let context, bridgeToken;
  try {
    const bridge = JSON.parse(await until(async () => {
      if (host.exitCode !== null) throw new Error(`scratch CLI exited ${host.exitCode}`);
      return readFile(join(home, 'browser-bridge.json'), 'utf8');
    }, `${label} pairing file`, 90_000));
    bridgeToken = bridge.token;
    assert.equal(bridge.origin, `http://127.0.0.1:${bridgePort}`);
    const sessionList = async () => {
      const response = await fetch(`${bridge.origin}/api/dsh/browser-control/sessions`, { headers: { 'x-dsh-token': bridge.token }, signal: AbortSignal.timeout(8000) });
      return (await response.json()).sessions;
    };
    const extension = join(bundle, 'extension');
    context = await chromium.launchPersistentContext(join(home, 'chrome'), { executablePath: DSH_TEST_CHROME, headless: false,
      env, viewport: null, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-first-run', '--window-size=1280,900'] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 12_000 });
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().name), 'DSH in Chrome');
    const origin = worker.url().split('/').slice(0, 3).join('/');
    const panelUrl = origin + '/sidepanel.html';
    const target = context.pages()[0] ?? await context.newPage();
    await target.goto(base + paths.read);
    const helper = await context.newPage();
    await helper.goto(panelUrl);
    await helper.evaluate(async fixtureUrl => {
      const [tab] = await chrome.tabs.query({ url: fixtureUrl });
      await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true });
      const button = document.createElement('button');
      button.textContent = 'Open docked test panel';
      button.onclick = () => chrome.sidePanel.open({ windowId: tab.windowId }).then(() => {
        button.dataset.opened = 'true';
      }, error => { button.dataset.opened = String(error?.message ?? error); });
      document.body.prepend(button);
    }, base + paths.read);
    const opener = helper.getByRole('button', { name: 'Open docked test panel' });
    await opener.click();
    const opened = await until(() => opener.getAttribute('data-opened'), 'Chrome sidePanel.open result');
    assert.equal(opened, 'true');
    const cdp = await context.newCDPSession(target);
    const helperCdp = await context.newCDPSession(helper);
    const { targetInfo: helperInfo } = await helperCdp.send('Target.getTargetInfo');
    const docked = await until(async () => (await cdp.send('Target.getTargets')).targetInfos.find(t =>
      t.url === panelUrl && t.targetId !== helperInfo.targetId), 'actual docked side panel');
    await helper.close();
    await target.bringToFront();
    const { sessionId: cdpId } = await cdp.send('Target.attachToTarget', { targetId: docked.targetId, flatten: false });
    let id = 0;
    const pending = new Map();
    cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
      if (sessionId !== cdpId) return;
      const data = JSON.parse(message);
      pending.get(data.id)?.(data);
    });
    async function evalPanel(fn, arg = null) {
      const requestId = ++id;
      let timer;
      const reply = new Promise((done, reject) => {
        timer = setTimeout(() => reject(new Error('CDP panel evaluation timed out')), 5000);
        pending.set(requestId, done);
      });
      try {
        await cdp.send('Target.sendMessageToTarget', { sessionId: cdpId, message: JSON.stringify({ id: requestId,
          method: 'Runtime.evaluate', params: { expression: `(${fn})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true } }) });
        const result = await reply;
        assert(!result.error && !result.result?.exceptionDetails, 'Panel evaluation failed');
        return result.result.result.value;
      } finally { clearTimeout(timer); pending.delete(requestId); }
    }
    await until(() => evalPanel(() => !!document.getElementById('save')), 'panel controls');
    await evalPanel(({ origin, token }) => {
      document.getElementById('origin').value = origin;
      document.getElementById('token').value = token;
      document.getElementById('save').click();
    }, bridge);
    await until(() => evalPanel(() => document.getElementById('statusText').textContent.toLowerCase() === 'connected'), 'pairing');
    await until(() => evalPanel(() => {
      const select = document.getElementById('target');
      const option = Array.from(select.options).find(item => item.textContent.includes('Scope fixture'));
      if (!option || option.disabled || select.disabled) return false;
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }), 'fixture selection');
    await until(() => evalPanel(url => document.getElementById('targetStatus').title === url, base + paths.read), 'fixture pin');
    await until(() => evalPanel(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === 'New DSH conversation');
      if (!btn || btn.disabled) return false;
      btn.click(); return true;
    }), 'new scratch conversation');
    const sessionId = await until(() => evalPanel(() => document.getElementById('session').value), 'scratch conversation id');
    await until(async () => (await sessionList())?.some(s => s.id === sessionId && s.selection?.provider === route && s.selection?.model === model), 'scratch synthetic-only route');
    async function sendOrdinary(label, text) {
      phase = label;
      const response = await fetch(`http://127.0.0.1:${ordinaryPort}/ordinary`, { method: 'POST', headers: { 'x-scope-test': key, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, requestId: randomUUID(), text }), signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 200, await response.text());
      await until(async () => modelRecords.some(r => r.phase === label) && (await sessionList())?.some(s => s.id === sessionId && !s.busy), label);
    }
    modelRecords = [];
    await sendOrdinary('ordinary', ordinary);
    phase = 'panel';
    await until(() => evalPanel(text => {
      const field = document.getElementById('input');
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      const send = document.getElementById('send');
      if (send.disabled) return false;
      send.click(); return true;
    }, panel), 'panel send');
    await until(async () => modelRecords.filter(r => r.phase === 'panel').length >= 4 && (await sessionList())?.some(s => s.id === sessionId && !s.busy), 'panel tool sequence', 90_000);
    assert.equal(new URL(target.url()).pathname, paths.next);
    assert.equal(await target.locator('p').textContent(), 'SYNTHETIC_NAV_VERIFIED');
    const requests = modelRecords;
    const panelRequests = requests.filter(r => r.phase === 'panel');
    assert.equal(panelRequests.length, 4);
    assert(panelRequests[0].systemHasPage && panelRequests[0].systemHasGuide && panelRequests[0].systemHasMarker);
    assert(panelRequests[0].input.includes(ordinary) && panelRequests[0].input.includes(panel), 'Must use the same conversation history.');
    const results = panelRequests.at(-1).toolResults.join('\n');
    for (const value of [marker, 'SYNTHETIC_CLICK_VERIFIED', 'SYNTHETIC_NAV_VERIFIED']) assert(results.includes(value), `Missing panel tool evidence: ${value}`);
    await sendOrdinary('ordinary-after-panel', 'ORDINARY_AFTER_PANEL_SYNTHETIC_PROBE');
    console.log(`${label}: ${requests.length} synthetic model captures, docked panel read/click/navigation independently verified`);
    return { requests, hostLog };
  } catch (error) {
    // Errors should not echo request bodies or pairing material; drop tokenized links as a precaution.
    const scrub = text => [bridgeToken, key, 'dsh-scope-synthetic-key'].filter(Boolean).reduce((value, token) => value.replaceAll(token, '[redacted]'), text)
      .replace(/https?:\/\/[^\s]*\?[^\s]+/g, '[redacted URL]');
    const redacted = scrub(hostLog);
    console.error(`${label} stopped: ${scrub(error.message)}\n${redacted}`);
    if (!redacted.trim()) console.error('Scratch output entries:', await readdir(home).catch(() => []), 'CLI status:', host.exitCode, 'listeners:', await Promise.all([webPort, ordinaryPort].map(p => fetch(`http://127.0.0.1:${p}/`, { signal: AbortSignal.timeout(1000) }).then(r => r.status).catch(() => null))));
    throw error;
  } finally {
    await context?.close();
    host.kill();
    await exited;
  }
}

try {
  await mkdir(cwd);
  base = 'http://127.0.0.1:' + await listen(server);
  const baselineSource = execFileSync('git', ['show', `${before}:index.js`], { cwd: repo, encoding: 'utf8' });
  const [a, b] = [await run('before', baselineSource), await run('after', await readFile(resolve(candidate), 'utf8'))];
  const [ordinaryA, ordinaryB] = [a, b].map(run => run.requests.find(r => r.phase === 'ordinary'));
  const [panelA, panelB] = [a, b].map(run => run.requests.filter(r => r.phase === 'panel'));
  const [restoredA, restoredB] = [a, b].map(run => run.requests.find(r => r.phase === 'ordinary-after-panel'));
  const safe = ({ input, toolResults, systemJson, toolJson, toolNames, ...fields }) => ({ ...fields, toolCount: toolNames.length,
    browserToolCount: toolNames.filter(x => x.startsWith('browser_')).length });
  console.log(JSON.stringify({ units: 'UTF-8 bytes of exact parsed wire sections; token estimate = ceil(serialized UTF-16 length / 4), fixed fake usage is not a token count',
    ordinary: { before: safe(ordinaryA), after: safe(ordinaryB) },
    firstPanel: { before: { ...safe(panelA[0]), toolNames: panelA[0].toolNames }, after: { ...safe(panelB[0]), toolNames: panelB[0].toolNames } },
    finalPanel: { before: safe(panelA.at(-1)), after: safe(panelB.at(-1)) },
    ordinaryAfterPanel: { before: safe(restoredA), after: safe(restoredB) },
    panelToolCounts: { before: panelA.map(x => x.toolNames.length), after: panelB.map(x => x.toolNames.length) } }, null, 2));
  assert.deepEqual(ordinaryB.toolNames, ordinaryA.toolNames, 'Ordinary tool schemas changed');
  assert.equal(ordinaryB.toolJson, ordinaryA.toolJson, 'Ordinary schema serialization changed');
  assert.deepEqual(ordinaryB.generalSentinels, ordinaryA.generalSentinels, 'Ordinary general sentinels changed');
  assert.equal(restoredB.toolJson, restoredA.toolJson, 'Ordinary schema serialization did not restore after the panel turn');
  assert.deepEqual(restoredB.generalSentinels, restoredA.generalSentinels, 'Ordinary guidance did not restore after the panel turn');
  assert(!restoredB.systemHasPage && !restoredB.systemHasGuide, 'Transient panel system prompt leaked into the ordinary turn');
  assert(panelA[0].toolNames.length > browserTools.length, 'Baseline did not advertise the general tools');
  const knownGeneral = Object.entries(ordinaryA.generalSentinels).filter(([, present]) => present).map(([sentinel]) => sentinel);
  assert(knownGeneral.includes('Start independent delegations with'), 'Positive control: ordinary delegation guidance missing');
  for (const request of panelB) {
    assert.deepEqual(request.toolNames, browserTools, 'Panel must advertise exactly the browser tools on every step');
    for (const sentinel of knownGeneral) assert(!request.generalSentinels[sentinel], `Panel system prompt leaked: ${sentinel}`);
  }
} finally {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 });
}
