// One verified financial snapshot per share, built in code from the evidence pack. Every engine reads this and never converts a unit itself.
// Each figure keeps its original value and unit, its normalised value and unit, its period, its source and its verification status. A figure that is not there is listed as missing, never guessed.
const CRORE = 1e7;
const DAY = 86_400_000;
const STALE_DAYS = 270;
const BANK_ONLY = ['gross_npa_pct', 'net_npa_pct', 'provision_coverage_pct', 'capital_adequacy_pct'];
const COMPARATIVES = ['prior_year_quarter', 'prior_quarter'];
const FIGURE_NAMES = ['net_profit', 'total_income', 'revenue', 'total_assets', 'interest_earned', 'operating_profit', 'eps'];
const round = (value, places = 2) => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);

function toCrore(value, unit) {
  const u = String(unit || '').toUpperCase();
  if (u === 'INR' || u === 'RS' || u === '₹') return value / CRORE;
  if (u === 'INR_LAKH' || u === 'LAKH') return value / 100;
  if (u === 'INR_CRORE' || u === 'CRORE' || u === 'CR') return value;
  if (u === 'INR_MILLION' || u === 'MILLION') return value / 10;
  if (u === 'INR_BILLION' || u === 'BILLION') return value * 100;
  return null;
}

function figuresOf(source) {
  const ev = source.evidence && typeof source.evidence === 'object' ? source.evidence : {};
  const figures = ev.figures && typeof ev.figures === 'object' ? ev.figures : {};
  const out = [];
  for (const name of FIGURE_NAMES) {
    const f = figures[name];
    if (!f || typeof f !== 'object') continue;
    const original = Number(f.raw_value ?? f.value);
    const crore = Number.isFinite(original) ? toCrore(Number(f.value ?? original), f.unit) : null;
    out.push({
      metric: name,
      original_value: Number.isFinite(original) ? original : null,
      original_unit: String(f.unit || 'unknown'),
      normalized_value: crore === null ? null : round(crore),
      normalized_unit: crore === null ? null : 'INR crore',
      period: String(ev.reporting_period || ''),
      period_start: ev.reporting_period_start || null,
      period_end: ev.reporting_period_end || null,
      basis: String(ev.consolidated || '').toLowerCase() || 'unknown',
      audited: String(ev.audited || ''),
      source_id: source.id,
      source_url: source.url || ev.xbrl_url || null,
      verification_status: crore === null ? 'unconverted' : source.verification_status,
    });
  }
  return out;
}

function segmentsOf(source) {
  const list = Array.isArray(source.evidence?.segments) ? source.evidence.segments : [];
  const revenue = list.filter((s) => Number.isFinite(Number(s.revenue_crore))).reduce((a, s) => a + Number(s.revenue_crore), 0);
  const values = list.flatMap((s) => [s.revenue_crore, s.result_before_tax_and_finance_costs_crore]).map(Number).filter(Number.isFinite);
  return { count: list.length, values, revenue_crore: round(revenue, 1), period: String(source.evidence?.reporting_period || ''), source_id: source.id, source_url: source.url || null, verification_status: source.verification_status };
}

export function isBank(evidence) {
  const name = String(evidence?.instrument?.name || '');
  return /\bbank\b/i.test(name) || (evidence?.sources || []).some((s) => s.evidence?.figures?.interest_earned);
}

// Builds the snapshot and its validation. status: verified | partial | failed. Only 'failed' closes the evidence gate; 'partial' lowers what the engines may claim.
export function buildSnapshot(evidence, { now = Date.now() } = {}) {
  const statements = (evidence?.sources || []).filter((s) => s.source_type === 'financial_statement');
  const metrics = statements.flatMap(figuresOf);
  const segmentSource = (evidence?.sources || []).find((s) => s.source_type === 'segment_results');
  const segments = segmentSource ? segmentsOf(segmentSource) : null;
  const issues = [];
  const add = (code, severity, detail) => issues.push({ code, severity, detail });

  const periods = [...new Set(metrics.map((m) => m.period + '|' + m.basis))];
  if (!statements.length || !metrics.length) add('NO_FINANCIAL_STATEMENT', 'critical', 'No filed financial statement figures are stored for this share.');
  if (new Set(metrics.map((m) => m.basis)).size > 1) add('BASIS_MISMATCH', 'critical', 'Standalone and consolidated figures are mixed.');
  if (new Set(metrics.map((m) => m.period)).size > 1) add('PERIOD_MISMATCH', 'critical', 'Figures from different reporting periods are mixed: ' + periods.join(', '));
  if (metrics.some((m) => m.normalized_value === null)) add('UNIT_UNKNOWN', 'critical', 'A figure has a unit that cannot be converted: ' + metrics.filter((m) => m.normalized_value === null).map((m) => m.metric + ' (' + m.original_unit + ')').join(', '));
  const latestEnd = metrics.map((m) => Date.parse(m.period_end)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  if (latestEnd && now - latestEnd > STALE_DAYS * DAY) add('STALE_STATEMENT', 'critical', 'The latest statement period ended more than ' + STALE_DAYS + ' days ago.');

  const get = (name) => metrics.find((m) => m.metric === name)?.normalized_value ?? null;
  const income = get('total_income') ?? get('revenue');
  const profit = get('net_profit');
  const derived = {};
  if (income !== null && profit !== null) {
    if (income > 0 && (profit > income || profit < -income)) add('UNIT_SANITY', 'critical', 'Net profit is larger than total income: a unit or period error.');
    else if (income > 0) derived.net_margin_pct = { value: round((profit / income) * 100, 1), formula: 'net_profit / total_income, same period and basis', period: metrics[0].period };
  }
  if (segments && segments.revenue_crore && income) {
    const gap = Math.abs(segments.revenue_crore - income) / income;
    if (gap > 0.02) add('SEGMENT_TOTAL_MISMATCH', 'critical', 'Segment revenue ' + segments.revenue_crore + ' crore does not match total income ' + income + ' crore.');
  }

  const notAvailable = [...COMPARATIVES];
  for (const key of ['yoy_growth', 'qoq_growth']) notAvailable.push(key);
  if (isBank(evidence)) notAvailable.push(...BANK_ONLY);
  add('NO_COMPARATIVE_PERIOD', 'warning', 'No prior-year or prior-quarter figures are stored, so no growth or year-on-year claim can be made.');
  if (isBank(evidence)) add('NO_BANK_ASSET_QUALITY', 'warning', 'No NPA, provision coverage or capital adequacy figures are stored.');
  const holding = (evidence?.sources || []).find((s) => s.source_type === 'shareholding_pattern');
  if (holding && holding.verification_status !== 'verified') add('SHAREHOLDING_UNVERIFIED', 'warning', 'Promoter holding and pledge come from an unverified source.');

  const status = issues.some((i) => i.severity === 'critical') ? 'failed' : issues.length ? 'partial' : 'verified';
  return {
    status,
    units_note: 'All money figures are in INR crore (1 crore = 10 million). original_value and original_unit show what was filed.',
    metrics,
    segments,
    derived,
    not_available: notAvailable,
    issues,
  };
}

// Adds the snapshot to the pack. The raw filed figures stay inside the snapshot only, so the model has one representation. A failed snapshot closes the gate.
export function withSnapshot(evidence, options) {
  const snapshot = buildSnapshot(evidence, options);
  const copy = structuredClone(evidence);
  for (const s of copy.sources || []) {
    if (s.source_type === 'financial_statement' && s.evidence && typeof s.evidence === 'object') delete s.evidence.figures;
  }
  copy.financial_snapshot = snapshot;
  if (snapshot.status === 'failed' && copy.action_gate === 'EVIDENCE_READY') {
    copy.action_gate = 'DATA_REQUIRED';
    copy.missing_evidence_types = [...(copy.missing_evidence_types || []), 'verified_financial_snapshot'];
  }
  return copy;
}

const GROWTH = /\b(year[- ]on[- ]year|yoy|y\/y|quarter[- ]on[- ]quarter|qoq|sequential(?:ly)?|grew|growth|declin\w+|fell|dropped|rose|increase[ds]? by|provisions? (?:rose|spike|jump))\b/i;
const MONEY = /(?:₹|INR|Rs\.?)\s*([\d,]+(?:\.\d+)?)\s*(crore|cr|billion|bn|lakh|million|trillion)?/gi;

function toCroreText(amount, unit) {
  const u = String(unit || '').toLowerCase();
  if (u === 'crore' || u === 'cr') return amount;
  if (u === 'billion' || u === 'bn') return amount * 100;
  if (u === 'trillion') return amount * 1e5;
  if (u === 'lakh') return amount / 100;
  if (u === 'million') return amount / 10;
  return null;
}

// Claims in a model answer that the snapshot cannot support: growth claims when no comparative period exists, and money amounts that match no snapshot figure.
export function unsupportedClaims(text, snapshot) {
  const claims = [];
  const body = String(text || '');
  if (!snapshot) return claims;
  if (GROWTH.test(body) && snapshot.not_available?.includes('prior_year_quarter') && /\d\s*%/.test(body)) {
    const m = body.match(GROWTH);
    claims.push('growth claim without a stored comparative period (' + m[0] + ')');
  }
  const known = [
    ...snapshot.metrics.map((x) => x.normalized_value),
    ...(snapshot.segments ? [snapshot.segments.revenue_crore, ...snapshot.segments.values] : []),
  ].filter((v) => v !== null && v !== undefined);
  for (const match of body.matchAll(MONEY)) {
    const amount = Number(match[1].replace(/,/g, ''));
    const crore = toCroreText(amount, match[2]);
    if (crore === null) continue;
    if (!known.some((k) => Math.abs(k - crore) <= Math.abs(k) * 0.02)) claims.push('amount ' + match[0].trim() + ' matches no snapshot figure');
    if (claims.length >= 4) break;
  }
  return claims;
}
