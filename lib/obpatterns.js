// Chart patterns on the daily candles of an Order Block share, found by fixed rules in code. Only RECENT patterns of GOOD quality are kept: a candle pattern must have formed in the last 5 candles, a
// structure (double bottom or top, range breakout) in the last 10; quality is 0 to 100 and anything under 60 is dropped. The rating (0 to 5 stars) weighs how good and how recent each pattern is and counts
// more patterns for less each (1, 1/2, 1/4 ...); patterns against the setup take half of that off. These rules are judgement: no replay of past blocks measured them, so they inform and never move a verdict.
const MIN_QUALITY = 60;
const CANDLE_AGE = 5;
const STRUCTURE_AGE = 10;
const MAX_KEPT = 6;
const num = (value) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null);
const round = (value, places = 0) => Math.round(value * 10 ** places) / 10 ** places;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const DAY_WORD = (age) => (age === 0 ? 'on the latest candle' : age === 1 ? '1 day ago' : age + ' days ago');

// recency weight: the latest candle counts fully, each day older counts 12% less, never under 30%
const weightOf = (age) => Math.max(0.3, 1 - age * 0.12);

export function detectPatterns(rawBars, zone = null, bias = '') {
  const bars = (Array.isArray(rawBars) ? rawBars : []).map((b) => ({ time: String(b?.time || ''), o: num(b?.open), h: num(b?.high), l: num(b?.low), c: num(b?.close), v: num(b?.volume) ?? 0 }))
    .filter((b) => b.o !== null && b.h !== null && b.l !== null && b.c !== null);
  const n = bars.length;
  if (n < 40) return { available: false, reason: 'Too few daily candles to look for patterns.' };
  const o = bars.map((b) => b.o); const h = bars.map((b) => b.h); const l = bars.map((b) => b.l); const c = bars.map((b) => b.c); const v = bars.map((b) => b.v);
  const last = n - 1;
  const trueRange = (i) => Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  const atr = mean(Array.from({ length: 14 }, (_, k) => trueRange(last - k)));
  if (!(atr > 0)) return { available: false, reason: 'The candles show no range.' };
  const body = (i) => Math.abs(c[i] - o[i]);
  const range = (i) => h[i] - l[i];
  const volRatio = (i) => { const avg = mean(v.slice(Math.max(0, i - 20), i)); return avg > 0 ? v[i] / avg : 1; };
  const volumePoints = (i, top) => (volRatio(i) >= 1.2 ? Math.min(top, (volRatio(i) - 1) * top) : 0);
  // how far the price moved in the k candles before i, in units of the average daily range; the reversal patterns need a clear move to reverse
  const trend = (i, k = 5) => (c[i - 1] - c[i - 1 - k]) / atr;
  const moveBonus = (moved, top) => (moved >= 2.5 ? top : moved >= 1.5 ? top / 2 : 0);
  const up = zone && num(zone.low) !== null && num(zone.high) !== null ? { low: Number(zone.low), high: Number(zone.high) } : null;
  // at the block: a low inside or just above a support block, a high inside or just below a resistance block
  const atBlock = (i, dir) => (up ? (dir === 'bullish' ? l[i] <= up.high * 1.01 && l[i] >= up.low * 0.97 : h[i] >= up.low * 0.99 && h[i] <= up.high * 1.03) : false);
  const found = [];
  const add = (key, name, dir, kind, age, quality, note, index) => {
    const q = Math.round(clamp(quality, 0, 100));
    if (q < MIN_QUALITY || age > (kind === 'candle' ? CANDLE_AGE : STRUCTURE_AGE) - 1) return;
    found.push({ key, name, direction: dir, kind, age, date: bars[index].time.slice(0, 10), quality: q, weight: round(weightOf(age), 2), effective: round(q * weightOf(age), 1), note });
  };

  // ---- single and three-candle patterns, the last five candles
  for (let i = last; i >= last - CANDLE_AGE + 1; i--) {
    const age = last - i;
    const p = i - 1;
    // engulfing: a body that swallows the one before it, against the move before
    for (const dir of ['bullish', 'bearish']) {
      const bull = dir === 'bullish';
      const opposite = bull ? c[p] < o[p] && c[i] > o[i] && o[i] <= c[p] && c[i] >= o[p] : c[p] > o[p] && c[i] < o[i] && o[i] >= c[p] && c[i] <= o[p];
      if (opposite && body(i) > body(p) && body(i) >= 0.5 * atr) {
        const moved = bull ? -trend(i) : trend(i);
        add(bull ? 'bullish_engulfing' : 'bearish_engulfing', bull ? 'Bullish engulfing' : 'Bearish engulfing', dir, 'candle', age,
          30 + Math.min(20, (body(i) / Math.max(body(p), 1e-9) - 1) * 20) + moveBonus(moved, 15) + volumePoints(i, 15) + (atBlock(i, dir) ? 10 : 0),
          'A body ' + round(body(i) / Math.max(body(p), 1e-9), 1) + ' times the one before it' + (volRatio(i) >= 1.2 ? ', on ' + round(volRatio(i), 1) + ' times the usual volume' : '') + (atBlock(i, dir) ? ', at the block' : '') + '.', i);
      }
      // pin bar: a long wick pushed back out of one side (hammer on the buy side, shooting star on the sell side)
      const wick = bull ? Math.min(o[i], c[i]) - l[i] : h[i] - Math.max(o[i], c[i]);
      const other = bull ? h[i] - Math.max(o[i], c[i]) : Math.min(o[i], c[i]) - l[i];
      if (range(i) >= 0.8 * atr && wick >= 2 * body(i) && wick >= 0.6 * range(i) && other <= 0.25 * range(i)) {
        const moved = bull ? -trend(i) : trend(i);
        add(bull ? 'hammer' : 'shooting_star', bull ? 'Hammer (pin bar)' : 'Shooting star (pin bar)', dir, 'candle', age,
          30 + Math.min(20, (wick / range(i) - 0.6) * 100) + Math.min(15, (range(i) / atr - 0.8) * 15) + moveBonus(moved, 15) + volumePoints(i, 10) + (atBlock(i, dir) ? 10 : 0),
          'A wick ' + round(wick / range(i) * 100) + '% of the candle' + (atBlock(i, dir) ? ', at the block' : '') + '.', i);
      }
    }
    // morning and evening star: a big candle, a small one, then a big one back through the middle of the first
    if (i >= 2) {
      const a = i - 2; const b = i - 1;
      const midA = (o[a] + c[a]) / 2;
      if (c[a] < o[a] && body(a) >= 0.6 * atr && body(b) <= 0.35 * body(a) && Math.max(o[b], c[b]) <= c[a] + 0.1 * body(a) && c[i] > o[i] && c[i] > midA) {
        add('morning_star', 'Morning star', 'bullish', 'candle', age, 35 + Math.min(20, ((c[i] - midA) / body(a)) * 20) + moveBonus(-trend(a, 4), 10) + volumePoints(i, 15) + (atBlock(i, 'bullish') ? 10 : 0),
          'Closed ' + round(((c[i] - midA) / body(a)) * 100) + '% of the first candle above its middle' + (atBlock(i, 'bullish') ? ', at the block' : '') + '.', i);
      }
      if (c[a] > o[a] && body(a) >= 0.6 * atr && body(b) <= 0.35 * body(a) && Math.min(o[b], c[b]) >= c[a] - 0.1 * body(a) && c[i] < o[i] && c[i] < midA) {
        add('evening_star', 'Evening star', 'bearish', 'candle', age, 35 + Math.min(20, ((midA - c[i]) / body(a)) * 20) + moveBonus(trend(a, 4), 10) + volumePoints(i, 15) + (atBlock(i, 'bearish') ? 10 : 0),
          'Closed ' + round(((midA - c[i]) / body(a)) * 100) + '% of the first candle below its middle' + (atBlock(i, 'bearish') ? ', at the block' : '') + '.', i);
      }
    }
  }

  // ---- the block itself: a wick into it, then a close back out of it (support rejected for a buy-side block, resistance for a sell-side one)
  if (up && (bias === 'bullish' || bias === 'bearish')) {
    const bull = bias === 'bullish';
    for (let i = last; i >= last - CANDLE_AGE + 1; i--) {
      const wick = bull ? Math.min(o[i], c[i]) - l[i] : h[i] - Math.max(o[i], c[i]);
      const touched = bull ? l[i] <= up.high && l[i] >= up.low - 0.5 * atr && c[i] > up.high : h[i] >= up.low && h[i] <= up.high + 0.5 * atr && c[i] < up.low;
      if (touched && range(i) > 0 && wick >= 0.4 * range(i)) {
        const away = bull ? c[i] - up.high : up.low - c[i];
        const held = bull ? c[last] > up.high : c[last] < up.low;
        add('block_rejection', bull ? 'Support block rejected' : 'Resistance block rejected', bias, 'candle', last - i,
          40 + Math.min(20, (wick / range(i) - 0.4) * 50) + clamp((away / atr) * 15, 0, 15) + volumePoints(i, 10) + (held ? 10 : 0),
          'A wick of ' + round((wick / range(i)) * 100) + '% of the candle into the block and a close ' + (held ? 'that still holds' : 'outside it') + '.', i);
        break;
      }
    }
  }

  // ---- double bottom and double top: two pivots at nearly the same level 8 to 30 candles apart, with a clear swing between them
  const pivots = (high) => {
    const out = [];
    for (let j = Math.max(3, last - 45); j <= last - 3; j++) {
      const series = high ? h : l;
      const before = series.slice(j - 3, j); const after = series.slice(j + 1, j + 4);
      if (high ? series[j] > Math.max(...before) && series[j] >= Math.max(...after) : series[j] < Math.min(...before) && series[j] <= Math.min(...after)) out.push(j);
    }
    return out;
  };
  for (const dir of ['bullish', 'bearish']) {
    const bull = dir === 'bullish';
    const list = pivots(!bull);
    let best = null;
    for (let x = 0; x < list.length; x++) {
      for (let y = x + 1; y < list.length; y++) {
        const j1 = list[x]; const j2 = list[y];
        if (j2 - j1 < 8 || j2 - j1 > 30 || last - j2 > STRUCTURE_AGE + 3) continue;
        const p1 = bull ? l[j1] : h[j1]; const p2 = bull ? l[j2] : h[j2];
        const diff = Math.abs(p1 - p2) / ((p1 + p2) / 2);
        if (diff > 0.01) continue;
        const between = bull ? Math.max(...h.slice(j1, j2 + 1)) : Math.min(...l.slice(j1, j2 + 1));
        const neckline = between;
        const swing = (bull ? neckline - Math.min(p1, p2) : Math.max(p1, p2) - neckline) / ((p1 + p2) / 2);
        if (swing < Math.max(0.04, (2 * atr) / c[last])) continue;
        const confirmedAt = (() => { for (let k = j2 + 1; k <= last; k++) if (bull ? c[k] > neckline : c[k] < neckline) return k; return -1; })();
        const age = confirmedAt >= 0 ? last - confirmedAt : last - j2;
        const quality = 30 + (1 - diff / 0.01) * 20 + Math.min(10, (swing - 0.04) * 100) + (mean(v.slice(j2 - 1, j2 + 2)) < mean(v.slice(j1 - 1, j1 + 2)) ? 10 : 0) + (confirmedAt >= 0 ? 20 : 0)
          + (up && (bull ? p2 <= up.high * 1.01 && p2 >= up.low * 0.97 : p2 >= up.low * 0.99 && p2 <= up.high * 1.03) ? 10 : 0);
        if (!best || quality > best.quality) best = { j1, j2, p1, p2, neckline, age, quality, confirmed: confirmedAt >= 0, diff };
      }
    }
    if (best) {
      add(bull ? 'double_bottom' : 'double_top', bull ? 'Double bottom' : 'Double top', dir, 'structure', best.age, best.quality,
        'Two ' + (bull ? 'lows' : 'highs') + ' ' + round(best.diff * 100, 1) + '% apart, ' + (best.j2 - best.j1) + ' candles apart, ' + (best.confirmed ? 'and a close beyond the neckline ' + best.neckline.toFixed(2) + '.' : 'the neckline ' + best.neckline.toFixed(2) + ' not yet broken.'), best.j2);
    }
  }

  // ---- range breakout and breakdown: the first close beyond a sideways 20-candle range (no wider than 12%, going nowhere), still holding; one per direction
  const done = new Set();
  for (let i = last; i >= last - 4; i--) {
    const window = Array.from({ length: 20 }, (_, k) => i - 1 - k);
    const top = Math.max(...window.map((k) => h[k])); const bottom = Math.min(...window.map((k) => l[k]));
    const width = (top - bottom) / bottom;
    // a range that is a trend (a steady fall or rise) has no edge to break
    if (width > 0.12 || Math.abs(c[i - 1] - c[i - 20]) > 0.6 * (top - bottom)) continue;
    for (const dir of ['bullish', 'bearish']) {
      const bull = dir === 'bullish';
      if (done.has(dir)) continue;
      if (bull ? !(c[i] > top && c[i - 1] <= top) : !(c[i] < bottom && c[i - 1] >= bottom)) continue;
      const holds = bull ? c[last] >= top : c[last] <= bottom;
      if (!holds) continue;
      const closePos = range(i) > 0 ? (bull ? (c[i] - l[i]) / range(i) : (h[i] - c[i]) / range(i)) : 0;
      add(bull ? 'range_breakout' : 'range_breakdown', bull ? 'Breakout above the 20-day range' : 'Breakdown below the 20-day range', dir, 'structure', last - i,
        25 + (volRatio(i) >= 1.2 ? Math.min(25, (volRatio(i) - 1) * 25) : 0) + (closePos >= 0.7 ? 10 : 0) + (width <= 0.05 ? 20 : width <= 0.08 ? 10 : 0) + (bull ? c[last] >= c[i] : c[last] <= c[i]) * 5,
        'A close ' + (bull ? 'above ' + top.toFixed(2) : 'below ' + bottom.toFixed(2)) + ', the edge of a ' + round(width * 100, 1) + '% wide range, on ' + round(volRatio(i), 1) + ' times the usual volume.', i);
      done.add(dir);
    }
  }

  const kept = found.sort((a, b) => b.effective - a.effective).slice(0, MAX_KEPT);
  const side = bias === 'bullish' || bias === 'bearish' ? bias : '';
  const rate = (list) => list.reduce((sum, p, k) => sum + p.effective / 2 ** k, 0);
  const supporting = side ? kept.filter((p) => p.direction === side) : [];
  const against = side ? kept.filter((p) => p.direction !== side) : [];
  const score = side ? clamp(rate(supporting) - 0.5 * rate(against), 0, 100) : null;
  // one good pattern is 2 or 3 stars, 4 needs a very good one or two, 5 needs two very good ones
  const stars = score === null ? null : clamp(Math.round((score - 30) / 14), 0, 5);
  const label = stars === null ? '' : ['none', 'weak', 'fair', 'good', 'strong', 'very strong'][stars];
  const line = (p) => p.name + ' (quality ' + p.quality + ', ' + DAY_WORD(p.age) + ')';
  const text = !kept.length ? 'No recent chart pattern of good quality (60 or more out of 100) was found on the daily candles.'
    : side ? 'Pattern rating ' + stars + ' of 5 (' + label + '): ' + (supporting.length ? supporting.length + ' supporting: ' + supporting.map(line).join(', ') : 'nothing supports this setup')
      + (against.length ? '; ' + against.length + ' against: ' + against.map(line).join(', ') : '') + '.'
      : kept.map(line).join(', ') + '.';
  return {
    available: true,
    rating: side ? { stars, score: round(score, 1), label, supporting: supporting.length, against: against.length } : null,
    patterns: kept,
    text,
    note: 'Found by fixed rules on the daily candles: only patterns of the last ' + CANDLE_AGE + ' candles (structures: ' + STRUCTURE_AGE + ') with a quality of ' + MIN_QUALITY + ' or more out of 100. The rating weighs quality and recency, and each further pattern counts half '
      + 'of the one before. These rules were not part of the past test: they inform the verdict and never change it.',
  };
}

// The line the model reads. It may mention a pattern and must not change a number.
export function patternsPrompt(p) {
  if (!p || !p.available) return 'PATTERNS: not available (' + (p?.reason || 'nothing computed') + ')';
  return 'PATTERNS (found by code; rating by quality and count): ' + p.text + (p.patterns.length ? '\n' + p.patterns.map((x) => '- ' + x.name + ', ' + x.direction + ', quality ' + x.quality + ', ' + DAY_WORD(x.age) + ': ' + x.note).join('\n') : '');
}
