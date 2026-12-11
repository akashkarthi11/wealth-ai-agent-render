import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assetType, buildPack } from '../lib/evidence.js';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();

function fakeDb({ instrument = { id: 'id-1', symbol: 'HAL', exchange: 'NSE' }, prices = [], sources = [] } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM wealth_instruments/.test(sql)) return { rows: instrument ? [instrument] : [] };
      if (/FROM wealth_instrument_prices/.test(sql)) return { rows: prices };
      return { rows: sources };
    },
  };
}

const source = (type, status, publishedHoursAgo, retrievedHoursAgo, evidence = {}) => ({
  id: type + publishedHoursAgo, source_type: type, title: type + ' title', url: 'https://nsearchives.nseindia.in/' + type + publishedHoursAgo, publisher: 'NSE',
  published_at: ago(publishedHoursAgo), retrieved_at: ago(retrievedHoursAgo), excerpt: 'x'.repeat(900), evidence, verification_status: status,
});
const price = (hoursAgo) => ({ as_of: ago(hoursAgo), price: '458.65', source: 'angel-one', fetched_at: ago(hoursAgo) });

test('a share with a fresh price, a verified statement and technical figures is ready, named from the statement', async () => {
  const db = fakeDb({
    prices: [price(2)],
    sources: [source('financial_statement', 'verified', 24 * 20, 24 * 20, { company: 'Hindustan Aeronautics Limited' }), source('technical_indicator', 'verified', 30, 2), source('corporate_announcement', 'unverified', 24 * 3, 24 * 3)],
  });
  const pack = await buildPack(db, 'hal', { now: NOW });
  assert.equal(pack.action_gate, 'EVIDENCE_READY');
  assert.deepEqual(pack.missing_evidence_types, []);
  assert.deepEqual(pack.verified_evidence_types, ['financial_statement', 'technical_indicator', 'market_price']);
  assert.equal(pack.asset_type, 'indian_equity');
  assert.equal(pack.instrument.name, 'Hindustan Aeronautics Limited');
  assert.equal(pack.instrument.ticker, 'HAL');
  assert.equal(pack.sources.length, 3);
  assert.equal(pack.evidence_refs.length, 3);
  assert.equal(pack.sources[0].excerpt.length, 600);
  assert.equal(pack.prices[0].status, 'fresh');
  assert.deepEqual(db.calls[0].params, ['HAL']);
});

test('the gate is closed when evidence is missing, stale or not verified', async () => {
  const pack = await buildPack(fakeDb({ prices: [price(40)], sources: [source('financial_statement', 'unverified', 24 * 20, 24 * 20), source('technical_indicator', 'verified', 50, 40)] }), 'HAL', { now: NOW });
  assert.equal(pack.action_gate, 'DATA_REQUIRED');
  assert.deepEqual(pack.missing_evidence_types, ['market_price', 'financial_statement', 'technical_indicator']);
  assert.equal(pack.sources.length, 1, 'the technical row is 40 hours old and left out');
  assert.equal(pack.prices[0].status, 'stale');
});

test('announcements and news older than their limit are left out', async () => {
  const pack = await buildPack(fakeDb({
    prices: [price(1)],
    sources: [source('corporate_announcement', 'unverified', 24 * 121, 1), source('corporate_announcement', 'unverified', 24 * 119, 1), source('news', 'unverified', 24 * 15, 1), source('news', 'unverified', 24 * 13, 1), source('financial_statement', 'verified', 24 * 399, 24 * 399)],
  }), 'HAL', { now: NOW });
  assert.equal(pack.sources.length, 3);
  assert.ok(pack.verified_evidence_types.includes('financial_statement'));
});

test('a fund needs the ETF evidence nobody collects, so it stays closed', async () => {
  const pack = await buildPack(fakeDb({ instrument: { id: 'id-2', symbol: 'TATAGOLD', exchange: 'NSE' }, prices: [price(1)] }), 'TATAGOLD', { now: NOW });
  assert.equal(pack.asset_type, 'gold_etf');
  assert.equal(pack.action_gate, 'DATA_REQUIRED');
  assert.deepEqual(pack.missing_evidence_types, ['expense_ratio', 'tracking_error', 'liquidity_spread', 'nav_premium_discount', 'underlying_exposure', 'commodity_drivers']);
});

test('an unknown or malformed symbol gives null and reads nothing for a malformed one', async () => {
  assert.equal(await buildPack(fakeDb({ instrument: null }), 'NOPE', { now: NOW }), null);
  const db = fakeDb();
  assert.equal(await buildPack(db, "HAL'; DROP TABLE x", { now: NOW }), null);
  assert.equal(db.calls.length, 0);
});

test('the pack never carries owner figures', async () => {
  const text = JSON.stringify(await buildPack(fakeDb({ prices: [price(1)] }), 'HAL', { now: NOW }));
  assert.ok(!/quantity|current_value|portfolio|balance/.test(text), text);
});

test('the asset type comes from the ticker sets and the name', () => {
  assert.equal(assetType('GOLDBEES', null), 'gold_etf');
  assert.equal(assetType('TATSILV', 'Tata Silver ETF'), 'silver_etf');
  assert.equal(assetType('NIFTYBEES', 'Nippon Nifty 50 ETF'), 'other_etf');
  assert.equal(assetType('hal', 'Hindustan Aeronautics Limited'), 'indian_equity');
});

test('a shareholding pattern stays in the pack for 150 days and a board meeting for 45', async () => {
  const pack = await buildPack(fakeDb({
    prices: [price(1)],
    sources: [source('shareholding_pattern', 'unverified', 24 * 149, 24 * 149), source('shareholding_pattern', 'unverified', 24 * 151, 24 * 151), source('board_meeting', 'unverified', 24 * 44, 1), source('board_meeting', 'unverified', 24 * 46, 1)],
  }), 'HAL', { now: NOW });
  assert.deepEqual(pack.sources.map((s) => s.source_type).sort(), ['board_meeting', 'shareholding_pattern']);
});
