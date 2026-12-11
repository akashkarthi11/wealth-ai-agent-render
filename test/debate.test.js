import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEBATE_SEQUENCE, cioPrompt, cioReady, dataRequiredResult, extractiveSummary, gapQueries, gatedDecision, parseModelEnvelope, rolePrompt, shouldSkipDebate, validateSummary, copiedShare, fallbackQueries, researchPrompt, trimSummary } from '../lib/debate.js';
import { samplePack } from '../lib/fixture.js';
import { validatePack, withoutOwnerFigures } from '../lib/pack.js';

const MESSAGE = 'Sample Industries shows revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year. The price of 458.65 sits above the 50 day average of 441.20, and the RSI of 58 is neutral. These facts support the case, but the valuation is not yet shown.';
const SUMMARY = 'Revenue of 1,200 crore and profit after tax of 150 crore are up 12% on the year. The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral, so the case is supported but valuation is still open.';

test('the sequence has 27 steps: Bull and Bear in turn, research and fact-check rounds, then the CIO', () => {
  assert.equal(DEBATE_SEQUENCE.length, 27);
  assert.deepEqual(DEBATE_SEQUENCE.slice(0, 26).map((s) => s.side), Array.from({ length: 26 }, (_, i) => (i % 2 ? 'bear' : 'bull')));
  assert.equal(DEBATE_SEQUENCE[26].side, 'cio');
  assert.deepEqual(DEBATE_SEQUENCE.filter((s) => s.type === 'research' || s.type === 'fact_check').map((s) => s.step), [2, 3, 8, 9, 14, 15, 20, 21]);
});

test('a valid envelope keeps the analyst summary only when its numbers are in the message', () => {
  const ok = parseModelEnvelope(JSON.stringify({ message: MESSAGE, summary: SUMMARY, current_position: 'BUY' }));
  assert.equal(ok.parseValid, true);
  assert.equal(ok.summary, SUMMARY);
  const invented = parseModelEnvelope(JSON.stringify({ message: MESSAGE, summary: SUMMARY.replace('12%', '77%'), current_position: 'BUY' }));
  assert.equal(invented.parseValid, false);
  assert.notEqual(invented.summary, '');
});

test('an answer that is not JSON is kept as the message with an extractive summary', () => {
  const plain = parseModelEnvelope('The business looks solid. Margins are stable. Debt is low and cash flow is positive across the last four quarters of reporting.');
  assert.equal(plain.parsed, null);
  assert.equal(plain.parseValid, false);
  assert.ok(plain.summary.length > 0);
  assert.throws(() => parseModelEnvelope('   '), /empty/i);
});

test('validateSummary refuses short, long and invented figures', () => {
  assert.equal(validateSummary('Too short.', MESSAGE), false);
  assert.equal(validateSummary(SUMMARY, MESSAGE), true);
  assert.equal(validateSummary(SUMMARY + ' See https://invented.example/x for more detail about it.', MESSAGE), false);
  assert.ok(extractiveSummary(MESSAGE).length > 0);
});

test('the evidence gate forces DATA REQUIRED unless the evidence is ready', () => {
  assert.equal(gatedDecision('BUY', 'EVIDENCE_READY'), 'BUY');
  assert.equal(gatedDecision(' sell ', 'EVIDENCE_READY'), 'SELL');
  assert.equal(gatedDecision('BUY', 'DATA_REQUIRED'), 'DATA REQUIRED');
  assert.equal(gatedDecision('MAYBE', 'EVIDENCE_READY'), 'DATA REQUIRED');
  assert.equal(shouldSkipDebate({ action_gate: 'DATA_REQUIRED' }), true);
  assert.equal(shouldSkipDebate({ action_gate: 'EVIDENCE_READY' }), false);
});

test('the data-required result names what is missing and how to fix it', () => {
  const result = dataRequiredResult({ evidence: { missing_evidence_types: ['financial_statement'] }, ticker: 'HAL', name: 'HAL' });
  assert.equal(result.decision, 'DATA REQUIRED');
  assert.match(result.change_conditions[0], /financial statement/);
  assert.doesNotMatch(JSON.stringify(result), /Fincrux/);
});

test('the CIO needs all twenty-six analyst messages', () => {
  const eight = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i }));
  assert.equal(cioReady(eight), true);
  assert.equal(cioReady(eight.slice(0, 25)), false);
});

test('the prompts carry the evidence and none of the owner figures', () => {
  const pack = validatePack(samplePack(0), 0);
  const role = rolePrompt(0, [], pack.evidence, pack.assetType);
  assert.match(role.user, /Sample Industries/);
  assert.doesNotMatch(role.user + role.system, /123456|987654/);
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1, speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: 'x', content: JSON.stringify({ message: 'Argument ' + i }) }));
  const cio = cioPrompt(prior, pack.evidence, pack.assetType);
  assert.match(cio.user, /Evidence gate: EVIDENCE_READY/);
  assert.doesNotMatch(cio.user, /123456|987654/);
});

test('withoutOwnerFigures removes quantity, values and the portfolio snapshot', () => {
  const clean = withoutOwnerFigures(samplePack().evidence);
  assert.equal(clean.instrument.quantity, undefined);
  assert.equal(clean.instrument.current_value, undefined);
  assert.equal(clean.instrument.balance_as_of, undefined);
  assert.equal(clean.portfolio_snapshot.holding_count, undefined);
  assert.match(clean.portfolio_snapshot.note, /not shared/);
});

test('validatePack refuses a wrong step, a bad ticker, a missing gate and a future message', () => {
  assert.throws(() => validatePack(samplePack(1), 0), /wrong step/);
  assert.throws(() => validatePack({ ...samplePack(0), ticker: 'bad ticker' }, 0), /ticker/);
  const noGate = samplePack(0);
  delete noGate.evidence.action_gate;
  assert.throws(() => validatePack(noGate, 0), /gate/);
  const future = samplePack(1, [{ sequence_no: 1, round_no: 1, speaker: 'Bear Analyst', agent_key: 'bear', content: 'x' }]);
  assert.throws(() => validatePack(future, 1), /earlier message/);
  assert.throws(() => validatePack(null, 0), /not an object/);
});

test('a long debate keeps its prompts a safe size: earlier arguments as extracts, the opponent in full, the task last', () => {
  const pack = validatePack(samplePack(0), 0);
  const long = (i) => 'Point ' + i + ': ' + 'The company shows steady revenue growth and a margin that may or may not hold. '.repeat(40);
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: long(i) }) }));
  const role = rolePrompt(22, prior, pack.evidence, pack.assetType);
  assert.ok(role.user.includes('THE DEBATE SO FAR (short extracts'));
  assert.ok(role.user.indexOf('YOUR TASK NOW') > role.user.indexOf("THE OPPONENT'S ARGUMENT YOU MUST ANSWER"), 'the task is the last thing in the prompt');
  assert.ok(role.user.length < 40000, 'role prompt ' + role.user.length);
  const cio = cioPrompt(prior, pack.evidence, pack.assetType);
  assert.match(cio.user, /extract/);
  assert.ok(cio.user.length < 45000, 'CIO prompt ' + cio.user.length);
});

test('a summary that is only too long is cut to its first whole sentences and accepted; a figure with a decimal point stays whole', () => {
  const longSummary = 'Revenue of 1,200 crore and profit after tax of 150 crore are up 12% on the year. ' + 'The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral. '.repeat(6) + 'The valuation is not yet shown.';
  assert.ok(longSummary.split(/\s+/).length > 100);
  const out = parseModelEnvelope(JSON.stringify({ message: MESSAGE, summary: longSummary, current_position: 'BUY' }));
  assert.equal(out.parseValid, true);
  assert.equal(out.summaryTrimmed, true);
  assert.ok(out.summary.split(/\s+/).length <= 90);
  assert.match(out.summary, /458\.65/);
  assert.match(out.summary, /[.]$/, 'it ends at the end of a sentence');
  assert.equal(trimSummary('One short sentence.'), 'One short sentence.');
  // a summary with a number the message does not have is still refused
  const invented = parseModelEnvelope(JSON.stringify({ message: MESSAGE, summary: SUMMARY.replace('150 crore', '999 crore') }));
  assert.equal(invented.parseValid, false);
});

test('the copied share counts the sentences that stand word for word in an earlier message', () => {
  const first = 'The company reported revenue of 76.13bn in the second quarter of the year. Its margin stayed near 25 percent across the period. Short one.';
  assert.equal(copiedShare(first, [first]), 1);
  assert.equal(copiedShare(first, ['A completely different argument about valuation and the price trend of the share.']), 0);
  assert.equal(copiedShare('The company reported revenue of 76.13bn in the second quarter of the year. A new sentence that nobody has written before in this debate.', [first]), 0.5);
  assert.equal(copiedShare('Too short.', [first]), 0);
});

test('Bull and Bear are advocates of their side, each exchange has its own subject, and the task is the last thing they read', () => {
  const pack = validatePack(samplePack(0), 0);
  const prior = Array.from({ length: 22 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: 'Argument number ' + i + ' of this debate says something of its own.' }) }));
  const bull = rolePrompt(4, prior.slice(0, 4), pack.evidence, pack.assetType);
  assert.match(bull.system, /advocate of the bullish side/);
  assert.match(bull.system, /BUY or HOLD/);
  assert.match(rolePrompt(5, prior.slice(0, 5), pack.evidence, pack.assetType).system, /advocate of the bearish side.*SELL or HOLD/s);
  assert.match(bull.user, /Argument number 1 of this debate/, 'the first cross-examination answers the opening of the other side');
  assert.ok(bull.user.trimEnd().endsWith('do not copy sentences from any message above.'));
  const subjects = [4, 10, 16].map((step) => /this exchange is about ([^.]+)\./.exec(rolePrompt(step, prior.slice(0, step), pack.evidence, pack.assetType).user)[1]);
  assert.equal(new Set(subjects).size, 3, 'three exchanges, three subjects');
  assert.match(subjects[0], /financial statements/);
  assert.match(subjects[1], /valuation/);
  assert.match(subjects[2], /risks/);
  // a later step answers the opponent's latest argument, given in full, and its own last one only as an extract
  const later = rolePrompt(12, prior.slice(0, 12), pack.evidence, pack.assetType);
  assert.match(later.user, /THE OPPONENT'S ARGUMENT YOU MUST ANSWER \(Bear Analyst, round 6\):\nArgument number 11/);
  assert.match(later.user, /YOUR SIDE SO FAR \(an extract; do not repeat it\): Argument number 10/);
});

test('a research prompt names the subject of the next exchange and the searches already made; the fallback searches differ by side and subject', () => {
  const pack = validatePack(samplePack(0), 0);
  const prior = Array.from({ length: 8 }, (_, i) => ({ sequence_no: i, round_no: 1 + Math.floor(i / 2), speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: i % 2 ? 'bear' : 'bull', content: JSON.stringify({ message: 'Argument ' + i }) }));
  const web = [{ id: 'WEB-BULL-R2-1', query: 'Sample Industries order book', title: 'T', url: 'https://x/1' }];
  const first = researchPrompt(2, prior.slice(0, 2), pack.evidence, pack.assetType, []);
  assert.match(first.user, /this search is about business quality and the financial statements/);
  assert.doesNotMatch(first.user, /SEARCHES ALREADY MADE/);
  const second = researchPrompt(8, prior, pack.evidence, pack.assetType, web);
  assert.match(second.user, /SEARCHES ALREADY MADE \(do not repeat or rephrase any of them\): Sample Industries order book/);
  assert.match(second.user, /this search is about valuation and price/);
  assert.match(researchPrompt(20, prior, pack.evidence, pack.assetType, web).user, /the final verdict/);
  const all = [2, 3, 8, 9, 14, 15, 20, 21].flatMap((step) => fallbackQueries(step, 'Sample Industries Ltd'));
  assert.equal(all.length, 16);
  assert.equal(new Set(all).size, 16, 'every side and subject has its own searches');
  assert.ok(all.every((q) => q.startsWith('Sample Industries Ltd ')));
});

test('what the CIO named as missing becomes searches with the company name, each cut to its first words', () => {
  assert.deepEqual(gapQueries(['Verified segment-level margins (retail vs hospitality) to confirm the profit mix of the group', 'Promoter pledge status'], 'Trent Limited'),
    ['Trent Limited Verified segment-level margins retail vs hospitality to confirm', 'Trent Limited Promoter pledge status']);
  assert.deepEqual(gapQueries(['  ', null, '??', 'Order book value'], 'HAL'), ['HAL Order book value'], 'an empty item makes no search');
  assert.deepEqual(gapQueries('not a list', 'HAL'), []);
});

test('the second ask tells the CIO what was searched for and to decide, and no longer tells it to answer DATA REQUIRED', () => {
  const pack = validatePack(samplePack(0), 0);
  const prior = Array.from({ length: 26 }, (_, i) => ({ sequence_no: i, round_no: 1, speaker: i % 2 ? 'Bear Analyst' : 'Bull Analyst', agent_key: 'x', content: JSON.stringify({ message: 'Argument ' + i }) }));
  const first = cioPrompt(prior, pack.evidence, pack.assetType);
  assert.match(first.user, /the decision MUST be DATA REQUIRED/);
  assert.doesNotMatch(first.user, /YOU ANSWERED DATA REQUIRED BEFORE/);

  const again = cioPrompt(prior, pack.evidence, pack.assetType, [], { missing: ['Promoter pledge status'], found: 1 });
  assert.match(again.user, /YOU ANSWERED DATA REQUIRED BEFORE and named this as missing: Promoter pledge status\. A further web search was made for it and found 1 new item /);
  assert.match(again.user, /DECIDE NOW/);
  assert.doesNotMatch(again.user, /the decision MUST be DATA REQUIRED/);
  assert.match(again.user, /BUY is prohibited unless evidence gate is EVIDENCE_READY/, 'the guard on BUY stays');
});
