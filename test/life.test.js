import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { lifePrompt, makeLifePlan, readPlan, validateLife } from '../lib/life.js';

const FACTS = {
  windowDays: 30, income30: 100000, spending30: 80000, savingsRatePercent: 20, bankBalance: 150000,
  payees: [{ payee: 'Zomato', group: 'food', count: 14, last30: 6000, last90: 15000, lastDay: '2026-12-08' }, { payee: 'Netflix', group: 'fun', count: 3, last30: 199, last90: 597, lastDay: '2026-12-01' }],
  groups: [{ label: 'Food and eating out', type: 'want', last30: 15000, usual: 9000, sharePercent: 18.8, aboveUsual: true }],
  findings: [
    { id: 'F1', level: 'act', title: 'Food and eating out: ₹6,000 above your usual', detail: '₹15,000 in the last 30 days against a usual ₹9,000 for 30 days.', amount: 6000 },
    { id: 'F2', level: 'good', title: 'You keep 20% of what comes in', detail: 'fine', amount: 20000 },
    { id: 'F3', level: 'watch', title: '5 transactions wait for your review', detail: 'Accept them.', amount: null },
  ],
};
const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }) });

test('a request needs facts with findings that have ids', () => {
  assert.equal(validateLife({ facts: FACTS }).findings.length, 3);
  for (const bad of [{}, { facts: {} }, { facts: { findings: [] } }, { facts: { findings: [{ id: 'x' }] } }]) assert.throws(() => validateLife(bad), (e) => e.code === 'BAD_REQUEST');
});

test('the prompt holds totals and findings, ends with the task, and never a name', () => {
  const prompt = lifePrompt(validateLife({ facts: { ...FACTS, payee: 'Ragu Sivaji', accountNumber: '5010012345' } }));
  assert.match(prompt.user, /F1 \[act\]/);
  assert.doesNotMatch(prompt.system + prompt.user, /Ragu|5010012345/);
  assert.ok(prompt.user.trimEnd().endsWith('write the summary and the steps.'));
});

test('steps keep only known, non-good findings used once, with figures that were sent', () => {
  const request = validateLife({ facts: FACTS });
  const plan = readPlan(JSON.stringify({ summary: 'You keep 20% and eating out is up by ₹6,000.', steps: [
    { finding: 'F1', action: 'Cap eating out at ₹9,000 this month.', why: 'It is above usual.' },
    { finding: 'F1', action: 'again', why: '' }, { finding: 'F2', action: 'x', why: '' }, { finding: 'F9', action: 'x', why: '' },
    { finding: 'F3', action: 'Save ₹77,777 more.', why: '' }, { finding: 'F3', action: 'Review the 5 waiting rows.', why: 'Sure figures.' }] }), request);
  assert.deepEqual(plan.steps.map((s) => s.finding), ['F1', 'F3']);
  assert.equal(plan.steps[1].action, 'Review the 5 waiting rows.');
});

test('a summary with an unknown figure or no summary is refused', () => {
  const request = validateLife({ facts: FACTS });
  for (const raw of ['not json', '{"summary":"","steps":[]}', '{"summary":"You will save ₹91,234.","steps":[]}']) assert.throws(() => readPlan(raw, request), (e) => e.code === 'BAD_ANSWER');
});

test('makeLifePlan calls the model once and the handler routes life_plan', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return reply({ summary: 'Eating out is up ₹6,000.', steps: [{ finding: 'F1', action: 'Cap it at ₹9,000.', why: 'Above usual.' }] }); };
  const out = await makeLifePlan({ body: { facts: FACTS }, fetchImpl, token: 't', env: {} });
  assert.equal(out.ok, true);
  assert.equal(out.steps.length, 1);
  assert.equal(calls, 1);
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: 'k', AI_GATEWAY_API_KEY: 't' }, fetchImpl, log: () => {} });
  const res = await handle({ method: 'POST', headers: { authorization: 'Bearer k' }, body: { action: 'life_plan', facts: FACTS } });
  assert.equal(res.status, 200);
  assert.equal(res.body.steps[0].finding, 'F1');
});

test('the payees are in the prompt and insights keep only titled ones with figures that were sent', () => {
  const request = validateLife({ facts: FACTS });
  assert.match(lifePrompt(request).user, /Zomato \[food\]: 14 payments, 15000 in 90 days/);
  const plan = readPlan(JSON.stringify({ summary: 'Eating out is up.', steps: [], insights: [
    { title: 'Zomato again and again', detail: '14 payments, 15000 in 90 days.' }, { title: 'Invented', detail: 'You paid 88,888 to a shop.' }, { title: '', detail: 'no title' }] }), request);
  assert.deepEqual(plan.insights.map((i) => i.title), ['Zomato again and again']);
  assert.deepEqual(readPlan('{"summary":"ok"}', request).insights, []);
});

