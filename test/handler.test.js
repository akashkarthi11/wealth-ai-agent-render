import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PACK_PATH } from '../lib/bss.js';
import { samplePack } from '../lib/fixture.js';
import { createHandler } from '../lib/handler.js';
import { GATEWAY } from '../lib/model.js';

const KEY = 'agent-secret-for-tests';
const BSS = 'https://bss.test';
const MESSAGE = 'Sample Industries shows revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year. The price of 458.65 sits above the 50 day average of 441.20, and the RSI of 58 is neutral. These facts support the case, but the valuation is not yet shown.';
const SUMMARY = 'Revenue of 1,200 crore and profit after tax of 150 crore are up 12% on the year. The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral, so the case is supported but valuation is still open.';
const ANALYST = { message: MESSAGE, summary: SUMMARY, key_evidence: ['p1', 'invented-ref'], main_risk: 'Valuation is not shown.', current_position: 'buy', opponent_argument_challenged: 'None yet.' };
const CIO = { message: MESSAGE, summary: SUMMARY, decision: 'BUY', main_reason: 'Results and trend agree.', biggest_risk: 'Valuation.', missing_evidence: [], change_conditions: ['A fall below the 50 day average'], confidence: 140, key_evidence: ['s1'] };

const reply = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: async () => body });
const modelReply = (content, usage = { prompt_tokens: 900, completion_tokens: 300 }) => reply(200, { choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage });
const envelope = (data) => reply(200, { status: 200, data });

test('dbcheck is for the secret holder only and returns what the database check reports', async () => {
  const seen = [];
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, dbImpl: async (args) => { seen.push(Boolean(args.env)); return { ok: true, database: 'agent', collections: ['runs'], collectionCount: 1 }; } });
  const denied = await handle({ method: 'POST', headers: {}, body: { action: 'dbcheck' } });
  assert.equal(denied.status, 401);
  const ok = await handle({ method: 'POST', headers: { authorization: 'Bearer ' + KEY }, body: { action: 'dbcheck' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.deepEqual(seen, [true]);
});

test('a database failure answers its own code and never the driver message', async () => {
  const { AgentError } = await import('../lib/model.js');
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, dbImpl: async () => { throw new AgentError('DB_UNREACHABLE', 'postgres://user:pass@host failed'); } });
  const result = await handle({ method: 'POST', headers: { authorization: 'Bearer ' + KEY }, body: { action: 'dbcheck' } });
  assert.equal(result.status, 502);
  assert.deepEqual(result.body, { ok: false, code: 'DB_UNREACHABLE' });
});

function rig({ pack = samplePack(0), model = [modelReply(ANALYST)], bss, env = {} } = {}) {
  const calls = { bss: [], model: [] };
  let next = 0;
  const fetchImpl = async (url, init) => {
    if (url === BSS + PACK_PATH) {
      calls.bss.push(JSON.parse(init.body));
      return bss ? bss(init) : envelope(pack);
    }
    if (url === GATEWAY) {
      calls.model.push({ headers: init.headers, body: JSON.parse(init.body) });
      const item = model[Math.min(next++, model.length - 1)];
      if (item instanceof Error) throw item;
      return item;
    }
    throw new Error('unexpected address ' + url);
  };
  const logs = [];
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY, WEALTH_BSS_URL: BSS, ...env }, fetchImpl, log: (line) => logs.push(line) });
  const call = (body, headers = { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc-for-tests' }) => handle({ method: 'POST', headers, body });
  return { call, calls, logs };
}
const STEP = (step = 0) => ({ action: 'step', step, runToken: 'token-123456' });

test('a call without the agent secret, or not a POST, gets one generic 401 and nothing is fetched', async () => {
  const { call, calls } = rig();
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'Bearer ' }]) {
    const out = await call(STEP(), headers);
    assert.equal(out.status, 401);
    assert.deepEqual(out.body, { ok: false, code: 'UNAUTHORIZED' });
  }
  assert.equal(calls.bss.length + calls.model.length, 0);
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no'); }, log: () => {} });
  assert.equal((await handle({ method: 'GET', headers: { authorization: 'Bearer ' + KEY }, body: {} })).status, 401);
});

test('an unset agent secret refuses everyone', async () => {
  const { call } = rig({ env: { WEALTH_AGENT_KEY: '' } });
  assert.equal((await call(STEP(), { authorization: 'Bearer ' })).status, 401);
});

test('a step with a bad number or token is refused before the BSS is called', async () => {
  const { call, calls } = rig();
  for (const body of [{ action: 'step', step: 27, runToken: 'token-123456' }, { action: 'step', step: 'x', runToken: 'token-123456' }, { action: 'step', step: 0, runToken: 'short' }, { action: 'step', step: 0 }, { action: 'other' }, {}]) {
    assert.equal((await call(body)).status, 400);
  }
  assert.equal(calls.bss.length, 0);
});

test('step 0: the pack is pulled with the run token, the model answers once, and the checked answer comes back', async () => {
  const { call, calls } = rig();
  const out = await call(STEP(0));
  assert.equal(out.status, 200);
  assert.deepEqual(calls.bss, [{ runToken: 'token-123456' }]);
  assert.equal(calls.model.length, 1);
  assert.equal(calls.model[0].headers.Authorization, 'Bearer oidc-for-tests');
  assert.equal(calls.model[0].body.model, 'nvidia/nemotron-3.5-lightning-free');
  assert.equal(calls.model[0].body.response_format.type, 'json_object');
  const a = out.body;
  assert.equal(a.ok, true);
  assert.equal(a.speaker, 'Bull Analyst');
  assert.equal(a.agentKey, 'bull');
  assert.equal(a.round, 1);
  assert.equal(a.position, 'BUY');
  assert.equal(a.summary, SUMMARY);
  assert.deepEqual(a.keyEvidence, ['p1']);
  assert.equal(a.droppedEvidenceRefs, 1);
  assert.equal(a.parseValid, true);
  assert.equal(a.provider, 'Vercel AI Gateway');
  assert.deepEqual(a.usage, { promptTokens: 900, completionTokens: 300, totalTokens: 1200 });
  assert.equal(JSON.parse(a.content).message, MESSAGE);
});

test('the owner figures never reach the model', async () => {
  const { call, calls } = rig();
  await call(STEP(0));
  const sent = JSON.stringify(calls.model[0].body);
  assert.doesNotMatch(sent, /123456|987654/);
  assert.doesNotMatch(sent, /current_value|balance_as_of/);
});

test('the earlier messages are passed to the Bear and the answer is the Bear\'s', async () => {
  const bull = { sequence_no: 0, round_no: 1, speaker: 'Bull Analyst · Nemotron Free', agent_key: 'bull-nemotron-free', content: JSON.stringify({ message: 'The bull argument text.' }) };
  const { call, calls } = rig({ pack: samplePack(1, [bull]) });
  const out = await call(STEP(1));
  assert.equal(out.body.speaker, 'Bear Analyst');
  assert.equal(out.body.agentKey, 'bear');
  assert.equal(calls.model.length, 1);
});

test('step 26: the CIO decision is gated, the confidence is capped and the summary is built from the fields', async () => {
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: 'Message ' + i }) }));
  const { call } = rig({ pack: samplePack(26, prior), model: [modelReply(CIO)] });
  const out = await call(STEP(26));
  assert.equal(out.status, 200);
  assert.equal(out.body.decision, 'BUY');
  assert.equal(out.body.confidence, 65, 'no prior-period figures: capped below the Discover floor of 70');
  assert.equal(out.body.evidenceQuality, 'partial');
  assert.deepEqual(out.body.keyEvidence, ['s1']);
  assert.match(out.body.summary, /^Decision: BUY\. Main reason: Results and trend agree\./);
  assert.match(out.body.summary, /Evidence check: partial/);
  assert.equal(out.body.agentKey, 'cio');
});

test('step 26 with the stored results history: the snapshot is verified, so the CIO\'s confidence is no longer capped at 65', async () => {
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: 'Message ' + i }) }));
  const pack = samplePack(26, prior);
  pack.evidence.sources.push({ id: 'h1', source_type: 'financial_history', title: 'Filed results history', url: 'wealth:financial-history:SAMPLE', publisher: 'NSE', verification_status: 'verified', evidence: { latest_period_end: '2026-09-30', basis: 'Consolidated',
    periods: [{ period_end: '2026-09-30', months: 3, revenue_cr: 1200, net_profit_cr: 150, eps: 10 }, { period_end: '2026-06-30', months: 3, revenue_cr: 1100, net_profit_cr: 140, eps: 9.3 }, { period_end: '2025-09-30', months: 3, revenue_cr: 1000, net_profit_cr: 120, eps: 8 }] } });
  pack.evidence.evidence_refs.push({ type: 'financial_history', id: 'h1', status: 'verified' });
  const good = { ...CIO, confidence: 82, main_reason: 'Revenue grew 20% year-on-year and net profit 25%.' };
  const { call } = rig({ pack, model: [modelReply(good)] });
  const out = await call(STEP(26));
  assert.equal(out.status, 200);
  assert.equal(out.body.decision, 'BUY');
  assert.equal(out.body.evidenceQuality, 'verified');
  assert.equal(out.body.confidence, 82);
  assert.doesNotMatch(out.body.summary, /Evidence check/);

  const invented = { ...CIO, confidence: 82, main_reason: 'Revenue grew 45% year-on-year.' };
  const second = await rig({ pack, model: [modelReply(invented)] }).call(STEP(26));
  assert.equal(second.body.evidenceQuality, 'unsupported_claims');
  assert.equal(second.body.confidence, 50, 'a growth figure that was not computed is still caught');
  assert.match(second.body.summary, /Evidence check: UNVERIFIED, growth figure 45% matches no computed comparison/);
});

test('a final decision with a figure that is nowhere in the evidence is told which one and asked once more', async () => {
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: 'Message ' + i }) }));
  const invented = { ...CIO, main_reason: 'A one-time gain of 1,777 crore explains the fall.' };
  const fixed = rig({ pack: samplePack(26, prior), model: [modelReply(invented), modelReply({ ...CIO, decision: 'HOLD' })] });
  const out = await fixed.call(STEP(26));
  assert.equal(fixed.calls.model.length, 2);
  assert.match(fixed.calls.model[1].body.messages[1].content, /NOT ACCEPTED: these figures are not in the evidence: amount 1,777 crore/);
  assert.equal(out.body.decision, 'HOLD', 'the corrected answer is the one kept');
  assert.equal(out.body.figureRetryUsed, true);
  assert.deepEqual(out.body.unsupportedClaims, []);

  for (const second of [modelReply(invented), modelReply('not json'), reply(500, {})]) {
    const kept = rig({ pack: samplePack(26, prior), model: [modelReply(invented), second] });
    const first = await kept.call(STEP(26));
    assert.equal(first.status, 200);
    assert.equal(first.body.decision, 'BUY', 'no better answer: the first one stays');
    assert.equal(first.body.confidence, 50, 'and is still marked');
    assert.equal(first.body.evidenceQuality, 'unsupported_claims');
  }
});

test('step 26 without all twenty-six messages is refused', async () => {
  const { call, calls } = rig({ pack: samplePack(26, [{ sequence_no: 0, round_no: 1, speaker: 'Bull Analyst', agent_key: 'bull', content: 'x' }]) });
  const out = await call(STEP(26));
  assert.equal(out.status, 400);
  assert.equal(calls.model.length, 0);
});

test('a closed evidence gate gives DATA REQUIRED with no model call', async () => {
  const pack = samplePack(0);
  pack.evidence.action_gate = 'DATA_REQUIRED';
  pack.evidence.missing_evidence_types = ['financial_statement'];
  const { call, calls } = rig({ pack });
  const out = await call(STEP(0));
  assert.equal(out.status, 200);
  assert.equal(calls.model.length, 0);
  assert.equal(out.body.decision, 'DATA REQUIRED');
  assert.equal(out.body.skippedDebate, true);
  assert.equal(out.body.provider, 'evidence-gate');
  assert.equal(out.body.step, 26);
  assert.deepEqual(out.body.missingEvidence, ['financial_statement']);
});

test('even a model that says BUY is turned into DATA REQUIRED when the gate is closed', async () => {
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1, speaker: 'Bull Analyst', agent_key: 'bull', content: 'm' + i }));
  const pack = samplePack(26, prior);
  pack.evidence.action_gate = 'DATA_REQUIRED';
  pack.evidence.missing_evidence_types = ['market_price'];
  const { call, calls } = rig({ pack, model: [modelReply(CIO)] });
  const out = await call(STEP(26));
  assert.equal(out.body.decision, 'DATA REQUIRED');
  assert.equal(calls.model.length, 0);
});

test('an answer that is not JSON still gives a step, with a summary retry', async () => {
  const summary = JSON.stringify({ summary: SUMMARY });
  const { call, calls } = rig({ model: [modelReply('The business is solid with revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year. The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral.'), modelReply(summary)] });
  const out = await call(STEP(0));
  assert.equal(out.status, 200);
  assert.equal(out.body.parseValid, false);
  assert.equal(out.body.summaryRetryUsed, true);
  assert.equal(calls.model.length, 2);
  assert.equal(out.body.position, 'DATA REQUIRED');
  assert.equal(out.body.usage.promptTokens, 1800);
});

test('a position the model invents becomes DATA REQUIRED', async () => {
  const { call } = rig({ model: [modelReply({ ...ANALYST, current_position: 'STRONG BUY' })] });
  assert.equal((await call(STEP(0))).body.position, 'DATA REQUIRED');
});

test('a rate limit becomes AI_DEFERRED with the wait the gateway asked for', async () => {
  const { call } = rig({ model: [reply(429, { error: { message: 'slow down' } }, { 'retry-after': '42' })] });
  const out = await call(STEP(0));
  assert.equal(out.status, 429);
  assert.equal(out.body.code, 'AI_DEFERRED');
  assert.equal(out.body.retryAfterMs, 42000);
  assert.equal(out.headers['Retry-After'], '42');
});

test('a gateway fault, a network failure and an empty answer are told apart', async () => {
  assert.equal((await rig({ model: [reply(500, {})] }).call(STEP(0))).body.code, 'AI_GATEWAY_ERROR');
  assert.equal((await rig({ model: [new Error('socket')] }).call(STEP(0))).body.code, 'AI_UNREACHABLE');
  const empty = await rig({ model: [modelReply('   ')] }).call(STEP(0));
  assert.equal(empty.body.code, 'BAD_ANSWER');
  assert.equal(empty.status, 422);
});

test('no gateway sign-in means AI_OFF', async () => {
  const { call } = rig();
  const out = await call(STEP(0), { authorization: 'Bearer ' + KEY });
  assert.equal(out.status, 503);
  assert.equal(out.body.code, 'AI_OFF');
});

test('an answer over the safe size is refused', async () => {
  const { call } = rig({ model: [modelReply({ ...ANALYST, message: 'x '.repeat(20000) })] });
  assert.equal((await call(STEP(0))).body.code, 'BAD_ANSWER');
});

test('the BSS being down, refusing the token or giving a bad pack are told apart and no model call is made', async () => {
  const down = rig({ bss: () => { throw new Error('offline'); } });
  assert.equal((await down.call(STEP(0))).body.code, 'BSS_UNREACHABLE');
  const refused = rig({ bss: () => reply(401, {}) });
  const r = await refused.call(STEP(0));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'TOKEN_REJECTED');
  assert.equal((await rig({ bss: () => reply(404, {}) }).call(STEP(0))).body.code, 'BSS_REFUSED');
  assert.equal((await rig({ bss: () => envelope(null) }).call(STEP(0))).body.code, 'BSS_REFUSED');
  const wrong = await rig({ pack: samplePack(3) }).call(STEP(0));
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.code, 'PACK_INVALID');
  for (const r2 of [down, refused]) assert.equal(r2.calls.model.length, 0);
});

test('WEALTH_BSS_URL must be an https address', async () => {
  for (const url of ['http://bss.test', '', 'bss.test']) {
    const { call, calls } = rig({ env: { WEALTH_BSS_URL: url } });
    assert.equal((await call(STEP(0))).body.code, 'BSS_UNREACHABLE');
    assert.equal(calls.bss.length, 0);
  }
});

test('health answers without a model call unless asked, and the selftest runs the sample pack through the model', async () => {
  const quiet = rig();
  const h = await quiet.call({ action: 'health' });
  assert.deepEqual(h.body, { ok: true, service: 'ai-agent', model: 'nvidia/nemotron-3.5-lightning-free', auth: 'oidc', bss: true });
  assert.equal(quiet.calls.model.length, 0);
  const asked = rig({ model: [modelReply({ ok: true })] });
  assert.equal((await asked.call({ action: 'health', model: true })).body.modelStatus, 200);
  const selftest = rig({ model: [modelReply(ANALYST)] });
  const s = await selftest.call({ action: 'selftest' });
  assert.equal(s.body.ok, true);
  assert.equal(s.body.position, 'BUY');
  assert.equal(selftest.calls.bss.length, 0);
  assert.doesNotMatch(JSON.stringify(selftest.calls.model[0].body), /123456|987654/);
});

test('logs hold metadata only: never the token, the secret, a prompt or an answer', async () => {
  const { call, logs } = rig();
  await call(STEP(0));
  const text = JSON.stringify(logs);
  assert.doesNotMatch(text, /token-123456|oidc-for-tests|agent-secret-for-tests|Sample Industries|revenue/);
  assert.equal(logs.at(-1).promptTokens, 900);
  assert.equal(logs.at(-1).action, 'step');
});

test('health can check the BSS address and says why it fails', async () => {
  const headers = { authorization: 'Bearer ' + KEY };
  const up = createHandler({ env: { WEALTH_AGENT_KEY: KEY, WEALTH_BSS_URL: BSS }, fetchImpl: async (url) => reply(url === BSS + '/actuator/health' ? 200 : 404, {}), log: () => {} });
  assert.deepEqual((await up({ method: 'POST', headers, body: { action: 'health', bss: true } })).body.bssOk, true);
  const failure = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
  const down = createHandler({ env: { WEALTH_AGENT_KEY: KEY, WEALTH_BSS_URL: BSS }, fetchImpl: async () => { throw failure; }, log: () => {} });
  const out = (await down({ method: 'POST', headers, body: { action: 'health', bss: true } })).body;
  assert.equal(out.bssOk, false);
  assert.equal(out.bssError, 'ETIMEDOUT');
});

test('a pack pushed in the BSS request is used and the BSS is not called back', async () => {
  const { call, calls } = rig();
  const out = await call({ action: 'step', step: 0, pack: samplePack(0) });
  assert.equal(out.status, 200);
  assert.equal(out.body.position, 'BUY');
  assert.equal(calls.bss.length, 0);
  assert.doesNotMatch(JSON.stringify(calls.model[0].body), /123456|987654/);
});

test('a pushed pack goes through the same checks as a pulled one', async () => {
  const { call, calls } = rig();
  const wrongStep = await call({ action: 'step', step: 0, pack: samplePack(3) });
  assert.equal(wrongStep.status, 422);
  const noGate = samplePack(0);
  delete noGate.evidence.action_gate;
  assert.equal((await call({ action: 'step', step: 0, pack: noGate })).body.code, 'PACK_INVALID');
  assert.equal((await call({ action: 'step', step: 0, pack: ['x'] })).status, 400);
  assert.equal(calls.model.length, 0);
});

test('a pushed pack with the gate closed still gives DATA REQUIRED with no model call', async () => {
  const pack = samplePack(0);
  pack.evidence.action_gate = 'DATA_REQUIRED';
  pack.evidence.missing_evidence_types = ['market_price'];
  const { call, calls } = rig();
  const out = await call({ action: 'step', step: 0, pack });
  assert.equal(out.body.decision, 'DATA REQUIRED');
  assert.equal(calls.model.length, 0);
});

test('the selftest can run the CIO step on made-up earlier messages', async () => {
  const { call, calls } = rig({ model: [modelReply(CIO)] });
  const out = await call({ action: 'selftest', step: 26 });
  assert.equal(out.status, 200);
  assert.equal(out.body.decision, 'BUY');
  assert.equal(calls.bss.length, 0);
});

test('pack action: secret holder only, a bad symbol is refused, an unknown one is 404, a known one gives the gate summary or the whole pack', async () => {
  const pack = { instrument: { ticker: 'HAL', name: 'Hindustan Aeronautics Limited' }, asset_type: 'indian_equity', action_gate: 'DATA_REQUIRED', missing_evidence_types: ['technical_indicator'], verified_evidence_types: ['market_price'], sources: [{ source_type: 'news' }, { source_type: 'news' }], prices: [{ status: 'fresh' }] };
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, packImpl: async ({ ticker }) => (ticker === 'HAL' ? pack : null) });
  const send = (body, headers = { authorization: 'Bearer ' + KEY }) => handle({ method: 'POST', headers, body });
  assert.equal((await send({ action: 'pack', ticker: 'HAL' }, {})).status, 401);
  assert.equal((await send({ action: 'pack', ticker: "HAL'; --" })).status, 400);
  assert.equal((await send({ action: 'pack', ticker: 'NOPE' })).status, 404);
  const summary = await send({ action: 'pack', ticker: 'HAL' });
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.body, { ok: true, ticker: 'HAL', name: 'Hindustan Aeronautics Limited', assetType: 'indian_equity', actionGate: 'DATA_REQUIRED', missing: ['technical_indicator'], verified: ['market_price'], sources: { news: 2 }, prices: ['fresh'] });
  assert.equal((await send({ action: 'pack', ticker: 'HAL', full: true })).body.pack, pack);
});

test('run, advance and status actions: secret holder only, each passes its arguments to the engine', async () => {
  const seen = [];
  const runImpl = {
    start: async (args) => { seen.push(['start', args.userId, args.ticker, args.idempotencyKey]); return { runId: 'r1', created: true, status: 'queued', nextStep: 0, totalSteps: 9 }; },
    advance: async (args) => { seen.push(['advance', args.runId, Boolean(args.token)]); return { ok: true, status: 'running', step: 0, nextStep: 1, retryAfterMs: 13000 }; },
    status: async (args) => { seen.push(['status', args.runId]); return { run: { id: 'r1' }, job: null, messages: [] }; },
  };
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, runImpl });
  const send = (body, headers = { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' }) => handle({ method: 'POST', headers, body });
  assert.equal((await send({ action: 'run', userId: 'u', ticker: 'HAL' }, {})).status, 401);
  assert.deepEqual((await send({ action: 'run', userId: 'u', ticker: 'HAL', idempotencyKey: 'k1' })).body, { ok: true, runId: 'r1', created: true, status: 'queued', nextStep: 0, totalSteps: 9 });
  assert.equal((await send({ action: 'advance', runId: 'r1' })).body.retryAfterMs, 13000);
  assert.equal((await send({ action: 'status', runId: 'r1' })).body.ok, true);
  assert.deepEqual(seen, [['start', 'u', 'HAL', 'k1'], ['advance', 'r1', true], ['status', 'r1']]);
});

test('a stock the user does not hold is a 404 and a missing run is a 404', async () => {
  const { AgentError } = await import('../lib/model.js');
  const runImpl = { start: async () => { throw new AgentError('NOT_HELD', 'x'); }, advance: async () => { throw new AgentError('RUN_NOT_FOUND', 'x'); }, status: async () => ({}) };
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, runImpl });
  const send = (body) => handle({ method: 'POST', headers: { authorization: 'Bearer ' + KEY }, body });
  assert.deepEqual((await send({ action: 'run', userId: 'u', ticker: 'X' })).body, { ok: false, code: 'NOT_HELD' });
  assert.equal((await send({ action: 'run', userId: 'u', ticker: 'X' })).status, 404);
  assert.equal((await send({ action: 'advance', runId: 'r' })).status, 404);
});
