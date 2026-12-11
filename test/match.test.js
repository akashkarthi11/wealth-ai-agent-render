import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { judgeMatch, matchPrompt, readVerdict, validateMatch } from '../lib/match.js';

const LINE = { description: 'UPI-ZOMATO-ORDER55', source: 'bank SMS', amount: 349.5, day: '2026-12-01', direction: 'debit', reason: 'possible_duplicate' };
const C1 = { id: 'aaaaaaaa-1111-2222-3333-444444444444', description: 'Zomato', amount: 349.5, day: '2026-12-01', sameAccount: true, category: 'Food' };
const C2 = { id: 'bbbbbbbb-1111-2222-3333-444444444444', description: 'Swiggy', amount: 349.5, day: '2026-11-30', sameAccount: false };
const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) });

test('a request is checked: a line with text, an amount and a day, and one to five candidates with ids', () => {
  const ok = validateMatch({ line: LINE, candidates: [C1, C2] });
  assert.equal(ok.candidates.length, 2);
  assert.equal(ok.line.direction, 'debit');
  assert.equal(validateMatch({ line: { ...LINE, direction: 'credit' }, candidates: [C1] }).line.direction, 'credit');
  for (const bad of [{}, { line: LINE }, { line: LINE, candidates: [] }, { line: { ...LINE, amount: 0 }, candidates: [C1] }, { line: { ...LINE, day: '1 Dec' }, candidates: [C1] },
    { line: { ...LINE, description: '', source: '' }, candidates: [C1] }, { line: LINE, candidates: [{ ...C1, id: 'x' }] }, { line: LINE, candidates: [{ ...C1, day: 'today' }] }]) {
    assert.throws(() => validateMatch(bad), (e) => e.code === 'BAD_REQUEST');
  }
  assert.equal(validateMatch({ line: LINE, candidates: Array.from({ length: 9 }, (_, i) => ({ ...C1, id: 'aaaaaaa' + i + '-1111' })) }).candidates.length, 5);
});

test('the prompt holds the text, the amount, the day and the direction and nothing else of the owner; the task is last', () => {
  const prompt = matchPrompt(validateMatch({ line: { ...LINE, accountNumber: '50100123456789', owner: 'Karthi' }, candidates: [C1, C2] }));
  assert.match(prompt.user, /UPI-ZOMATO-ORDER55/);
  assert.match(prompt.user, /349\.50/);
  assert.match(prompt.user, /same account as the line/);
  assert.doesNotMatch(prompt.system + prompt.user, /50100123456789|Karthi/);
  assert.ok(prompt.user.trimEnd().endsWith('the same payment as one of these?'));
});

test('a verdict is read: same needs a stored transaction that exists; anything unreadable is unsure', () => {
  const cs = validateMatch({ line: LINE, candidates: [C1, C2] }).candidates;
  assert.deepEqual(readVerdict(JSON.stringify({ verdict: 'same', candidate_id: C1.id, reason: 'Zomato is the order.', confidence: 93 }), cs), { verdict: 'same', candidateId: C1.id, reason: 'Zomato is the order.', confidence: 93 });
  assert.equal(readVerdict(JSON.stringify({ verdict: 'same', candidate_id: 'made-up-id-0000', reason: 'x' }), cs).verdict, 'unsure');
  assert.equal(readVerdict(JSON.stringify({ verdict: 'same', candidate_id: 'made-up-id-0000', reason: 'x' }), cs).candidateId, null);
  assert.equal(readVerdict(JSON.stringify({ verdict: 'different', candidate_id: C1.id, reason: 'Other shop.', confidence: 150 }), cs).candidateId, null);
  assert.equal(readVerdict(JSON.stringify({ verdict: 'different', reason: 'Other shop.', confidence: 150 }), cs).confidence, 100);
  const junk = readVerdict('not json at all', cs);
  assert.equal(junk.verdict, 'unsure');
  assert.match(junk.reason, /could not be read/);
  assert.equal(readVerdict(JSON.stringify({ verdict: 'maybe' }), cs).verdict, 'unsure');
});

test('one model call gives the verdict; a busy or failing model is an error the BSS can show', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return reply({ verdict: 'same', candidate_id: C1.id, reason: 'Same shop and amount.', confidence: 90 }); };
  const out = await judgeMatch({ body: { line: LINE, candidates: [C1, C2] }, fetchImpl, token: 't', env: {} });
  assert.equal(out.verdict, 'same');
  assert.equal(out.candidateId, C1.id);
  assert.equal(out.model, 'nvidia/nemotron-3.5-lightning-free');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].temperature, 0.1);
  const busy = async () => ({ ok: false, status: 429, headers: { get: () => '5' }, json: async () => ({}) });
  await assert.rejects(judgeMatch({ body: { line: LINE, candidates: [C1] }, fetchImpl: busy, token: 't', env: {} }), (e) => e.code === 'AI_DEFERRED');
});

test('the judge_match action: secret holder only, a bad request is a 400, no database is read', async () => {
  const KEY = 'k'.repeat(24);
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => reply({ verdict: 'different', reason: 'Other shop.', confidence: 80 }), log: () => {} });
  const send = (body, headers) => handle({ method: 'POST', headers, body });
  assert.equal((await send({ action: 'judge_match', line: LINE, candidates: [C1] }, {})).status, 401);
  const out = await send({ action: 'judge_match', line: LINE, candidates: [C1, C2] }, { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' });
  assert.equal(out.status, 200);
  assert.equal(out.body.verdict, 'different');
  assert.equal((await send({ action: 'judge_match', line: LINE, candidates: [] }, { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' })).status, 400);
});

test('a transaction id in the reason is replaced by words, the user never sees an id', () => {
  const cs = validateMatch({ line: LINE, candidates: [C1] }).candidates;
  const out = readVerdict(JSON.stringify({ verdict: 'same', candidate_id: C1.id, reason: 'Line matches stored transaction ' + C1.id + ' exactly.' }), cs);
  assert.equal(out.reason, 'Line matches stored transaction the stored transaction exactly.');
  assert.doesNotMatch(out.reason, /aaaaaaaa-1111/);
});
