// Opt-in real Chromium test of the page-side renderer. No DSH or browser input bridge.
// DSH_TEST_PLAYWRIGHT and DSH_TEST_CHROME are the same as browser-workflow-live.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pageActivity } from '../extension/activity.js';

const { chromium } = createRequire(import.meta.url)(process.env.DSH_TEST_PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.DSH_TEST_CHROME || undefined });
const key = 'dsh.browser-control.page-activity';
const fixture = `<!doctype html><style>
  * { all: unset !important; }
  html, body { display: block !important; }
  #panel { display: block !important; position: fixed !important; inset: 0 !important;
    z-index: 2147483647 !important; background: #141922 !important; pointer-events: auto !important; }
  #target, #field { display: block !important; position: absolute !important; width: 140px !important;
    height: 40px !important; left: 100px !important; top: 80px !important;
    background: #fff !important; pointer-events: auto !important; }
  #field { top: 180px !important; }
</style><div id="panel"><button id="target">Click</button><input id="field" aria-label="Field"></div>`;
try {
  const page = await browser.newPage({ viewport: { width: 600, height: 420 }, locale: 'ar', reducedMotion: 'no-preference' });
  await page.setContent(fixture);
  const sprites = {};
  for (const theme of ['orange', 'blue']) {
    const png = await readFile(new URL(`../extension/cursors/plane-${theme}.png`, import.meta.url));
    sprites[theme] = `data:image/png;base64,${png.toString('base64')}`;
  }
  const show = (cursor, theme = 'orange') => page.evaluate(pageActivity, {
    cursor, cursorDurationMs: 0, cursorTheme: theme, cursorImage: sprites[theme],
  });
  const clear = () => page.evaluate(pageActivity, { clearCursor: true });
  const point = { x: 120, y: 96 };
  // A fixture-only visibility probe: compare actual pixels around the arrow, not just CSS declarations.
  async function pixel(x, y) {
    const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
    return await page.evaluate(async (url) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    }, `data:image/png;base64,${png.toString('base64')}`);
  }
  assert.deepEqual(await pixel(127, 106), [255, 255, 255, 255]);
  await show(point);
  const decodeSprite = () => page.evaluate(key => globalThis[Symbol.for(key)].cursor.art.decode(), key);
  await decodeSprite();
  const [r, g, b] = await pixel(127, 105);
  assert.ok(r > 200 && g > 65 && b < 65, 'orange plane is visible over the light button');
  await show({ x: 280, y: 130, awaitArrival: true }, 'blue');
  await decodeSprite();
  const blue = await pixel(287, 139);
  assert.ok(blue[0] < 65 && blue[2] > 200, 'blue plane is visible over the dark page');
  const info = await page.evaluate(({ key, x, y }) => {
    const { host, anchor, label } = globalThis[Symbol.for(key)].cursor;
    const css = getComputedStyle(host);
    return { closed: host.shadowRoot === null, hidden: host.getAttribute('aria-hidden'), inert: host.inert,
      fixed: css.position, z: css.zIndex, hit: document.elementFromPoint(x, y).id, focus: document.activeElement.tagName,
      pointer: [host, ...anchor.getRootNode().querySelectorAll('*')].every(node => getComputedStyle(node).pointerEvents === 'none'),
      label: label.textContent };
  }, { key, ...point });
  assert.deepEqual(info, { closed: true, hidden: 'true', inert: true, fixed: 'fixed', z: '2147483647',
    hit: 'target', focus: 'BODY', pointer: true, label: 'مؤشر الذكاء' });
  console.log('PASS  pixels over light and dark surfaces under hostile CSS; inert, untargetable closed layer');

  const state = async () => await page.evaluate(key => {
    const { anchor, badge, label, travel, effects } = globalThis[Symbol.for(key)].cursor;
    return { color: getComputedStyle(anchor.querySelector('.brand')).color, opacity: getComputedStyle(anchor).opacity, mode: anchor.dataset.state,
      badgeHidden: getComputedStyle(badge).display === 'none', label: label.textContent,
      transform: anchor.style.transform, traveling: Boolean(travel),
      feedback: [...effects.children].map(node => ({ kind: node.className, transform: node.style.transform,
        timing: node.getAnimations()[0]?.effect.getTiming() })), direction: anchor.querySelector('.direction')?.textContent };
  }, key);
  await page.evaluate(({ key, source, point }) => {
    // Drive the serializable injection function in the same renderer task to observe the pending animation.
    const render = (0, eval)(`(${source})`);
    const arrival = render({ cursor: { ...point, kind: 'click', count: 3, awaitArrival: true }, cursorDurationMs: 0 });
    const entry = globalThis[Symbol.for(key)].cursor;
    globalThis.__arrival = arrival;
    globalThis.__travel = { pending: arrival instanceof Promise, timing: entry.travel.animation.effect.getTiming(),
      feedbackBeforeArrival: entry.effects.childElementCount };
  }, { key, source: pageActivity.toString(), point });
  const travel = await page.evaluate(() => globalThis.__travel);
  assert.equal(travel.pending, true);
  assert.equal(travel.timing.duration, 120);
  assert.equal(travel.timing.easing, 'cubic-bezier(0.2, 0.75, 0.25, 1)');
  assert.equal(travel.feedbackBeforeArrival, 0);
  assert.deepEqual(await page.evaluate(() => globalThis.__arrival), { cursorShown: true, arrived: true });
  const click = await state();
  assert.equal(click.label, 'ينقر');
  assert.equal(click.transform, 'translate3d(120px, 96px, 0px)');
  assert.equal(click.traveling, false);
  assert.deepEqual(click.feedback.map(({ kind, timing }) => [kind, timing.delay]),
    [['effect ripple', 0], ['effect ripple', 105], ['effect ripple', 210]]);
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, point);
  assert.equal(hit, 'target');
  await page.evaluate(() => document.querySelector('#target').addEventListener('click', event => {
    if (event.isTrusted) event.currentTarget.dataset.clicked = 'true';
  }, { once: true }));
  await page.mouse.click(point.x, point.y);
  assert.equal(await page.locator('#target').getAttribute('data-clicked'), 'true');
  await page.evaluate(() => document.activeElement.blur());
  await clear();
  await show(point);
  const double = await show({ ...point, kind: 'click', count: 2, awaitArrival: true });
  assert.deepEqual(double, { cursorShown: true, arrived: true });
  assert.deepEqual((await state()).feedback.map(({ timing }) => timing.delay), [0, 105]);
  await page.waitForFunction(key => !globalThis[Symbol.for(key)].cursor.effects.childElementCount, key);
  console.log('PASS  eased arrival precedes feedback; 2/3 pulses are staggered; hit still resolves to the button');

  assert.equal((await show({ x: 300, y: 260, kind: 'drag', from: point, awaitArrival: true })).arrived, true);
  const drag = await state();
  assert.equal(drag.feedback[0].kind, 'effect trail');
  assert.match(drag.feedback[0].transform, /^translate3d\(120px, 96px, 0px\) translateY\(-2px\) rotate\(/);
  await page.waitForFunction(key => !globalThis[Symbol.for(key)].cursor.effects.childElementCount, key);
  await show({ kind: 'scroll', direction: 'up' });
  assert.equal((await state()).direction, '↑');
  const startScroll = await page.evaluate(() => {
    const rail = document.createElement('div');
    rail.style.setProperty('display', 'block', 'important');
    rail.style.setProperty('height', '1600px', 'important');
    document.body.append(rail);
    globalThis.scrollTo(0, 300);
    return scrollY;
  });
  assert.equal(startScroll, 300);
  assert.equal((await state()).transform, 'translate3d(300px, 260px, 0px)');
  await show({ x: 160, y: 198, kind: 'type', awaitArrival: true, rect: { x: 100, y: 180, width: 140, height: 40 } });
  assert.ok((await state()).feedback.some(({ kind, transform }) => kind === 'effect glow' && transform === 'translate3d(100px, 180px, 0px)'));
  const colors = {};
  for (const mode of ['active', 'idle', 'waiting', 'error']) {
    await show({ state: mode, label: false });
    const observed = await state();
    assert.equal(observed.mode, mode);
    assert.equal(observed.badgeHidden, true);
    colors[mode] = observed.color;
    assert.equal(Number(observed.opacity), mode === 'idle' ? 0.8 : 1);
  }
  assert.equal(new Set([colors.active, colors.waiting, colors.error]).size, 3);
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY');
  console.log('PASS  drag trail, direction and scroll stability, input glow, four states and optional badge');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page.evaluate(({ source, key, point }) => {
    const result = (0, eval)(`(${source})`)({ cursor: { ...point, kind: 'click', awaitArrival: true }, cursorDurationMs: 0 });
    const { travel, effects } = globalThis[Symbol.for(key)].cursor;
    const frames = effects.lastElementChild.getAnimations()[0].effect.getKeyframes();
    return { result, waited: result instanceof Promise, traveled: Boolean(travel), scale: frames.map(frame => frame.scale) };
  }, { source: pageActivity.toString(), key, point });
  assert.deepEqual(reduced, { result: { cursorShown: true, arrived: true }, waited: false, traveled: false, scale: ['0.8', '0.8'] });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const bounded = await page.evaluate(async ({ key, source }) => {
    const render = (0, eval)(`(${source})`);
    const pending = render({ cursor: { x: 275, y: 205, awaitArrival: true }, cursorDurationMs: 0 });
    const { cursor } = globalThis[Symbol.for(key)];
    cursor.travel.animation.pause();
    const result = await pending;
    return { ...result, traveling: Boolean(cursor.travel), transform: cursor.anchor.style.transform };
  }, { source: pageActivity.toString(), key });
  assert.deepEqual(bounded, { cursorShown: true, arrived: false, traveling: false, transform: 'translate3d(275px, 205px, 0px)' });
  const cancelled = await page.evaluate(async ({ key, source }) => {
    const render = (0, eval)(`(${source})`);
    const pending = render({ cursor: { x: 260, y: 320, awaitArrival: true }, cursorDurationMs: 0 });
    const { cursor } = globalThis[Symbol.for(key)];
    render({ clearCursor: true });
    const result = await pending;
    return { ...result, activeAnimations: cursor.anchor.getAnimations({ subtree: true }).length,
      feedback: cursor.feedback.size, waiting: Boolean(cursor.travel), watch: Boolean(globalThis[Symbol.for(key)].pagehide) };
  }, { source: pageActivity.toString(), key });
  assert.deepEqual(cancelled, { cursorShown: false, arrived: false, activeAnimations: 0, feedback: 0, waiting: false, watch: false });
  await show(point);
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await page.locator('[data-dsh-browser-overlay]').count(), 0);
  console.log('PASS  reduced motion is immediate; clear cancels pending travel and effects; pagehide removes the layer');
} finally {
  await browser.close();
}
