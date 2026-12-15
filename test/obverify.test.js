import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { assess, computeIndicators, GROUPS, INDICATORS, levels, readVerify, validateVerify, verifyOrderBlock, verifyPrompt } from '../lib/obverify.js';

const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) });

// 260 candles: a steady rise with a wobble.
const bars = Array.from({ length: 260 }, (_, i) => {
  const close = 100 + i * 0.4 + Math.sin(i / 3) * 2;
  return { time: '2026-01-' + i, open: close - 0.5, high: close + 1.2, low: close - 1.3, close, volume: 1000 + (i % 7) * 50 + (i === 259 ? 3000 : 0) };
});
const index = Array.from({ length: 260 }, (_, i) => 20000 + i * 5);
const ZONE = { low: 190, high: 196 };
const BODY = { symbol: 'ABC', name: 'ABC Ltd', sector: 'IT', bars, indexCloses: index, facts: { bias: 'bullish', zoneType: 'support', zoneState: 'fresh', zoneLow: ZONE.low, zoneHigh: ZONE.high, zoneDistancePct: 2.1, score: 80, atrPct: 3.9 } };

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
  assert.equal(out.weekly_trend, undefined, 'twelve weeks are too few for a 30-week average');
  assert.equal(out.roc_5.value, 3.25, '159 against 154 five days before');
  assert.equal(out.open_gap.value, 0.63, 'opened at 159 after a close of 158');
  assert.equal(out.zone_width, undefined, 'no zone given');
  const all = computeIndicators(bars, index, ZONE);
  for (const key of Object.keys(INDICATORS)) assert.ok(all[key], key);
  assert.ok(all.volume_surge.value > 2, 'the last candle has 4x volume');
  assert.equal(all.ema_trend.value, 3);
  assert.ok(all.weekly_trend.value > 0 && all.weekly_trend.vs_ema10_pct > 0 && all.weekly_trend.change_13w_pct > 0);
  assert.ok(all.weekly_rsi.value > 70);
  assert.equal(all.zone_width.value, Math.round((6 / bars.at(-1).close) * 10000) / 100);
  assert.equal(computeIndicators(bars).rel_strength_60, undefined, 'no index candles, no relative strength');
});

test('a request is refused: bad symbol, too few candles, a broken candle', () => {
  for (const bad of [{ ...BODY, symbol: 'abc!' }, { ...BODY, bars: bars.slice(0, 20) }, { ...BODY, bars: [...bars.slice(0, 100), { ...bars[0], high: 1, low: 5 }] }, null]) {
    assert.throws(() => validateVerify(bad), (e) => e.code === 'BAD_REQUEST');
  }
});

test('a setup is placed in the group the replay measured, and each reading is decided here', () => {
  const strong = assess({ linreg_trend: { value: 0.3 }, atr_pct: { value: 4 }, zone_width: { value: 3 }, rsi14: { value: 60 }, volume_surge: { value: 3 } }, 'bullish');
  assert.equal(strong.group, 'buy_strong');
  assert.deepEqual(strong.allowed, ['confirm', 'caution']);
  assert.deepEqual(strong.readings.linreg_trend, { reading: 'agrees', measured: true, note: 'a clean steady uptrend' });
  assert.deepEqual(strong.readings.rsi14, { reading: 'agrees', measured: false, note: '' }, 'the usual reading, not a measured one');
  assert.equal(strong.readings.volume_surge.reading, 'neutral', 'the replay found nothing in volume');
  assert.equal(assess({ linreg_trend: { value: 0.3 }, atr_pct: { value: 4 }, zone_width: { value: 1.2 } }, 'bullish').group, 'buy_plain', 'a narrow zone takes the setup out of the strong group');
  const weak = assess({ linreg_trend: { value: -0.1 }, atr_pct: { value: 1.5 }, zone_width: { value: 1 } }, 'bullish');
  assert.equal(weak.group, 'buy_weak');
  assert.deepEqual(weak.allowed, ['caution', 'reject']);
  assert.equal(weak.readings.zone_width.reading, 'disagrees');
  assert.deepEqual(assess({ linreg_trend: { value: 0.1 }, atr_pct: { value: 2.5 } }, 'bullish').allowed, ['caution'], 'a coin flip is never confirmed');

  const fallen = assess({ rsi14: { value: 30 }, roc_60: { value: -20 }, weekly_rsi: { value: 35 }, ema_trend: { value: 0, vs_ema20_pct: -6, vs_ema50_pct: -9 }, macd_hist: { value: -2 } }, 'bearish');
  assert.equal(fallen.group, 'sell_fallen');
  assert.equal(fallen.score, -5);
  assert.deepEqual(fallen.allowed, ['reject']);
  assert.equal(fallen.readings.rsi14.reading, 'disagrees', 'oversold is against a sell-side block, not for it');
  assert.match(fallen.readings.ema_trend.note, /20-day average; .*50-day average/);
  assert.equal(fallen.readings.macd_hist.reading, 'neutral', 'no usual readings for a sell-side block');
  const sell = assess({ roc_60: { value: 5 }, rsi14: { value: 55 }, weekly_trend: { value: 4, vs_ema10_pct: 1, change_13w_pct: 6 } }, 'bearish');
  assert.equal(sell.group, 'sell_plain');
  assert.equal(sell.readings.roc_60.reading, 'agrees');
  assert.equal(sell.readings.weekly_trend.reading, 'agrees');
  assert.deepEqual(sell.allowed, ['caution'], 'the best sell-side group earned nothing on average');
  assert.equal(assess({ rsi14: { value: 50 } }, 'none').group, 'none');
  for (const group of Object.values(GROUPS)) assert.ok(group.text.length > 40 && group.allowed.length >= 1);
});

test('the answer is checked: unknown indicators dropped, values and readings from this code, the verdict inside the group\'s limits', () => {
  const ind = { linreg_trend: { value: 0.3 }, atr_pct: { value: 4 }, zone_width: { value: 3 }, rsi14: { value: 60 }, adx14: { value: 30, plus_di: 10, minus_di: 25 } };
  const strong = assess(ind, 'bullish');
  const out = readVerify(JSON.stringify({ verdict: 'Confirm', confidence: 140, rationale: 'r'.repeat(900), risks: ['a', 'b', 'c', 'd'],
    indicators: [{ name: 'rsi14', value: 12345, reading: 'disagrees', why: 'ok' }, { name: 'made_up', reading: 'agrees' }, { name: 'rsi14', reading: 'agrees' }, { name: 'adx14', reading: 'agrees', why: 'x' }] }), ind, strong);
  assert.equal(out.verdict, 'confirm');
  assert.equal(out.confidence, 75, 'no group ever worked in more than 57 of 100 cases');
  assert.equal(out.rationale.length, 380);
  assert.equal(out.risks.length, 3);
  assert.deepEqual(out.indicators.map((i) => i.name), ['rsi14', 'adx14', 'linreg_trend', 'atr_pct'], 'the measured ones are added when the model left them out');
  assert.equal(out.indicators[0].value, 60, 'the model\'s own number is replaced');
  assert.equal(out.indicators[0].reading, 'agrees', 'the model\'s own reading is replaced');
  assert.equal(out.indicators[1].reading, 'disagrees', '-DI above +DI in a trend');
  assert.equal(out.indicators[2].why, 'Measured on past blocks: a clean steady uptrend.');
  assert.deepEqual(out.tested, { group: 'buy_strong', text: GROUPS.buy_strong.text, agree: 3, disagree: 1 });

  const lifted = readVerify(JSON.stringify({ verdict: 'reject', confidence: 90, rationale: 'Looks weak.', indicators: [{ name: 'rsi14', why: 'a' }, { name: 'adx14', why: 'b' }] }), ind, strong);
  assert.equal(lifted.verdict, 'caution');
  assert.equal(lifted.modelVerdict, 'reject');
  assert.equal(lifted.confidence, 55);
  assert.match(lifted.rationale, /^The agent said "reject"; the past test of setups like this allows only "caution"\. Looks weak\.$/);

  const fallenInd = { rsi14: { value: 30 }, roc_60: { value: -20 }, weekly_rsi: { value: 35 }, macd_hist: { value: -2 }, stochastic_k: { value: 10 } };
  const sold = readVerify(JSON.stringify({ verdict: 'confirm', confidence: 85, rationale: 'Momentum is down.', indicators: [{ name: 'macd_hist', reading: 'agrees', why: 'negative' }, { name: 'rsi14', reading: 'agrees', why: 'weak' }] }), fallenInd, assess(fallenInd, 'bearish'));
  assert.equal(sold.verdict, 'reject', 'a sell-side block on a share that already fell hard is rejected whatever the model says');
  assert.equal(sold.confidence, 55);
  assert.equal(sold.indicators.find((i) => i.name === 'rsi14').reading, 'disagrees');
  assert.equal(sold.indicators.find((i) => i.name === 'macd_hist').reading, 'neutral');
  assert.ok(sold.indicators.some((i) => i.name === 'roc_60' && i.measured));

  const plain = assess({ rsi14: { value: 55 }, adx14: { value: 10, plus_di: 20, minus_di: 20 } }, 'bullish');
  assert.equal(readVerify(JSON.stringify({ verdict: 'confirm', confidence: 80, indicators: [{ name: 'rsi14' }, { name: 'adx14' }] }), { rsi14: { value: 55 }, adx14: { value: 10, plus_di: 20, minus_di: 20 } }, plain).verdict, 'caution');
  assert.throws(() => readVerify(JSON.stringify({ verdict: 'buy', indicators: [] }), ind, strong), (e) => e.code === 'BAD_ANSWER');
  assert.throws(() => readVerify(JSON.stringify({ verdict: 'caution', indicators: [{ name: 'rsi14' }] }), { rsi14: { value: 55 } }), (e) => e.code === 'BAD_ANSWER');
  assert.throws(() => readVerify('not json', ind, strong), (e) => e.code === 'BAD_ANSWER');
});

test('the levels are where the setup stops holding and the nearest 60-day extreme', () => {
  const flat = Array.from({ length: 80 }, (_, i) => ({ open: 100, high: 102, low: 98, close: 100, volume: 10 }));
  flat[40] = { open: 100, high: 110, low: 98, close: 100, volume: 10 };
  const buy = levels(flat, { low: 95, high: 97 }, 'bullish');
  assert.equal(buy.broken, false);
  assert.ok(buy.stop < 95 && buy.stop > 92, 'half a daily range under the zone');
  assert.equal(buy.target, 110);
  assert.equal(buy.reward_pct, 10);
  assert.ok(buy.reward_risk > 1);
  const sell = levels(flat, { low: 103, high: 105 }, 'bearish');
  assert.ok(sell.stop > 105);
  assert.equal(sell.target, 98);
  assert.equal(levels(flat, { low: 101, high: 104 }, 'bullish').broken, false);
  assert.equal(levels(flat, { low: 108, high: 112 }, 'bullish').broken, true, 'the price is already under the zone');
  assert.equal(levels(flat, null, 'bullish'), null);
  assert.equal(levels(flat, { low: 95, high: 97 }, 'none'), null);
});

test('the model call carries the indicators, their readings and the past test; one call per share', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply({ verdict: 'caution', confidence: 55, rationale: 'Mixed.', risks: ['stretched'], indicators: [{ name: 'rsi14', why: 'mid' }, { name: 'volume_surge', why: 'high volume' }] }); };
  const out = await verifyOrderBlock({ body: BODY, fetchImpl, token: 't', env: {} });
  assert.equal(calls.length, 1);
  assert.equal(out.verdict, 'caution');
  assert.equal(out.symbol, 'ABC');
  assert.ok(out.computed.includes('adx14') && out.computed.includes('zone_width'));
  assert.ok(GROUPS[out.tested.group]);
  assert.equal(out.levels.broken, false);
  assert.ok(out.levels.stop < ZONE.low);
  const user = calls[0].messages[1].content;
  assert.match(user, /"rsi14"/);
  assert.match(user, /NSE ABC/);
  assert.match(user, /READINGS:\n/);
  assert.match(user, /PAST TEST: Past buy-side blocks/);
  assert.match(user, /ALLOWED VERDICTS: /);
  const req = validateVerify(BODY);
  const prompt = verifyPrompt(req, computeIndicators(bars, index, ZONE));
  for (const name of Object.keys(INDICATORS)) assert.match(prompt.user, new RegExp(name));
});

test('the handler answers ob_verify only with the agent secret', async () => {
  const handler = createHandler({ env: { WEALTH_AGENT_KEY: 'k', AI_GATEWAY_API_KEY: 'g' }, fetchImpl: async () => reply({ verdict: 'caution', confidence: 70, rationale: 'Mixed.', indicators: [{ name: 'rsi14', why: 'a' }, { name: 'adx14', why: 'b' }] }) });
  const no = await handler({ method: 'POST', headers: {}, body: { action: 'ob_verify', ...BODY } });
  assert.equal(no.status, 401);
  const yes = await handler({ method: 'POST', headers: { authorization: 'Bearer k' }, body: { action: 'ob_verify', ...BODY } });
  assert.equal(yes.status, 200);
  assert.equal(yes.body.verdict, 'caution');
  assert.ok(yes.body.tested.text);
});

// Eight quarters, newest first: revenue, profit before tax, net profit, earnings per share.
const QUARTER_ENDS = ['2026-09-30', '2026-06-30', '2026-03-31', '2025-12-31', '2025-09-30', '2025-06-30', '2025-03-31', '2024-12-31'];
const filed = (now, before) => ({ history: { basis: 'Consolidated', periods: QUARTER_ENDS.map((end, i) => ({ period_end: end, months: 3, revenue_cr: (i < 4 ? now : before)[0], profit_before_tax_cr: (i < 4 ? now : before)[1],
  net_profit_cr: (i < 4 ? now : before)[2], eps: (i < 4 ? now : before)[3], total_assets_cr: i ? null : 8000, total_equity_cr: i ? null : 1500 })) },
  shareholding: { promoter_shares_pledged: true, last_quarters: [{ period_end: '2026-09-30', promoter_percent: 47 }, { period_end: '2026-03-31', promoter_percent: 50 }] },
  board_meetings: [{ meeting_date: '2026-11-25', purpose: 'Financial Results' }] });
const DATED = bars.map((b, i) => (i === bars.length - 1 ? { ...b, time: '2026-11-20' } : b));

test('the check reads the fundamentals too: the model sees them, and a weak business holds a buy-side verdict down', async () => {
  const calls = [];
  const answer = { verdict: 'confirm', confidence: 85, rationale: 'The trend is up.', fundamental_view: 'Revenue fell 10% and profit before tax 50% in a year, so the business does not back this dip.', risks: ['stretched'], indicators: [{ name: 'rsi14', why: 'mid' }, { name: 'adx14', why: 'trend' }] };
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply(answer); };
  const weak = { ...BODY, bars: DATED, fundamentals: filed([900, 100, 25, 1], [1000, 200, 150, 7.5]) };
  const out = await verifyOrderBlock({ body: weak, fetchImpl, token: 't', env: {} });
  assert.equal(calls.length, 1, 'still one call per share');
  assert.match(calls[0].messages[0].content, /"fundamental_view"/);
  const user = calls[0].messages[1].content;
  assert.match(user, /\nFUNDAMENTALS \(business weak; for this setup: against\):\n- Revenue, year on year: -10%, disagrees\./);
  assert.match(user, /\nEVENTS: Board meeting on 25 Nov 2026 \(in 5 days\)/);
  assert.match(user, /\nPATTERNS (\(found by code; rating by quality and count\)|: not available)/);
  assert.equal(typeof out.patterns.available, 'boolean');
  assert.equal(out.patterns.available, true);
  assert.ok(Array.isArray(out.patterns.patterns) && out.patterns.rating.stars >= 0 && out.patterns.rating.stars <= 5);
  assert.match(calls[0].messages[0].content, /PATTERNS are chart patterns found by code/);
  assert.equal(out.fundamentals.available, true);
  assert.equal(out.fundamentals.business, 'weak');
  assert.equal(out.fundamentals.fit, 'against');
  assert.equal(out.fundamentals.view, answer.fundamental_view);
  assert.ok(out.fundamentals.facts.length >= 6);
  assert.equal(out.fundamentalView, undefined);
  assert.ok(out.confidence <= 55);
  assert.equal(out.risks[0], 'Weak fundamentals argue against buying this dip (see Fundamentals).');
  assert.match(out.risks[1], /^Board meeting on 25 Nov 2026/);
  const technical = readVerify(JSON.stringify(answer), computeIndicators(DATED, index, ZONE), assess(computeIndicators(DATED, index, ZONE), 'bullish'));
  const allowed = assess(computeIndicators(DATED, index, ZONE), 'bullish').allowed;
  const careful = { confirm: 'caution', caution: 'reject', reject: 'reject' }[technical.verdict];
  assert.equal(out.verdict, allowed.includes(careful) ? careful : technical.verdict, 'one step more careful than the technical verdict when the past test allows it');
  assert.equal(technical.fundamentalView, answer.fundamental_view);

  // A made-up figure in the model's sentences: the code's own sentence stands alone.
  const invented = await verifyOrderBlock({ body: weak, fetchImpl: async () => reply({ ...answer, fundamental_view: 'Revenue grew 42% in a year.' }), token: 't', env: {} });
  assert.equal(invented.fundamentals.view, '');
  assert.match(invented.fundamentals.text, /^The business looks weak/);
});

test('a strong business changes nothing, and a share without filed figures is said to have none', async () => {
  const answer = { verdict: 'caution', confidence: 62, rationale: 'Mixed.', fundamental_view: 'Not available.', risks: ['stretched'], indicators: [{ name: 'rsi14', why: 'mid' }, { name: 'adx14', why: 'trend' }] };
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply(answer); };
  const plain = await verifyOrderBlock({ body: { ...BODY, bars: DATED }, fetchImpl, token: 't', env: {} });
  assert.match(calls[0].messages[1].content, /\nFUNDAMENTALS: not available \(No filed results are stored for this share yet\.\)\nPATTERNS[^\n]*\n?[\s\S]*YOUR TASK NOW/);
  assert.deepEqual(plain.fundamentals, { available: false, reason: 'No filed results are stored for this share yet.', view: '' });
  const strong = filed([1150, 240, 180, 9], [1000, 200, 150, 7.5]);
  strong.history.periods[0].total_equity_cr = 4800;
  strong.shareholding = { promoter_shares_pledged: false, last_quarters: [{ period_end: '2026-09-30', promoter_percent: 55 }] };
  strong.board_meetings = [];
  const backed = await verifyOrderBlock({ body: { ...BODY, bars: DATED, facts: { ...BODY.facts, lastPrice: 720 }, fundamentals: strong }, fetchImpl, token: 't', env: {} });
  assert.equal(backed.fundamentals.business, 'strong');
  assert.equal(backed.fundamentals.fit, 'supports');
  assert.equal(backed.fundamentals.facts.find((f) => f.name === 'price_to_earnings').value, 20, 'the price the BSS sent');
  assert.deepEqual([backed.verdict, backed.confidence, backed.rationale, backed.risks], [plain.verdict, plain.confidence, plain.rationale, plain.risks]);
});
