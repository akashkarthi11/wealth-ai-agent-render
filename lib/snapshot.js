import { DISOWNED } from './figures.js';

// One verified financial snapshot per share, built in code from the evidence pack. Every engine reads this and never converts a unit itself.
// Each figure keeps its original value and unit, its normalised value and unit, its period, its source and its verification status. A figure that is not there is listed as missing, never guessed.
// When the BSS has stored the share's earlier filed results (source type financial_history), the snapshot also carries the comparisons worked out from them: the same quarter a year before,
// the quarter before, the last four quarters, and the valuation at the latest stored price. Growth is then a computed figure, not something a model may estimate.
const CRORE = 1e7;
const DAY = 86_400_000;
const STALE_DAYS = 270;
const BANK_ONLY = ['gross_npa_pct', 'net_npa_pct', 'provision_coverage_pct', 'capital_adequacy_pct'];
const FIGURE_NAMES = ['net_profit', 'total_income', 'revenue', 'total_assets', 'interest_earned', 'operating_profit', 'eps'];
// Filed per share, never a money total: kept as filed and never turned into crore.
const PER_SHARE = new Set(['eps']);
const HISTORY_METRICS = ['revenue_cagr_2y_pct', 'profit_cagr_2y_pct', 'operating_cash_flow_to_profit', 'equity_to_assets_pct'];
const round = (value, places = 2) => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);
const num = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const day = (value) => String(value || '').slice(0, 10);
const daysBetween = (later, earlier) => Math.round((Date.parse(later) - Date.parse(earlier)) / DAY);
const growth = (now, before) => (now !== null && before !== null && before > 0 ? round(((now - before) / before) * 100, 1) : null);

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
    const filed = Number(f.value ?? original);
    const perShare = PER_SHARE.has(name);
    const crore = !Number.isFinite(original) || !Number.isFinite(filed) ? null : perShare ? filed : toCrore(filed, f.unit);
    out.push({
      metric: name,
      original_value: Number.isFinite(original) ? original : null,
      original_unit: String(f.unit || 'unknown'),
      normalized_value: crore === null ? null : round(crore),
      normalized_unit: crore === null ? null : perShare ? 'INR per share' : 'INR crore',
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

// The comparisons from the stored results history. They are used only when the history holds the statement's own quarter on the same basis with the same profit; otherwise `mismatch` says why not.
function comparativesOf(source, metrics, price) {
  const ev = source.evidence && typeof source.evidence === 'object' ? source.evidence : {};
  const all = (Array.isArray(ev.periods) ? ev.periods : []).filter((p) => p && p.period_end);
  const quarters = all.filter((p) => Number(p.months) === 3)
    .map((p) => ({ period_end: day(p.period_end), revenue_cr: num(p.revenue_cr), net_profit_cr: num(p.net_profit_cr), eps: num(p.eps) }))
    .sort((a, b) => (a.period_end < b.period_end ? 1 : -1));
  const end = day(metrics.map((m) => m.period_end).find(Boolean));
  const basis = metrics[0]?.basis || 'unknown';
  const historyBasis = String(ev.basis || '').toLowerCase();
  const current = quarters.find((q) => q.period_end === end);
  if (!current) return { mismatch: 'The stored results history has no quarter ending ' + (end || 'on the statement\'s date') + '.' };
  if (historyBasis && basis !== 'unknown' && historyBasis !== basis) return { mismatch: 'The stored results history is ' + historyBasis + ' and the statement is ' + basis + '.' };
  const profit = metrics.find((m) => m.metric === 'net_profit')?.normalized_value ?? null;
  if (profit !== null && current.net_profit_cr !== null && Math.abs(current.net_profit_cr - profit) > Math.max(0.5, Math.abs(profit) * 0.02)) {
    return { mismatch: 'The stored results history gives another net profit for this quarter (' + current.net_profit_cr + ' crore) than the statement (' + profit + ' crore).' };
  }

  // The quarters that follow each other back from the statement's quarter (about three months apart): the base of every total and of the trend.
  const chain = [current];
  for (const q of quarters) {
    if (q.period_end >= chain.at(-1).period_end) continue;
    const gap = daysBetween(chain.at(-1).period_end, q.period_end);
    if (gap < 80 || gap > 100) break;
    chain.push(q);
  }
  const at = (min, max) => quarters.find((q) => { const gap = daysBetween(current.period_end, q.period_end); return gap >= min && gap <= max; }) || null;
  const priorYear = at(355, 375);
  const priorQuarter = at(80, 100);
  const total = (from, key) => (chain.length >= from + 4 && chain.slice(from, from + 4).every((q) => q[key] !== null) ? round(chain.slice(from, from + 4).reduce((a, q) => a + q[key], 0)) : null);
  const trailing = { revenue_cr: total(0, 'revenue_cr'), net_profit_cr: total(0, 'net_profit_cr'), eps: total(0, 'eps') };
  const figures = {
    revenue_yoy_pct: growth(current.revenue_cr, priorYear?.revenue_cr ?? null),
    net_profit_yoy_pct: growth(current.net_profit_cr, priorYear?.net_profit_cr ?? null),
    eps_yoy_pct: growth(current.eps, priorYear?.eps ?? null),
    revenue_qoq_pct: growth(current.revenue_cr, priorQuarter?.revenue_cr ?? null),
    net_profit_qoq_pct: growth(current.net_profit_cr, priorQuarter?.net_profit_cr ?? null),
    revenue_trailing_12m_growth_pct: growth(trailing.revenue_cr, total(4, 'revenue_cr')),
    net_profit_trailing_12m_growth_pct: growth(trailing.net_profit_cr, total(4, 'net_profit_cr')),
  };
  const comparatives = {
    basis: historyBasis || basis,
    current_quarter: current,
    prior_year_quarter: priorYear,
    prior_quarter: priorQuarter,
    growth: Object.fromEntries(Object.entries(figures).filter(([, v]) => v !== null)),
    trailing_12m: trailing.revenue_cr === null && trailing.net_profit_cr === null ? null : trailing,
    quarters: chain.slice(0, 8).map((q) => ({ ...q, net_margin_pct: q.revenue_cr > 0 && q.net_profit_cr !== null && Math.abs(q.net_profit_cr) <= q.revenue_cr ? round((q.net_profit_cr / q.revenue_cr) * 100, 1) : null })),
    formula: 'growth = (this period - earlier period) / earlier period, same basis; absent when the earlier figure is zero, a loss or not filed',
    source_id: source.id,
    verification_status: source.verification_status,
  };

  const balance = all.filter((p) => num(p.total_equity_cr) > 0).sort((a, b) => (day(a.period_end) < day(b.period_end) ? 1 : -1))[0] || null;
  const equity = balance ? num(balance.total_equity_cr) : null;
  const paid = chain.find((q) => q.eps > 0 && q.net_profit_cr > 0);
  const sharesCrore = paid ? paid.net_profit_cr / paid.eps : null;
  const valuation = {};
  if (price > 0 && trailing.eps > 0) valuation.pe_trailing_12m = round(price / trailing.eps, 1);
  if (price > 0 && sharesCrore) valuation.market_cap_cr = round(price * sharesCrore, 0);
  if (price > 0 && sharesCrore && equity) valuation.price_to_book = round((price * sharesCrore) / equity, 2);
  if (trailing.net_profit_cr !== null && equity) valuation.return_on_equity_pct = round((trailing.net_profit_cr / equity) * 100, 1);
  const kept = {};
  for (const key of HISTORY_METRICS) if (num(ev.metrics?.[key]) !== null) kept[key] = num(ev.metrics[key]);
  return {
    comparatives,
    valuation: Object.keys(valuation).length ? { ...valuation, price: price > 0 ? price : null, balance_sheet_as_of: balance ? day(balance.period_end) : null, formula: 'P/E = price / earnings per share of the last four quarters; P/B = price x shares / equity; shares = net profit / eps' } : null,
    history: Object.keys(kept).length ? kept : null,
  };
}

const matches = (a, b) => a > 0 && b > 0 && a / b < 1.25 && a / b > 0.8;
const middle = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

// True when the statement's profit is borne out by the filed results history although it is larger than the income: profit / earnings per share gives the number of shares of the earlier quarters (within
// 2 times), and the revenue is of their size (within 20 times). A figure in the wrong unit is 100 times off or more and fails one of the two. Two earlier quarters are needed.
function backedByHistory(evidence, metrics) {
  const source = (evidence?.sources || []).find((s) => s.source_type === 'financial_history' && s.verification_status === 'verified');
  const end = day(metrics.map((m) => m.period_end).find(Boolean));
  const get = (name) => metrics.find((m) => m.metric === name)?.normalized_value ?? null;
  const earlier = (Array.isArray(source?.evidence?.periods) ? source.evidence.periods : []).filter((p) => p && p.period_end && Number(p.months) === 3 && day(p.period_end) < end);
  const shares = (profit, eps) => (num(profit) && num(eps) && num(profit) / num(eps) > 0 ? num(profit) / num(eps) : null);
  const now = shares(get('net_profit'), get('eps'));
  const before = earlier.map((p) => shares(p.net_profit_cr, p.eps)).filter(Boolean);
  const sales = earlier.map((p) => num(p.revenue_cr)).filter((v) => v > 0);
  const revenue = get('revenue') ?? get('total_income');
  const within = (a, b, times) => a > 0 && b > 0 && a / b <= times && b / a <= times;
  return before.length >= 2 && sales.length >= 2 && within(now, middle(before), 2) && within(revenue, middle(sales), 20);
}

// Builds the snapshot and its validation. status: verified | partial | failed. Only 'failed' closes the evidence gate; 'partial' lowers what the engines may claim.
// Severity: critical fails the snapshot, warning makes it partial, info is listed and changes nothing.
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
    if (income > 0 && (profit > income || profit < -income)) {
      if (backedByHistory(evidence, metrics)) add('PROFIT_ABOVE_INCOME', 'warning', 'The filed net profit or loss is larger than total income. The earnings per share and the earlier quarters bear the figures out (a one-off item, other income or a company with little revenue), so no net margin is stated.');
      else add('UNIT_SANITY', 'critical', 'Net profit is larger than total income: a unit or period error.');
    }
    else if (income > 0) derived.net_margin_pct = { value: round((profit / income) * 100, 1), formula: 'net_profit / total_income, same period and basis', period: metrics[0].period };
  }
  // Segments are filed before inter-segment eliminations and without other income, so they often do not add up to total income (seen from 0.46 to 1.95 times on the stored filings).
  // Only a total five times off, or another period, is a unit or period error and closes the gate; a smaller difference is said and lowers what may be claimed.
  if (segments && segments.revenue_crore && income > 0) {
    const ratio = segments.revenue_crore / income;
    if (segments.period && metrics[0].period && segments.period !== metrics[0].period) add('SEGMENT_PERIOD_MISMATCH', 'critical', 'Segment figures are for ' + segments.period + ' and the statement is for ' + metrics[0].period + '.');
    else if ((ratio >= 5 || ratio <= 0.2) && matches(segments.revenue_crore, get('revenue'))) add('SEGMENT_TOTAL_DIFFERS', 'warning', 'Segment revenue ' + segments.revenue_crore + ' crore is the revenue from operations; total income ' + income + ' crore is mostly other income, so no segment share of total income can be stated.');
    else if (ratio >= 5 || ratio <= 0.2) add('SEGMENT_TOTAL_MISMATCH', 'critical', 'Segment revenue ' + segments.revenue_crore + ' crore is ' + round(ratio, 1) + ' times total income ' + income + ' crore: a unit or period error.');
    else if (Math.abs(ratio - 1) > 0.02) add('SEGMENT_TOTAL_DIFFERS', 'warning', 'Segment revenue ' + segments.revenue_crore + ' crore does not add up to total income ' + income + ' crore (inter-segment sales or other income), so no segment share of total income can be stated.');
  }

  const historySource = (evidence?.sources || []).find((s) => s.source_type === 'financial_history' && s.verification_status === 'verified');
  const price = num(evidence?.prices?.[0]?.price);
  const compared = historySource && metrics.length ? comparativesOf(historySource, metrics, price) : null;
  const comparatives = compared?.comparatives || null;
  if (compared?.mismatch) add('HISTORY_MISMATCH', 'warning', compared.mismatch + ' No growth or year-on-year claim can be made from it.');
  else if (!comparatives) add('NO_COMPARATIVE_PERIOD', 'warning', 'No prior-year or prior-quarter figures are stored, so no growth or year-on-year claim can be made.');
  else if (!comparatives.prior_year_quarter && !comparatives.prior_quarter) add('NO_COMPARATIVE_PERIOD', 'warning', 'The stored results history has no earlier quarter to compare this one with, so no growth claim can be made.');

  const notAvailable = [];
  if (!comparatives?.prior_year_quarter) notAvailable.push('prior_year_quarter', 'yoy_growth');
  if (!comparatives?.prior_quarter) notAvailable.push('prior_quarter', 'qoq_growth');
  if (isBank(evidence)) notAvailable.push(...BANK_ONLY);
  if (isBank(evidence)) add('NO_BANK_ASSET_QUALITY', 'warning', 'No NPA, provision coverage or capital adequacy figures are stored.');
  // Promoter holding and pledge come from NSE's own listing, not from a document read here: said, but it does not make the financial figures partial.
  const holding = (evidence?.sources || []).find((s) => s.source_type === 'shareholding_pattern');
  if (holding && holding.verification_status !== 'verified') add('SHAREHOLDING_UNVERIFIED', 'info', 'Promoter holding and pledge come from an unverified source.');

  const status = issues.some((i) => i.severity === 'critical') ? 'failed' : issues.some((i) => i.severity === 'warning') ? 'partial' : 'verified';
  return {
    status,
    units_note: 'All money figures are in INR crore (1 crore = 10 million); earnings per share is in INR per share, as filed. original_value and original_unit show what was filed.',
    metrics,
    segments,
    derived,
    comparatives,
    valuation: comparatives ? compared.valuation : null,
    history: comparatives ? compared.history : null,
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
    if (s.source_type === 'financial_history' && s.evidence && typeof s.evidence === 'object') {
      s.evidence = { latest_period_end: s.evidence.latest_period_end || null, basis: s.evidence.basis || null, note: 'The periods and the comparisons worked out from them are in financial_snapshot.comparatives and financial_snapshot.valuation.' };
    }
  }
  copy.financial_snapshot = snapshot;
  if (snapshot.status === 'failed' && copy.action_gate === 'EVIDENCE_READY') {
    copy.action_gate = 'DATA_REQUIRED';
    copy.missing_evidence_types = [...(copy.missing_evidence_types || []), 'verified_financial_snapshot'];
  }
  return copy;
}

const PERIOD_WORDS = /\b(year[- ]on[- ]year|year[- ]over[- ]year|yoy|y\/y|quarter[- ]on[- ]quarter|quarter[- ]over[- ]quarter|qoq|q\/q|sequential(?:ly)?)\b/i;
const GROWTH = /\b(year[- ]on[- ]year|year[- ]over[- ]year|yoy|y\/y|quarter[- ]on[- ]quarter|quarter[- ]over[- ]quarter|qoq|q\/q|sequential(?:ly)?|grew|growth|declin\w+|fell|dropped|rose|increased|increase[ds]? by|decreased|shrank|slipped|jump\w+|surg\w+|soar\w+|plung\w+|provisions? (?:rose|spike|jump))\b/i;
const FUNDAMENTAL = /\b(revenue|income|sales|turnover|profits?|earnings|eps|pat|ebitda|margins?|nii|interest earned|provisions?|npa|advances|deposits|top[- ]line|bottom[- ]line)\b/i;
const PERCENT = /(?<![\d.,])(\d+(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/gi;
const PERCENT_ONE = /\d+(?:\.\d+)?\s*(?:%|percent\b|per cent\b)/i;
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

const FELL = /\b(declin\w+|fell|fall\w*|dropped|shrank|decreas\w+|slipp\w+|plung\w+|down)\b/i;
const ROSE = /\b(grew|rose|increas\w+|jump\w+|surg\w+|soar\w+|up)\b/i;
// What may happen, not what was filed: a scenario, a forecast or a threshold is no claim about the reported figures.
const IF_SENTENCE = /\b(if|unless|assuming|suppose|were to)\b/i;
const NOT_FILED = /\b(would|could|may|might|should|expect\w*|forecast\w*|guid\w+|target\w*|estimat\w+|project\w+|consensus|scenario|below|above)\b/i;
const CLAUSE = /,\s+|\s+(?:and|while|but|whereas|although)\s+/i;
// A word of change straight before the number ("fell 12%", "growth of 12%"): that number is a change, never a level. "rose to 12%" is a level.
const CHANGE_BEFORE = /\b(grew|rose|fell|declin\w+|dropped|shrank|increas\w+|decreas\w+|jump\w+|surg\w+|soar\w+|plung\w+|slipp\w+|up|down|growth of|decline of|rise of|fall of)\s+(?:by\s+)?(?:about\s+|around\s+|nearly\s+|roughly\s+|over\s+|~\s*)?$/i;

// Every percentage the snapshot itself computed: a figure a model states about growth must be one of these. changes carry their sign (a stated fall cannot be a computed rise); levels are
// margins and returns, which have no direction.
function knownPercents(snapshot) {
  const c = snapshot.comparatives;
  const finite = (list) => list.filter((v) => Number.isFinite(v));
  return {
    changes: finite([...Object.values(c?.growth || {}), snapshot.history?.revenue_cagr_2y_pct, snapshot.history?.profit_cagr_2y_pct]),
    levels: finite([...(c?.quarters || []).map((q) => q.net_margin_pct), snapshot.derived?.net_margin_pct?.value, snapshot.valuation?.return_on_equity_pct, snapshot.history?.equity_to_assets_pct]).map(Math.abs),
  };
}

// A stated percentage is a computed one when it is that figure rounded as a person would round it (to the whole number).
const near = (stated, k) => Math.abs(Math.abs(k) - stated) <= Math.max(0.6, Math.abs(k) * 0.03);
const isChange = (stated, direction, known) => known.changes.some((k) => near(stated, k) && (direction === 0 || k === 0 || Math.sign(k) === direction));
const isLevel = (stated, known) => known.levels.some((k) => near(stated, k));

// The first percentage of a clause that no computed figure supports, or null. A number right after a word of change must be a computed change in that direction;
// a clause that names a comparison period needs at least one computed change; any other needs one computed change or level.
function unsupportedPercent(clause, known, hasPeriod) {
  const fell = FELL.test(clause);
  const rose = ROSE.test(clause);
  const direction = fell === rose ? 0 : fell ? -1 : 1;
  let direct = 0;
  let change = 0;
  let level = 0;
  let first = null;
  for (const match of clause.matchAll(PERCENT)) {
    const stated = Number(match[1]);
    first ??= stated;
    const word = clause.slice(0, match.index).match(CHANGE_BEFORE);
    if (word) {
      direct += 1;
      if (!isChange(stated, FELL.test(word[1]) ? -1 : 1, known)) return stated;
      change += 1;
    } else if (isChange(stated, direction, known)) change += 1;
    else if (isLevel(stated, known)) level += 1;
  }
  if (hasPeriod) return change ? null : first;
  return direct || change || level ? null : first;
}

function knownAmounts(snapshot) {
  const c = snapshot.comparatives;
  const quarters = [...(c?.quarters || []), c?.prior_year_quarter, c?.prior_quarter].filter(Boolean);
  return [
    ...snapshot.metrics.filter((x) => x.normalized_unit === 'INR crore').map((x) => x.normalized_value),
    ...(snapshot.segments ? [snapshot.segments.revenue_crore, ...snapshot.segments.values] : []),
    ...quarters.flatMap((q) => [q.revenue_cr, q.net_profit_cr]),
    c?.trailing_12m?.revenue_cr, c?.trailing_12m?.net_profit_cr,
    snapshot.valuation?.market_cap_cr,
  ].filter((v) => v !== null && v !== undefined && Number.isFinite(v));
}

// Claims in a model answer that the snapshot cannot support. A clause that states a growth percentage of the business (the sentence names a comparison period, or the clause names a
// business figure with a word of change) needs a computed comparison: with none stored it is unsupported; with one stored, its percentages are checked against the computed ones.
// Money amounts must match a snapshot figure. tracer (figures.js) knows the rest of the evidence: a figure it can trace is no unsupported claim.
export function unsupportedClaims(text, snapshot, tracer = null) {
  const claims = [];
  const body = String(text || '');
  if (!snapshot) return claims;
  const percents = knownPercents(snapshot);
  const hasComparison = Boolean(snapshot.comparatives && (snapshot.comparatives.prior_year_quarter || snapshot.comparatives.prior_quarter));
  for (const sentence of body.split(/(?<=[.!?;])\s+|\n+/)) {
    if (IF_SENTENCE.test(sentence) || (tracer && DISOWNED.test(sentence))) continue;
    const period = PERIOD_WORDS.test(sentence);
    for (const clause of sentence.split(CLAUSE)) {
      const word = clause.match(GROWTH) || (period ? sentence.match(GROWTH) : null);
      if (tracer && /\bconfidence\b/i.test(clause)) continue;
      if (!word || !PERCENT_ONE.test(clause) || NOT_FILED.test(clause) || !(period || FUNDAMENTAL.test(clause))) continue;
      if (!hasComparison) { claims.push('growth claim without a stored comparative period (' + word[0] + ')'); break; }
      const wrong = unsupportedPercent(clause, percents, PERIOD_WORDS.test(clause));
      // With a tracer, the figure named is the first one that is not in the rest of the evidence either.
      const untraced = wrong === null || tracer === null ? wrong : [...clause.matchAll(PERCENT)].map((m) => Number(m[1])).find((v) => !isChange(v, 0, percents) && !isLevel(v, percents) && !tracer.percent(v, clause, sentence)) ?? null;
      if (untraced !== null) claims.push('growth figure ' + untraced + '% matches no computed comparison (' + word[0] + ')');
    }
    if (claims.length >= 3) break;
  }
  const known = knownAmounts(snapshot);
  for (const match of body.matchAll(MONEY)) {
    const amount = Number(match[1].replace(/,/g, ''));
    const crore = toCroreText(amount, match[2]);
    if (crore === null) continue;
    if (tracer && DISOWNED.test(body.slice(body.lastIndexOf('. ', match.index) + 1, (body.indexOf('. ', match.index) + 1 || body.length)))) continue;
    if (!known.some((k) => Math.abs(Math.abs(k) - crore) <= Math.abs(k) * 0.02) && !tracer?.amount(crore)) claims.push('amount ' + match[0].trim() + ' matches no snapshot figure');
    if (claims.length >= 5) break;
  }
  return claims;
}
