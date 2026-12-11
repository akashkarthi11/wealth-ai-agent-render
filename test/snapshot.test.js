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
