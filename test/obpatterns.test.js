import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectPatterns, patternsPrompt } from '../lib/obpatterns.js';

// A candle from the previous close with a body of `step` and a wick of 0.4 each side.
function series(closes, volume = 1000, heavy = []) {
  let prev = closes[0] - 1;
  return closes.map((close, i) => { const open = prev; prev = close; return { time: '2026-10-' + String(i).padStart(3, '0'), open, high: Math.max(open, close) + 0.4, low: Math.min(open, close) - 0.4, close, volume: heavy.includes(i) ? volume * 2 : volume }; });
}
const falling = (n = 50, from = 200) => Array.from({ length: n }, (_, i) => from - i);
const ZONE = { low: 145, high: 148 };

test('a hammer on the latest candle after a fall, at the block, is rated high for a buy-side setup and against a sell-side one', () => {
  const bars = series(falling());
  bars.push({ time: '2026-12-15', open: 150.2, high: 150.8, low: 146, close: 150.5, volume: 3000 });
  const buy = detectPatterns(bars, ZONE, 'bullish');
  assert.equal(buy.available, true);
  const hammer = buy.patterns.find((p) => p.key === 'hammer');
  assert.ok(hammer, JSON.stringify(buy.patterns));
  assert.deepEqual([hammer.direction, hammer.age, hammer.date], ['bullish', 0, '2026-12-15']);
  assert.ok(hammer.quality >= 90, 'quality ' + hammer.quality);
  assert.equal(buy.rating.stars, 5);
  assert.equal(buy.rating.supporting >= 1, true);
  assert.match(buy.text, /^Pattern rating 5 of 5 \(very strong\): \d supporting: .*Hammer \(pin bar\) \(quality \d+, on the latest candle\)/);
  const sell = detectPatterns(bars, ZONE, 'bearish');
  assert.deepEqual([sell.rating.stars, sell.rating.supporting], [0, 0]);
  assert.ok(sell.rating.against >= 1);
  assert.match(sell.text, /nothing supports this setup; \d against: Hammer/);
});

test('only recent patterns of good quality are kept', () => {
  const plain = detectPatterns(series(falling(60)), ZONE, 'bullish');
  assert.deepEqual(plain.patterns, []);
  assert.equal(plain.rating.stars, 0);
  assert.match(plain.text, /^No recent chart pattern of good quality/);
  // the same hammer six candles ago is too old for a candle pattern
  const bars = series(falling());
  bars.push({ time: 'x', open: 150.2, high: 150.8, low: 146, close: 150.5, volume: 3000 });
  bars.push(...series(Array.from({ length: 6 }, (_, i) => 150.5 + i)).map((b, i) => ({ ...b, time: 'y' + i })));
  assert.equal(detectPatterns(bars, ZONE, 'bullish').patterns.some((p) => p.key === 'hammer'), false);
  assert.equal(detectPatterns(bars.slice(0, 54), ZONE, 'bullish').patterns.some((p) => p.key === 'hammer'), true, 'four candles ago is still recent');
});

test('a bullish engulfing candle after a fall is found, and the rating counts each further pattern for half of the one before', () => {
  const bars = series(falling());
  const p = bars.at(-1);
  bars.push({ time: '2026-12-15', open: p.close - 0.2, high: p.close + 3.6, low: p.close - 0.6, close: p.close + 3.2, volume: 2500 });
  const out = detectPatterns(bars, ZONE, 'bullish');
  const e = out.patterns.find((x) => x.key === 'bullish_engulfing');
  assert.ok(e, JSON.stringify(out.patterns));
  assert.equal(e.age, 0);
  assert.ok(e.quality >= 50);
  const supporting = out.patterns.filter((x) => x.direction === 'bullish');
  const against = out.patterns.filter((x) => x.direction === 'bearish');
  const rate = (list) => list.reduce((sum, x, k) => sum + x.effective / 2 ** k, 0);
  assert.equal(out.rating.score, Math.round(Math.min(100, Math.max(0, rate(supporting) - 0.5 * rate(against))) * 10) / 10);
  assert.deepEqual(out.patterns.map((x) => x.effective), [...out.patterns.map((x) => x.effective)].sort((a, b) => b - a), 'best first');
});

test('a double bottom is found before and after its neckline breaks, and a double top mirrors it', () => {
  const leg = (from, to, steps) => Array.from({ length: steps }, (_, i) => from + ((to - from) * (i + 1)) / steps);
  const closes = [...Array.from({ length: 10 }, () => 120), ...leg(120, 100, 20), ...leg(100, 112, 10), ...leg(112, 100.5, 10), ...leg(100.5, 108, 9)];
  // heavier volume at the first low than at the second one, and the second low at the block
  const heavy = [28, 29, 30];
  const open = detectPatterns(series(closes, 1000, heavy), { low: 99, high: 101 }, 'bullish');
  const db = open.patterns.find((x) => x.key === 'double_bottom');
  assert.ok(db, JSON.stringify(open.patterns));
  assert.deepEqual([db.direction, db.kind], ['bullish', 'structure']);
  assert.match(db.note, /not yet broken/);
  const broken = detectPatterns(series([...closes, 113, 114], 1000, heavy), { low: 99, high: 101 }, 'bullish').patterns.find((x) => x.key === 'double_bottom');
  assert.match(broken.note, /a close beyond the neckline/);
  assert.ok(broken.quality > db.quality, 'a confirmed pattern is better');
  assert.ok(broken.age < db.age + 2);
  const top = detectPatterns(series(closes.map((x) => 220 - x), 1000, heavy), { low: 119, high: 121 }, 'bearish').patterns.find((x) => x.key === 'double_top');
  assert.ok(top);
  assert.equal(top.direction, 'bearish');
});

test('a close out of a 20-day range on high volume is a breakout while it holds', () => {
  const flat = Array.from({ length: 40 }, (_, i) => (i % 2 ? 100.6 : 100));
  const bars = series(flat);
  bars.push({ time: 'b1', open: 100.3, high: 103.2, low: 100.2, close: 103, volume: 3000 });
  bars.push({ time: 'b2', open: 103, high: 103.9, low: 102.8, close: 103.5, volume: 1200 });
  const out = detectPatterns(bars, null, 'bullish');
  const b = out.patterns.find((x) => x.key === 'range_breakout');
  assert.ok(b, JSON.stringify(out.patterns));
  assert.equal(b.age, 1);
  assert.ok(b.quality >= 70);
  // it fell back into the range: no breakout any more
  bars.push({ time: 'b3', open: 103.5, high: 103.6, low: 99.5, close: 100.2, volume: 1500 });
  assert.equal(detectPatterns(bars, null, 'bullish').patterns.some((x) => x.key === 'range_breakout'), false);
  const down = series(flat);
  down.push({ time: 'd1', open: 100.3, high: 100.4, low: 97, close: 97.2, volume: 3000 });
  assert.equal(detectPatterns(down, null, 'bearish').patterns.some((x) => x.key === 'range_breakdown'), true);
});

test('a wick into the block and a close back out of it is the block being rejected', () => {
  const bars = series(falling());
  bars.push({ time: 'r1', open: 148.9, high: 150.2, low: 147, close: 149.6, volume: 2000 });
  bars.push({ time: 'r2', open: 149.6, high: 151, low: 149.4, close: 150.6, volume: 1000 });
  const out = detectPatterns(bars, ZONE, 'bullish');
  const r = out.patterns.find((x) => x.key === 'block_rejection');
  assert.ok(r, JSON.stringify(out.patterns));
  assert.equal(r.age, 1);
  assert.match(r.note, /still holds/);
  assert.equal(detectPatterns(bars, null, 'bullish').patterns.some((x) => x.key === 'block_rejection'), false, 'no block, no rejection');
});

test('too few or flat candles and bad input give no patterns, and the model line says what was found', () => {
  assert.equal(detectPatterns([], null, 'bullish').available, false);
  assert.equal(detectPatterns(series(falling(30)), null, 'bullish').available, false);
  assert.equal(detectPatterns(Array.from({ length: 50 }, (_, i) => ({ time: 't' + i, open: 5, high: 5, low: 5, close: 5, volume: 1 })), null, 'bullish').available, false);
  assert.equal(detectPatterns('x', null, 'bullish').available, false);
  const neutral = detectPatterns(series(falling(60)), null, '');
  assert.equal(neutral.rating, null);
  assert.equal(patternsPrompt(null), 'PATTERNS: not available (nothing computed)');
  const bars = series(falling());
  bars.push({ time: '2026-12-15', open: 150.2, high: 150.8, low: 146, close: 150.5, volume: 3000 });
  const prompt = patternsPrompt(detectPatterns(bars, ZONE, 'bullish'));
  assert.match(prompt, /^PATTERNS \(found by code; rating by quality and count\): Pattern rating 5 of 5/);
  assert.match(prompt, /\n- Hammer \(pin bar\), bullish, quality \d+, on the latest candle: A wick \d+% of the candle/);
});
