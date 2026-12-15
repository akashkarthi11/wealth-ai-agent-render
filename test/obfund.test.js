import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyFundamentals, checkedView, fundamentalsOf, fundamentalsPrompt, validateFundamentals } from '../lib/obfund.js';

const ENDS = ['2026-09-30', '2026-06-30', '2026-03-31', '2025-12-31', '2025-09-30', '2025-06-30', '2025-03-31', '2024-12-31'];
const TODAY = '2026-11-20';
// One row per quarter, newest first: revenue, profit before tax, net profit, earnings per share, total assets, total equity.
const history = (rows, ends = ENDS) => ({ basis: 'Consolidated', periods: rows.map((r, i) => ({ period_end: ends[i], months: 3, revenue_cr: r[0], profit_before_tax_cr: r[1], net_profit_cr: r[2], eps: r[3], total_assets_cr: r[4] ?? null, total_equity_cr: r[5] ?? null })) });
const holding = (latest, oldest, pledged = false) => ({ promoter_shares_pledged: pledged, last_quarters: [{ period_end: '2026-09-30', promoter_percent: latest }, { period_end: '2026-06-30', promoter_percent: (latest + oldest) / 2 }, { period_end: '2026-03-31', promoter_percent: oldest }] });
const year = (now, before, sheet = []) => [[...now, ...sheet], now, now, now, before, before, before, before];
const STRONG = { history: history(year([1150, 240, 180, 9], [1000, 200, 150, 7.5], [4000, 2400])), shareholding: holding(55, 55) };
const WEAK = { history: history(year([900, 100, 25, 1], [1000, 200, 150, 7.5], [8000, 1500])), shareholding: holding(47, 50, true) };
const of = (given, options = {}) => fundamentalsOf(validateFundamentals(given), { bias: 'bullish', price: 720, today: TODAY, name: 'ABC Ltd', sector: 'IT', ...options });
const fact = (f, name) => f.facts.find((x) => x.name === name);

test('what the BSS sends is cleaned: bad rows dropped, nothing usable is null', () => {
  assert.equal(validateFundamentals(null), null);
  assert.equal(validateFundamentals('x'), null);
  assert.equal(validateFundamentals({ history: { periods: [{ period_end: 'soon', revenue_cr: 1 }] }, shareholding: { last_quarters: [{ period_end: '2026-09-30' }] }, board_meetings: [{ purpose: 'Results' }] }), null);
  const clean = validateFundamentals({ history: { basis: 'Standalone', periods: [{ period_end: '2026-09-30T00:00:00', months: '3', revenue_cr: '10.5', net_profit_cr: 'n/a', profit_before_tax_cr: 2, hidden: 'x' }] },
    shareholding: { promoter_shares_pledged: 'yes', last_quarters: [{ period_end: '2026-06-30', promoter_percent: 50 }, { period_end: '2026-09-30', promoter_percent: '51.2' }] }, board_meetings: [{ meeting_date: '2026-11-25', purpose: ' Financial   Results ' }] });
  assert.deepEqual(clean.periods, [{ period_end: '2026-09-30', months: 3, revenue_cr: 10.5, net_profit_cr: null, pbt_cr: 2, eps: null, total_assets_cr: null, total_equity_cr: null }]);
  assert.deepEqual(clean.holdings.map((h) => h.promoter_percent), [51.2, 50], 'newest quarter first');
  assert.equal(clean.pledged, null, 'only a real yes or no counts');
  assert.deepEqual(clean.meetings, [{ date: '2026-11-25', purpose: 'Financial Results' }]);
  assert.equal(clean.basis, 'standalone');
});

test('a growing, well funded business is strong and supports a buy-side setup', () => {
  const f = of(STRONG);
  assert.equal(f.available, true);
  assert.equal(f.as_of, '2026-09-30');
  assert.equal(f.business, 'strong');
  assert.equal(f.fit, 'supports');
  assert.deepEqual([f.good, f.poor], [6, 0]);
  assert.equal(fact(f, 'revenue_yoy').value, 15);
  assert.equal(fact(f, 'profit_yoy').value, 20);
  assert.equal(fact(f, 'profit_yoy').label, 'Profit before tax, year on year');
  assert.deepEqual([fact(f, 'profit_trend').value, fact(f, 'profit_trend').unit, fact(f, 'profit_trend').quality], [4, 'of 4', 'good']);
  assert.deepEqual([fact(f, 'margin').value, fact(f, 'margin').quality], [20.9, 'plain'], 'less than one point better in a year');
  assert.equal(fact(f, 'profit_12m').value, 20);
  assert.deepEqual([fact(f, 'return_on_equity').value, fact(f, 'return_on_equity').quality], [30, 'good']);
  assert.deepEqual([fact(f, 'price_to_earnings').value, fact(f, 'price_to_earnings').quality], [20, 'plain']);
  assert.deepEqual([fact(f, 'equity_share').value, fact(f, 'equity_share').quality], [60, 'good']);
  assert.deepEqual([fact(f, 'promoter_holding').value, fact(f, 'promoter_holding').quality], [55, 'plain']);
  assert.match(fact(f, 'promoter_holding').why, /^Unchanged since 31 Mar 2026/);
  assert.equal(fact(f, 'revenue_yoy').reading, 'agrees');
  assert.equal(fact(f, 'price_to_earnings').reading, 'neutral');
  assert.match(f.text, /^The business looks strong: revenue up 15% year on year, .* That supports a buy-side setup\.$/);
  assert.match(f.note, /filed with NSE up to 30 Sep 2026 \(consolidated\).*never stronger/);
  assert.deepEqual(f.events, []);
  assert.equal(f.facts.some((x) => 'short' in x), false, 'the short wording stays inside');
});

test('the same business argues against a sell-side setup, and its good facts disagree with it', () => {
  const f = of(STRONG, { bias: 'bearish' });
  assert.equal(f.business, 'strong');
  assert.equal(f.fit, 'against');
  assert.equal(fact(f, 'revenue_yoy').reading, 'disagrees');
  assert.match(f.text, /A strong business makes a sell-side setup less reliable\.$/);
  const none = of(STRONG, { bias: '' });
  assert.equal(none.fit, 'neutral');
  assert.equal(fact(none, 'revenue_yoy').reading, 'neutral');
});

test('a shrinking, indebted business with pledged promoter shares is weak and argues against buying', () => {
  const f = of(WEAK, { price: 400 });
  assert.equal(f.business, 'weak');
  assert.equal(f.fit, 'against');
  assert.equal(f.good, 0);
  assert.equal(fact(f, 'revenue_yoy').quality, 'poor');
  assert.equal(fact(f, 'profit_yoy').value, -50);
  assert.deepEqual([fact(f, 'profit_trend').value, fact(f, 'profit_trend').quality], [0, 'poor']);
  assert.equal(fact(f, 'margin').quality, 'poor');
  assert.deepEqual([fact(f, 'return_on_equity').value, fact(f, 'return_on_equity').quality], [6.7, 'poor']);
  assert.deepEqual([fact(f, 'price_to_earnings').value, fact(f, 'price_to_earnings').quality], [100, 'poor']);
  assert.match(fact(f, 'price_to_earnings').why, /little room for a miss/);
  assert.deepEqual([fact(f, 'equity_share').value, fact(f, 'equity_share').quality], [18.8, 'poor']);
  assert.deepEqual([fact(f, 'promoter_holding').value, fact(f, 'promoter_holding').quality], [47, 'poor']);
  assert.match(fact(f, 'promoter_holding').why, /^-3 points since 31 Mar 2026 \(50% then\)/);
  assert.equal(fact(f, 'promoter_pledge').quality, 'poor');
  assert.equal(fact(f, 'promoter_pledge').reading, 'disagrees');
  assert.match(f.text, /^The business looks weak: .* That argues against buying this dip\.$/);
  assert.equal(of(WEAK, { bias: 'bearish', price: 400 }).fit, 'supports');
});

test('a one-off gain does not pass as growth or as a high return', () => {
  const rows = year([1150, 240, 180, 9], [1000, 200, 150, 7.5], [4000, 2400]);
  rows[1] = [1150, 240, 900, 45];
  const f = of({ history: history(rows), shareholding: holding(55, 55) });
  assert.equal(fact(f, 'one_off').quality, 'plain');
  assert.match(fact(f, 'one_off').why, /Net profit \(900 crore\) is above profit before tax \(240 crore\) in the quarter ended 30 Jun 2026/);
  assert.equal(fact(f, 'profit_yoy').value, 20, 'growth is read before tax');
  assert.equal(fact(f, 'return_on_equity').value, 60);
  assert.equal(fact(f, 'return_on_equity').quality, 'plain', 'a return lifted by a one-off is not counted as good');
  assert.match(fact(f, 'return_on_equity').why, /overstates the usual earnings/);
  assert.match(fact(f, 'price_to_earnings').why, /overstates the usual earnings/);
  const clean = of(STRONG);
  assert.equal(fact(clean, 'one_off'), undefined);
});

test('a loss is poor, a return to profit is good, and no earnings means no P/E', () => {
  const loss = year([900, -50, -60, -3], [1000, 200, 150, 7.5], [4000, 2400]);
  const f = of({ history: history(loss), shareholding: holding(55, 55) });
  assert.deepEqual([fact(f, 'profit_yoy').value, fact(f, 'profit_yoy').quality], [null, 'poor']);
  assert.match(fact(f, 'profit_yoy').why, /closed with a loss of 50 crore \(profit before tax\)/);
  assert.deepEqual([fact(f, 'price_to_earnings').value, fact(f, 'price_to_earnings').quality], [null, 'poor']);
  assert.match(fact(f, 'price_to_earnings').why, /add up to -12 rupees, so there is no P\/E/);
  const back = of({ history: history(year([1000, 40, 30, 1.5], [1000, -30, -40, -2], [4000, 2400])), shareholding: holding(55, 55) });
  assert.deepEqual([fact(back, 'profit_yoy').value, fact(back, 'profit_yoy').quality], [null, 'good']);
  assert.match(fact(back, 'profit_yoy').why, /against a loss in the same quarter a year before/);
  assert.equal(fact(back, 'profit_trend'), undefined, 'no growth figure against a loss');
});

test('a bank is read on what it files: net profit when there is no profit before tax, and no equity share', () => {
  const rows = year([5000, null, 900, null], [4500, null, 800, null]);
  const f = of({ history: history(rows), shareholding: holding(40, 40) }, { name: 'ABC Bank Ltd', sector: 'Banks' });
  assert.equal(f.available, true);
  assert.equal(fact(f, 'profit_yoy').label, 'Net profit, year on year');
  assert.equal(fact(f, 'profit_yoy').value, 12.5);
  assert.equal(fact(f, 'margin').label, 'Net margin');
  assert.equal(fact(f, 'return_on_equity'), undefined);
  assert.equal(fact(f, 'price_to_earnings'), undefined);
  const funded = of({ history: history(year([5000, 1200, 900, 30], [4500, 1000, 800, 27], [90000, 9000])), shareholding: holding(40, 40) }, { name: 'ABC Bank Ltd', sector: 'Banks' });
  assert.equal(fact(funded, 'equity_share'), undefined, 'a lender is not judged on its equity share');
  assert.ok(fact(funded, 'return_on_equity'));
  assert.ok(fact(of({ history: history(year([5000, 1200, 900, 30], [4500, 1000, 800, 27], [90000, 9000])) }), 'equity_share'));
});

test('a board meeting inside two weeks and results that are due are named as events', () => {
  const meetings = [{ meeting_date: '2026-11-01', purpose: 'Past' }, { meeting_date: '2026-11-25', purpose: 'Financial Results' }, { meeting_date: '2026-11-25', purpose: 'Same day twice' }, { meeting_date: '2026-12-20', purpose: 'Too far' }];
  const f = of({ ...STRONG, board_meetings: meetings });
  assert.deepEqual(f.events.map((e) => [e.type, e.date, e.days]), [['board_meeting', '2026-11-25', 5]]);
  assert.match(f.events[0].text, /^Board meeting on 25 Nov 2026 \(in 5 days\)/);
  assert.match(of({ ...STRONG, board_meetings: [{ meeting_date: TODAY }] }).events[0].text, /\(today\)/);
  // The December quarter has ended and is not filed: due 45 days after it.
  const due = of(STRONG, { today: '2027-01-20' });
  assert.deepEqual(due.events.map((e) => [e.type, e.date, e.days]), [['results_due', '2027-02-14', 25]]);
  assert.match(due.events[0].text, /quarter ended 31 Dec 2026 .* due by 14 Feb 2027/);
  // The year-end quarter gets 60 days.
  const march = of({ history: history(year([1150, 240, 180, 9], [1000, 200, 150, 7.5], [4000, 2400]), ['2025-12-31', '2025-09-30', '2025-06-30', '2025-03-31', '2024-12-31', '2024-09-30', '2024-06-30', '2024-03-31']) }, { today: '2026-04-10' });
  assert.deepEqual(march.events.map((e) => [e.type, e.date]), [['results_due', '2026-05-30']]);
  assert.deepEqual(of({ ...STRONG, board_meetings: meetings }, { today: '2027-01-20' }).events.map((e) => e.type), ['results_due'], 'no meeting in the window, so the due date is named');
  assert.deepEqual(of({ ...STRONG, board_meetings: [{ meeting_date: '2027-01-28' }] }, { today: '2027-01-20' }).events.map((e) => e.type), ['board_meeting'], 'the listed meeting replaces the due date');
});

test('old or too few figures give no view; an event is still passed on', () => {
  assert.deepEqual(fundamentalsOf(null, { bias: 'bullish' }), { available: false, reason: 'No filed results are stored for this share yet.' });
  const old = of(STRONG, { today: '2027-08-01' });
  assert.equal(old.available, false);
  assert.match(old.reason, /Too few filed figures/);
  const one = of({ history: history([[1150, 240, 180, 9, 4000, 2400]]) });
  assert.equal(one.available, false, 'one quarter gives one fact');
  const event = of({ board_meetings: [{ meeting_date: '2026-11-22', purpose: 'Results' }] });
  assert.equal(event.available, false);
  assert.equal(event.events.length, 1);
  assert.match(fundamentalsPrompt(event), /^FUNDAMENTALS: not available \(Too few filed figures.*\)\nEVENTS: Board meeting on 22 Nov 2026/);
  assert.equal(fundamentalsPrompt(null), 'FUNDAMENTALS: not available (nothing stored)');
});

test('the model reads each fact with its reading, and its own sentences are kept only when every number is one it was given', () => {
  const f = of({ ...STRONG, board_meetings: [{ meeting_date: '2026-11-25' }] });
  const block = fundamentalsPrompt(f);
  assert.match(block, /^FUNDAMENTALS \(business strong; for this setup: supports\):\n- Revenue, year on year: 15%, agrees\. 1,150 crore against 1,000 crore/);
  assert.match(block, /- Quarters with higher profit before tax than a year before: 4 of 4, agrees\./);
  assert.match(block, /- Price to earnings \(last four quarters\): 20 times, neutral\./);
  assert.match(block, /\nEVENTS: Board meeting on 25 Nov 2026/);
  assert.equal(checkedView('Revenue grew 15% and profit before tax 20% in a year, with a board meeting in 5 days.', f), 'Revenue grew 15% and profit before tax 20% in a year, with a board meeting in 5 days.');
  assert.equal(checkedView('Revenue of 1,150 crore in 2026 is strong.', f), 'Revenue of 1,150 crore in 2026 is strong.');
  assert.equal(checkedView('Revenue grew 42% in a year.', f), '', 'a number that was not given');
  assert.equal(checkedView('The business is strong and supports the setup.', f), 'The business is strong and supports the setup.');
  assert.equal(checkedView('', f), '');
  assert.equal(checkedView('Revenue grew 15%.', { available: false, reason: 'x' }), '');
});

test('fundamentals can only make the verdict more careful', () => {
  const result = { verdict: 'confirm', confidence: 82, rationale: 'The past test backs it.', risks: ['stretched', 'thin volume', 'wide zone'], tested: { group: 'x' } };
  const all = ['reject', 'caution', 'confirm'];
  assert.equal(applyFundamentals(result, null, all), result);

  const strong = applyFundamentals(result, of(STRONG), all);
  assert.deepEqual(strong, result, 'supporting fundamentals change nothing');

  const weak = of(WEAK, { price: 400 });
  const held = applyFundamentals(result, weak, all);
  assert.equal(held.verdict, 'caution');
  assert.equal(held.confidence, 55);
  assert.match(held.rationale, /^The past test allowed "confirm"; the business looks weak, so it is held at "caution"\. The past test backs it\.$/);
  assert.equal(held.risks[0], 'Weak fundamentals argue against buying this dip (see Fundamentals).');
  assert.equal(held.risks.length, 4);
  assert.equal(result.verdict, 'confirm', 'the technical answer is not changed in place');
  assert.equal(result.risks.length, 3);

  assert.equal(applyFundamentals(result, weak, ['confirm']).verdict, 'confirm', 'no more careful verdict is allowed for this group');
  assert.equal(applyFundamentals(result, weak, ['confirm']).confidence, 55);
  const low = applyFundamentals({ ...result, verdict: 'caution', confidence: 40 }, weak, all);
  assert.deepEqual([low.verdict, low.confidence], ['reject', 40], 'one step down, and a lower confidence is kept');
  assert.equal(applyFundamentals({ ...result, verdict: 'reject' }, weak, all).verdict, 'reject');

  const sell = applyFundamentals({ ...result, verdict: 'confirm' }, of(STRONG, { bias: 'bearish' }), all);
  assert.deepEqual([sell.verdict, sell.confidence], ['confirm', 55], 'a strong business does not move a sell-side verdict, it holds the confidence down');
  assert.equal(sell.risks[0], 'Strong fundamentals work against a sell-side setup.');

  const event = applyFundamentals(result, of({ ...STRONG, board_meetings: [{ meeting_date: '2026-11-25' }] }), all);
  assert.deepEqual([event.verdict, event.confidence], ['confirm', 82]);
  assert.match(event.risks[0], /^Board meeting on 25 Nov 2026/);
  assert.equal(event.risks.length, 4);
  const unknown = applyFundamentals(result, of({ board_meetings: [{ meeting_date: '2026-11-22' }] }), all);
  assert.match(unknown.risks[0], /^Board meeting on 22 Nov 2026/);
  assert.equal(unknown.verdict, 'confirm');
});
