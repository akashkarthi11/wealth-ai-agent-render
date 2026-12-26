import assert from 'node:assert/strict';
import { test } from 'node:test';

import { contradiction, tally } from '../lib/votes.js';

const vote = (decision, extra = {}) => ({ decision, answer: { decision, parseValid: true, confidence: 60, mainReason: 'Why ' + decision, summary: 'Decision: ' + decision + '. Main reason: x', ...extra } });

test('two answers that agree are enough; one is not, and two that differ need a third', () => {
  assert.equal(tally([vote('HOLD')]).done, false);
  assert.equal(tally([vote('HOLD'), vote('SELL')]).done, false);
  assert.equal(tally([vote('HOLD'), vote('HOLD')]).answer.decision, 'HOLD');
  assert.equal(tally([vote('HOLD'), vote('SELL'), vote('SELL')]).answer.decision, 'SELL');
});

test('the readable answer of the majority is the one kept', () => {
  assert.equal(tally([vote('SELL', { parseValid: false, confidence: 1 }), vote('SELL', { confidence: 70 })]).answer.confidence, 70);
});

test('three different answers are a HOLD that says it is not sure, with no buy or sell terms', () => {
  const { answer, sure } = tally([vote('BUY', { buyPrice: 10, allocationPct: 2 }), vote('SELL', { sellPrice: 5 }), vote('HOLD')]);
  assert.equal(sure, false);
  assert.deepEqual([answer.decision, answer.notSure, answer.confidence, answer.buyPrice, answer.sellPrice, answer.allocationPct], ['HOLD', true, 30, null, null, null]);
  assert.match(answer.mainReason, /^Not sure: asked 3 times on the same evidence, the answers were BUY, SELL, HOLD\./);
  assert.match(answer.summary, /^Decision: HOLD, not sure\./);
});

test('when no further answer will come, what there is decides', () => {
  assert.equal(tally([vote('SELL')], { closing: true }).answer.decision, 'SELL');
  assert.equal(tally([vote('SELL'), vote('BUY')], { closing: true }).answer.notSure, true);
});

test('an answer whose own words name another decision is caught', () => {
  assert.ok(contradiction({ decision: 'SELL', message: 'The earlier decision of HOLD is upheld because the debate did not resolve the signal.', earlier: 'HOLD' }));
  assert.ok(contradiction({ decision: 'HOLD', message: 'The earlier decision was SELL at 50% confidence; the risks, with no refutation in this round, maintain that stance.', earlier: 'SELL' }));
  assert.ok(contradiction({ decision: 'HOLD', mainReason: 'The signal survived unrefuted, mandating a SELL call.' }));
  assert.ok(contradiction({ decision: 'BUY', message: 'The final decision is HOLD.' }));
});

test('quoting the rule, the other side or a rejected choice is no contradiction', () => {
  for (const message of ['Per the rules, a deteriorating leading indicator mandates HOLD or SELL, not BUY.', 'It forces HOLD/SELL.', 'The bear failed to prove an indicator that would force a SELL.',
    'The governance item is not sufficient to force a SELL.', 'The final decision is SELL rather than HOLD.', 'The earlier decision was HOLD; since then margins fell.', 'The earlier decision is not upheld.']) {
    assert.equal(contradiction({ decision: 'SELL', message, earlier: 'HOLD' }), null, message);
  }
  assert.equal(contradiction({ decision: 'HOLD', message: 'The earlier decision is upheld.', earlier: 'HOLD' }), null);
});
