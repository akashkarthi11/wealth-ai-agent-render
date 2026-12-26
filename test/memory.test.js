import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPack } from '../lib/evidence.js';
import { earlierDecision } from '../lib/memory.js';
import { validatePack } from '../lib/pack.js';
import { CIO_STEP } from '../lib/debate.js';

const NOW = Date.UTC(2026, 11, 25, 12);
const last = { created_at: '2026-12-15T06:00:00Z', cio: { decision: 'HOLD', confidence: 55, main_reason: 'Profit grows but the price already assumes it.', biggest_risk: 'Margins fall.' } };
function fakeDb({ row = last, prices = { price_then: '200', price_now: '190' }, fail = false } = {}) {
  const calls = [];
  return { calls, async query(sql, params) {
    calls.push({ sql, params });
    if (/wealth_stock_advisor_reports/.test(sql)) { if (fail) throw new Error('down'); return { rows: row ? [row] : [] }; }
    if (/price_then/.test(sql)) return { rows: [prices] };
    if (/FROM wealth_instruments/.test(sql)) return { rows: [{ id: 'id-1', symbol: 'HAL', exchange: 'NSE' }] };
    return { rows: [] };
  } };
}

test('the last decision comes with the price change since, and only one from an earlier Indian day counts', async () => {
  const db = fakeDb();
  const out = await earlierDecision(db, { ticker: 'hal', instrumentId: 'id-1', now: NOW });
  assert.equal(out.decision, 'HOLD');
  assert.equal(out.decided_on, '2026-12-15');
  assert.equal(out.days_ago, 10);
  assert.equal(out.price_change_pct, -5);
  assert.match(out.how_to_use, /not evidence/);
  assert.deepEqual(db.calls[0].params, ['HAL', '2026-12-24T18:30:00.000Z'], 'midnight in India');
});

test('nothing is said when there is no decision, it is too old, or a price is not known', async () => {
  const ask = (options) => earlierDecision(fakeDb(options), { ticker: 'HAL', instrumentId: 'id-1', now: NOW });
  assert.equal(await ask({ row: null }), null);
  assert.equal(await ask({ row: { ...last, created_at: '2026-05-01T06:00:00Z' } }), null);
  const unpriced = await ask({ prices: { price_then: null, price_now: '190' } });
  assert.equal(unpriced.price_change_pct, null);
  assert.equal(unpriced.price_then, null);
});

test('only the CIO is shown the earlier decision, and a failure to read it does not stop the pack', async () => {
  const evidence = await buildPack(fakeDb(), 'HAL', { now: NOW });
  assert.equal(evidence.earlier_decision.decision, 'HOLD');
  const pack = (step) => validatePack({ step, ticker: 'HAL', name: 'HAL', assetType: 'indian_equity', evidence, prior: [] }, step).evidence;
  assert.equal(pack(0).earlier_decision, undefined);
  assert.equal(pack(CIO_STEP).earlier_decision.decision, 'HOLD');
  assert.equal(evidence.earlier_decision.decision, 'HOLD', 'the saved snapshot keeps it');
  assert.equal((await buildPack(fakeDb({ fail: true }), 'HAL', { now: NOW })).earlier_decision, undefined);
});
