import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { agentPrompt, d2Agent, d2Rank, parseJson, rankPrompt, readAgent, readRanked, validateAgent } from '../lib/discover2.js';

const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) });
const STATEMENT = { id: 'src-1', type: 'financial_statement', title: 'Q2 results', publisher: 'NSE', publishedAt: '2026-11-12', excerpt: 'Revenue 100 cr, profit 12 cr', evidence: { revenue_crore: 100 }, status: 'verified' };
const HOLDING = { id: 'src-2', type: 'shareholding_pattern', title: 'Holding', excerpt: 'Promoter 60%', status: 'verified' };
const BASE = { role: 'growth', ticker: 'ABC', name: 'ABC Ltd', sector: 'Capital Goods', screen: { close: 100, high52w: 120, low52w: 70, deliveryPct: 55, turnoverLacs: 900 }, sources: [STATEMENT, HOLDING] };

test('an agent with no data it needs answers "Not available" without a model call', async () => {
  const fetchImpl = async () => { throw new Error('no model call should be made'); };
  const out = await d2Agent({ body: { ...BASE, role: 'volume', screen: {} }, fetchImpl, token: 't', env: {} });
  assert.equal(out.available, false);
  assert.equal(out.score, 0);
  assert.match(out.finding, /^Not available: /);
  for (const role of ['growth', 'financial', 'forensic', 'smart_money', 'promoter', 'valuation', 'technical']) {
    const none = await d2Agent({ body: { ...BASE, role, sources: [], screen: {} }, fetchImpl, token: 't', env: {} });
    assert.equal(none.available, false, role);
  }
});

test('an agent answer is checked: unknown ids dropped, score clamped, text trimmed, unavailable scores 0', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply({ available: true, score: 42, finding: 'x'.repeat(900), concern: 'y'.repeat(900), evidence_ids: ['src-1', 'made-up', 'src-1'] }); };
  const out = await d2Agent({ body: BASE, fetchImpl, token: 't', env: {} });
  assert.equal(out.score, 10);
  assert.deepEqual(out.evidenceIds, ['src-1']);
  assert.equal(out.finding.length, 400);
  assert.equal(out.concern.length, 250);
  assert.equal(out.role, 'growth');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].temperature, 0.2);
  const neg = await d2Agent({ body: BASE, fetchImpl: async () => reply({ available: true, score: -3, finding: 'ok', evidence_ids: [] }), token: 't', env: {} });
  assert.equal(neg.score, 0);
  const off = await d2Agent({ body: BASE, fetchImpl: async () => reply({ available: false, score: 9, finding: 'No ROCE.' }), token: 't', env: {} });
  assert.equal(off.score, 0);
  await assert.rejects(d2Agent({ body: BASE, fetchImpl: async () => reply('not json'), token: 't', env: {} }), (e) => e.code === 'BAD_ANSWER');
});

test('a request is refused: unknown role, bad ticker, sources not a list or too many, a source without an id', () => {
  for (const bad of [{ ...BASE, role: 'portfolio' }, { ...BASE, ticker: 'abc!' }, { ...BASE, sources: 'x' }, { ...BASE, sources: Array.from({ length: 61 }, (_, i) => ({ id: 's' + i })) }, { ...BASE, sources: [{ title: 'x' }] }]) {
    assert.throws(() => validateAgent(bad), (e) => e.code === 'BAD_REQUEST');
  }
  assert.throws(() => validateAgent({ ...BASE, sources: [{ id: 's', excerpt: 'z'.repeat(250000) }] }), (e) => e.code === 'BAD_REQUEST');
});

const note = (score, available = true) => ({ available, score, finding: 'f', concern: '', evidenceIds: [] });
const cand = (ticker, close = 100, notes = { growth: note(7) }) => ({ ticker, name: ticker + ' Ltd', sector: 'IT', screen: { close }, notes });

test('the ranking: fewer than ten are returned as they are, ranks follow the score, entry price is 75% of fair value or null', async () => {
  const fetchImpl = async () => reply({ ranked: [
    { ticker: 'AAA', score: 60, thesis: 'Solid.', fair_value: 160, entry_price: 5, risks: ['r'], scenario: { bear: 'b', base: 'm', bull: 'u', assumptions: 'a' } },
    { ticker: 'BBB', score: 81.26, thesis: 'Better.', fair_value: null, entry_price: 77 },
    { ticker: 'ZZZ', score: 99, thesis: 'Not a candidate.' },
  ] });
  const out = await d2Rank({ body: { top: 10, candidates: [cand('AAA'), cand('BBB'), cand('CCC', 100, { growth: note(0, false) })] }, fetchImpl, token: 't', env: {} });
  assert.deepEqual(out.ranked.map((r) => [r.ticker, r.rank]), [['BBB', 1], ['AAA', 2]]);
  const [bbb, aaa] = out.ranked;
  assert.equal(bbb.fairValue, null);
  assert.equal(bbb.entryPrice, null);
  assert.equal(aaa.fairValue, 160);
  assert.equal(aaa.entryPrice, 120);
  assert.equal(aaa.scenario.illustrative, true);
  assert.deepEqual(out.dropped, [{ ticker: 'CCC', reason: 'No analyst had any figure for it.' }]);
});

test('the ranking: a candidate with every note unavailable is dropped without a model call; a far-off fair value is not trusted', async () => {
  const none = await d2Rank({ body: { candidates: [cand('AAA', 100, { growth: note(0, false) })] }, fetchImpl: async () => { throw new Error('no model call'); }, token: 't', env: {} });
  assert.deepEqual(none.ranked, []);
  assert.equal(none.dropped.length, 1);
  const chunk = [cand('AAA', 100)];
  assert.equal(readRanked(JSON.stringify({ ranked: [{ ticker: 'AAA', score: 50, thesis: 't', fair_value: 5000 }] }), chunk).ranked[0].fairValue, null);
  assert.equal(readRanked(JSON.stringify({ ranked: [{ ticker: 'AAA', score: 500, thesis: 't' }, { ticker: 'AAA', score: 1, thesis: 'dup' }] }), chunk).ranked[0].score, 100);
  assert.equal(readRanked(JSON.stringify({ ranked: [{ ticker: 'AAA', score: 5 }] }), chunk).dropped[0].ticker, 'AAA');
});

test('the ranking is cut to top and merged across chunks of the candidates', async () => {
  const tickers = Array.from({ length: 31 }, (_, i) => 'T' + String(i).padStart(2, '0'));
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    const user = JSON.parse(init.body).messages[1].content;
    const mine = tickers.filter((t) => user.includes('\n' + t + ' |'));
    return reply({ ranked: mine.map((t) => ({ ticker: t, score: Number(t.slice(1)), thesis: 'ok ' + t })) });
  };
  const out = await d2Rank({ body: { top: 3, candidates: tickers.map((t) => cand(t)) }, fetchImpl, token: 't', env: {} });
  assert.equal(calls, 3);
  assert.deepEqual(out.ranked.map((r) => r.ticker), ['T30', 'T29', 'T28']);
  assert.deepEqual(out.ranked.map((r) => r.rank), [1, 2, 3]);
  await assert.rejects(d2Rank({ body: { top: 11, candidates: [cand('AAA')] }, fetchImpl, token: 't', env: {} }), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(d2Rank({ body: { candidates: [] }, fetchImpl, token: 't', env: {} }), (e) => e.code === 'BAD_REQUEST');
});

test('the d2_agent and d2_rank actions: secret holder only, a bad request is a 400', async () => {
  const KEY = 'k'.repeat(24);
  const fetchImpl = async () => reply({ available: true, score: 6, finding: 'Fine.', evidence_ids: ['src-1'] });
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl, log: () => {} });
  const auth = { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' };
  const send = (body, headers) => handle({ method: 'POST', headers, body });
  assert.equal((await send({ action: 'd2_agent', ...BASE }, {})).status, 401);
  const ok = await send({ action: 'd2_agent', ...BASE }, auth);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.score, 6);
  assert.equal((await send({ action: 'd2_agent', ...BASE, role: 'nope' }, auth)).status, 400);
  assert.equal((await send({ action: 'd2_rank', candidates: [] }, auth)).status, 400);
  const rank = await send({ action: 'd2_rank', candidates: [cand('AAA', 100, { growth: note(0, false) })] }, auth);
  assert.equal(rank.status, 200);
  assert.deepEqual(rank.body.ranked, []);
});

const HISTORY = { id: 'hist-1', type: 'financial_history', title: 'Filed results history (computed by Wealth from NSE filings)', status: 'verified',
  evidence: { periods: [{ period_end: '2026-09-30', months: 3, revenue_cr: 120, net_profit_cr: 14, eps: 3.1, total_equity_cr: 400, total_assets_cr: 900 }, { period_end: '2025-09-30', months: 3, revenue_cr: 100, net_profit_cr: 10 }],
    metrics: { revenue_growth_yoy_pct: 20, profit_growth_yoy_pct: 40, ttm_revenue_growth_pct: 18, quarters_used: 8, net_margin_pct: 11.7, pe_ratio: 18.5, operating_cash_flow_to_profit: 1.1 }, not_computable: ['roce', 'debt'], note: 'computed by Wealth' } };

test('a financial_history source alone is enough for growth, financial, forensic and valuation', async () => {
  const fetchImpl = async () => reply({ available: true, score: 6, finding: 'Revenue grew 20% a year.', concern: '', evidence_ids: ['hist-1'] });
  for (const role of ['growth', 'financial', 'forensic', 'valuation']) {
    const out = await d2Agent({ body: { ...BASE, role, sources: [HISTORY] }, fetchImpl, token: 't', env: {} });
    assert.equal(out.available, true, role);
    assert.deepEqual(out.evidenceIds, ['hist-1'], role);
  }
});

test('metrics without the old statement are enough, and with neither the role is still not available', async () => {
  const fetchImpl = async () => { throw new Error('no model call should be made'); };
  const onlyMetrics = { id: 'hist-2', type: 'financial_history', evidence: { metrics: { revenue_cagr_2y_pct: 12 }, periods: [], not_computable: ['roce'] } };
  let asked = 0;
  const counting = async () => { asked += 1; return reply({ available: true, score: 5, finding: 'ok', evidence_ids: [] }); };
  const growth = await d2Agent({ body: { ...BASE, role: 'growth', sources: [onlyMetrics] }, fetchImpl: counting, token: 't', env: {} });
  assert.equal(growth.available, true);
  assert.equal(asked, 1);
  const empty = { id: 'hist-3', type: 'financial_history', evidence: { metrics: {}, periods: [], not_computable: ['roce'] } };
  for (const role of ['growth', 'financial', 'forensic', 'valuation']) {
    const none = await d2Agent({ body: { ...BASE, role, sources: [empty], screen: {} }, fetchImpl, token: 't', env: {} });
    assert.equal(none.available, false, role);
    assert.match(none.finding, /^Not available: /);
  }
  const forensicNoCash = await d2Agent({ body: { ...BASE, role: 'forensic', sources: [{ id: 'hist-4', type: 'financial_history', evidence: { metrics: { net_margin_pct: 9 }, periods: [{ period_end: '2026-09-30', revenue_cr: 5 }] } }], screen: {} }, fetchImpl, token: 't', env: {} });
  assert.equal(forensicNoCash.available, false, 'a margin alone says nothing about cash flow or equity');
});

test('the role prompts name the allowed metrics and say what is not computable is not available', () => {
  const sources = validateAgent({ ...BASE, sources: [HISTORY] }).sources;
  const prompt = (role) => agentPrompt({ ...validateAgent({ ...BASE, role, sources: [HISTORY] }), sources });
  const growth = prompt('growth').system;
  for (const key of ['revenue_growth_yoy_pct', 'profit_growth_yoy_pct', 'ttm_revenue_growth_pct', 'ttm_profit_growth_pct', 'revenue_cagr_2y_pct', 'profit_cagr_2y_pct', 'quarters_used']) assert.ok(growth.includes(key), key);
  assert.ok(prompt('financial').system.includes('return_on_equity_pct') && prompt('financial').system.includes('equity_to_assets_pct'));
  assert.ok(prompt('forensic').system.includes('operating_cash_flow_to_profit'));
  assert.ok(prompt('valuation').system.includes('pe_ratio') && prompt('valuation').system.includes('price_to_book'));
  for (const role of ['growth', 'financial', 'forensic', 'valuation']) {
    assert.match(prompt(role).system, /not_computable/);
    assert.match(prompt(role).system, /never estimate/);
    assert.match(prompt(role).system, /Cite the financial_history source id/);
  }
  const user = prompt('growth').user;
  assert.ok(user.includes('"revenue_growth_yoy_pct":20') && user.includes('not_computable'), 'the history reaches the prompt in full');
});

test('the ranking prompt allows a fair value only from figures in a note', () => {
  const chunk = [{ ticker: 'ABC', name: 'ABC Ltd', sector: '', screen: {}, notes: { growth: { available: true, score: 7, finding: 'EPS 3.1', concern: '', evidenceIds: [] } } }];
  const system = rankPrompt(chunk, 10).system;
  assert.match(system, /fair_value may be given only when a note holds the figures to derive it/);
  assert.match(system, /Never copy a price or a pe_ratio into fair_value/);
});

test('the ranking accepts a shortlist of 75 shares, ranked in chunks', async () => {
  const candidates = Array.from({ length: 75 }, (_, i) => cand('S' + String(i).padStart(3, 'A')));
  const fetchImpl = async () => reply({ ranked: [] });
  const out = await d2Rank({ body: { top: 10, candidates }, fetchImpl, token: 't', env: {} });
  assert.deepEqual(out.ranked, []);
});

test('an answer in a code fence, after a few words or cut off by the token limit is still read; nothing readable stays unreadable', () => {
  const entry = (t) => '{"ticker":"' + t + '","score":70,"thesis":"Good.","scenario":{"bear":"a","base":"b","bull":"c","assumptions":"d"},"fair_value":null}';
  const chunk = [cand('AAA', 100), cand('BBB', 100), cand('CCC', 100)];
  const full = '{"ranked":[' + entry('AAA') + ',' + entry('BBB') + ']}';
  assert.equal(readRanked('Here it is:\n```json\n' + full + '\n```', chunk).ranked.length, 2);
  // cut in the middle of the third entry: the two finished ones are kept
  assert.deepEqual(readRanked('{"ranked":[' + entry('AAA') + ',' + entry('BBB') + ',{"ticker":"CCC","score":60,"thesis":"Cut off in the mi', chunk).ranked.map((r) => r.ticker), ['AAA', 'BBB']);
  // cut inside an entry's scenario: only the finished entry is kept
  assert.deepEqual(readRanked('{"ranked":[' + entry('AAA') + ',{"ticker":"BBB","score":60,"thesis":"x","scenario":{"bear":"a","base":"b', chunk).ranked.map((r) => r.ticker), ['AAA']);
  const req = { sources: [{ id: '1' }] };
  const cut = readAgent('{"available": true, "score": 7, "finding": "Strong margins.", "concern": "Debt", "evidence_ids": ["1", "', req);
  assert.equal(cut.score, 7);
  assert.equal(cut.finding, 'Strong margins.');
  assert.equal(readAgent('Sure. {"available": false, "score": 0, "finding": "n/a", "concern": "", "evidence_ids": []} Hope that helps', req).available, false);
  assert.equal(parseJson('no json here'), null);
  assert.equal(parseJson('{"a": '), null);
  assert.throws(() => readRanked('nothing', chunk), (e) => e.code === 'BAD_ANSWER');
});

test('an unreadable model answer is refused as BAD_ANSWER with how the model stopped, for the log', async () => {
  const fetchImpl = async () => reply('I cannot answer that.');
  await assert.rejects(d2Agent({ body: BASE, fetchImpl, token: 't', env: {} }), (e) => e.code === 'BAD_ANSWER' && /finish=/.test(e.detail) && /chars=21/.test(e.detail));
});
