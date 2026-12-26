import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CIO_STEP, DEBATE_SEQUENCE, TOTAL_STEPS } from '../lib/debate.js';
import { GATEWAY } from '../lib/model.js';
import { PAUSE_MS, advanceRun, replayStep, runStatus, startRun } from '../lib/run.js';

const USER = '11111111-1111-1111-1111-111111111111';
// Today: the pack's freshness limits are measured from the real clock, so fixed dates would close the evidence gate as they age.
const NOW = Date.now();
const TODAY = new Date(NOW + 5.5 * 3_600_000).toISOString().slice(0, 10);
const QUARTER_END = new Date(NOW - 60 * 86_400_000).toISOString().slice(0, 10);
const FIGURES = { net_profit: { unit: 'INR', value: 1000000000 }, total_income: { unit: 'INR', value: 10000000000 } };
const MESSAGE = 'Sample Industries shows revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year. The price of 458.65 sits above the 50 day average of 441.20, and the RSI of 58 is neutral. These facts support the case, but the valuation is not yet shown.';
const SUMMARY = 'Revenue of 1,200 crore and profit after tax of 150 crore are up 12% on the year. The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral, so the case is supported but valuation is still open.';
const ANALYST = { message: MESSAGE, summary: SUMMARY, key_evidence: ['s1', 'invented-ref'], main_risk: 'Valuation is not shown.', current_position: 'buy', opponent_argument_challenged: 'None yet.' };
const CIO = { message: MESSAGE, summary: SUMMARY, decision: 'BUY', main_reason: 'Results and trend agree.', biggest_risk: 'Valuation.', missing_evidence: [], change_conditions: ['A fall below the 50 day average'], confidence: 140, key_evidence: ['s1'] };

const iso = (hoursAgo) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

// An in-memory stand-in for the tables the engine touches, matched on the statements it sends.
function fakeDb({ held = true, picked = false, evidenceReady = true } = {}) {
  const s = { runs: [], jobs: [], messages: [], outputs: [], cases: [], reports: [], predictions: [], failJobUpdate: false, statements: [] };
  const sources = evidenceReady
    ? [{ id: 's1', source_type: 'financial_statement', title: 'Statement', url: 'https://nsearchives.nseindia.in/s', publisher: 'NSE', published_at: iso(24 * 20), retrieved_at: iso(24 * 20), excerpt: 'Revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year.', evidence: { company: 'Sample Industries Limited', consolidated: 'Consolidated', reporting_period: QUARTER_END.slice(0, 7), reporting_period_end: QUARTER_END, figures: FIGURES }, verification_status: 'verified' },
      { id: 't1', source_type: 'technical_indicator', title: 'Technicals', url: 'https://smartapi.angelone.in/t', publisher: 'Angel One / Wealth', published_at: iso(30), retrieved_at: iso(2), excerpt: 'x', evidence: {}, verification_status: 'verified' }]
    : [];
  const run = (id) => s.runs.find((r) => r.id === id);
  const job = (runId) => s.jobs.find((j) => j.run_id === runId);
  const db = {
    state: s,
    async query(sql, p = []) {
      s.statements.push(sql);
      if (/FROM wealth_discovery_universe u/.test(sql)) return { rows: picked ? [{ id: 'inst-1', symbol: p[0] }] : [] };
      if (/FROM wealth_holdings h/.test(sql)) return { rows: held ? [{ id: 'inst-1', symbol: p[0] }] : [] };
      if (/INSERT INTO wealth_stock_advisor_runs/.test(sql)) {
        if (s.runs.some((r) => r.user_id === p[0] && r.run_key === p[1])) return { rows: [] };
        const r = { id: 'aaaaaaaa-0000-0000-0000-00000000000' + (s.runs.length + 1), user_id: p[0], run_key: p[1], ticker: p[2], stock_name: p[2], asset_type: 'indian_equity', status: 'queued', next_step: 0, progress_json: {} };
        s.runs.push(r);
        return { rows: [{ id: r.id, status: r.status, next_step: 0 }] };
      }
      if (/SELECT id, status, next_step FROM wealth_stock_advisor_runs WHERE user_id/.test(sql)) return { rows: s.runs.filter((r) => r.user_id === p[0] && r.run_key === p[1]).map((r) => ({ id: r.id, status: r.status, next_step: r.next_step })) };
      if (/INSERT INTO wealth_stock_advisor_run_jobs/.test(sql)) {
        if (!job(p[0])) s.jobs.push({ id: 'job-' + p[0], run_id: p[0], status: 'pending', step_no: p[3], step_attempts: 0, max_attempts: 3, available_at: new Date(NOW - 1000).toISOString(), last_error: null });
        return { rows: [] };
      }
      if (/UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', step_attempts = 0/.test(sql)) { const j = job(p[0]); if (j.status === 'failed') { j.status = 'pending'; j.step_attempts = 0; } return { rows: [] }; }
      if (/UPDATE wealth_stock_advisor_runs SET status = 'running', last_error = NULL, updated_at = now\(\) WHERE id = \$1/.test(sql)) { run(p[0]).status = 'running'; return { rows: [] }; }
      if (/SELECT id, user_id, ticker, stock_name, asset_type, status, progress_json, run_key FROM wealth_stock_advisor_runs/.test(sql)) return { rows: s.runs.filter((r) => r.id === p[0]) };
      if (/SELECT max\(completed_at\)/.test(sql)) return { rows: [{ at: s.outputs.length ? s.outputs[s.outputs.length - 1].at : null }] };
      if (/UPDATE wealth_stock_advisor_run_jobs SET status = 'running'/.test(sql)) {
        const j = job(p[0]);
        if (!j || j.status !== 'pending' || j.step_no >= TOTAL_STEPS || j.step_attempts >= j.max_attempts || new Date(j.available_at).getTime() > (s.now ?? NOW)) return { rows: [] };
        j.status = 'running'; j.step_attempts += 1;
        return { rows: [{ id: j.id, step_no: j.step_no, step_attempts: j.step_attempts, max_attempts: j.max_attempts }] };
      }
      if (/SELECT status, available_at FROM wealth_stock_advisor_run_jobs/.test(sql)) return { rows: job(p[0]) ? [job(p[0])] : [] };
      if (/FROM wealth_stock_advisor_messages WHERE run_id = \$1 ORDER BY sequence_no/.test(sql)) return { rows: s.messages.filter((m) => m.run_id === p[0]).sort((a, b) => a.sequence_no - b.sequence_no) };
      if (/FROM wealth_stock_advisor_messages WHERE run_id = \$1 AND sequence_no = \$2/.test(sql)) return { rows: s.messages.filter((m) => m.run_id === p[0] && m.sequence_no === p[1]) };
      if (/SELECT id, symbol, exchange FROM wealth_instruments/.test(sql)) return { rows: [{ id: 'inst-1', symbol: p[0], exchange: 'NSE' }] };
      if (/FROM wealth_instrument_prices/.test(sql)) return { rows: [{ as_of: iso(2), price: '458.65', source: 'angel-one', fetched_at: iso(2) }] };
      if (/FROM wealth_stock_advisor_research_sources/.test(sql)) return { rows: sources };
      if (/'\{cio_votes\}'/.test(sql)) { const r = run(p[0]); r.progress_json = { ...r.progress_json, cio_votes: JSON.parse(p[1]) }; r.status = 'running'; return { rows: [] }; }
      if (/cio_gap/.test(sql)) { const r = run(p[0]); r.progress_json = { ...r.progress_json, cio_gap: JSON.parse(p[1]) }; r.status = 'running'; return { rows: [] }; }
      if (/SET progress_json = jsonb_set/.test(sql)) { const r = run(p[0]); r.progress_json = { evidence_package: JSON.parse(p[1]) }; r.stock_name = p[2]; r.asset_type = p[3]; return { rows: [] }; }
      if (/INSERT INTO wealth_stock_advisor_messages/.test(sql)) {
        if (!s.messages.some((m) => m.run_id === p[0] && m.sequence_no === p[1])) s.messages.push({ run_id: p[0], sequence_no: p[1], round_no: p[2], speaker: p[3], agent_key: p[4], message_type: p[5], content: p[6], summary: p[7], metadata: JSON.parse(p[8]), evidence_refs: JSON.parse(p[11]) });
        return { rows: [] };
      }
      if (/INSERT INTO wealth_stock_advisor_agent_outputs/.test(sql)) { s.outputs.push({ run_id: p[0], agent_key: p[2], provider: p[5], model: p[6], prompt: p[9], completion: p[10], at: new Date(NOW).toISOString() }); return { rows: [] }; }
      if (/SET next_step = \$2, last_completed_round/.test(sql)) { const r = run(p[0]); r.next_step = p[1]; r.status = 'running'; return { rows: [] }; }
      if (/INSERT INTO wealth_stock_advisor_bull_bear_cases/.test(sql)) { s.cases.push({ run_id: p[0], side: p[3], thesis: p[6], key_points: JSON.parse(p[7]), verdict: p[9] }); return { rows: [] }; }
      if (/INSERT INTO wealth_stock_advisor_reports/.test(sql)) { s.reports.push({ user_id: p[0], run_id: p[1], text: p[2], json: JSON.parse(p[3]) }); return { rows: [] }; }
      if (/SELECT 1 FROM wealth_stock_advisor_predictions/.test(sql)) return { rows: s.predictions.filter((x) => x.run_id === p[0]) };
      if (/INSERT INTO wealth_stock_advisor_predictions/.test(sql)) { s.predictions.push({ run_id: p[0], ticker: p[1], action: p[2], reference_price: p[3], horizon_days: p[4], benchmark: /'none'/.test(sql) ? 'none' : null, thesis_hash: p[5] }); return { rows: [] }; }
      if (new RegExp("SET status = 'completed', next_step = " + TOTAL_STEPS).test(sql)) { run(p[0]).status = 'completed'; run(p[0]).next_step = TOTAL_STEPS; return { rows: [] }; }
      if (/UPDATE wealth_stock_advisor_run_jobs SET status = 'completed'/.test(sql)) { job(p[0].replace('job-', '')) ; s.jobs.find((j) => j.id === p[0]).status = 'completed'; s.jobs.find((j) => j.id === p[0]).step_no = TOTAL_STEPS; return { rows: [] }; }
      if (/UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', locked_at = NULL, step_no = \$2/.test(sql)) { const j = s.jobs.find((x) => x.id === p[0]); j.status = 'pending'; j.step_no = p[1]; j.step_attempts = 0; return { rows: [] }; }
      if (/SELECT count\(\*\)::int AS n FROM wealth_stock_advisor_messages/.test(sql)) return { rows: [{ n: s.messages.filter((m) => m.run_id === p[0]).length }] };
      if (/UPDATE wealth_stock_advisor_run_jobs SET status = \$2, step_attempts = CASE/.test(sql)) { const j = s.jobs.find((x) => x.id === p[0]); j.status = p[1]; j.last_error = p[3]; if (p[4]) j.step_attempts = Math.max(0, j.step_attempts - 1); j.available_at = new Date(NOW + p[2]).toISOString(); return { rows: [] }; }
      if (/UPDATE wealth_stock_advisor_runs SET status = \$2, last_error = \$3/.test(sql)) { const r = run(p[0]); r.status = p[1]; r.last_error = p[2]; return { rows: [] }; }
      throw new Error('unexpected statement: ' + sql.slice(0, 90));
    },
  };
  return db;
}

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
const modelReply = (content) => reply(200, { choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 300 } });
const RESEARCH = { queries: ['Sample Industries order book', 'Sample Industries governance'], goal: 'Find recent orders and governance news.' };
// One headline per search, different for every search, so a search made twice would show as a repeat.
const rssFor = (url) => {
  const q = decodeURIComponent(String(url).split('q=')[1].split('&')[0]);
  return '<?xml version="1.0"?><rss><channel><item><title>News for ' + q + ' - Business Line</title><link>https://news.google.com/rss/articles/' + encodeURIComponent(q) + '</link><pubDate>Mon, 30 Nov 2026 05:00:00 GMT</pubDate>'
    + '<description>&lt;a href="x"&gt;News for ' + q + '&lt;/a&gt; &lt;font&gt;Business Line&lt;/font&gt;</description><source url="https://example.com">Business Line</source></item></channel></rss>';
};
// An analyst answer whose sentences are its own (a real model does not say the same thing at every step; the same text again would be caught as a copy).
const analyst = (i) => ({ ...ANALYST, message: MESSAGE.split('. ').map((s) => 'At step ' + i + ' the view is this: ' + s).join('. ') });
// One answer per step: arguments, search queries for the research steps, the CIO last.
const RESEARCH_STEPS = DEBATE_SEQUENCE.filter((s) => s.type === 'research' || s.type === 'fact_check').map((s) => s.step);
const debateAnswers = () => Array.from({ length: TOTAL_STEPS }, (_, i) => (i === CIO_STEP ? modelReply(CIO) : RESEARCH_STEPS.includes(i) ? modelReply(RESEARCH) : modelReply(analyst(i))));

function model(answers) {
  const calls = [];
  const web = [];
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith('https://news.google.com/rss/search')) {
      web.push(String(url));
      return { ok: true, status: 200, text: async () => rssFor(url) };
    }
    assert.equal(url, GATEWAY);
    calls.push(JSON.parse(init.body));
    const next = answers[Math.min(calls.length - 1, answers.length - 1)];
    return typeof next === 'function' ? next() : next;
  };
  return { fetchImpl, calls, web };
}

// Each call runs one step; the pause between model calls is respected by moving the clock.
// A second model exists only when AI_MODELS names one; these tests name a made-up second model to prove the fallback.
const TWO = { AI_MODELS: 'nvidia/nemotron-3.5-lightning-free,test/second' };

async function drive(db, runId, fetchImpl, { max = 80, env = {} } = {}) {
  const results = [];
  let now = NOW;
  for (let i = 0; i < max; i++) {
    db.state.now = now;
    const out = await advanceRun({ db, runId, fetchImpl, token: 't', now, startedAt: Date.now(), env });
    results.push(out);
    if (out.done || out.status === 'failed' || out.status === 'partially_completed') break;
    now += (out.retryAfterMs || 0) + 1;
    db.state.outputs.forEach((o) => { o.at = new Date(now - PAUSE_MS - 1).toISOString(); });
    db.state.jobs.forEach((j) => { if (j.status === 'pending') j.available_at = new Date(now - 1).toISOString(); });
  }
  return results;
}

test('a run needs a valid user and ticker and a stock that user holds', async () => {
  await assert.rejects(() => startRun({ db: fakeDb(), userId: 'nope', ticker: 'HAL' }), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(() => startRun({ db: fakeDb(), userId: USER, ticker: "HAL'; --" }), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(() => startRun({ db: fakeDb({ held: false }), userId: USER, ticker: 'HAL' }), (e) => e.code === 'NOT_HELD');
});

test('AI Discover starts a run for a stock nobody holds, but only one the search has picked', async () => {
  await assert.rejects(() => startRun({ db: fakeDb({ held: false }), userId: USER, ticker: 'ABB', discover: true }), (e) => e.code === 'NOT_FOUND');
  const db = fakeDb({ held: false, picked: true });
  const started = await startRun({ db, userId: USER, ticker: 'abb', discover: true, now: NOW });
  assert.equal(started.created, true);
  assert.equal(db.state.runs[0].ticker, 'ABB');
  assert.equal(db.state.statements.some((sql) => /FROM wealth_holdings h/.test(sql)), false, 'the holding is not asked for');
});

test('an AI Discover debate that ends in BUY writes its buy price and portfolio share in the report and saves no predictions', async () => {
  const db = fakeDb({ held: false, picked: true });
  const { runId } = await startRun({ db, userId: USER, ticker: 'ABB', discover: true, now: NOW });
  assert.equal(db.state.runs[0].run_key, 'discover:ABB:' + TODAY + ':d' + TOTAL_STEPS);
  const answers = debateAnswers();
  answers[CIO_STEP] = modelReply({ ...CIO, buy_price: 450, allocation_pct: 2.5 });
  const { fetchImpl } = model(answers);

  const results = await drive(db, runId, fetchImpl);

  const last = results[results.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.decision, 'BUY');
  assert.equal(db.state.reports[0].json.cio.buy_price, 450);
  assert.equal(db.state.reports[0].json.cio.allocation_pct, 2.5);
  assert.equal(last.predictionsSaved, 0);
  assert.equal(db.state.predictions.length, 0, 'the prices of a share nobody holds are not kept up, so its call is not scored');
});

test('a share AI Discover examines again on the same day gets a new run, never its finished one', async () => {
  const db = fakeDb({ held: false, picked: true });
  const start = () => startRun({ db, userId: USER, ticker: 'ABB', discover: true, now: NOW });
  const first = await start();
  const going = await start();
  assert.equal(going.runId, first.runId, 'one that is still going is continued');
  assert.equal(going.created, false);

  db.state.runs[0].status = 'completed';
  const second = await start();
  assert.equal(second.created, true);
  assert.notEqual(second.runId, first.runId);
  assert.equal(second.status, 'queued');
  assert.equal(second.nextStep, 0);
  assert.equal(db.state.runs[1].run_key, 'discover:ABB:' + TODAY + ':d' + TOTAL_STEPS + ':2');
  assert.equal(db.state.jobs.length, 2, 'the new run has its own job');
  assert.equal((await start()).runId, second.runId);

  db.state.runs[1].status = 'failed';
  const third = await start();
  assert.equal(third.created, true, 'a stopped run would go on with its old evidence');
  assert.equal(db.state.runs[1].status, 'failed');
});

test('AI Discover does not examine one share without end in a day', async () => {
  const db = fakeDb({ held: false, picked: true });
  for (let i = 0; i < 10; i++) {
    assert.equal((await startRun({ db, userId: USER, ticker: 'ABB', discover: true, now: NOW })).created, true);
    db.state.runs[i].status = 'completed';
  }
  await assert.rejects(() => startRun({ db, userId: USER, ticker: 'ABB', discover: true, now: NOW }), (e) => e.code === 'BAD_REQUEST');
  assert.equal(db.state.runs.length, 10);
});

test('starting twice on the same day gives the same run', async () => {
  const db = fakeDb();
  const first = await startRun({ db, userId: USER, ticker: 'hal', now: NOW });
  const again = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(first.runId, again.runId);
  assert.equal(db.state.runs[0].run_key, 'HAL:' + TODAY + ':d' + TOTAL_STEPS);
  assert.equal(db.state.jobs.length, 1);
});

test('a full debate: fifteen steps saved in order, two web research rounds, cases at the final steps, then the report and a completed run', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl, calls, web } = model(debateAnswers());

  const results = await drive(db, runId, fetchImpl);

  const last = results[results.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.decision, 'BUY');
  assert.equal(calls.length, TOTAL_STEPS + 1, 'one model call per step and one more for the final decision, no summary retry');
  assert.deepEqual(db.state.messages.map((m) => m.sequence_no), Array.from({ length: TOTAL_STEPS }, (_, i) => i));
  assert.equal(db.state.messages[0].speaker, 'Bull Analyst · Nemotron Free');
  assert.equal(db.state.messages[0].agent_key, 'bull-nemotron-free');
  assert.deepEqual(db.state.messages[0].metadata.key_evidence, ['s1'], 'an invented evidence reference is dropped');
  assert.equal(db.state.messages[CIO_STEP].metadata.current_position, 'BUY');
  assert.equal(db.state.messages[CIO_STEP].metadata.confidence, 65, 'without earlier quarters the figures are partial, which caps the confidence');
  assert.equal(db.state.outputs.length, TOTAL_STEPS + 1);
  assert.equal(db.state.outputs[0].model, 'nvidia/nemotron-3.5-lightning-free');
  assert.equal(db.state.outputs[0].prompt, 900);
  assert.deepEqual(db.state.cases.map((c) => c.side), ['bull', 'bear']);
  assert.equal(db.state.reports.length, 1);
  assert.equal(db.state.reports[0].json.decision, 'BUY');
  assert.equal(db.state.reports[0].json.cio.buy_price, 458.65, 'a BUY that names no price takes the latest stored price');
  assert.equal(db.state.reports[0].json.cio.allocation_pct, 1, 'and the smallest standard share of a portfolio');
  assert.equal(db.state.reports[0].user_id, USER);
  assert.equal(db.state.runs[0].status, 'completed');
  assert.equal(db.state.runs[0].stock_name, 'Sample Industries Limited');
  assert.equal(db.state.jobs[0].status, 'completed');
  assert.equal(last.predictionsSaved, 2, 'one prediction row per horizon');
  assert.deepEqual(db.state.predictions.map((p) => p.horizon_days), [30, 90]);
  assert.ok(db.state.predictions.every((p) => p.action === 'BUY' && p.reference_price === 458.65 && p.benchmark === 'none'), 'the freshest stored price is used, and no index benchmark is invented');

  // Web research: the four research steps search Google News, keep the findings as unverified leads and every later prompt carries them.
  assert.equal(web.length, RESEARCH_STEPS.length * 2, 'two searches in each research step');
  assert.ok(web.every((url) => url.startsWith('https://news.google.com/rss/search?q=')));
  const allQueries = [];
  const allLinks = [];
  for (const n of RESEARCH_STEPS) {
    const m = db.state.messages[n];
    assert.ok(['research', 'fact_check'].includes(m.message_type));
    assert.equal(m.metadata.web_queries.length, 2);
    assert.equal(m.metadata.web_results.length, 2);
    assert.equal(m.metadata.web_results[0].publisher, 'Business Line');
    assert.match(m.summary, /Unverified: used as leads only/);
    allQueries.push(...m.metadata.web_queries);
    allLinks.push(...m.metadata.web_results.map((r) => r.url));
  }
  // The model asked for the same two searches at every research step; only the first step ran them, every later step got the agent's own searches for its subject and side.
  assert.deepEqual(db.state.messages[2].metadata.web_queries, RESEARCH.queries);
  assert.equal(db.state.messages[2].metadata.web_repeats_dropped, 0);
  assert.equal(db.state.messages[3].metadata.web_repeats_dropped, 2);
  assert.match(db.state.messages[3].content, /already made earlier in this debate/);
  assert.equal(new Set(allQueries).size, allQueries.length, 'no search is made twice in one debate');
  assert.equal(new Set(allLinks).size, allLinks.length, 'no headline is kept twice in one debate');
  assert.equal(db.state.messages[2].metadata.web_results[0].id, 'WEB-BULL-R2-1');
  assert.equal(db.state.messages[3].metadata.web_results[0].id, 'WEB-BEAR-R2-1');
  assert.equal(db.state.messages[8].metadata.web_results[0].id, 'WEB-BULL-R5-1');
  assert.doesNotMatch(calls[0].messages[1].content, /WEB RESEARCH/, 'the openings see the stored evidence only');
  assert.match(calls[3].messages[1].content, /SEARCHES ALREADY MADE[^\n]*Sample Industries order book/, 'the Bear analyst is told what the Bull already searched');
  assert.match(calls[4].messages[1].content, /UNVERIFIED third-party Google News headlines/);
  assert.match(calls[CIO_STEP].messages[1].content, /WEB-BEAR-R11-1/);
  assert.equal(db.state.reports[0].json.debate.web_items, RESEARCH_STEPS.length * 2);
  assert.equal(db.state.reports[0].json.debate.rounds, 13);
  // No answer was a copy, so nothing was asked twice and nothing is flagged.
  assert.ok(db.state.messages.every((m) => !m.metadata.copy_retry_used && (m.metadata.copied_share ?? 0) < 0.5));
});

test('an answer that copies an earlier message is rejected once and asked again, the other model first when there is one; the less copied answer is saved with its model name', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  // step 0 says its piece; at step 1 the first model repeats step 0 word for word, the second model writes its own
  const answers = [modelReply(analyst(0)), modelReply(analyst(0)), modelReply(analyst(1))];
  const { fetchImpl, calls } = model(answers);
  await drive(db, runId, fetchImpl, { max: 2, env: TWO });

  assert.equal(calls.length, 3);
  assert.equal(calls[1].model, 'nvidia/nemotron-3.5-lightning-free');
  assert.equal(calls[2].model, 'test/second', 'the second try starts with the other model');
  assert.equal(calls[2].temperature, 0.7);
  assert.match(calls[2].messages[1].content, /YOUR LAST ANSWER WAS REJECTED/);
  const saved = db.state.messages[1];
  assert.equal(saved.metadata.copy_retry_used, true);
  assert.equal(saved.metadata.copied_share, 0);
  assert.equal(saved.metadata.model, 'test/second');
  assert.equal(saved.speaker, 'Bear Analyst · test/second');
  assert.equal(saved.agent_key, 'bear-test-second');
  assert.match(saved.content, /At step 1 the view is this/);
});

test('a copied answer that is copied again is still saved, with the share that was copied on record', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl, calls } = model([modelReply(analyst(0))]);
  await drive(db, runId, fetchImpl, { max: 2 });
  assert.equal(calls.length, 3, 'step 0, then step 1 asked twice');
  assert.equal(db.state.messages[1].metadata.copy_retry_used, true);
  assert.equal(db.state.messages[1].metadata.copied_share, 1);
});

test('when the first model is busy or fails the same step is answered by the next model, and a second attempt at a step starts with the next model', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const busy = { ok: false, status: 429, headers: { get: () => '7' }, json: async () => ({ error: { message: 'rate limited' } }) };
  const { fetchImpl, calls } = model([busy, modelReply(analyst(0))]);
  const out = await advanceRun({ db, runId, fetchImpl, token: 't', now: NOW, env: TWO });
  assert.equal(out.status, 'running');
  assert.deepEqual(calls.map((c) => c.model), ['nvidia/nemotron-3.5-lightning-free', 'test/second']);
  assert.equal(db.state.messages[0].metadata.model, 'test/second');
  assert.deepEqual(db.state.messages[0].metadata.models_tried, ['nvidia/nemotron-3.5-lightning-free']);

  // both busy: the step waits (no attempt used) and nothing is saved
  const db2 = fakeDb();
  const second = await startRun({ db: db2, userId: USER, ticker: 'HAL', now: NOW });
  const both = model([busy]);
  const waited = await advanceRun({ db: db2, runId: second.runId, fetchImpl: both.fetchImpl, token: 't', now: NOW, env: TWO });
  assert.equal(waited.code, 'AI_DEFERRED');
  assert.equal(both.calls.length, 2);
  assert.equal(db2.state.messages.length, 0);

  // a step that failed on every model: its second attempt asks the next model first
  const db3 = fakeDb();
  const third = await startRun({ db: db3, userId: USER, ticker: 'HAL', now: NOW });
  const down = { ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: { message: 'provider unavailable' } }) };
  const flaky = model([down, down, modelReply(analyst(0))]);
  await drive(db3, third.runId, flaky.fetchImpl, { max: 2, env: TWO });
  assert.deepEqual(flaky.calls.map((c) => c.model), ['nvidia/nemotron-3.5-lightning-free', 'test/second', 'test/second']);
  assert.equal(db3.state.messages[0].metadata.model, 'test/second');
});

test('a research step with unreadable queries runs searches chosen by the agent for the subject, and a failed search is reported, not thrown', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const answers = debateAnswers();
  answers[2] = modelReply({ nothing: true });
  const inner = model(answers);
  const fetchImpl = async (url, init) => (String(url).startsWith('https://news.google.com/') ? { ok: false, status: 503, text: async () => '' } : inner.fetchImpl(url, init));
  await drive(db, runId, fetchImpl, { max: 12 });
  const m = db.state.messages[2];
  assert.equal(m.metadata.web_results.length, 0);
  assert.equal(m.metadata.web_failed.length, 2);
  assert.match(m.content, /Nothing new was found/);
  assert.equal(db.state.messages.length >= 3, true, 'the debate goes on without web results');
});

test('the shared evidence is read once at step 0 and every later step uses the stored snapshot', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  await drive(db, runId, model(debateAnswers()).fetchImpl);
  assert.equal(db.state.statements.filter((sql) => /FROM wealth_stock_advisor_research_sources/.test(sql)).length, 1);
  assert.ok(db.state.runs[0].progress_json.evidence_package.package_hash);
});

test('a closed gate saves the DATA REQUIRED result without any model call and completes the run', async () => {
  const db = fakeDb({ evidenceReady: false });
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl, calls } = model([modelReply(ANALYST)]);

  const results = await drive(db, runId, fetchImpl);

  assert.equal(calls.length, 0);
  assert.equal(results[results.length - 1].status, 'completed');
  assert.deepEqual(db.state.messages.map((m) => m.sequence_no), [CIO_STEP]);
  assert.equal(db.state.messages[0].agent_key, 'cio-evidence-gate');
  assert.equal(db.state.messages[0].metadata.no_model, true);
  assert.equal(db.state.reports[0].json.decision, 'DATA REQUIRED');
  assert.equal(db.state.reports[0].json.debate.analyst_messages, 0);
  assert.equal(db.state.runs[0].status, 'completed');
  assert.equal(results[results.length - 1].predictionsSaved, 0, 'DATA REQUIRED is never scored');
  assert.equal(db.state.predictions.length, 0);
});

test('a run whose CIO message was saved but whose own status update did not commit (a crash between the two) is retried without saving predictions twice', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  await drive(db, runId, model(debateAnswers()).fetchImpl);
  assert.equal(db.state.predictions.length, 2);

  // the CIO message and the predictions are already saved (from a first finish() attempt); the run's own status update is put back as if that second, separate transaction never committed
  db.state.runs[0].status = 'running';
  Object.assign(db.state.jobs[0], { status: 'pending', step_no: CIO_STEP, step_attempts: 0, available_at: new Date(NOW - 1000).toISOString() });

  const out = await advanceRun({ db, runId, fetchImpl: async () => { throw new Error('no model call should be made: the CIO message already exists'); }, token: 't', now: NOW + PAUSE_MS + 1000 });

  assert.equal(out.status, 'completed');
  assert.equal(out.decision, 'BUY', 'the saved decision is recovered from the existing message, not re-asked');
  assert.equal(db.state.predictions.length, 2, 'still two rows, not four');
});

test('a CIO that asks for more data with a ready gate is not the result: what it named is searched for and it is asked again', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const answers = debateAnswers();
  answers[CIO_STEP] = modelReply({ ...CIO, decision: 'DATA REQUIRED', confidence: 30, missing_evidence: ['Verified segment margins of the retail business', 'Promoter pledge status (latest quarter)'] });
  answers.push(modelReply({ ...CIO, decision: 'HOLD', confidence: 55, missing_evidence: ['Promoter pledge status'], key_evidence: ['s1', 'WEB-CIO-GAP-1'] }));
  const { fetchImpl, calls, web } = model(answers);

  const results = await drive(db, runId, fetchImpl);

  const held = results.find((r) => r.gapSearch);
  assert.ok(held, 'the first answer is held back');
  assert.equal(held.status, 'running');
  assert.deepEqual(held.missing, ['Verified segment margins of the retail business', 'Promoter pledge status (latest quarter)']);
  const last = results[results.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.decision, 'HOLD');
  assert.equal(calls.length, TOTAL_STEPS + 2, 'the CIO is asked again after the search and once more to agree, nobody else again');
  assert.equal(db.state.messages.length, TOTAL_STEPS, 'only the second answer is saved as the CIO message');
  const cio = db.state.messages[CIO_STEP];
  assert.equal(cio.metadata.current_position, 'HOLD');
  assert.equal(cio.metadata.gap_search, true);
  assert.ok(cio.metadata.web_results.length >= 1 && cio.metadata.web_results.every((r) => r.id.startsWith('WEB-CIO-GAP-')));
  assert.deepEqual(cio.metadata.key_evidence, ['s1', 'WEB-CIO-GAP-1'], 'an item the search found can be cited');
  const gapSearches = web.filter((url) => /segment/i.test(decodeURIComponent(url)) || /pledge/i.test(decodeURIComponent(url)));
  assert.equal(gapSearches.length, 2, 'one search for each thing named as missing');
  assert.ok(gapSearches.every((url) => decodeURIComponent(url).includes('Sample Industries')), 'each search carries the company\x27s name');
  const secondAsk = calls[calls.length - 1].messages[1].content;
  assert.ok(secondAsk.includes('YOU ANSWERED DATA REQUIRED BEFORE') && secondAsk.includes('DECIDE NOW') && secondAsk.includes('WEB-CIO-GAP-1'));
  assert.ok(!secondAsk.includes('the decision MUST be DATA REQUIRED'));
  assert.equal(db.state.reports[0].json.decision, 'HOLD');
  assert.equal(db.state.reports[0].json.debate.gap_search, true);
  assert.ok(db.state.outputs.some((o) => o.agent_key === 'cio-gap-request'), 'the first call is on record, so the pause between model calls counts it');
  assert.equal(db.state.predictions.length, 2);
});

test('a final answer that cannot be read is asked again and never saved as DATA REQUIRED; when it stays unreadable the run stops without a report', async () => {
  const broken = reply(200, { choices: [{ message: { content: '{"message": "COMPLETE ADJUDICATION: the debate returned to three pillars", "summary": "Hold."]}</think>{"' }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 300 } });
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const answers = debateAnswers();
  answers[CIO_STEP] = broken;
  answers.push(modelReply({ ...CIO, decision: 'HOLD', confidence: 55 }));
  const { fetchImpl, calls } = model(answers);
  const results = await drive(db, runId, fetchImpl);
  assert.equal(results[results.length - 1].status, 'completed');
  assert.equal(results.filter((r) => r.gapSearch).length, 0, 'an unreadable answer is no request for more data');
  assert.equal(calls.length, TOTAL_STEPS + 2, 'only the final answer is asked again, and once more to agree');
  assert.equal(db.state.reports[0].json.decision, 'HOLD');

  const other = fakeDb();
  const second = await startRun({ db: other, userId: USER, ticker: 'HAL', now: NOW });
  const never = debateAnswers();
  never[CIO_STEP] = broken;
  const stopped = await drive(other, second.runId, model(never).fetchImpl);
  assert.notEqual(stopped[stopped.length - 1].status, 'completed');
  assert.equal(other.state.reports.length, 0);
});

test('a CIO that still asks for more data after the search is the result: it is not asked a third time', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const answers = debateAnswers();
  answers[CIO_STEP] = modelReply({ ...CIO, decision: 'DATA REQUIRED', missing_evidence: ['Audited segment results'] });
  const { fetchImpl, calls } = model(answers);

  const results = await drive(db, runId, fetchImpl);

  const last = results[results.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.decision, 'DATA REQUIRED');
  assert.equal(calls.length, TOTAL_STEPS + 2);
  assert.equal(results.filter((r) => r.gapSearch).length, 1);
  assert.equal(db.state.predictions.length, 0);
});

test('the free model is called one at a time across runs: a recent call makes the next one wait', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  db.state.outputs.push({ at: new Date(NOW - 1000).toISOString() });
  const { fetchImpl, calls } = model([modelReply(ANALYST)]);

  const out = await advanceRun({ db, runId, fetchImpl, token: 't', now: NOW });

  assert.equal(out.waiting, true);
  assert.equal(out.retryAfterMs, PAUSE_MS - 1000);
  assert.equal(calls.length, 0);
  assert.equal(db.state.jobs[0].step_attempts, 0, 'waiting uses no attempt');
});

test('a rate limit from the gateway waits without using an attempt, and the step is tried again', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl } = model([reply(429, { error: { message: 'slow down' } })]);

  const out = await advanceRun({ db, runId, fetchImpl, token: 't', now: NOW });

  assert.equal(out.ok, false);
  assert.equal(out.code, 'AI_DEFERRED');
  assert.equal(out.status, 'queued');
  assert.ok(out.retryAfterMs >= 1000);
  assert.equal(db.state.jobs[0].status, 'pending');
  assert.equal(db.state.jobs[0].step_attempts, 0);
  assert.equal(db.state.messages.length, 0);
});

test('a step that keeps failing is retried three times, then the run is failed (or partly done when messages exist)', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl } = model([reply(500, { error: { message: 'boom' } })]);

  const results = await drive(db, runId, fetchImpl, { max: 6 });

  assert.deepEqual(results.map((r) => r.status), ['retrying', 'retrying', 'failed']);
  assert.equal(db.state.runs[0].status, 'failed');
  assert.match(db.state.runs[0].last_error, /AI_GATEWAY_ERROR/);
  assert.equal(db.state.jobs[0].status, 'failed');
});

test('a stopped run resumes from the saved step and never repeats a saved message', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const first = model([modelReply(ANALYST)]);
  let now = NOW;
  await advanceRun({ db, runId, fetchImpl: first.fetchImpl, token: 't', now });
  await advanceRun({ db, runId, fetchImpl: first.fetchImpl, token: 't', now: now += PAUSE_MS + 10 }).catch(() => {});
  const saved = db.state.messages.length;
  assert.ok(saved >= 1);

  const rest = model(debateAnswers().slice(saved));
  await drive(db, runId, rest.fetchImpl);

  assert.deepEqual(db.state.messages.map((m) => m.sequence_no), Array.from({ length: TOTAL_STEPS }, (_, i) => i));
  assert.equal(rest.calls.length, TOTAL_STEPS + 1 - saved);
});

test('a completed run answers completed and does nothing; status lists the saved steps', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  await drive(db, runId, model(debateAnswers()).fetchImpl);
  const calls = db.state.statements.length;
  assert.deepEqual(await advanceRun({ db, runId, fetchImpl: async () => { throw new Error('no'); }, token: 't', now: NOW }), { ok: true, status: 'completed', done: true });
  assert.equal(db.state.statements.length, calls + 1);
  await assert.rejects(() => advanceRun({ db, runId: 'bbbbbbbb-0000-0000-0000-000000000000', fetchImpl: null, token: 't' }), (e) => e.code === 'RUN_NOT_FOUND');
  await assert.rejects(() => runStatus({ db, runId: 'bad' }), (e) => e.code === 'BAD_REQUEST');
});

test('replay asks one step of a saved run again with what the run really had, and saves nothing', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  await drive(db, runId, model(debateAnswers()).fetchImpl, { max: 3 });
  assert.equal(db.state.messages.length, 3);
  // a database that only answers the two reads replay needs; any write would throw
  const readOnly = {
    async query(sql, p) {
      if (/FROM wealth_stock_advisor_runs WHERE id = \$1/.test(sql)) return { rows: [{ id: runId, ticker: 'HAL', stock_name: db.state.runs[0].stock_name, asset_type: 'indian_equity', progress_json: db.state.runs[0].progress_json }] };
      if (/FROM wealth_stock_advisor_messages WHERE run_id = \$1 AND sequence_no < \$2/.test(sql)) return { rows: db.state.messages.filter((m) => m.sequence_no < p[1]) };
      throw new Error('replay must not send: ' + sql.slice(0, 50));
    },
  };
  const { fetchImpl, calls } = model([modelReply(analyst(77))]);
  const out = await replayStep({ db: readOnly, runId, step: 1, fetchImpl, token: 't', env: {} });
  assert.equal(out.speaker, 'Bear Analyst');
  assert.match(out.message, /At step 77/);
  assert.equal(out.copyShare, 0);
  assert.equal(out.model, 'nvidia/nemotron-3.5-lightning-free');
  assert.match(calls[0].messages[1].content, /At step 0 the view is this/, 'the prompt holds the saved opening of the other side');
  assert.equal(db.state.messages.length, 3);
  await assert.rejects(replayStep({ db: readOnly, runId, step: 99, fetchImpl, token: 't' }), (e) => e.code === 'BAD_REQUEST');
});

const cioAnswers = (...cio) => [...debateAnswers().slice(0, CIO_STEP), ...cio.map((x) => modelReply({ ...CIO, confidence: 55, ...x }))];
async function decide(...cio) {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const { fetchImpl, calls } = model(cioAnswers(...cio));
  const results = await drive(db, runId, fetchImpl);
  return { db, results, calls, last: results[results.length - 1], message: db.state.messages[CIO_STEP], report: db.state.reports[0]?.json };
}

test('the final decision is asked until two answers agree, on the same evidence, and one message is saved', async () => {
  const { db, calls, last, message, report } = await decide({ decision: 'HOLD' }, { decision: 'SELL' }, { decision: 'SELL' });
  assert.equal(last.decision, 'SELL');
  assert.equal(calls.length, TOTAL_STEPS + 2);
  assert.deepEqual(calls[calls.length - 1].messages, calls[CIO_STEP].messages, 'every vote gets the same question');
  assert.ok(calls.slice(0, CIO_STEP + 1).every((call) => call.temperature === 0), 'every first ask is at 0');
  assert.deepEqual(calls.slice(CIO_STEP + 1).map((call) => call.temperature), [0.2, 0.2], 'a further vote at 0 would only repeat the first');
  assert.equal(db.state.messages.length, TOTAL_STEPS);
  assert.deepEqual(message.metadata.votes, ['HOLD', 'SELL', 'SELL']);
  assert.match(message.summary, /Asked 3 times: HOLD, SELL, SELL\.$/);
  assert.deepEqual([report.cio.votes, report.cio.not_sure], [['HOLD', 'SELL', 'SELL'], false]);
  assert.equal(db.state.outputs.filter((o) => o.agent_key === 'cio-vote').length, 2, 'the calls held back are on record');
});

test('three different answers are saved as a HOLD that is not sure, without predictions', async () => {
  const { db, last, report } = await decide({ decision: 'BUY' }, { decision: 'SELL' }, { decision: 'HOLD' });
  assert.equal(last.decision, 'HOLD');
  assert.deepEqual([report.cio.not_sure, report.cio.confidence], [true, 30]);
  assert.match(report.cio.main_reason, /^Not sure:/);
  assert.equal(db.state.predictions.length, 0);
});

test('an answer that contradicts itself is not counted, twice at most', async () => {
  const torn = { decision: 'SELL', main_reason: 'The open signal mandates a HOLD.' };
  const once = await decide(torn, { decision: 'HOLD' }, { decision: 'HOLD' });
  assert.equal(once.last.decision, 'HOLD');
  assert.deepEqual([once.message.metadata.votes, once.message.metadata.votes_rejected], [['HOLD', 'HOLD'], 1]);
  const always = await decide(torn);
  assert.equal(always.last.status, 'completed', 'a model that always contradicts itself does not ask forever');
  assert.equal(always.calls.length, TOTAL_STEPS + 3);
});

test('when the model stops answering after the first vote, that vote is the result and the debate is not lost', async () => {
  const db = fakeDb();
  const { runId } = await startRun({ db, userId: USER, ticker: 'HAL', now: NOW });
  const results = await drive(db, runId, model([...cioAnswers({ decision: 'SELL' }), reply(500, {})]).fetchImpl);
  assert.equal(results[results.length - 1].status, 'completed');
  assert.equal(results[results.length - 1].decision, 'SELL');
});
