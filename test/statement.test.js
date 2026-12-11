import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { GATEWAY } from '../lib/model.js';
import { MAX_STATEMENT_CHARS, statementPrompt } from '../lib/statement.js';

const KEY = 'agent-secret-for-tests';
const TEXT = 'Credit card statement 19 Sep 26 Google 149.00 Closing Balance Rs. 10.00 Cr';
const ANSWER = { figures: { 'Closing Balance': '₹10.00 Cr' }, rows: [{ day: '2026-09-19', description: 'Google', amount: 149, direction: 'debit' }] };
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
const modelReply = (content) => reply(200, { choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 90 } });

function rig(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, GATEWAY);
    calls.push(JSON.parse(init.body));
    return answers[Math.min(calls.length - 1, answers.length - 1)];
  };
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl, log: () => {} });
  const send = (body, headers = { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' }) => handle({ method: 'POST', headers, body });
  return { send, calls };
}

test('the prompt asks for transactions and the listed figures as JSON and carries the statement text', () => {
  const prompt = statementPrompt(TEXT);
  assert.match(prompt, /Closing Balance, Opening Balance, Total Amount Due/);
  assert.match(prompt, /"rows"/);
  assert.ok(prompt.endsWith(TEXT));
});

test('extract_statement sends the text to the model once and returns its JSON answer with the usage', async () => {
  const { send, calls } = rig([modelReply(ANSWER)]);
  const out = await send({ action: 'extract_statement', text: TEXT });
  assert.equal(out.status, 200);
  assert.deepEqual(JSON.parse(out.body.answer), ANSWER);
  assert.equal(out.body.model, 'nvidia/nemotron-3.5-lightning-free');
  assert.deepEqual(out.body.usage, { promptTokens: 700, completionTokens: 90 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].response_format.type, 'json_object');
  assert.ok(calls[0].messages[1].content.includes('Google 149.00'));
});

test('a fenced answer is cleaned and an answer that is not a JSON object is refused', async () => {
  const fenced = rig([modelReply('```json\n' + JSON.stringify(ANSWER) + '\n```')]);
  assert.deepEqual(JSON.parse((await fenced.send({ action: 'extract_statement', text: TEXT })).body.answer), ANSWER);
  const bad = rig([modelReply('I could not read it'), modelReply('[1,2]')]);
  const first = await bad.send({ action: 'extract_statement', text: TEXT });
  assert.equal(first.status, 422);
  assert.equal(first.body.code, 'BAD_ANSWER');
  assert.equal((await bad.send({ action: 'extract_statement', text: TEXT })).body.code, 'BAD_ANSWER');
});

test('a missing, tiny or too long text is refused before any model call, and a stranger gets 401', async () => {
  const { send, calls } = rig([modelReply(ANSWER)]);
  assert.equal((await send({ action: 'extract_statement' })).status, 400);
  assert.equal((await send({ action: 'extract_statement', text: 'short' })).status, 400);
  assert.equal((await send({ action: 'extract_statement', text: 'x'.repeat(MAX_STATEMENT_CHARS + 1) })).status, 400);
  assert.equal((await send({ action: 'extract_statement', text: TEXT }, {})).status, 401);
  assert.equal(calls.length, 0);
});

test('a busy model answers AI_DEFERRED with how long to wait', async () => {
  const { send } = rig([reply(429, { error: { message: 'slow down' } })]);
  const out = await send({ action: 'extract_statement', text: TEXT });
  assert.equal(out.status, 429);
  assert.equal(out.body.code, 'AI_DEFERRED');
  assert.ok(out.body.retryAfterMs >= 1000);
});

test('a direction that disagrees with the running balance is corrected, from the opening balance for the first row', async () => {
  const { correctDirections } = await import('../lib/statement.js');
  const answer = {
    figures: { 'Opening Balance': '₹52,300.00 Cr' },
    rows: [
      { day: '2026-09-03', description: 'Swiggy', amount: 450, direction: 'credit', balance: 51850 },
      { day: '2026-09-05', description: 'Salary', amount: 85000, direction: 'credit', balance: 136850 },
      { day: '2026-09-28', description: 'Rent', amount: 22000, direction: 'credit', balance: 114850 },
      { day: '2026-09-29', description: 'No balance row', amount: 10, direction: 'debit' },
      { day: '2026-09-30', description: 'Odd', amount: 7, direction: 'debit', balance: 999 },
    ],
  };
  assert.equal(correctDirections(answer), 2);
  assert.deepEqual(answer.rows.map((r) => r.direction), ['debit', 'credit', 'debit', 'debit', 'debit']);
});

test('extract_statement returns the corrected answer and how many directions were fixed', async () => {
  const raw = { figures: {}, rows: [{ day: '2026-09-03', description: 'A', amount: 100, direction: 'credit', balance: 900 }, { day: '2026-09-04', description: 'B', amount: 50, direction: 'credit', balance: 850 }] };
  const { send } = rig([modelReply(raw)]);
  const out = await send({ action: 'extract_statement', text: 'Statement 3 Sep A 100.00 balance 900.00 4 Sep B 50.00 balance 850.00' });
  assert.equal(out.body.directionsCorrected, 1, 'the first row has no opening balance to check against');
  assert.deepEqual(JSON.parse(out.body.answer).rows.map((r) => r.direction), ['credit', 'debit']);
});

test('amountCounts counts every printed number once, with thousands commas removed', async () => {
  const { amountCounts } = await import('../lib/statement.js');
  const counts = amountCounts('Zepto ₹1,780.89\nAwfis ₹100\nAwfis ₹100\n20 Oct');
  assert.equal(counts.get(178089), 1);
  assert.equal(counts.get(10000), 2);
  assert.equal(counts.get(2000), undefined, 'the day in a date is not an amount');
});

test('groundRows drops an invented amount and a row the model repeated, and keeps two real identical rows', async () => {
  const { groundRows } = await import('../lib/statement.js');
  const text = 'Mahammad ₹10\n10 Oct\nMahammad ₹10\n10 Oct\nZepto ₹50\n26 Sep\nGoogle ₹149';
  const rows = [
    { day: '2026-10-10', description: 'Mahammad', amount: 10, direction: 'debit' },
    { day: '2026-10-10', description: 'Mahammad', amount: 10, direction: 'debit' },
    { day: '2026-10-10', description: 'Mahammad', amount: 10, direction: 'debit' },
    { day: '2026-09-26', description: 'Cashback', amount: 50, direction: 'credit' },
    { day: '2026-09-26', description: 'Cashback', amount: 50, direction: 'credit' },
    { day: '2026-10-01', description: 'Invented', amount: 777, direction: 'debit' },
    { day: '2026-10-19', description: 'Google', amount: 149, direction: 'debit' },
  ];
  const out = groundRows(rows, text);
  assert.equal(out.rows.length, 4, 'two Mahammad, one cashback, Google');
  assert.equal(out.dropped, 1);
  assert.equal(out.repeated, 2);
});

test('reconcile compares the rows with the printed totals and says null when none is printed', async () => {
  const { reconcile } = await import('../lib/statement.js');
  const rows = [{ amount: 100, direction: 'debit' }, { amount: 50.5, direction: 'debit' }, { amount: 20, direction: 'credit' }];
  assert.equal(reconcile(rows, { debit: 150.5, credit: 20 }).reconciled, true);
  assert.equal(reconcile(rows, { debit: 150.5, credit: 25 }).reconciled, false);
  assert.equal(reconcile(rows, { debit: 150.5, credit: null }).reconciled, true, 'a total that is not printed is not checked');
  assert.equal(reconcile(rows, {}).reconciled, null);
  assert.deepEqual(reconcile(rows, undefined).rowTotals, { debit: 150.5, credit: 20 });
});

test('a long statement is cut into overlapping parts and a short one stays whole', async () => {
  const { splitStatement, CHUNK_CHARS } = await import('../lib/statement.js');
  assert.equal(splitStatement('short text').length, 1);
  const lines = Array.from({ length: 900 }, (_, i) => 'Row ' + i + ' merchant ₹' + (i + 1));
  const parts = splitStatement(lines.join('\n'));
  assert.ok(parts.length >= 3);
  assert.equal(parts[0].first, true);
  assert.ok(parts.slice(1).every((part) => part.first === false));
  assert.ok(parts.every((part) => part.text.length < CHUNK_CHARS + 200));
  const firstLineOfSecond = parts[1].text.split('\n')[0];
  assert.ok(parts[0].text.includes(firstLineOfSecond), 'the cut repeats the last lines of the part before it');
  assert.equal(new Set(parts.flatMap((part) => part.text.split('\n'))).size, 900, 'no line is lost');
});

test('a long statement is read in parts side by side, the rows are merged, a repeated row is dropped and the totals are checked', async () => {
  const lines = ['KARTHI card statement 21 SEP - 20 OCT', 'Spends ₹300.00', 'Refunds & repayments ₹50.00'];
  for (let i = 0; i < 200; i++) lines.push('Filler line number ' + i + ' of the statement terms and conditions');
  lines.splice(100, 0, 'Zepto ₹100.00', '20 Oct 26');
  lines.splice(150, 0, 'Awfis ₹200.00', '19 Oct 26', 'Repayment ₹50.00', '18 Oct 26');
  const text = lines.join('\n');
  const { splitStatement } = await import('../lib/statement.js');
  const parts = splitStatement(text);
  assert.ok(parts.length >= 2 && parts.length <= 4);
  const answers = parts.map((part, index) => {
    const rows = [];
    if (part.text.includes('Zepto ₹100.00')) rows.push({ day: '2026-10-20', description: 'Zepto', amount: 100, direction: 'debit' });
    if (part.text.includes('Awfis ₹200.00')) rows.push({ day: '2026-10-19', description: 'Awfis', amount: 200, direction: 'debit' }, { day: '2026-10-19', description: 'Awfis', amount: 200, direction: 'debit' });
    if (part.text.includes('Repayment ₹50.00')) rows.push({ day: '2026-10-18', description: 'Repayment', amount: 50, direction: 'credit' });
    return modelReply(index === 0 ? { figures: { 'Total Amount Due': '₹250.00' }, printedTotals: { debit: 300, credit: 50 }, rows } : { rows });
  });
  const { send, calls } = rig(answers);
  const out = await send({ action: 'extract_statement', text });
  assert.equal(out.status, 200);
  const body = out.body;
  assert.equal(body.chunks, parts.length);
  assert.equal(calls.length, parts.length, 'one model call per part');
  assert.ok(calls.slice(1).every((call) => call.messages[1].content.includes('Start of the statement')), 'later parts carry the start of the statement for the year');
  const rows = JSON.parse(body.answer).rows;
  assert.deepEqual(rows.map((r) => r.description).sort(), ['Awfis', 'Repayment', 'Zepto']);
  assert.equal(body.repeatedRows >= 1, true, 'the repeated Awfis row is dropped');
  assert.equal(body.reconciled, true);
  assert.deepEqual(body.rowTotals, { debit: 300, credit: 50 });
  assert.equal(JSON.parse(body.answer).figures['Total Amount Due'], '₹250.00');
});

test('rows that do not add up to the printed totals are reported as not reconciled', async () => {
  const text = 'Statement 21 SEP - 20 OCT Spends ₹300.00 Zepto ₹100.00 Awfis ₹150.00';
  const { send } = rig([modelReply({ figures: {}, printedTotals: { debit: 300, credit: null }, rows: [{ day: '2026-10-20', description: 'Zepto', amount: 100, direction: 'debit' }, { day: '2026-10-19', description: 'Awfis', amount: 150, direction: 'debit' }] })]);
  const out = await send({ action: 'extract_statement', text });
  assert.equal(out.body.reconciled, false);
  assert.deepEqual(out.body.rowTotals, { debit: 250, credit: 0 });
});
