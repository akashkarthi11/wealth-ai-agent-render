import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentError, MODEL, MODELS, callModel, callModels, modelInfo, modelOrder } from '../lib/model.js';

const ok = (text) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) });
const fail = (status) => ({ ok: false, status, headers: { get: () => (status === 429 ? '9' : null) }, json: async () => ({ error: { message: 'no' } }) });
const MESSAGES = [{ role: 'user', content: 'hi' }];

function gateway(replies) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

test('the model list: one model today, a second comes from AI_MODELS; the order can be turned', () => {
  assert.equal(MODELS.length, 1);
  assert.equal(MODEL, MODELS[0].id);
  assert.deepEqual(modelOrder({ env: {} }), [MODEL]);
  assert.deepEqual(modelOrder({ env: {}, preferNext: true }), [MODEL], 'with one model there is nothing to turn');
  assert.deepEqual(modelOrder({ env: { AI_MODELS: ' a/one , b/two ,a/one, bad id! ' } }), ['a/one', 'b/two']);
  assert.deepEqual(modelOrder({ env: { AI_MODELS: 'a/one,b/two' }, preferNext: true }), ['b/two', 'a/one']);
  assert.equal(modelInfo(MODEL).label, 'Nemotron Free');
  assert.deepEqual([modelInfo('vendor/Some-Model.v2').label, modelInfo('vendor/Some-Model.v2').key], ['vendor/Some-Model.v2', 'vendor-some-model-v2']);
});

test('one call sends the chosen model with the fields only that model takes', async () => {
  const { fetchImpl, calls } = gateway([ok('{"a":1}')]);
  await callModel({ fetchImpl, token: 't', messages: MESSAGES });
  await callModel({ fetchImpl, token: 't', messages: MESSAGES, model: 'b/two', temperature: 0.7 });
  assert.equal(calls[0].model, MODEL);
  assert.deepEqual(calls[0].reasoning, { effort: 'none' });
  assert.equal(calls[0].temperature, 0.2);
  assert.equal(calls[1].model, 'b/two');
  assert.equal(calls[1].reasoning, undefined);
  assert.equal(calls[1].temperature, 0.7);
  assert.deepEqual(calls[1].response_format, { type: 'json_object' });
});

test('when a model is busy, fails, is unreachable or answers nothing, the next model answers', async () => {
  for (const first of [fail(429), fail(503), new Error('timeout'), ok('  ')]) {
    const { fetchImpl, calls } = gateway([first, ok('{"a":1}')]);
    const out = await callModels({ fetchImpl, token: 't', messages: MESSAGES, models: ['a/one', 'b/two'] });
    assert.equal(out.model, 'b/two');
    assert.deepEqual(out.tried, ['a/one']);
    assert.equal(calls.length, 2);
  }
});

test('when every model fails: busy wins, so the step waits without using an attempt; otherwise the last failure is given', async () => {
  const busy = gateway([fail(503), fail(429)]);
  await assert.rejects(callModels({ fetchImpl: busy.fetchImpl, token: 't', messages: MESSAGES, models: ['a/one', 'b/two'] }), (e) => e instanceof AgentError && e.code === 'AI_DEFERRED' && e.retryAfterMs === 9000);
  const down = gateway([fail(500), fail(502)]);
  await assert.rejects(callModels({ fetchImpl: down.fetchImpl, token: 't', messages: MESSAGES, models: ['a/one', 'b/two'] }), (e) => e.code === 'AI_GATEWAY_ERROR');
  assert.equal(down.calls.length, 2);
});

test('no sign-in is not a reason to try another model, and no time left ends the tries', async () => {
  const { fetchImpl, calls } = gateway([ok('{"a":1}')]);
  await assert.rejects(callModels({ fetchImpl, token: '', messages: MESSAGES, models: ['a/one', 'b/two'] }), (e) => e.code === 'AI_OFF');
  assert.equal(calls.length, 0);
  const late = gateway([fail(503), ok('{"a":1}')]);
  await assert.rejects(callModels({ fetchImpl: late.fetchImpl, token: 't', messages: MESSAGES, models: ['a/one', 'b/two'], deadline: Date.now() + 2000 }), (e) => e.code === 'AI_GATEWAY_ERROR');
  assert.equal(late.calls.length, 1, 'the second model is not started with two seconds left');
});
