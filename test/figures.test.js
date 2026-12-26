import assert from 'node:assert/strict';
import { test } from 'node:test';

import { figureTracer } from '../lib/figures.js';
import { unsupportedClaims } from '../lib/snapshot.js';

const quarter = (period_end, revenue_cr, net_profit_cr, net_margin_pct) => ({ period_end, revenue_cr, net_profit_cr, net_margin_pct });
const SNAPSHOT = {
  status: 'verified',
  metrics: [{ name: 'total_assets', normalized_value: 8000 }], history: { equity_to_assets_pct: 62.5 }, derived: {}, valuation: {}, segments: null,
  comparatives: { growth: { revenue_yoy_pct: 20, net_profit_yoy_pct: 25 }, prior_quarter: quarter('2026-06-30', 1100, 140, 12.7), quarters: [quarter('2026-09-30', 1200, 150, 12.5), quarter('2026-06-30', 1100, 140, 12.7)], trailing_12m: { revenue_cr: 4000, net_profit_cr: 480 } },
};
const EVIDENCE = {
  financial_snapshot: SNAPSHOT,
  prices: [{ price: 90 }],
  earlier_decision: { reason: 'Margin of 77.7% and Rs 9,999 crore.' },
  sources: [
    { title: 'Segments', evidence: { segments: [{ segment: 'Paints', revenue_crore: 700, result_margin_percent: 24.3, result_before_tax_and_finance_costs_crore: -71.9 }] } },
    { title: 'Shareholding', evidence: { promoter_percent: 63.27 } },
    { title: 'Technicals', evidence: { indicators: { close: 91, sma20: 100, high_52w: 120 } } },
    { title: 'Announcement', evidence: { document_text: 'Order worth Rs 15,000 crore. Capacity up 35 per cent. Plan of 1.5 lakh crore.' } },
  ],
};
const tracer = figureTracer(EVIDENCE, [{ title: 'Order book at Rs 2,345 crore', snippet: 'Exports rose 8.4%' }]);

test('figures that stand in the evidence, or follow from it, are traced', () => {
  for (const said of [
    'The Paints margin is 24.3%.', 'Promoters hold 63.27%.', 'Paints lost 71.9 crore.', 'An order of Rs 15,000 crore was won.', 'Capacity is up 35%.', 'The plan is 1.5 lakh crore.', 'The order book is 2,345 crore.',
    'Exports rose 8.4%.', 'The price is 10% below its 20-day average.', 'The price is 25% below the 52-week high.', 'Profit rose 7.1% from the last quarter.', 'The margin of the last twelve months is 12%.',
  ]) assert.deepEqual(tracer.untraced(said), [], said);
});

test('figures that stand nowhere are named, also without a currency sign', () => {
  assert.deepEqual(tracer.untraced('A one-time gain of 1,777 crore. The margin is 41.9%.'), ['amount 1,777 crore', 'figure 41.9%']);
  assert.deepEqual(tracer.untraced('A figure of 77.7% and 9,999 crore from the last decision proves nothing.'), ['figure 77.7%', 'amount 9,999 crore']);
});

test('what may happen, and the answer\'s own terms, are no claims', () => {
  assert.deepEqual(tracer.untraced('The price could fall 44%. If the margin drops to 3.3% the case ends. Confidence is 58%.'), []);
});

test('a filed segment margin or holding is no unsupported claim; an invented growth figure still is', () => {
  assert.deepEqual(unsupportedClaims('Promoter holding rose to 63.27% year-on-year.', SNAPSHOT, tracer), []);
  assert.equal(unsupportedClaims('Promoter holding rose to 63.27% year-on-year.', SNAPSHOT).length, 1, 'without the tracer it was called unsupported');
  assert.match(unsupportedClaims('Revenue grew 45% year-on-year.', SNAPSHOT, tracer)[0], /growth figure 45%/);
});

test('a figure of the debate that is nowhere in the evidence is taken out of every message, the others are left alone', () => {
  const said = 'The verified gain of 1,777 crore explains it. Paints made 24.3% and 41.9% elsewhere. The 1,777 crore is large.';
  const out = '[a figure that is not in the evidence]';
  const clean = `The verified gain of ${out} explains it. Paints made 24.3% and ${out} elsewhere. The ${out} is large.`;
  assert.deepEqual(tracer.hidden([said]), [clean]);
  assert.deepEqual(tracer.hidden([clean]), [clean], 'a second time changes nothing');
  assert.equal(JSON.parse(tracer.hidden([JSON.stringify({ message: said })])[0]).message, clean, 'a saved answer stays readable');
  const doubted = 'The claim of 1,777 crore is unverified.';
  assert.equal(tracer.hidden([said, 'A gain of 1,777 crore.', doubted])[2], `The claim of ${out} is unverified.`, 'also where one message alone would not show it');
});

test('an answer that says a figure is unproven, or names a confidence, does not claim it', () => {
  const said = 'The Rs 1,777 crore gain is not in the evidence. The last decision had a confidence of 58% and profit fell.';
  assert.deepEqual(tracer.untraced(said), []);
  assert.deepEqual(unsupportedClaims(said, SNAPSHOT, tracer), []);
});

test('figures worked out from the evidence are traced: a difference, a share of revenue, equity from the assets', () => {
  for (const said of ['Revenue rose from 1,100 crore to 1,200 crore, 100 crore more.', 'Paints is 58.3% of revenue.', 'Equity is 5,000 crore.', 'It owes 3,000 crore, 37.5% of its assets.']) assert.deepEqual(tracer.untraced(said), [], said);
  assert.deepEqual(tracer.untraced('Equity is 7,510 crore.'), ['amount 7,510 crore']);
});
