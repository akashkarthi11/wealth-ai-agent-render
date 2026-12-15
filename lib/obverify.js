// Order Block verification (action ob_verify): the BSS sends one share's daily candles and its Order Block facts. This code computes a fixed library of indicators from the candles,
// decides what each one says about the setup, and places the setup in a group a replay of past blocks measured. The model chooses the indicators that matter, explains them and gives a
// verdict inside the limits of that group. Every number and every reading in the answer comes from this code, never from the model. Stateless: nothing is read or saved here.
// When the BSS also sends the share's filed results, promoter holding and board meetings, the fundamentals are worked out from them (obfund.js) and can make the verdict more careful.
import { AgentError, callModels, modelOrder } from './model.js';
import { detectPatterns, patternsPrompt } from './obpatterns.js';
import { applyFundamentals, checkedView, fundamentalsOf, fundamentalsPrompt, validateFundamentals } from './obfund.js';

const TICKER = /^[A-Z0-9&-]{1,30}$/;
const MAX_BARS = 400;
const MIN_BARS = 60;
const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value) => (value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null);
const round = (value, places = 2) => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);

// ---- the indicator library: name -> what it measures (the prompt shows this list; the model may name only these) ----
export const INDICATORS = Object.freeze({
  rsi14: 'RSI(14): 0-100 momentum; above 70 stretched up, below 30 stretched down',
  ema_trend: 'Close against EMA20, EMA50 and EMA200 in percent, and how many of the three the close is above (0-3)',
  macd_hist: 'MACD(12,26,9) histogram: positive = momentum up, negative = momentum down; also the MACD and signal lines',
  adx14: 'ADX(14): trend strength (above 25 = trending, below 20 = no trend) with +DI and -DI',
  bollinger_pct_b: 'Bollinger(20,2) %B: 0 = at the lower band, 1 = at the upper band; also the band width in percent',
  volume_surge: 'Latest volume divided by its 20-day average; above 1.5 = unusual interest',
  updown_volume: 'Volume on up days divided by volume on down days over 20 days; above 1 = buying heavier',
  stochastic_k: 'Stochastic %K(14): 0-100 position in the 14-day range',
  roc_20: 'Price change over 20 days in percent',
  range_position: 'Where the close sits inside its 52-week (up to 250 days) range: 0 = at the low, 100 = at the high',
  atr_pct: 'ATR(14) as a percent of price: how much the share moves in a day',
  rel_strength_60: 'Share return over 60 days minus the index return over 60 days, in percent (only when index candles were sent)',
  ichimoku_cloud: 'Ichimoku(9,26,52) cloud position: percent the close is above the cloud top (positive), below the cloud bottom (negative) or inside it (0); a past-block test found above 10 = a weak bullish tilt',
  trix15: 'TRIX(15): one-day percent change of the triple EMA(15); above 0 = momentum rising; a past-block test found above about 0.35 = a weak bullish tilt',
  cpr_width: 'Central pivot range width of the last day in percent of the pivot; a past-block test found above about 0.7 = a weak bullish tilt',
  linreg_trend: 'Slope of the 50-day regression line of the close in percent per day times its R-squared (fit 0-1); high positive = a clean steady uptrend; a past-block test found above about 0.25 = a weak bullish tilt',
  weekly_trend: 'Close against the 30-week average in percent (a week = five sessions); also against the 10-week average and the change over 13 weeks',
  weekly_rsi: 'RSI(14) on weekly closes: 0-100 momentum of the larger trend',
  roc_60: 'Price change over 60 days in percent',
  roc_5: 'Price change over 5 days in percent',
  open_gap: 'Latest open against the previous close in percent; negative = opened lower',
  zone_width: 'Height of the Order Block zone in percent of the price; also in multiples of the daily range (ATR)',
});

const closes = (bars) => bars.map((b) => b.close);

function ema(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  const out = [];
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out.push(prev);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function wilder(values, period) {
  if (values.length < period) return [];
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = [prev];
  for (let i = period; i < values.length; i++) {
    prev = (prev * (period - 1) + values[i]) / period;
    out.push(prev);
  }
  return out;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;
  const gains = [];
  const losses = [];
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gains.push(Math.max(d, 0));
    losses.push(Math.max(-d, 0));
  }
  const g = wilder(gains, period).at(-1);
  const l = wilder(losses, period).at(-1);
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}

function trueRanges(bars) {
  return bars.slice(1).map((b, i) => Math.max(b.high - b.low, Math.abs(b.high - bars[i].close), Math.abs(b.low - bars[i].close)));
}

function adx(bars, period = 14) {
  if (bars.length < period * 2 + 1) return null;
  const plus = [];
  const minus = [];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high;
    const down = bars[i - 1].low - bars[i].low;
    plus.push(up > down && up > 0 ? up : 0);
    minus.push(down > up && down > 0 ? down : 0);
  }
  const tr = wilder(trueRanges(bars), period);
  const p = wilder(plus, period);
  const m = wilder(minus, period);
  const dx = tr.map((t, i) => {
    const pdi = t === 0 ? 0 : (100 * p[i]) / t;
    const mdi = t === 0 ? 0 : (100 * m[i]) / t;
    return { pdi, mdi, dx: pdi + mdi === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / (pdi + mdi) };
  });
  const smooth = wilder(dx.map((d) => d.dx), period);
  const last = dx.at(-1);
  return { adx: smooth.at(-1), plusDi: last.pdi, minusDi: last.mdi };
}

function trixNow(values, period) {
  const k = 2 / (period + 1);
  let e1 = values[0];
  let e2 = e1;
  let e3 = e1;
  let prev = null;
  for (let i = 1; i < values.length; i++) {
    e1 += k * (values[i] - e1);
    e2 += k * (e1 - e2);
    e3 += k * (e2 - e3);
    if (i === values.length - 2) prev = e3;
  }
  return prev ? (e3 / prev - 1) * 100 : null;
}

// Cloud as it stands today: built from the candle 26 days back.
function cloudPosition(bars) {
  const s = bars.length - 1 - 26;
  if (s < 51) return null;
  const mid = (n) => {
    const w = bars.slice(s - n + 1, s + 1);
    return (Math.max(...w.map((b) => b.high)) + Math.min(...w.map((b) => b.low))) / 2;
  };
  const a = (mid(9) + mid(26)) / 2;
  const b = mid(52);
  const last = bars.at(-1).close;
  const top = Math.max(a, b);
  const bottom = Math.min(a, b);
  return last > top ? ((last - top) / last) * 100 : last < bottom ? ((last - bottom) / last) * 100 : 0;
}

const pctChange = (now, before) => (before ? ((now - before) / before) * 100 : null);

// Weekly closes: weeks are five sessions counted back from the latest candle, so no calendar is needed.
function weeklyCloses(bars) {
  const out = [];
  for (let end = bars.length; end > 0; end -= 5) out.unshift(bars[end - 1].close);
  return out;
}

// Every indicator that can be worked out from the candles; one that cannot is simply absent (never guessed). zone = the Order Block's low and high, when the request carried them.
export function computeIndicators(bars, indexCloses = [], zone = null) {
  const c = closes(bars);
  const last = c.at(-1);
  const out = {};
  const r = rsi(c);
  if (r !== null) out.rsi14 = { value: round(r, 1) };
  const e20 = ema(c, 20).at(-1);
  const e50 = ema(c, 50).at(-1);
  const e200 = ema(c, 200).at(-1);
  if (e20 && e50) {
    const above = [e20, e50, e200].filter((e) => e && last > e).length;
    out.ema_trend = { value: above, vs_ema20_pct: round(pctChange(last, e20)), vs_ema50_pct: round(pctChange(last, e50)), vs_ema200_pct: e200 ? round(pctChange(last, e200)) : null };
  }
  const fast = ema(c, 12);
  const slow = ema(c, 26);
  if (slow.length >= 9) {
    const macd = slow.map((s, i) => fast[i + (fast.length - slow.length)] - s);
    const signal = ema(macd, 9);
    out.macd_hist = { value: round(macd.at(-1) - signal.at(-1), 3), macd: round(macd.at(-1), 3), signal: round(signal.at(-1), 3) };
  }
  const a = adx(bars);
  if (a) out.adx14 = { value: round(a.adx, 1), plus_di: round(a.plusDi, 1), minus_di: round(a.minusDi, 1) };
  if (c.length >= 20) {
    const w = c.slice(-20);
    const mean = w.reduce((x, y) => x + y, 0) / 20;
    const sd = Math.sqrt(w.reduce((x, y) => x + (y - mean) ** 2, 0) / 20);
    if (sd > 0) out.bollinger_pct_b = { value: round((last - (mean - 2 * sd)) / (4 * sd), 2), width_pct: round(((4 * sd) / mean) * 100, 1) };
  }
  const vols = bars.map((b) => b.volume);
  if (vols.length >= 21 && vols.slice(-21, -1).some((v) => v > 0)) {
    const avg = vols.slice(-21, -1).reduce((x, y) => x + y, 0) / 20;
    if (avg > 0) out.volume_surge = { value: round(vols.at(-1) / avg, 2) };
    let up = 0;
    let down = 0;
    for (let i = bars.length - 20; i < bars.length; i++) (bars[i].close >= bars[i - 1].close ? (up += bars[i].volume) : (down += bars[i].volume));
    if (down > 0) out.updown_volume = { value: round(up / down, 2) };
  }
  if (bars.length >= 14) {
    const w = bars.slice(-14);
    const hi = Math.max(...w.map((b) => b.high));
    const lo = Math.min(...w.map((b) => b.low));
    if (hi > lo) out.stochastic_k = { value: round(((last - lo) / (hi - lo)) * 100, 1) };
  }
  if (c.length > 20) out.roc_20 = { value: round(pctChange(last, c.at(-21))) };
  const year = bars.slice(-250);
  const hi = Math.max(...year.map((b) => b.high));
  const lo = Math.min(...year.map((b) => b.low));
  if (hi > lo) out.range_position = { value: round(((last - lo) / (hi - lo)) * 100, 0), high: round(hi), low: round(lo), days: year.length };
  const atr = wilder(trueRanges(bars), 14).at(-1);
  if (atr && last) out.atr_pct = { value: round((atr / last) * 100, 2) };
  const cloud = cloudPosition(bars);
  if (cloud !== null) out.ichimoku_cloud = { value: round(cloud) };
  const trix = c.length >= 50 ? trixNow(c, 15) : null;
  if (trix !== null) out.trix15 = { value: round(trix, 3) };
  const yb = bars.at(-2);
  const pivot = (yb.high + yb.low + yb.close) / 3;
  if (pivot > 0) out.cpr_width = { value: round((Math.abs(2 * pivot - (yb.high + yb.low)) / pivot) * 100, 2) };
  if (c.length >= 50) {
    const y = c.slice(-50);
    const mean = y.reduce((a, b) => a + b, 0) / 50;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    y.forEach((v, i) => {
      sxy += (i - 24.5) * (v - mean);
      sxx += (i - 24.5) ** 2;
      syy += (v - mean) ** 2;
    });
    if (syy > 0 && mean > 0) {
      const r2 = (sxy * sxy) / (sxx * syy);
      out.linreg_trend = { value: round((sxy / sxx / mean) * 100 * r2, 3), r_squared: round(r2, 2) };
    }
  }
  if (indexCloses.length > 60 && c.length > 60) {
    out.rel_strength_60 = { value: round(pctChange(last, c.at(-61)) - pctChange(indexCloses.at(-1), indexCloses.at(-61))) };
  }
  const wc = weeklyCloses(bars);
  const w10 = ema(wc, 10).at(-1);
  const w30 = ema(wc, 30).at(-1);
  if (w10 && w30) out.weekly_trend = { value: round(pctChange(last, w30)), vs_ema10_pct: round(pctChange(last, w10)), change_13w_pct: wc.length > 13 ? round(pctChange(last, wc.at(-14))) : null };
  const wr = rsi(wc);
  if (wr !== null) out.weekly_rsi = { value: round(wr, 1) };
  if (c.length > 60) out.roc_60 = { value: round(pctChange(last, c.at(-61))) };
  if (c.length > 5) out.roc_5 = { value: round(pctChange(last, c.at(-6))) };
  if (bars.at(-2).close > 0) out.open_gap = { value: round(pctChange(bars.at(-1).open, bars.at(-2).close)) };
  if (zone && zone.high > zone.low && last > 0) out.zone_width = { value: round(((zone.high - zone.low) / last) * 100), atr_multiple: atr ? round((zone.high - zone.low) / atr) : null };
  return out;
}

// ---- what a replay of past blocks found ----
// Source: the live daily rules replayed on Nifty 200 candles, October 2024 to December 2026, about 101,500 signals in three periods (to May 2025, to December 2025, 2026).
// "Worked" = the price moved the setup's way within 10 trading days. The cut-offs below are the ones measured there; scratch harness obv2, 2026-12-15.
const value = (ind, name, field = 'value') => (ind[name] && Number.isFinite(ind[name][field]) ? ind[name][field] : null);
const rule = (indicator, field, test, note) => ({ indicator, field, test, note });

// A sell-side block on a share that has already fallen hard failed more often than it worked; each line is one sign of that.
const SELL_AGAINST = [
  rule('rsi14', 'value', (x) => x <= 34.6, 'RSI already at or below 35'),
  rule('ichimoku_cloud', 'value', (x) => x <= -12.6, 'already far below the cloud'),
  rule('adx14', 'minus_di', (x) => x > 31.5, 'downward pressure (-DI) already above 31'),
  rule('ema_trend', 'vs_ema20_pct', (x) => x <= -4.66, 'already 4.7% or more below the 20-day average'),
  rule('ema_trend', 'vs_ema50_pct', (x) => x <= -7.76, 'already 7.8% or more below the 50-day average'),
  rule('weekly_trend', 'vs_ema10_pct', (x) => x <= -7.17, 'already 7% or more below the 10-week average'),
  rule('weekly_trend', 'value', (x) => x <= -10.77, 'already 10.8% or more below the 30-week average'),
  rule('weekly_rsi', 'value', (x) => x <= 38.27, 'weekly RSI already at or below 38'),
  rule('weekly_trend', 'change_13w_pct', (x) => x <= -16.2, 'already down 16% or more in 13 weeks'),
  rule('open_gap', 'value', (x) => x <= -0.26, 'opened lower than the previous close'),
  rule('roc_5', 'value', (x) => x <= -4.13, 'already down 4% or more in 5 days'),
  rule('roc_60', 'value', (x) => x <= -15.9, 'already down 16% or more in 60 days'),
];
const SELL_FOR = [
  rule('volume_surge', 'value', (x) => x <= 0.55, 'volume well below its average'),
  rule('linreg_trend', 'value', (x) => x > 0, 'the 50-day trend was still up'),
  rule('weekly_trend', 'change_13w_pct', (x) => x > 2.21, 'still up over 13 weeks'),
  rule('roc_60', 'value', (x) => x > 1.64, 'still up over 60 days'),
];
const BUY_FOR = [
  rule('linreg_trend', 'value', (x) => x > 0.245, 'a clean steady uptrend'),
  rule('ichimoku_cloud', 'value', (x) => x > 10.5, 'well above the cloud'),
  rule('trix15', 'value', (x) => x > 0.355, 'momentum rising'),
  rule('atr_pct', 'value', (x) => x >= 3.5, 'a fast-moving share (daily range 3.5% or more)'),
  rule('cpr_width', 'value', (x) => x > 0.71, 'a wide pivot range'),
];
const BUY_AGAINST = [
  rule('zone_width', 'value', (x) => x <= 1.88, 'a narrow zone (under 1.9% of the price)'),
  rule('bollinger_pct_b', 'width_pct', (x) => x <= 6.9, 'a quiet share (bands under 7% wide)'),
  rule('linreg_trend', 'value', (x) => x <= 0, 'no uptrend over 50 days'),
  rule('atr_pct', 'value', (x) => x < 2, 'a slow share (daily range under 2%)'),
];
// The usual reading of the other indicators for a buy-side block. The replay found no edge in them, so they move the verdict only inside the group's limits.
// A sell-side block has no such list: in the replay the usual readings pointed the wrong way for it.
const BUY_USUAL = {
  rsi14: (i) => (i.value >= 50 && i.value <= 75 ? 'agrees' : i.value < 40 ? 'disagrees' : 'neutral'),
  ema_trend: (i) => (i.value === 3 ? 'agrees' : i.value === 0 ? 'disagrees' : 'neutral'),
  macd_hist: (i) => (i.value > 0 ? 'agrees' : i.value < 0 ? 'disagrees' : 'neutral'),
  adx14: (i) => (i.value >= 25 && i.plus_di > i.minus_di ? 'agrees' : i.value >= 25 && i.minus_di > i.plus_di ? 'disagrees' : 'neutral'),
  updown_volume: (i) => (i.value >= 1.2 ? 'agrees' : i.value <= 0.8 ? 'disagrees' : 'neutral'),
  roc_20: (i) => (i.value > 0 ? 'agrees' : i.value < -5 ? 'disagrees' : 'neutral'),
  range_position: (i) => (i.value >= 60 ? 'agrees' : i.value <= 20 ? 'disagrees' : 'neutral'),
  rel_strength_60: (i) => (i.value > 0 ? 'agrees' : i.value <= -3 ? 'disagrees' : 'neutral'),
  weekly_trend: (i) => (i.value > 0 ? 'agrees' : 'neutral'),
  ichimoku_cloud: (i) => (i.value < 0 ? 'disagrees' : 'neutral'),
  trix15: (i) => (i.value < 0 ? 'disagrees' : 'neutral'),
};

// What the replay measured for each group through this very code (calib.mjs): how many of 100 such signals worked within 10 days, lowest and highest of the three periods, and the
// verdicts that result allows. Signals: buy_strong 9,509, buy_plain 29,733, buy_weak 9,706, sell_plain 35,746, sell_fallen 15,087. The usual indicator readings showed no edge inside a
// group (buy_plain rose 47.6 of 100 with more readings for than against, 48.5 without), so they explain a setup and never move its verdict.
export const GROUPS = Object.freeze({
  buy_strong: { allowed: ['confirm', 'caution'], backed: 'confirm', text: 'Past buy-side blocks that looked like this (a steady or fast-moving share, zone not narrow) rose within 10 days in 52 to 57 of 100 cases, gaining about 1% on average.' },
  buy_weak: { allowed: ['caution', 'reject'], backed: 'reject', text: 'Past buy-side blocks that looked like this (a quiet share, a narrow zone or no uptrend) rose within 10 days in only 38 to 49 of 100 cases.' },
  buy_plain: { allowed: ['caution'], backed: null, text: 'Past buy-side blocks like this were close to a coin flip: 46 to 51 of 100 rose within 10 days.' },
  sell_fallen: { allowed: ['reject'], backed: 'reject', text: 'Past sell-side blocks on shares that had already fallen this hard fell further within 10 days in only 39 to 47 of 100 cases, and lost 1.3% on average.' },
  sell_plain: { allowed: ['caution'], backed: null, text: 'Past sell-side blocks like this fell within 10 days in 50 to 54 of 100 cases, with an average move close to zero.' },
  none: { allowed: ['caution'], backed: null, text: 'The setup has no clear direction, so no past group applies.' },
});
const RANK = { reject: 0, caution: 1, confirm: 2 };

const hits = (rules, ind) => rules.filter((r) => { const x = value(ind, r.indicator, r.field); return x !== null && r.test(x); });

// The setup's group, and for every computed indicator what it says about the setup (agrees, disagrees, neutral) with the reason when a measured rule decided it.
export function assess(indicators, bias) {
  const side = bias === 'bullish' ? 'buy' : bias === 'bearish' ? 'sell' : null;
  const readings = {};
  for (const name of Object.keys(indicators)) readings[name] = { reading: 'neutral', measured: false, note: '' };
  if (!side) return { group: 'none', ...GROUPS.none, score: 0, readings };
  const forHits = hits(side === 'buy' ? BUY_FOR : SELL_FOR, indicators);
  const againstHits = hits(side === 'buy' ? BUY_AGAINST : SELL_AGAINST, indicators);
  for (const r of forHits) readings[r.indicator] = { reading: 'agrees', measured: true, note: r.note };
  for (const r of againstHits) readings[r.indicator] = { reading: 'disagrees', measured: true, note: readings[r.indicator].reading === 'disagrees' ? readings[r.indicator].note + '; ' + r.note : r.note };
  if (side === 'buy') {
    for (const [name, read] of Object.entries(BUY_USUAL)) if (indicators[name] && !readings[name].measured) readings[name] = { reading: read(indicators[name]), measured: false, note: '' };
  }
  const score = forHits.length - againstHits.length;
  const group = side === 'buy' ? (forHits.length >= 2 && againstHits.length === 0 ? 'buy_strong' : againstHits.length >= 2 ? 'buy_weak' : 'buy_plain') : score <= -3 ? 'sell_fallen' : 'sell_plain';
  return { group, ...GROUPS[group], score, readings };
}

// Where the setup stops holding and the nearest price that has capped it: half a daily range beyond the zone, and the 60-day extreme. Shown as facts; the replay found no profit in trading them.
export function levels(bars, zone, bias) {
  const up = bias === 'bullish';
  if (!zone || !(zone.high > zone.low) || (!up && bias !== 'bearish')) return null;
  const atr = wilder(trueRanges(bars), 14).at(-1);
  const last = bars.at(-1).close;
  if (!atr || !last) return null;
  const recent = bars.slice(-60);
  const stop = up ? zone.low - atr / 2 : zone.high + atr / 2;
  const target = up ? Math.max(...recent.map((b) => b.high)) : Math.min(...recent.map((b) => b.low));
  const risk = up ? last - stop : stop - last;
  const reward = up ? target - last : last - target;
  if (risk <= 0) return { broken: true, stop: round(stop), target: round(target), risk_pct: null, reward_pct: null, reward_risk: null };
  return { broken: false, stop: round(stop), target: round(target), risk_pct: round((risk / last) * 100), reward_pct: round((Math.max(0, reward) / last) * 100), reward_risk: round(Math.max(0, reward) / risk) };
}

// ---- request, prompt, answer ----

const FACTS = ['bias', 'label', 'zoneType', 'zoneState', 'weekBias'];
const FACT_NUMBERS = ['score', 'zoneLow', 'zoneHigh', 'zoneDistancePct', 'lastPrice', 'changePct', 'atrPct'];

export function validateVerify(body) {
  const bad = (why) => new AgentError('BAD_REQUEST', 'The Order Block request is not usable: ' + why);
  if (!body || typeof body !== 'object') throw bad('body');
  if (!TICKER.test(String(body.symbol || ''))) throw bad('symbol');
  if (!Array.isArray(body.bars) || body.bars.length < MIN_BARS || body.bars.length > MAX_BARS) throw bad('bars');
  const bars = body.bars.map((b) => ({ time: text(b?.time, 24), open: num(b?.open), high: num(b?.high), low: num(b?.low), close: num(b?.close), volume: num(b?.volume) ?? 0 }));
  if (bars.some((b) => b.open === null || b.high === null || b.low === null || b.close === null || b.close <= 0 || b.high < b.low)) throw bad('bars hold a bad candle');
  const index = (Array.isArray(body.indexCloses) ? body.indexCloses : []).slice(-MAX_BARS).map(num).filter((v) => v !== null && v > 0);
  const facts = {};
  const given = body.facts && typeof body.facts === 'object' ? body.facts : {};
  for (const key of FACTS) if (given[key] !== undefined && given[key] !== null) facts[key] = text(given[key], 40);
  for (const key of FACT_NUMBERS) if (num(given[key]) !== null) facts[key] = num(given[key]);
  return { symbol: String(body.symbol), name: text(body.name, 120) || String(body.symbol), sector: text(body.sector, 80), bars, indexCloses: index, facts, fundamentals: validateFundamentals(body.fundamentals) };
}

export function verifyPrompt(req, indicators, assessment = assess(indicators, req.facts.bias), fundamentals = null, patterns = null) {
  const library = Object.entries(INDICATORS).filter(([key]) => indicators[key]).map(([key, meaning]) => key + ': ' + meaning).join('\n');
  const readings = Object.entries(assessment.readings).map(([key, r]) => key + ': ' + r.reading + (r.note ? ' (measured on past blocks: ' + r.note + ')' : '')).join('\n');
  return {
    system: 'You verify an Order Block setup on an Indian share for a retail investor. An Order Block is the last opposite-coloured candle before a strong move; price tends to react when it returns to that zone. '
      + 'You are given the setup facts, indicators that were computed from the share\'s daily candles, what each indicator says about this setup (READINGS, already decided by fixed rules: never change one), '
      + 'and what a replay of about 100,000 past Order Block signals found for setups like this one (PAST TEST). Choose the 3 to 6 indicators that matter most for THIS setup, those marked "measured on past blocks" first, and say what each shows. '
      + 'Use ONLY the facts and indicator values given: never compute, estimate or remember a number, never name an indicator that is not in the list, never use news. '
      + 'A bullish bias is a buy-side block below price; a bearish bias is a sell-side block above. The PAST TEST decides which verdicts are possible: your verdict MUST be one of the ALLOWED VERDICTS. '
      + 'When two are allowed, choose the stronger one ("confirm" or "reject") only if the measured readings clearly support it, otherwise "caution". Your rationale must say what the past test found and must not contradict it. Do not promise returns. '
      + 'You are also given FUNDAMENTALS: figures worked out from the company\'s filed results, each with its reading for this setup (decided by fixed rules: never change one), and EVENTS that can move the price. '
      + 'They were not part of the past test, so they may make you more careful and never more confident. PATTERNS are chart patterns found by code with a rating: you may name one, never change its numbers. '
      + 'Answer only with JSON: {"verdict": one of the allowed verdicts, "confidence": 0 to 100, "indicators": [{"name": exactly a name from the list, "why": one short sentence using its value and its reading}], '
      + '"rationale": at most 3 plain sentences, "fundamental_view": at most 2 plain sentences on what the fundamentals and events mean for this setup, using only the figures given ("" when they are not available), '
      + '"risks": [at most 3 short strings]}.',
    user: 'SHARE: ' + req.name + ' (NSE ' + req.symbol + ')' + (req.sector ? ', sector ' + req.sector : '') + '\nSETUP: ' + JSON.stringify(req.facts)
      + '\nINDICATORS (computed from ' + req.bars.length + ' daily candles):\n' + JSON.stringify(indicators) + '\nMEANINGS:\n' + library
      + '\nREADINGS:\n' + readings + '\nPAST TEST: ' + assessment.text + '\nALLOWED VERDICTS: ' + assessment.allowed.join(', ') + '\n' + fundamentalsPrompt(fundamentals) + '\n' + patternsPrompt(patterns)
      + '\nYOUR TASK NOW: verify this setup with the indicators you judge most useful.',
  };
}

function parseJson(raw) {
  try {
    return JSON.parse(String(raw || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''));
  } catch {
    return null;
  }
}

const VERDICTS = ['confirm', 'caution', 'reject'];

// A reading in words, for an indicator the model named without a usable reason or that this code added itself.
const because = (name, r) => (r.note ? 'Measured on past blocks: ' + r.note + '.' : r.reading === 'neutral' ? 'No clear signal for this setup.' : 'The usual reading ' + r.reading + ' with the setup.');

// The model's answer, checked: a verdict from the three words moved inside the group's limits, only library names that were computed, each value and each reading taken from this code.
export function readVerify(raw, indicators, assessment = assess(indicators, null)) {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AgentError('BAD_ANSWER', 'The verification answer could not be read.');
  const verdict = String(parsed.verdict || '').toLowerCase();
  if (!VERDICTS.includes(verdict)) throw new AgentError('BAD_ANSWER', 'The verification verdict is not one of the three allowed.');
  const seen = new Set();
  const used = [];
  for (const entry of Array.isArray(parsed.indicators) ? parsed.indicators : []) {
    const name = String(entry?.name || '');
    if (!Object.hasOwn(INDICATORS, name) || !indicators[name] || seen.has(name)) continue;
    seen.add(name);
    const r = assessment.readings[name] || { reading: 'neutral', measured: false, note: '' };
    used.push({ name, value: indicators[name].value, details: indicators[name], reading: r.reading, measured: r.measured, why: text(entry.why, 200) || because(name, r) });
    if (used.length === 6) break;
  }
  // Every indicator a measured rule decided is shown, whether the model named it or not: they are what placed the setup in its group.
  for (const [name, r] of Object.entries(assessment.readings)) {
    if (used.length >= 8) break;
    if (r.measured && !seen.has(name)) {
      seen.add(name);
      used.push({ name, value: indicators[name].value, details: indicators[name], reading: r.reading, measured: true, why: because(name, r) });
    }
  }
  if (used.length < 2) throw new AgentError('BAD_ANSWER', 'The verification named too few known indicators.');
  const all = Object.values(assessment.readings);
  const agree = all.filter((r) => r.reading === 'agrees').length;
  const disagree = all.filter((r) => r.reading === 'disagrees').length;
  // The limits: a verdict outside the group's allowed ones becomes the allowed one nearest to it. No group ever worked in more than 57 of 100 cases, so the confidence shown is capped.
  const final = assessment.allowed.includes(verdict) ? verdict : [...assessment.allowed].sort((a, b) => Math.abs(RANK[a] - RANK[verdict]) - Math.abs(RANK[b] - RANK[verdict]) || Math.abs(RANK[a] - 1) - Math.abs(RANK[b] - 1))[0];
  const cap = final !== verdict ? 55 : assessment.backed === final ? 75 : 60;
  const confidence = Number(parsed.confidence);
  const rationale = text(parsed.rationale, 380);
  return {
    verdict: final,
    modelVerdict: verdict,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(cap, Math.round(confidence))) : Math.min(cap, 50),
    indicators: used,
    rationale: final === verdict ? rationale : text('The agent said "' + verdict + '"; the past test of setups like this allows only "' + final + '". ' + rationale, 500),
    risks: (Array.isArray(parsed.risks) ? parsed.risks : []).map((r) => text(r, 160)).filter(Boolean).slice(0, 3),
    tested: { group: assessment.group, text: assessment.text, agree, disagree },
    fundamentalView: text(parsed.fundamental_view, 320),
  };
}

export async function verifyOrderBlock({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 45000 }) {
  const req = validateVerify(body);
  const zone = Number.isFinite(req.facts.zoneLow) && Number.isFinite(req.facts.zoneHigh) ? { low: req.facts.zoneLow, high: req.facts.zoneHigh } : null;
  const indicators = computeIndicators(req.bars, req.indexCloses, zone);
  if (Object.keys(indicators).length < 4) throw new AgentError('BAD_REQUEST', 'Too few indicators could be computed from these candles.');
  const assessment = assess(indicators, req.facts.bias);
  const fundamentals = fundamentalsOf(req.fundamentals, { bias: req.facts.bias, price: req.facts.lastPrice ?? req.bars.at(-1).close, today: req.bars.at(-1).time, name: req.name, sector: req.sector });
  const patterns = detectPatterns(req.bars, zone, req.facts.bias);
  const prompt = verifyPrompt(req, indicators, assessment, fundamentals, patterns);
  const model = await callModels({ fetchImpl, token, models: modelOrder({ env }), deadline: startedAt + budgetMs, maxTokens: 900, temperature: 0.2,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  // The technical answer first, inside the limits of the past test; then the fundamentals, which can only make it more careful.
  const { fundamentalView, ...technical } = readVerify(model.raw, indicators, assessment);
  return { ok: true, symbol: req.symbol, ...applyFundamentals(technical, fundamentals, assessment.allowed), fundamentals: { ...fundamentals, view: checkedView(fundamentalView, fundamentals) }, patterns,
    levels: levels(req.bars, zone, req.facts.bias), computed: Object.keys(indicators), model: model.model, usage: model.usage || {} };
}
