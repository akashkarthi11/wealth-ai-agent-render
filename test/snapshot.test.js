import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSnapshot, isBank, unsupportedClaims, withSnapshot } from '../lib/snapshot.js';
import { validatePack } from '../lib/pack.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const statement = (figures, extra = {}) => ({
  id: 'S1', source_type: 'financial_statement', url: 'https://nsearchives.nseindia.in/x.xml', verification_status: 'verified',
  evidence: { figures, reporting_period: '2026-09', reporting_period_start: '2026-07-01', reporting_period_end: '2026-09-30', consolidated: 'Consolidated', audited: 'Un-Audited', ...extra },
});
const inr = (value) => ({ unit: 'INR', value, raw_value: String(value) });
const pack = (name, sources) => ({ action_gate: 'EVIDENCE_READY', missing_evidence_types: [], instrument: { name, ticker: 'T' }, sources });

// PNB, Sep-2026 quarter, as stored in the live database (raw rupees).
const PNB = pack('Punjab National Bank', [
  statement({ net_profit: inr(55611400000), total_assets: inr(21288520900000), total_income: inr(387911000000), interest_earned: inr(352672400000) }),
  { id: 'G1', source_type: 'segment_results', verification_status: 'verified', url: 'u', evidence: { reporting_period: '2026-09', segments: [
    { segment: 'Treasury', revenue_crore: 11058.9 }, { segment: 'Corporate', revenue_crore: 14413.0 }, { segment: 'Retail', revenue_crore: 12332.3 }, { segment: 'Other', revenue_crore: 986.9 },
    { segment: 'Retail', result_before_tax_and_finance_costs_crore: 3230.8 }, { segment: 'Corporate', result_before_tax_and_finance_costs_crore: 3608.3 }] } },
]);

test('PNB: raw rupees become crore with the original kept, and no figure is 100x off', () => {
  const s = buildSnapshot(PNB, { now: NOW });
  const m = Object.fromEntries(s.metrics.map((x) => [x.metric, x]));
  assert.equal(m.net_profit.normalized_value, 5561.14);
  assert.equal(m.net_profit.normalized_unit, 'INR crore');
  assert.equal(m.net_profit.original_value, 55611400000);
  assert.equal(m.net_profit.original_unit, 'INR');
  assert.equal(m.total_income.normalized_value, 38791.1);
  assert.equal(m.total_assets.normalized_value, 2128852.09);
  assert.equal(m.net_profit.period, '2026-09');
  assert.equal(s.derived.net_margin_pct.value, 14.3);
  assert.equal(s.segments.revenue_crore, 38791.1);
  assert.equal(isBank(PNB), true);
});

test('PNB: the snapshot is partial, not verified: no comparative period, no NPA', () => {
  const s = buildSnapshot(PNB, { now: NOW });
  assert.equal(s.status, 'partial');
  const codes = s.issues.map((i) => i.code);
  assert.ok(codes.includes('NO_COMPARATIVE_PERIOD') && codes.includes('NO_BANK_ASSET_QUALITY'));
  assert.ok(s.not_available.includes('gross_npa_pct'));
});

test('the two real PNB errors are caught: 100x crore amounts and the invented year-on-year decline', () => {
  const s = buildSnapshot(PNB, { now: NOW });
  const wrong = unsupportedClaims('Verified Q2 profitability (INR 55.6 crore net profit on INR 387.9 crore income) and total assets of INR 212.9 billion.', s);
  assert.equal(wrong.length, 3, wrong.join(' | '));
  const invented = unsupportedClaims('Total income fell 12% year-on-year from INR 441 billion, and provisions rose 30% to ₹541 crore.', s);
  assert.ok(invented.some((c) => c.startsWith('growth claim')));
  assert.ok(invented.some((c) => c.includes('441')));
  assert.ok(invented.some((c) => c.includes('541')));
});

test('correct statements in any unit pass', () => {
  const s = buildSnapshot(PNB, { now: NOW });
  assert.deepEqual(unsupportedClaims('Net profit of INR 55.6 billion on total income of INR 387.9 billion; Retail result 3,230.8 crore; net profit ₹5,561 crore.', s), []);
});

test('critical failures close the gate: mixed basis, mixed periods, profit above income, stale, no statement', () => {
  const mixed = pack('X Ltd', [statement({ net_profit: inr(1e9), total_income: inr(1e10) }), { ...statement({ total_assets: inr(1e11) }, { consolidated: 'Standalone' }), id: 'S2' }]);
  assert.ok(buildSnapshot(mixed, { now: NOW }).issues.some((i) => i.code === 'BASIS_MISMATCH'));
  const periods = pack('X Ltd', [statement({ net_profit: inr(1e9) }), { ...statement({ total_income: inr(1e10) }, { reporting_period: '2026-06' }), id: 'S2' }]);
  assert.ok(buildSnapshot(periods, { now: NOW }).issues.some((i) => i.code === 'PERIOD_MISMATCH'));
  const unit = pack('X Ltd', [statement({ net_profit: inr(5e10), total_income: inr(1e10) })]);
  assert.ok(buildSnapshot(unit, { now: NOW }).issues.some((i) => i.code === 'UNIT_SANITY'));
  const stale = pack('X Ltd', [statement({ net_profit: inr(1e9), total_income: inr(1e10) }, { reporting_period_end: '2025-03-31' })]);
  assert.ok(buildSnapshot(stale, { now: NOW }).issues.some((i) => i.code === 'STALE_STATEMENT'));
  const none = buildSnapshot(pack('X Ltd', []), { now: NOW });
  assert.equal(none.status, 'failed');
  const closed = withSnapshot(unit, { now: NOW });
  assert.equal(closed.action_gate, 'DATA_REQUIRED');
  assert.ok(closed.missing_evidence_types.includes('verified_financial_snapshot'));
});

test('an unknown unit is never converted silently', () => {
  const s = buildSnapshot(pack('X Ltd', [statement({ net_profit: { unit: 'USD', value: 5, raw_value: '5' } })]), { now: NOW });
  assert.equal(s.metrics[0].normalized_value, null);
  assert.equal(s.metrics[0].verification_status, 'unconverted');
  assert.ok(s.issues.some((i) => i.code === 'UNIT_UNKNOWN'));
});

// Synthetic fixtures (not market data): one share per sector, same shape and units as the stored filings.
const SECTORS = {
  banking: ['Test Bank Ltd', { net_profit: 2.5e10, total_income: 1.2e11, interest_earned: 1.0e11 }, 2500, 12000],
  it: ['Test Infotech Ltd', { net_profit: 1.1e10, total_income: 6.5e10 }, 1100, 6500],
  fmcg: ['Test Consumer Ltd', { net_profit: 2.0e9, total_income: 1.4e10 }, 200, 1400],
  manufacturing: ['Test Industries Ltd', { net_profit: 8.0e8, total_income: 1.1e10 }, 80, 1100],
  infrastructure: ['Test Infra Ltd', { net_profit: 4.0e8, total_income: 9.0e9 }, 40, 900],
  pharma: ['Test Pharma Ltd', { net_profit: 3.0e9, total_income: 1.6e10 }, 300, 1600],
};
for (const [sector, [name, figures, profitCr, incomeCr]] of Object.entries(SECTORS)) {
  test('sector ' + sector + ': units, margin and claim checks', () => {
    const ev = pack(name, [statement(Object.fromEntries(Object.entries(figures).map(([k, v]) => [k, inr(v)])))]);
    const s = buildSnapshot(ev, { now: NOW });
    assert.equal(s.metrics.find((m) => m.metric === 'net_profit').normalized_value, profitCr);
    assert.equal(s.metrics.find((m) => m.metric === 'total_income').normalized_value, incomeCr);
    assert.notEqual(s.status, 'failed');
    assert.equal(isBank(ev), sector === 'banking');
    assert.equal(s.issues.some((i) => i.code === 'NO_BANK_ASSET_QUALITY'), sector === 'banking');
    assert.equal(unsupportedClaims('Net profit INR ' + profitCr * 100 + ' crore', s).length, 1, 'a 100x amount is caught');
  });
}

test('the pack carries one representation: raw figures are gone, the snapshot is in', () => {
  const evidence = { ...PNB, instrument: { ...PNB.instrument, ticker: 'PNB' }, evidence_refs: [], missing_evidence_types: [] };
  const out = validatePack({ step: 0, ticker: 'PNB', name: 'Punjab National Bank', assetType: 'indian_equity', evidence: { ...evidence, action_gate: 'EVIDENCE_READY' }, prior: [] }, 0);
  assert.ok(out.evidence.financial_snapshot);
  assert.equal(out.evidence.sources[0].evidence.figures, undefined);
  assert.equal(PNB.sources[0].evidence.figures.net_profit.value, 55611400000, 'the input is not changed');
});

// ---- the stored results history: comparisons are computed, never estimated ----
const history = (periods, extra = {}) => ({ id: 'H1', source_type: 'financial_history', verification_status: 'verified', url: 'wealth:financial-history:T',
  evidence: { latest_period_end: '2026-09-30', basis: 'Consolidated', periods, metrics: { revenue_cagr_2y_pct: 11.5, pe_ratio: 99 }, ...extra } });
// Seven filed quarters as the BSS stores them (crore), newest first. Made-up figures.
const QUARTERS = [
  { period_end: '2026-09-30', months: 3, revenue_cr: 1000, net_profit_cr: 100, eps: 5, total_equity_cr: 2000 },
  { period_end: '2026-06-30', months: 3, revenue_cr: 950, net_profit_cr: 90, eps: 4.5 },
  { period_end: '2026-03-31', months: 3, revenue_cr: 900, net_profit_cr: 85, eps: 4.25 },
  { period_end: '2026-03-31', months: 12, revenue_cr: 3400, net_profit_cr: 310, eps: 15.5 },
  { period_end: '2025-12-31', months: 3, revenue_cr: 880, net_profit_cr: 80, eps: 4 },
  { period_end: '2025-09-30', months: 3, revenue_cr: 800, net_profit_cr: 80, eps: 4 },
  { period_end: '2025-06-30', months: 3, revenue_cr: 780, net_profit_cr: 70, eps: 3.5 },
  { period_end: '2025-03-31', months: 3, revenue_cr: 760, net_profit_cr: 65, eps: 3.25 },
];
const current = () => statement({ net_profit: inr(100e7), total_income: inr(1010e7), revenue: inr(1000e7) });
const company = (sources, price = 355) => ({ ...pack('Test Industries Ltd', sources), prices: [{ price, status: 'fresh' }] });

test('with the stored history the comparisons are worked out and the snapshot is verified', () => {
  const s = buildSnapshot(company([current(), history(QUARTERS)]), { now: NOW });
  assert.equal(s.status, 'verified');
  assert.deepEqual(s.issues, []);
  assert.deepEqual(s.not_available, []);
  const c = s.comparatives;
  assert.equal(c.prior_year_quarter.period_end, '2025-09-30');
  assert.equal(c.prior_quarter.period_end, '2026-06-30');
  assert.deepEqual(c.growth, { revenue_yoy_pct: 25, net_profit_yoy_pct: 25, eps_yoy_pct: 25, revenue_qoq_pct: 5.3, net_profit_qoq_pct: 11.1 }, 'seven quarters: no second year for a 12-month growth');
  assert.deepEqual(c.trailing_12m, { revenue_cr: 3730, net_profit_cr: 355, eps: 17.75 });
  assert.equal(c.quarters.length, 7, 'the 12-month filing is not a quarter');
  assert.equal(c.quarters[0].net_margin_pct, 10);
  assert.deepEqual({ ...s.valuation, formula: undefined }, { pe_trailing_12m: 20, market_cap_cr: 7100, price_to_book: 3.55, return_on_equity_pct: 17.8, price: 355, balance_sheet_as_of: '2026-09-30', formula: undefined });
  assert.deepEqual(s.history, { revenue_cagr_2y_pct: 11.5 }, 'the stored P/E is not carried: it was worked out at an old price');
});

test('an unverified shareholding source is said, and no longer makes the financial figures partial', () => {
  const s = buildSnapshot(company([current(), history(QUARTERS), { id: 'P1', source_type: 'shareholding_pattern', verification_status: 'unverified', evidence: {} }]), { now: NOW });
  assert.equal(s.status, 'verified');
  assert.deepEqual(s.issues.map((i) => [i.code, i.severity]), [['SHAREHOLDING_UNVERIFIED', 'info']]);
});

test('a growth figure a model states must be one that was computed', () => {
  const s = buildSnapshot(company([current(), history(QUARTERS)]), { now: NOW });
  assert.deepEqual(unsupportedClaims('Revenue grew 25% year-on-year to INR 1,000 crore from INR 800 crore, and net profit rose 11.1% quarter-on-quarter. The last four quarters brought INR 3,730 crore.', s), []);
  assert.deepEqual(unsupportedClaims('Net margin held at 10% while revenue growth was about 5 percent sequentially.', s), []);
  assert.deepEqual(unsupportedClaims('Revenue grew 40% year-on-year.', s), ['growth figure 40% matches no computed comparison (grew)']);
  assert.deepEqual(unsupportedClaims('Profit declined 12% on weak demand.', s), ['growth figure 12% matches no computed comparison (declined)']);
  assert.deepEqual(unsupportedClaims('The share rose 12% in a month and sits 4% under its 52-week high. RSI is 61.', s), [], 'a price move is not a claim about the business');
  assert.deepEqual(unsupportedClaims('Last year the quarter brought INR 8,000 crore.', s), ['amount INR 8,000 crore matches no snapshot figure']);
});

test('the history is used only when it holds the statement\'s own quarter, basis and profit', () => {
  const other = buildSnapshot(company([current(), history(QUARTERS.map((q, i) => (i === 0 ? { ...q, net_profit_cr: 150 } : q)))]), { now: NOW });
  assert.equal(other.status, 'partial');
  assert.equal(other.comparatives, null);
  assert.equal(other.valuation, null);
  assert.deepEqual(other.issues.map((i) => i.code), ['HISTORY_MISMATCH']);
  assert.ok(other.not_available.includes('yoy_growth') && other.not_available.includes('qoq_growth'));
  assert.deepEqual(unsupportedClaims('Revenue grew 25% year-on-year.', other), ['growth claim without a stored comparative period (grew)']);
  assert.match(buildSnapshot(company([current(), history(QUARTERS, { basis: 'Standalone' })]), { now: NOW }).issues[0].detail, /history is standalone and the statement is consolidated/);
  assert.match(buildSnapshot(company([current(), history(QUARTERS.slice(1))]), { now: NOW }).issues[0].detail, /no quarter ending 2026-09-30/);
  const unverified = buildSnapshot(company([current(), { ...history(QUARTERS), verification_status: 'unverified' }]), { now: NOW });
  assert.deepEqual(unverified.issues.map((i) => i.code), ['NO_COMPARATIVE_PERIOD']);
  const alone = buildSnapshot(company([current(), history(QUARTERS.slice(0, 1))]), { now: NOW });
  assert.deepEqual(alone.issues.map((i) => i.code), ['NO_COMPARATIVE_PERIOD'], 'one quarter is nothing to compare with');
});

test('a missing quarter or a loss gives fewer figures, never a guessed one', () => {
  const gap = buildSnapshot(company([current(), history(QUARTERS.filter((q) => q.period_end !== '2026-03-31'))]), { now: NOW });
  assert.equal(gap.status, 'verified');
  assert.equal(gap.comparatives.growth.revenue_yoy_pct, 25, 'the same quarter a year before is still there');
  assert.equal(gap.comparatives.trailing_12m, null, 'four quarters in a row are not there');
  assert.equal(gap.comparatives.quarters.length, 2);
  assert.equal(gap.valuation.pe_trailing_12m, undefined);
  const loss = buildSnapshot(company([current(), history(QUARTERS.map((q) => (q.period_end === '2025-09-30' ? { ...q, net_profit_cr: -20, eps: -1 } : q)))]), { now: NOW });
  assert.equal(loss.comparatives.growth.net_profit_yoy_pct, undefined, 'a growth rate off a loss means nothing');
  assert.equal(loss.comparatives.growth.revenue_yoy_pct, 25);
  assert.deepEqual(loss.not_available, []);
  const yearOnly = buildSnapshot(company([current(), history(QUARTERS.filter((q) => q.period_end !== '2026-06-30'))]), { now: NOW });
  assert.deepEqual(yearOnly.not_available, ['prior_quarter', 'qoq_growth']);
  assert.equal(yearOnly.status, 'verified');
});

test('a bank with history can compare periods and still lacks asset quality', () => {
  const bank = { ...company([statement({ net_profit: inr(100e7), total_income: inr(1000e7), interest_earned: inr(900e7) }), history(QUARTERS)]), instrument: { name: 'Test Bank Ltd', ticker: 'T' } };
  const s = buildSnapshot(bank, { now: NOW });
  assert.equal(s.status, 'partial');
  assert.deepEqual(s.issues.map((i) => i.code), ['NO_BANK_ASSET_QUALITY']);
  assert.equal(s.comparatives.growth.net_profit_yoy_pct, 25);
});

test('the pack carries the history once: its periods live in the snapshot only', () => {
  const out = withSnapshot(company([current(), history(QUARTERS)]), { now: NOW });
  const source = out.sources.find((x) => x.source_type === 'financial_history');
  assert.equal(source.evidence.periods, undefined);
  assert.equal(source.evidence.metrics, undefined);
  assert.equal(source.evidence.basis, 'Consolidated');
  assert.equal(out.financial_snapshot.comparatives.quarters.length, 7);
  assert.equal(out.action_gate, 'EVIDENCE_READY');
});

// As every filed company statement is stored: earnings per share in rupees a share, unit INRPerShare.
const perShare = (value) => ({ unit: 'INRPerShare', value, raw_value: String(value) });

test('earnings per share is kept as filed: it is no money total and never closes the gate', () => {
  const sources = [statement({ net_profit: inr(100e7), total_income: inr(1010e7), revenue: inr(1000e7), eps: perShare(5) }), history(QUARTERS)];
  const s = buildSnapshot(company(sources), { now: NOW });
  const eps = s.metrics.find((m) => m.metric === 'eps');
  assert.deepEqual([eps.normalized_value, eps.normalized_unit, eps.original_value, eps.original_unit, eps.verification_status], [5, 'INR per share', 5, 'INRPerShare', 'verified']);
  assert.deepEqual(s.issues, []);
  assert.equal(s.status, 'verified');
  assert.equal(withSnapshot(company(sources), { now: NOW }).action_gate, 'EVIDENCE_READY');
  assert.deepEqual(unsupportedClaims('Net profit of INR 5 crore.', s), ['amount INR 5 crore matches no snapshot figure'], 'a per-share figure supports no crore amount');
  const bad = buildSnapshot(company([statement({ net_profit: { unit: 'USD', value: 5, raw_value: '5' }, eps: perShare(5) })]), { now: NOW });
  assert.equal(bad.status, 'failed', 'a money figure in an unknown unit still fails');
  assert.ok(bad.issues.some((i) => i.code === 'UNIT_UNKNOWN' && i.detail.includes('net_profit') && !i.detail.includes('eps')));
});

test('a stated change is checked as a change: a margin that happens to be close does not cover it', () => {
  const s = buildSnapshot(company([current(), history(QUARTERS)]), { now: NOW });
  assert.equal(s.comparatives.quarters[0].net_margin_pct, 10);
  assert.deepEqual(unsupportedClaims('Total income fell 10% year-on-year, and provisions rose 30%.', s),
    ['growth figure 10% matches no computed comparison (fell)', 'growth figure 30% matches no computed comparison (provisions rose)']);
  assert.deepEqual(unsupportedClaims('The quarter showed 10% year-on-year growth in revenue.', s), ['growth figure 10% matches no computed comparison (year-on-year)']);
  assert.deepEqual(unsupportedClaims('Net profit fell 25% year-on-year.', s), ['growth figure 25% matches no computed comparison (fell)'], 'a computed rise is no fall');
  assert.deepEqual(unsupportedClaims('Profit jumped 45% on one-off gains.', s), ['growth figure 45% matches no computed comparison (jumped)']);
  assert.deepEqual(unsupportedClaims('Net margin was 10% and net profit rose 25% year-on-year. Revenue growth of 25% came with a 30% tax rate.', s), []);
  assert.deepEqual(unsupportedClaims('Net margin rose to 10%. Revenue was up about 5% sequentially.', s), []);
});

test('a scenario, a forecast or a threshold is no claim about the filed figures', () => {
  const s = buildSnapshot(company([current(), history(QUARTERS)]), { now: NOW });
  assert.deepEqual(unsupportedClaims('If demand weakens, revenue falls 15% and profit declines 30%. A slowdown could cut revenue growth to 8%. The view changes should revenue growth slip below 12% year-on-year.', s), []);
  assert.deepEqual(unsupportedClaims('Revenue grew 40% year-on-year, which could support a higher price.', s), ['growth figure 40% matches no computed comparison (grew)']);
  const none = buildSnapshot(company([current()]), { now: NOW });
  assert.deepEqual(unsupportedClaims('If demand weakens, revenue could fall 15%.', none), []);
  assert.deepEqual(unsupportedClaims('Revenue grew 25% year-on-year.', none), ['growth claim without a stored comparative period (grew)']);
});

const segmentRows = (period, revenues) => ({ id: 'G1', source_type: 'segment_results', verification_status: 'verified', url: 'u', evidence: { reporting_period: period, segments: revenues.map((r, i) => ({ segment: 'S' + i, revenue_crore: r })) } });

test('segments that do not add up to total income are said and lower the claims; only a total five times off or another period closes the gate', () => {
  const company5000 = () => statement({ net_profit: inr(500e7), total_income: inr(5000e7) });
  const status = (segments) => { const s = buildSnapshot(pack('X Ltd', [company5000(), segments]), { now: NOW }); return [s.status, s.issues.filter((i) => i.code.startsWith('SEGMENT')).map((i) => i.code + ':' + i.severity).join()]; };
  assert.deepEqual(status(segmentRows('2026-09', [3000, 2050])), ['partial', ''], 'within 2%: no segment issue (partial only for the missing comparison)');
  assert.deepEqual(status(segmentRows('2026-09', [6000, 3750])), ['partial', 'SEGMENT_TOTAL_DIFFERS:warning'], 'inter-segment sales: 1.95 times, as a bank files');
  assert.deepEqual(status(segmentRows('2026-09', [2300])), ['partial', 'SEGMENT_TOTAL_DIFFERS:warning'], 'other income left out: 0.46 times');
  assert.deepEqual(status(segmentRows('2026-09', [300000, 200000])), ['failed', 'SEGMENT_TOTAL_MISMATCH:critical'], '100 times off: a unit error');
  assert.deepEqual(status(segmentRows('2026-09', [50])), ['failed', 'SEGMENT_TOTAL_MISMATCH:critical']);
  assert.deepEqual(status(segmentRows('2026-06', [3000, 2000])), ['failed', 'SEGMENT_PERIOD_MISMATCH:critical'], 'segments of another quarter');
  assert.equal(withSnapshot(pack('X Ltd', [company5000(), segmentRows('2026-09', [6000, 3750])]), { now: NOW }).action_gate, 'EVIDENCE_READY');
});

test('a profit above the income is a warning when earnings per share and the earlier quarters bear it out, and still an error when they do not', () => {
  const crore = 1e7;
  const eps = (value) => ({ unit: 'INRPerShare', value });
  const quarter = (period_end, revenue_cr, net_profit_cr, e) => ({ period_end, months: 3, revenue_cr, net_profit_cr, eps: e });
  // ABREL, Sep-2026: a one-off gain of 918.70 crore on 860.86 crore of income.
  const past = [quarter('2026-09-30', 825.03, 918.70, 77.51), quarter('2026-06-30', 188.85, -34.59, -3.48), quarter('2026-03-31', 82.61, -110.31, 0.98), quarter('2025-12-31', 81.17, -75.31, -6.59), quarter('2025-09-30', 97.84, -17.82, -1.43)];
  const abrel = (profit, perShare, periods = past) => pack('Aditya Birla Real Estate Limited', [statement({ net_profit: inr(profit * crore), total_income: inr(860.86 * crore), revenue: inr(825.03 * crore), eps: eps(perShare) }), history(periods)]);
  const real = buildSnapshot(abrel(918.7, 77.51), { now: NOW });
  assert.equal(real.status, 'partial');
  assert.ok(real.issues.some((i) => i.code === 'PROFIT_ABOVE_INCOME' && i.severity === 'warning'));
  assert.equal(real.derived.net_margin_pct, undefined, 'no margin above 100% is offered to the models');
  assert.equal(real.comparatives.quarters[0].net_margin_pct, null);
  assert.equal(withSnapshot(abrel(918.7, 77.51), { now: NOW }).action_gate, 'EVIDENCE_READY');
  // the same profit 100 times too large: the share count no longer fits
  assert.equal(buildSnapshot(abrel(91870, 77.51), { now: NOW }).status, 'failed');
  // no earlier quarters, or no earnings per share: nothing bears it out
  assert.equal(buildSnapshot(abrel(918.7, 77.51, past.slice(0, 2)), { now: NOW }).status, 'failed');
  assert.equal(buildSnapshot(pack('X Ltd', [statement({ net_profit: inr(918.7 * crore), total_income: inr(860.86 * crore) }), history(past)]), { now: NOW }).status, 'failed');
});

test('segments that match the revenue from operations are no unit error when other income is most of the total', () => {
  // MMTC, Sep-2026: 1.27 crore of sales, 37.92 crore of total income.
  const mmtc = (segment) => buildSnapshot(pack('MMTC Limited', [statement({ net_profit: inr(25.17e7), total_income: inr(37.92e7), revenue: inr(1.27e7) }), segmentRows('2026-09', [segment])]), { now: NOW });
  assert.equal(mmtc(1.3).status, 'partial');
  assert.ok(mmtc(1.3).issues.some((i) => i.code === 'SEGMENT_TOTAL_DIFFERS'));
  assert.equal(mmtc(1300).status, 'failed', 'a unit error is still an error');
});
