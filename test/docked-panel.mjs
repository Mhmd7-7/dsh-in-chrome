// Chrome exposes a native side panel as its own target, outside Playwright's tab list.
// Use this only with the disposable extension profiles created by the test runners.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function openDockedPanel(target, helper, cdp) {
  const panelUrl = helper.url();
  await helper.bringToFront();
  // The helper supplies a real user gesture without modifying the docked UI.
  await helper.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.sidePanel.setOptions({ tabId: tab.id, path: 'sidepanel.html', enabled: true });
    const button = document.createElement('button');
    button.textContent = 'Open docked panel for test';
    button.onclick = () => chrome.sidePanel.open({ tabId: tab.id }).then(
      () => { button.dataset.opened = 'true'; },
      err => { button.dataset.opened = String(err.message); },
    );
    document.body.prepend(button);
  }, target.url());
  const opener = helper.getByRole('button', { name: 'Open docked panel for test' });
  await opener.click({ timeout: 5_000 });
  await helper.waitForFunction(() => document.querySelector('button[data-opened]'), null, { timeout: 5_000 });
  assert.equal(await opener.getAttribute('data-opened'), 'true');
  await helper.close();
  await target.bringToFront();

  const end = Date.now() + 6_000;
  let docked;
  do {
    const { targetInfos } = await cdp.send('Target.getTargets');
    docked = targetInfos.find(info => info.url === panelUrl);
    if (!docked) await delay(50);
  } while (!docked && Date.now() < end);
  assert(docked, 'Chrome did not expose a docked side panel.');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: docked.targetId, flatten: false });
  let seq = 0;
  async function send(method, params) {
    const id = ++seq;
    let timer, receive;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Docked panel timed out on ' + method)), 7_000);
        receive = event => {
          if (event.sessionId !== sessionId) return;
          const reply = JSON.parse(event.message);
          if (reply.id !== id) return;
          if (reply.error) reject(new Error(method + ' failed: ' + reply.error.message));
          else resolve(reply.result);
        };
        cdp.on('Target.receivedMessageFromTarget', receive);
        cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      cdp.off('Target.receivedMessageFromTarget', receive);
    }
  }
  async function evaluate(fn, arg = null) {
    const reply = await send('Runtime.evaluate', {
      expression: `(${fn})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true,
    });
    assert(!reply.exceptionDetails, reply.result?.description ?? 'Docked panel evaluation failed');
    return reply.result.value;
  }
  // The opener is already closed. Confirm this document is Chrome's side panel.
  assert.equal(await evaluate(async () => {
    const panels = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
    return panels.some(panel => panel.documentUrl === location.href);
  }), true, 'Expected a native side panel context');
  return { evaluate, send, type: docked.type };
}
