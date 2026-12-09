// Production panel HTML, CSS and modules in Chromium, with a fixture bridge and Chrome API.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.DSH_TEST_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.DSH_TEST_CHROME || undefined });
const origin = 'http://127.0.0.1:45917';
const base = '/api/dsh/browser-control/';
const models = [
  { provider: 'local', providerLabel: 'Local models', model: 'small', label: 'Small' },
  { provider: 'local', providerLabel: 'Local models', model: 'qwen', label: 'Qwen' },
];
const sessions = ['a', 'b'].map(id => ({ id, title: id.toUpperCase(), selection: models[0] }));
const asks = [];
const rows = [];
const traces = [];
let live = [];
let liveSeq = 0;
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 760 }, locale: 'ar' });
  page.setDefaultTimeout(8_000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(({ origin }) => {
    const tabs = [
      { id: 1, title: 'Start', url: 'https://one.example/', active: true },
      { id: 2, title: 'مُحاضَرة الشبكات', url: 'https://courses.example/week/1', active: false },
    ];
    let targetId = 1;
    const saved = { origin, token: 'fixture'.repeat(8), uiLang: 'ar', showThinking: true };
    const event = { addListener() {} };
    const onMessage = { addListener(handler) { window.publishActivity = activity =>
      handler({ type: 'browser-action-activity', activity }); } };
    Object.assign(globalThis.chrome ??= {}, {
      storage: { local: { get: async () => ({ ...saved }), set: async patch => Object.assign(saved, patch) }, onChanged: event },
      tabs: { query: async () => tabs.filter(t => t.active) },
      runtime: { onMessage, async sendMessage(msg) {
        if (msg.type === 'target-set') targetId = msg.tabId;
        return { ok: true, targetState: 'ready', targetTabId: targetId, tab: tabs.find(t => t.id === targetId), tabs };
      } },
    });
  }, { origin });

  await page.route(origin + '/**', async route => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith(base)) {
      if (!/^\/(sidepanel\.(html|css|js)|theme-black-blue\.css|panel\/[\w-]+\.js|icons\/[\w-]+\.png)$/.test(url.pathname)) {
        return route.fulfill({ status: 404 });
      }
      return route.fulfill({ path: fileURLToPath(new URL('../extension' + url.pathname, import.meta.url)) });
    }
    const respond = data => route.fulfill({ json: { ok: true, ...data } });
    switch (url.pathname.slice(base.length)) {
      case 'state': return respond({ connected: true, extension: { protocol: 2 }, chatEpoch: 'test', chatSeq: rows.at(-1)?.seq ?? 0 });
      case 'sessions': return respond({ models, sessions });
      case 'model': {
        const { sessionId, provider, model } = route.request().postDataJSON();
        const session = sessions.find(s => s.id === sessionId);
        session.selection = { provider, model };
        return respond({ selection: session.selection });
      }
      case 'history': return respond({ rows: [], chatEpoch: 'test' });
      case 'tasks': return respond({ tasks: [] });
      case 'events': return route.fulfill({ contentType: 'text/event-stream', body: '' });
      case 'chat': {
        const active = url.searchParams.get('sessionId') === 'a';
        return respond({ chatEpoch: 'test', live: active ? live : [], liveSeq: active ? liveSeq : 0,
          rows: active ? rows.filter(r => r.seq > Number(url.searchParams.get('after'))) : [],
          traces: active ? traces.filter(t => t.seq > Number(url.searchParams.get('traceAfter'))) : [],
          traceSeq: active ? traces.length : 0 });
      }
      case 'ask': {
        const body = route.request().postDataJSON();
        asks.push(body);
        // The Host accepted this message, but the panel never got the first receipt.
        if (asks.length === 1) return route.abort('connectionreset');
        return respond({ requestId: body.requestId, replayed: true, pending: false, screenshot: false });
      }
      default: throw new Error('Unexpected panel route ' + url.pathname);
    }
  });
  await page.goto(origin + '/sidepanel.html');
  async function pickSession(id) {
    await page.locator('#openSettings').click();
    await page.locator('#session').selectOption(id);
    await page.locator('#closeSettings').click();
  }
  await pickSession('a');
  assert.equal(await page.locator('html').getAttribute('dir'), 'rtl');
  const input = page.locator('#input');
  for (const [text, direction] of [['', 'rtl'], ['Hello', 'ltr'], ['مرحبا', 'rtl'], ['', 'rtl']]) {
    await input.fill(text);
    assert.equal(await input.evaluate(node => getComputedStyle(node).direction), direction);
  }
  await page.locator('#quickTabBtn').click();
  const tabSearch = page.getByRole('searchbox', { name: 'ابحث باسم التبويب أو الموقع' });
  assert.equal(await tabSearch.evaluate(node => getComputedStyle(node).direction), 'rtl');
  await tabSearch.fill('محاضرة courses');
  assert.equal(await page.locator('#quickTabList [role=option]').count(), 1);
  await tabSearch.press('ArrowDown');
  assert.equal(await page.locator(':focus').getAttribute('data-tab-id'), '2');
  await page.keyboard.press('Enter');
  await page.getByText('مُحاضَرة الشبكات', { exact: true }).filter({ visible: true }).first().waitFor();
  await page.locator('#quickModelBtn').click();
  const modelSearch = page.getByRole('searchbox', { name: 'ابحث باسم النموذج أو المزوّد' });
  await modelSearch.fill('unmatched model');
  assert.equal(await modelSearch.evaluate(node => getComputedStyle(node).direction), 'ltr');
  await page.getByText('لا توجد نماذج تطابق بحثك.').waitFor();
  await modelSearch.press('Escape');
  assert.equal(await page.locator(':focus').getAttribute('id'), 'quickModelBtn');
  await page.keyboard.press('Enter');
  assert.equal(await modelSearch.inputValue(), '');
  await modelSearch.fill('local qwen');
  await modelSearch.press('Enter');
  await page.waitForFunction(() => document.getElementById('summaryModelText').textContent.includes('Qwen'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await page.getByRole('button', { name: 'لخّص الصفحة' }).click();
  const prompt = await input.inputValue();
  assert.match(prompt, /^لخّص/);
  await input.press('Enter');
  await page.locator('#retrySend').waitFor();
  await pickSession('b');
  assert.equal(await page.locator('#retrySend').isVisible(), false);
  await input.press('ArrowUp');
  assert.equal(await input.inputValue(), '');
  await pickSession('a');
  assert.equal(await input.inputValue(), prompt);
  rows.push({ seq: 1, kind: 'assistant', requestId: asks[0].requestId, text: 'تم' });
  await page.locator('#log .msg.assistant').waitFor();
  await page.locator('#retrySend').click();
  await page.locator('#log .msg.user').waitFor();
  assert.equal(asks.length, 2);
  assert.equal(asks[1].requestId, asks[0].requestId);
  assert.equal(asks[1].targetTabId, 2);
  assert.equal(asks[1].sessionId, 'a');
  assert.deepEqual(await page.locator('#log .message-text').allTextContents(), [prompt, 'تم']);

  rows.push({ seq: 2, kind: 'thinking', text: 'المرحلة الأولى' });
  const summary = page.locator('#log > .thinking > summary');
  await summary.click();
  traces.push({ seq: 1, tool: 'read', summary: 'قراءة الصفحة' });
  await page.locator('#log .tool-trace').waitFor();
  await summary.focus();
  rows.push({ seq: 3, kind: 'thinking', text: 'المرحلة الثانية' });
  await page.locator('#log .thinking-step').nth(1).waitFor();
  assert.equal(await summary.count(), 1);
  assert.equal(await summary.evaluate(node => node.parentElement.open && node === document.activeElement), true);
  // Equal link labels can have different destinations in successive Markdown snapshots.
  for (const suffix of ['first', 'updated']) {
    const href = 'https://docs.example/' + suffix;
    live = [{ id: 'answer', kind: 'assistant', text: `[Docs](${href})` }];
    liveSeq++;
    await page.locator(`#log .assistant.live a[href="${href}"]`).waitFor();
  }
  await page.evaluate(() => window.publishActivity({
    active: true, tabId: 2, actionId: 'fixture-action', status: 'Opening page…',
  }));
  const stopAction = page.getByRole('button', { name: 'إيقاف الإجراء', exact: true });
  await stopAction.waitFor();
  assert.equal(await page.locator('#activityText').textContent(), 'جارٍ فتح الصفحة…');
  assert.equal(await page.locator('#stop').getAttribute('aria-label'), 'إيقاف الرد في المحادثة المحددة');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => window.publishActivity(null));
  await stopAction.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  console.log('PASS  Arabic RTL panel, keyboard pickers, isolated retry, early reply order, numbered thinking stages and action labels');
} finally {
  await browser.close();
}
