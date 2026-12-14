// Order Block verification (action ob_verify): the BSS sends one share's daily candles and its Order Block facts. This code computes a fixed library of indicators from the candles;
// the model only chooses which of them it relies on and explains them. Every number in the answer is taken from the computed values, never from the model. Stateless: nothing is read or saved here.
import { AgentError, callModels, modelOrder } from './model.js';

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

// Every indicator that can be worked out from the candles; one that cannot is simply absent (never guessed).
export function computeIndicators(bars, indexCloses = []) {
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
  return out;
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
  return { symbol: String(body.symbol), name: text(body.name, 120) || String(body.symbol), sector: text(body.sector, 80), bars, indexCloses: index, facts };
}

export function verifyPrompt(req, indicators) {
  const library = Object.entries(INDICATORS).filter(([key]) => indicators[key]).map(([key, meaning]) => key + ': ' + meaning).join('\n');
  return {
    system: 'You verify an Order Block setup on an Indian share for a retail investor. An Order Block is the last opposite-coloured candle before a strong move; price tends to react when it returns to that zone. '
      + 'You are given the setup facts and indicators that were computed from the share\'s daily candles. Choose the 3 to 6 indicators that matter most for THIS setup and say what each shows. '
      + 'Use ONLY the facts and indicator values given: never compute, estimate or remember a number, never name an indicator that is not in the list, never use news. '
      + 'Judge whether the indicators agree with the setup\'s direction (bullish bias = a buy-side block below price; bearish = a sell-side block above): "confirm" when most chosen indicators agree, "reject" when most clearly disagree, otherwise "caution". '
      + 'An indicator that is stretched against the trade (for example RSI above 70 for a buy) counts as a warning, not as agreement. Do not promise returns. '
      + 'Answer only with JSON: {"verdict": "confirm" or "caution" or "reject", "confidence": 0 to 100, "indicators": [{"name": exactly a name from the list, "reading": "agrees" or "disagrees" or "neutral", "why": one short sentence using its value}], '
      + '"rationale": at most 3 plain sentences, "risks": [at most 3 short strings]}.',
    user: 'SHARE: ' + req.name + ' (NSE ' + req.symbol + ')' + (req.sector ? ', sector ' + req.sector : '') + '\nSETUP: ' + JSON.stringify(req.facts)
      + '\nINDICATORS (computed from ' + req.bars.length + ' daily candles):\n' + JSON.stringify(indicators) + '\nMEANINGS:\n' + library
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
const READINGS = ['agrees', 'disagrees', 'neutral'];

// The model's answer, checked: a verdict from the three words, only library names that were computed, and each value copied from the computed figures.
export function readVerify(raw, indicators) {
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
    const reading = String(entry.reading || '').toLowerCase();
    used.push({ name, value: indicators[name].value, details: indicators[name], reading: READINGS.includes(reading) ? reading : 'neutral', why: text(entry.why, 200) });
    if (used.length === 6) break;
  }
  if (used.length < 2) throw new AgentError('BAD_ANSWER', 'The verification named too few known indicators.');
  const confidence = Number(parsed.confidence);
  return {
    verdict,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(100, Math.round(confidence))) : 50,
    indicators: used,
    rationale: text(parsed.rationale, 500),
    risks: (Array.isArray(parsed.risks) ? parsed.risks : []).map((r) => text(r, 160)).filter(Boolean).slice(0, 3),
  };
}

export async function verifyOrderBlock({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 45000 }) {
  const req = validateVerify(body);
  const indicators = computeIndicators(req.bars, req.indexCloses);
  if (Object.keys(indicators).length < 4) throw new AgentError('BAD_REQUEST', 'Too few indicators could be computed from these candles.');
  const prompt = verifyPrompt(req, indicators);
  const model = await callModels({ fetchImpl, token, models: modelOrder({ env }), deadline: startedAt + budgetMs, maxTokens: 700, temperature: 0.2,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  return { ok: true, symbol: req.symbol, ...readVerify(model.raw, indicators), computed: Object.keys(indicators), model: model.model, usage: model.usage || {} };
}
