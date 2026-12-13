import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWorkTracker, describeTurn, toolDetail, turnOutcome } from '../src/host/work-status.js';
import { STRINGS } from '../extension/panel/i18n.js';
import { deriveWork, formatDuration, pickTask, workTimes } from '../extension/panel/work.js';

const NOW = 1_000_000;
const t = (key, vars = {}) => Object.entries(vars)
  .reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), STRINGS.en[key] ?? `?${key}`);
const turn = (extra = {}) => ({ phase: 'thinking', origin: 'panel', startedAt: NOW - 5_000, lastEventAt: NOW - 1_000, ...extra });
const task = (extra = {}) => ({ id: 'task_1', status: 'waiting', step: 'Lesson 1', updatedAt: NOW - 100, ...extra });
const derive = (input = {}) => deriveWork({
  t, now: NOW, paired: true, connected: true, hasConversation: true,
  snapshot: { turn: null, last: null }, ...input,
});

test('a connected bridge alone is Ready, not working', () => {
  const view = derive();
  assert.equal(view.state, 'ready');
  assert.equal(view.animate, false);
  assert.deepEqual(view.controls, {});
  assert.equal(derive({ paired: false }), null);
});

test('a running reply names its step and offers Stop response only', () => {
  const thinking = derive({ snapshot: { turn: turn() } });
  assert.equal(thinking.state, 'processing');
  assert.equal(thinking.detail, 'Processing your request');
  assert.deepEqual(thinking.controls, { stop: true });
  assert.equal(thinking.animate, true);

  const click = derive({ snapshot: { turn: turn({ phase: 'tool', tool: { name: 'browser_click', detail: 'Search' } }) } });
  assert.equal(click.state, 'action');
  assert.equal(click.detail, 'Clicking “Search”');
  assert.equal(derive({ snapshot: { turn: turn({ tool: { name: 'browser_read' } }) } }).detail, 'Reading the page');
  assert.equal(derive({ snapshot: { turn: turn({ phase: 'writing' }) } }).detail, 'Writing the reply');

  const waiting = derive({ snapshot: { turn: turn() }, action: { active: true, status: 'Waiting for navigation to finish…' } });
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.detail, 'Waiting for the page to finish loading');
});

test('an approval request asks for the user instead of looking busy', () => {
  const view = derive({ snapshot: { turn: turn({ phase: 'approval', approval: { toolName: 'browser_eval' } }) } });
  assert.equal(view.state, 'input');
  assert.equal(view.animate, false);
  assert.match(view.detail, /browser_eval.*DSH app/);
});

test('silence is mentioned but never turned into a failure', () => {
  const view = derive({ snapshot: { turn: turn({ lastEventAt: NOW - 90_000 }) } });
  assert.equal(view.state, 'processing');
  assert.match(workTimes(t, view, NOW), /No new activity for 1:30/);
});

test('a lost connection or stale updates are reported as unknown', () => {
  const lost = derive({ connected: false, connectionLost: true, sessionBusy: true, snapshot: null });
  assert.equal(lost.state, 'unknown');
  assert.match(lost.detail, /may still be running/);
  assert.equal(lost.animate, false);

  const stale = derive({ stale: true, snapshot: { turn: turn() } });
  assert.equal(stale.state, 'unknown');
  assert.equal(stale.controls.stop, true);
});

test('a finished reply does not hide a background task that is still waiting', () => {
  const view = derive({
    snapshot: { turn: null, last: { outcome: 'completed', startedAt: NOW - 9_000, at: NOW - 1_000 } },
    task: task({ waitingFor: 'the checkmark', nextCheckAt: NOW + 5_000 }),
  });
  assert.equal(view.state, 'waiting');
  assert.equal(view.detail, 'the checkmark');
  assert.deepEqual(view.controls, { pause: true, resume: false, cancel: true, checkNow: true });
  assert.equal(workTimes(t, view, NOW), 'Next check in 0:05');
});

test('a gap between browser actions of a running task is still working', () => {
  const view = derive({ task: task({ status: 'running' }) });
  assert.equal(view.state, 'processing');
  assert.equal(view.detail, 'Lesson 1');
});

test('paused tasks show Resume, and a task that needs the user asks for input', () => {
  const paused = derive({ task: task({ status: 'paused', stopReason: 'Paused by user.' }) });
  assert.equal(paused.state, 'paused');
  assert.equal(paused.controls.resume, true);
  assert.equal(paused.controls.pause, false);
  const needs = derive({ task: task({ status: 'paused', waitingForCode: 'needs_user', stopReason: 'Sign in first.' }) });
  assert.equal(needs.state, 'input');
  assert.equal(needs.detail, 'Sign in first.');
});

test('stopping stays until confirmed and never claims to undo anything', () => {
  const view = derive({ awaitingStop: true, snapshot: { turn: turn() } });
  assert.equal(view.state, 'stopping');
  assert.match(view.detail, /already performed are not undone/);
  const unconfirmed = derive({ stopUnconfirmed: true, snapshot: { turn: turn() } });
  assert.equal(unconfirmed.title, 'Stop not confirmed');
  assert.equal(unconfirmed.controls.stop, true);
});

test('completion, failure and cancellation stay visible until dismissed or old', () => {
  for (const [outcome, title] of [['completed', 'Completed'], ['failed', 'Failed'], ['cancelled', 'Stopped']]) {
    const last = { outcome, message: 'why', startedAt: NOW - 3_000, at: NOW - 2_000 };
    const view = derive({ snapshot: { turn: null, last } });
    assert.equal(view.state, outcome);
    assert.equal(view.title, title);
    assert.equal(view.controls.dismiss, true);
    assert.equal(derive({ snapshot: { turn: null, last }, dismissedOutcomeAt: last.at }).state, 'ready');
    assert.equal(derive({ snapshot: { turn: null, last }, now: NOW + 700_000 }).state, 'ready');
  }
  const failedTask = derive({ task: task({ status: 'failed', stopReason: 'Timed out' }) });
  assert.equal(failedTask.state, 'failed');
  assert.equal(failedTask.controls.resume, true);
  assert.equal(derive({ failedSend: true }).controls.retry, true);
});

test('a newer reply outranks an older finished task', () => {
  const view = derive({
    task: task({ status: 'completed', updatedAt: NOW - 60_000 }),
    snapshot: { turn: null, last: { outcome: 'failed', message: 'Boom', startedAt: NOW - 2_000, at: NOW - 1_000 } },
  });
  assert.equal(view.state, 'failed');
  assert.equal(view.detail, 'Boom');
});

test('open work is picked ahead of a newer finished task', () => {
  const done = task({ id: 'done', status: 'completed' });
  const waiting = task({ id: 'wait' });
  const needs = task({ id: 'needs', status: 'paused', waitingForCode: 'needs_user' });
  assert.equal(pickTask([done, waiting]).id, 'wait');
  assert.equal(pickTask([done, waiting, needs]).id, 'needs');
  assert.equal(pickTask([done, waiting, needs], { focusedId: 'wait' }).id, 'wait');
  assert.equal(pickTask([done], { dismissed: new Map([['done', done.updatedAt]]) }), null);
  assert.equal(formatDuration(3_725_000), '1:02:05');
});

test('the Host tracker follows events and never records typed text', () => {
  let changes = 0;
  let clock = 0;
  const work = createWorkTracker({ onChange: () => changes++, now: () => ++clock });
  work.observe('s', { type: 'turn/start', data: {} });
  const end = work.startTool('s', 'browser_click', toolDetail('browser_click', { text: ' Search ' }));
  assert.equal(work.get('s').tool.detail, 'Search');
  end();
  assert.equal(work.get('s').tool, null);
  work.observe('s', { type: 'approval/asked', data: { id: 1, toolName: 'browser_eval' } });
  assert.equal(work.get('s').approval.toolName, 'browser_eval');
  work.observe('s', { type: 'approval/decided', data: { id: 1 } });
  assert.equal(work.get('s').approval, null);
  work.observe('s', { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  assert.equal(work.get('s').last.outcome, 'cancelled');
  assert.ok(changes > 0);
  assert.equal(toolDetail('browser_type', { text: 'secret' }), '');
  assert.equal(toolDetail('browser_navigate', { url: 'https://example.test/a?token=x' }), 'example.test');
  assert.equal(turnOutcome({ kind: 'error' }).outcome, 'failed');
  assert.equal(describeTurn({ agent: { status: 'idle' }, info: work.get('s') }), null);
});
