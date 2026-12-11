import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HORIZON_DAYS, savePredictions, thesisHash } from '../lib/predictions.js';

// A tiny fake transaction: records every INSERT it is given, answers the "already has predictions" check from its own state.
function fakeTx(already = false) {
  const inserts = [];
  return {
    inserts,
    async query(sql, params) {
      if (/SELECT 1 FROM wealth_stock_advisor_predictions/.test(sql)) return { rows: already ? [{ '?column?': 1 }] : [] };
      if (/INSERT INTO wealth_stock_advisor_predictions/.test(sql)) { inserts.push({ sql, params }); return { rows: [] }; }
      throw new Error('unexpected query: ' + sql.slice(0, 60));
    },
  };
}

test('thesisHash is the same for the same ticker, decision and reason, and differs when any of them differs', () => {
  const a = thesisHash('HAL', 'HOLD', 'Revenue growth outpaces profit growth.');
  assert.equal(thesisHash('HAL', 'HOLD', 'Revenue growth outpaces profit growth.'), a);
  assert.notEqual(thesisHash('HAL', 'BUY', 'Revenue growth outpaces profit growth.'), a);
  assert.notEqual(thesisHash('ONGC', 'HOLD', 'Revenue growth outpaces profit growth.'), a);
  assert.equal(a.length, 16);
});

test('a BUY, HOLD or SELL with a price saves one row per horizon, with the stock\'s own price and no invented benchmark', async () => {
  for (const action of ['BUY', 'HOLD', 'SELL', 'buy']) {
    const tx = fakeTx();
    const saved = await savePredictions({ tx, runId: 'r1', ticker: 'HAL', decision: action, mainReason: 'Because.', price: { price: 5411, as_of: '2026-12-01T09:53:00Z' } });
    assert.equal(saved, HORIZON_DAYS.length);
    assert.equal(tx.inserts.length, HORIZON_DAYS.length);
    assert.deepEqual(tx.inserts.map(({ params: p }) => p[4]), HORIZON_DAYS);
    tx.inserts.forEach(({ sql, params: p }) => {
      assert.equal(p[0], 'r1');
      assert.equal(p[1], 'HAL');
      assert.equal(p[2], action.toUpperCase());
      assert.equal(p[3], 5411);
      assert.equal(p.length, 6, 'benchmark is never a bound parameter, so the table cannot silently fall back to its own NIFTY50 default from caller input');
      assert.match(sql, /'none'/, 'the benchmark is a literal in the query text: no index is stored, so it is never NIFTY50');
      assert.equal(p[5], thesisHash('HAL', action.toUpperCase(), 'Because.'));
    });
  }
});

test('DATA REQUIRED, a missing price, or a run that already has predictions saves nothing', async () => {
  const price = { price: 100, as_of: '2026-12-01T00:00:00Z' };
  assert.equal(await savePredictions({ tx: fakeTx(), runId: 'r1', ticker: 'HAL', decision: 'DATA REQUIRED', mainReason: 'x', price }), 0);
  assert.equal(await savePredictions({ tx: fakeTx(), runId: 'r1', ticker: 'HAL', decision: 'BUY', mainReason: 'x', price: null }), 0);
  assert.equal(await savePredictions({ tx: fakeTx(), runId: 'r1', ticker: 'HAL', decision: 'BUY', mainReason: 'x', price: { price: 0 } }), 0);
  assert.equal(await savePredictions({ tx: fakeTx(), runId: 'r1', ticker: 'HAL', decision: 'BUY', mainReason: 'x', price: { price: -5 } }), 0);
  assert.equal(await savePredictions({ tx: fakeTx(true), runId: 'r1', ticker: 'HAL', decision: 'BUY', mainReason: 'x', price }), 0, 'already has predictions for this run');
});
