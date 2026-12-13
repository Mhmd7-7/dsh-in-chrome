import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const source = async (path) => (await readFile(new URL(path, import.meta.url), 'utf8')).replace(/^export /gm, '');
const overlaySource = await source('../extension/work-overlay.js');
const domSource = await source('../extension/worker/dom-scripts.js');

function style() {
  const values = new Map();
  return {
    values,
    setProperty: (name, value) => values.set(name, value),
    getPropertyValue: (name) => values.get(name) ?? '',
    removeProperty: (name) => values.delete(name),
  };
}

// Just enough DOM for the overlay: elements, one closed shadow root, timers.
function page({ language = 'en-US', send = async () => ({ ok: true }) } = {}) {
  const made = [];
  const sent = [];
  const timers = new Map();
  let nextTimer = 1;
  const element = (tag) => {
    const node = {
      tag, children: [], attributes: {}, dataset: {}, listeners: {}, style: style(), isConnected: false, textContent: '',
      setAttribute(name, value) { this.attributes[name] = String(value); },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) {
          this.children.push(child);
          if (typeof child === 'object') child.isConnected = true;
        }
      },
      attachShadow() { return (this.root = element('#shadow')); },
      addEventListener(type, listener) { this.listeners[type] = listener; },
      remove() { this.isConnected = false; },
    };
    made.push(node);
    return node;
  };
  const context = {
    navigator: { language },
    CSSStyleSheet: class { replaceSync() {} },
    document: { documentElement: element('html'), createElement: element },
    chrome: { runtime: { sendMessage: (message) => { sent.push(message); return send(message); } } },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (callback) => callback(),
    setTimeout: (callback, ms) => { timers.set(nextTimer, { callback, ms }); return nextTimer++; },
    clearTimeout: (id) => timers.delete(id),
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(overlaySource, context);
  const host = () => made.filter((node) => node.attributes['data-dsh-browser-overlay'] === 'work' && node.isConnected);
  const find = (match) => made.filter(match).at(-1);
  return {
    context, sent, host, made,
    run: (args) => context.pageWorkOverlay(args),
    text: () => find((node) => node.className === 'text').textContent,
    frame: () => find((node) => node.className === 'frame'),
    stop: () => find((node) => node.tag === 'button'),
    expire: (ms) => { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.callback(); } },
  };
}

test('the frame says DeepSeek is working here, is mounted once, and does not linger', () => {
  const view = page();
  view.run({ show: 'working' });
  view.run({ show: 'working' });
  assert.equal(view.host().length, 1);
  assert.equal(view.host()[0].style.values.get('pointer-events'), 'none');
  assert.equal(view.text(), 'DeepSeek is working here');
  view.run({ show: 'approval' });
  assert.equal(view.text(), 'DeepSeek needs your approval in DSH');
  assert.equal(view.frame().dataset.state, 'approval');
  view.expire(70_000);
  assert.equal(view.host().length, 0);

  const arabic = page({ language: 'ar' });
  arabic.run({ show: 'working' });
  assert.equal(arabic.text(), 'DeepSeek يعمل هنا');
  arabic.run({ remove: true });
  assert.equal(arabic.host().length, 0);
  // Nothing is mounted just to hide or step aside.
  assert.equal(arabic.run({ pass: true }).shown, false);
  assert.equal(arabic.host().length, 0);
});

test('the overlay hides for screenshots and steps aside for agent input, then comes back', async () => {
  const view = page();
  view.run({ show: 'working' });
  const host = view.host()[0];
  await view.run({ hidden: true });
  assert.equal(host.style.values.get('visibility'), 'hidden');
  view.run({ hidden: false });
  assert.equal(host.style.values.has('visibility'), false);
  view.run({ pass: true });
  assert.equal(view.stop().style.values.get('pointer-events'), 'none');
  view.run({ pass: false });
  assert.equal(view.stop().style.values.has('pointer-events'), false);
});

test('Stop needs a real click and only reports what DSH confirms', async () => {
  let answer = { ok: false };
  const view = page({ send: async () => answer });
  view.run({ show: 'working' });
  const click = (isTrusted) => view.stop().listeners.click({ isTrusted, stopPropagation() {} });
  await click(false);
  assert.equal(view.sent.length, 0);
  await click(true);
  assert.equal(view.sent[0].type, 'dsh-stop-work');
  assert.match(view.text(), /not confirmed/);
  assert.equal(view.stop().attributes['aria-disabled'], undefined);
  answer = { ok: true };
  await click(true);
  assert.match(view.text(), /^Stopping…/);
  // A later refresh must not claim the stop never happened.
  view.run({ show: 'working' });
  assert.match(view.text(), /^Stopping…/);
  await click(true);
  assert.equal(view.sent.length, 2);
});

test('hit testing looks past the Stop button and restores it', () => {
  const view = page();
  view.run({ show: 'working' });
  const target = { closest: () => null, getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }) };
  let during;
  view.context.document.elementFromPoint = () => {
    during = view.stop().style.getPropertyValue('pointer-events');
    return target;
  };
  vm.runInContext(domSource, view.context);
  assert.ok(view.context.pageCoordinateHit({ x: 5, y: 5 }));
  assert.equal(during, 'none');
  assert.equal(view.stop().style.getPropertyValue('pointer-events'), '');
});
