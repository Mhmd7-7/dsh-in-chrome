import assert from 'node:assert/strict';
import test from 'node:test';
import { measureContextUsage } from '../src/host/context-usage.js';

const GUIDANCE = 'You are DSH in Chrome: stay in the pinned tab.';
const MODEL = { provider: 'p', model: 'large' };
const SCHEMAS = [{ name: 'browser_read', parameters: { type: 'object' } }];
const LIMITS = { large: 500_000, small: 128_000 };

const text = (value) => ({ type: 'text', text: value });
const price = (message) => message.content.reduce((total, block) =>
  total + (block.type === 'text' ? Math.ceil(block.text.length / 4) : 100), 0);

const system = (value) => ['system/message', { message: { role: 'system', content: [text(value)] } }];
const user = (content, source = { kind: 'user' }) => ['user/message', { role: 'user', source, content }];
const assistant = (value) => ['assistant/message', { message: { role: 'assistant', content: [text(value)] } }];
const toolResult = (value) => ['tool/result', { message: { role: 'tool', content: [text(value)] } }];

function fixture(rows, { header, baseline = { kind: 'estimated' }, total, delta = 0, selection = MODEL } = {}) {
  const events = rows.map(([type, data], seq) => ({ type, data, seq, surfaceOp: 'append' }));
  const nodes = events.map((event) => ({
    seq: event.seq,
    tokens: price(event.type === 'user/message' ? event.data : event.data.message),
  }));
  const measured = [];
  return {
    measured,
    events,
    options: {
      agent: { model: { current: () => selection }, session: { requestHeader: () => header, eventAt: (seq) => events[seq] } },
      llm: { async resolveModelInfo(_provider, model) { return LIMITS[model] ? { context: { contextWindow: LIMITS[model] } } : {}; } },
      meter: {
        estimateMessage: price,
        measure(_session, override) {
          measured.push(override);
          return { nodes, baseline, totalTokens: total ?? 0, surfaceDeltaTokens: delta };
        },
      },
      toolSchemas: () => SCHEMAS,
      guidance: GUIDANCE,
    },
  };
}

const sum = (parts) => Object.values(parts).reduce((a, b) => a + b, 0);

test('a new conversation counts the panel instructions and tools, as an estimate', async () => {
  const result = await measureContextUsage(fixture([]).options);
  assert.equal(result.contextWindow, 500_000);
  assert.equal(result.source, 'estimate');
  assert.ok(result.breakdown.system > 0 && result.breakdown.tools > 0);
  assert.equal(result.usedTokens, sum(result.breakdown));
});

test('page content, attachments and tool results are itemized; stripped history is not counted', async () => {
  const dropped = 'x'.repeat(4_000);
  const { options } = fixture([
    system(`${GUIDANCE}\n<page_context tab="1">${'p'.repeat(400)}</page_context>`),
    user([text(dropped)], { kind: 'skill-catalog' }),
    user([text('question'), { type: 'image' }]),
    toolResult('r'.repeat(80)),
    assistant('answer'),
  ]);
  const { breakdown, usedTokens } = await measureContextUsage(options);
  assert.ok(breakdown.attachments >= 200, 'page snapshot plus the image');
  assert.equal(breakdown.toolResults, 20);
  assert.equal(breakdown.messages, 4);
  assert.ok(usedTokens < 1_000, 'the skill catalog is removed before the panel request is sent');
});

test('the provider count is used only for the same model and request shape', async () => {
  const header = { config: { ...MODEL }, tools: SCHEMAS };
  const rows = [system(GUIDANCE), user([text('hi')]), assistant('hello')];
  const usage = { header, baseline: { kind: 'usage' }, total: 208_000 };

  const exact = await measureContextUsage(fixture(rows, usage).options);
  assert.equal(exact.usedTokens, 208_000);
  assert.equal(exact.source, 'provider');
  assert.equal(sum(exact.breakdown), 208_000, 'the remainder is shown as not itemized');

  const grown = await measureContextUsage(fixture(rows, { ...usage, delta: 40 }).options);
  assert.equal(grown.source, 'estimate');

  const switched = fixture(rows, { ...usage, selection: { provider: 'p', model: 'small' } });
  const other = await measureContextUsage(switched.options);
  assert.equal(other.contextWindow, 128_000);
  assert.equal(other.source, 'estimate');
  assert.ok(other.usedTokens < 1_000);
  assert.equal(switched.measured[0].config.model, 'small', 'history is repriced under the new route');

  const otherTools = await measureContextUsage(fixture(rows, { ...usage, header: { ...header, tools: [{ name: 'bash' }] } }).options);
  assert.equal(otherTools.source, 'estimate');
});

test('a summarized conversation is flagged', async () => {
  const { options, events } = fixture([system(GUIDANCE), user([text('summary of earlier turns')])]);
  events[1].surfaceOp = { startSeq: 1, endSeq: 1 };
  assert.equal((await measureContextUsage(options)).summarized, true);
});

test('unknown values stay null rather than zero', async () => {
  const unknownLimit = fixture([], { selection: { provider: 'p', model: 'mystery' } });
  assert.equal((await measureContextUsage(unknownLimit.options)).contextWindow, null);

  const noMeter = await measureContextUsage({ ...fixture([]).options, meter: undefined });
  assert.equal(noMeter.usedTokens, null);
  assert.equal(noMeter.contextWindow, 500_000);

  const noModel = fixture([]).options;
  noModel.agent.model.current = () => null;
  assert.deepEqual(await measureContextUsage(noModel), { selection: null, contextWindow: null, usedTokens: null });
});
