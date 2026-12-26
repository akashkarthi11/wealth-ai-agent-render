import test from 'node:test';
import assert from 'node:assert/strict';

import { chooseAnnouncements, weightOf } from '../lib/relevance.js';

const NOW = Date.UTC(2026, 11, 25, 12);
const filing = (id, category, daysAgo, excerpt = 'The company has informed the Exchange about ' + category + ' no ' + id) => ({
  id, source_type: 'corporate_announcement', title: 'X Limited: ' + category, excerpt, published_at: new Date(NOW - daysAgo * 86_400_000).toISOString(), evidence: { category },
});

test('an old order win or auditor resignation is kept over newer routine notices', () => {
  const routine = Array.from({ length: 12 }, (_, i) => filing('r' + i, ['ESOP/ESOS/ESPS', 'Allotment of Securities', 'Committee Meeting Updates'][i % 3], i + 1));
  const rows = [...routine, filing('order', 'Bagging/Receiving of orders/contracts', 60), filing('auditor', 'Resignation of Statutory Auditor', 110)];
  const ids = chooseAnnouncements(rows, NOW).map((r) => r.id);
  assert.equal(ids.length, 8);
  assert.ok(ids.includes('order') && ids.includes('auditor'));
  assert.equal(ids.at(-1), 'auditor', 'newest first');
});

test('one kind of filing does not take every place, and the reader is told how many more there were', () => {
  const rows = [...Array.from({ length: 10 }, (_, i) => filing('o' + i, 'Bagging/Receiving of orders/contracts', i + 1)), ...['Credit Rating', 'Acquisition', 'Outcome of Board Meeting', 'Change in Management', 'Dividend', 'Agreements'].map((c, i) => filing('x' + i, c, 40 + i))];
  const chosen = chooseAnnouncements(rows, NOW);
  const orders = chosen.filter((r) => r.evidence.category.includes('orders'));
  assert.deepEqual(orders.map((r) => r.id), ['o0', 'o1']);
  assert.equal(orders[0].evidence.same_kind_not_shown, 8);
  assert.equal(orders[1].evidence.same_kind_not_shown, undefined);
  assert.equal(rows[0].evidence.same_kind_not_shown, undefined, 'the rows given are not changed');
});

test('places left over are filled with more of the same kind', () => {
  assert.equal(chooseAnnouncements(Array.from({ length: 10 }, (_, i) => filing('o' + i, 'Credit Rating', i + 1)), NOW).length, 8);
  assert.deepEqual(chooseAnnouncements([], NOW), []);
});

test('the same notice filed twice is kept once; two events with the same bare words on different days are both kept', () => {
  const twice = chooseAnnouncements([filing('a', 'Record Date', 9, 'Record date is 29-Dec-2026.'), filing('b', 'Record Date', 8, 'Record date is 29-Dec-2026.')], NOW);
  assert.deepEqual(twice.map((r) => r.id), ['b']);
  const bare = 'X Limited has informed the Exchange about Credit Rating';
  assert.equal(chooseAnnouncements([filing('a', 'Credit Rating', 9, bare), filing('b', 'Credit Rating', 40, bare)], NOW).length, 2);
});

test('the words of a filing can make it important, and results weigh more than another board meeting', () => {
  assert.ok(weightOf(filing('a', 'General Updates', 1, 'Fire at the Pune plant, production stopped')) > 4);
  assert.ok(weightOf(filing('a', 'General Updates', 1, 'Intimation under Regulation 30 of SEBI Listing Regulations')) < 3);
  assert.ok(weightOf(filing('a', 'Outcome of Board Meeting', 1, 'has submitted the financial results for the period ended September 30, 2026')) > weightOf(filing('a', 'Outcome of Board Meeting', 1, 'Outcome of Board Meeting')));
  assert.ok(weightOf(filing('a', 'Statement of deviation(s) or variation(s) under Reg. 32', 1, 'no default')) < 4);
});
