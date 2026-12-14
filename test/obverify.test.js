import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { computeIndicators, INDICATORS, readVerify, validateVerify, verifyOrderBlock, verifyPrompt } from '../lib/obverify.js';

const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) });

// 260 candles: a steady rise with a wobble.
const bars = Array.from({ length: 260 }, (_, i) => {
  const close = 100 + i * 0.4 + Math.sin(i / 3) * 2;
  return { time: '2026-01-' + i, open: close - 0.5, high: close + 1.2, low: close - 1.3, close, volume: 1000 + (i % 7) * 50 + (i === 259 ? 3000 : 0) };
});
const index = Array.from({ length: 260 }, (_, i) => 20000 + i * 5);
const BODY = { symbol: 'ABC', name: 'ABC Ltd', sector: 'IT', bars, indexCloses: index, facts: { bias: 'bullish', zoneType: 'support', zoneState: 'fresh', zoneLow: 150, zoneHigh: 153, zoneDistancePct: 2.1, score: 80, atrPct: 3.9 } };

test('the indicators are computed from the candles and match known values', () => {
  const rising = Array.from({ length: 60 }, (_, i) => ({ open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 10 }));
  const out = computeIndicators(rising);
  assert.equal(out.rsi14.value, 100);
  assert.equal(out.range_position.value, 98);
  assert.ok(out.adx14.value > 25 && out.adx14.plus_di > out.adx14.minus_di);
  assert.equal(out.linreg_trend.r_squared, 1);
  assert.ok(out.linreg_trend.value > 0.7 && out.linreg_trend.value < 0.8);
  assert.ok(out.trix15.value > 0);
  assert.equal(out.cpr_width.value, 0);
  assert.equal(out.ichimoku_cloud, undefined, 'too few candles for the cloud');
  const all = computeIndicators(bars, index);
  for (const key of ['rsi14', 'ema_trend', 'macd_hist', 'adx14', 'bollinger_pct_b', 'volume_surge', 'updown_volume', 'stochastic_k', 'roc_20', 'range_position', 'atr_pct', 'rel_strength_60', 'ichimoku_cloud', 'trix15', 'cpr_width', 'linreg_trend']) assert.ok(all[key], key);
  assert.ok(all.volume_surge.value > 2, 'the last candle has 4x volume');
  assert.equal(all.ema_trend.value, 3);
  assert.equal(computeIndicators(bars).rel_strength_60, undefined, 'no index candles, no relative strength');
});

test('a request is refused: bad symbol, too few candles, a broken candle', () => {
  for (const bad of [{ ...BODY, symbol: 'abc!' }, { ...BODY, bars: bars.slice(0, 20) }, { ...BODY, bars: [...bars.slice(0, 100), { ...bars[0], high: 1, low: 5 }] }, null]) {
    assert.throws(() => validateVerify(bad), (e) => e.code === 'BAD_REQUEST');
  }
});

test('the answer is checked: unknown indicators dropped, values copied from the computed figures, verdict from three words', () => {
  const ind = computeIndicators(bars, index);
  const out = readVerify(JSON.stringify({ verdict: 'Confirm', confidence: 140, rationale: 'r'.repeat(900), risks: ['a', 'b', 'c', 'd'],
    indicators: [{ name: 'rsi14', value: 12345, reading: 'agrees', why: 'ok' }, { name: 'made_up', reading: 'agrees' }, { name: 'rsi14', reading: 'agrees' }, { name: 'adx14', reading: 'sideways', why: 'x' }] }), ind);
  assert.equal(out.verdict, 'confirm');
  assert.equal(out.confidence, 100);
  assert.equal(out.rationale.length, 500);
  assert.equal(out.risks.length, 3);
  assert.deepEqual(out.indicators.map((i) => i.name), ['rsi14', 'adx14']);
  assert.equal(out.indicators[0].value, ind.rsi14.value, 'the model\'s own number is replaced');
  assert.equal(out.indicators[1].reading, 'neutral');
  assert.throws(() => readVerify(JSON.stringify({ verdict: 'buy', indicators: [] }), ind), (e) => e.code === 'BAD_ANSWER');
  assert.throws(() => readVerify(JSON.stringify({ verdict: 'confirm', indicators: [{ name: 'rsi14' }] }), ind), (e) => e.code === 'BAD_ANSWER');
  assert.throws(() => readVerify('not json', ind), (e) => e.code === 'BAD_ANSWER');
});

test('the model call carries the computed indicators and only library names; one call per share', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply({ verdict: 'caution', confidence: 55, rationale: 'Mixed.', risks: ['stretched'], indicators: [{ name: 'rsi14', reading: 'neutral', why: 'mid' }, { name: 'volume_surge', reading: 'agrees', why: 'high volume' }] }); };
  const out = await verifyOrderBlock({ body: BODY, fetchImpl, token: 't', env: {} });
  assert.equal(calls.length, 1);
  assert.equal(out.verdict, 'caution');
  assert.equal(out.symbol, 'ABC');
  assert.ok(out.computed.includes('adx14'));
  const user = calls[0].messages[1].content;
  assert.match(user, /"rsi14"/);
  assert.match(user, /NSE ABC/);
  const prompt = verifyPrompt(validateVerify(BODY), computeIndicators(bars, index));
  for (const name of Object.keys(INDICATORS)) assert.match(prompt.user, new RegExp(name));
});

test('the handler answers ob_verify only with the agent secret', async () => {
  const handler = createHandler({ env: { WEALTH_AGENT_KEY: 'k', AI_GATEWAY_API_KEY: 'g' }, fetchImpl: async () => reply({ verdict: 'confirm', confidence: 70, rationale: 'Agrees.', indicators: [{ name: 'rsi14', reading: 'agrees', why: 'a' }, { name: 'adx14', reading: 'agrees', why: 'b' }] }) });
  const no = await handler({ method: 'POST', headers: {}, body: { action: 'ob_verify', ...BODY } });
  assert.equal(no.status, 401);
  const yes = await handler({ method: 'POST', headers: { authorization: 'Bearer k' }, body: { action: 'ob_verify', ...BODY } });
  assert.equal(yes.status, 200);
  assert.equal(yes.body.verdict, 'confirm');
});
