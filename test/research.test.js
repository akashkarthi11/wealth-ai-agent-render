import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { queriesFor, relevant, researchHeld } from '../lib/research.js';

const NOW = Date.parse('2026-12-01T09:00:00Z');
const item = (title, link, daysAgo, publisher = 'Mint') => '<item><title>' + title + ' - ' + publisher + '</title><link>' + link + '</link><pubDate>' + new Date(NOW - daysAgo * 86_400_000).toUTCString() + '</pubDate>'
  + '<description>' + title + '</description><source url="https://example.com">' + publisher + '</source></item>';

// An in-memory stand-in for the three statements the research sends.
function fakeDb(held, companies = {}) {
  const saved = [];
  const db = {
    saved,
    async query(sql, p = []) {
      if (/FROM wealth_instruments i/.test(sql)) return { rows: held.map((symbol) => ({ symbol, last_at: null })) };
      if (/SELECT evidence->>'company'/.test(sql)) return { rows: companies[p[0]] ? [{ company: companies[p[0]] }] : [] };
      if (/INSERT INTO wealth_stock_advisor_research_sources/.test(sql)) {
        const dup = saved.find((r) => r.ticker === p[0] && r.url === p[2]);
        if (dup) return { rows: [{ inserted: false }] };
        saved.push({ ticker: p[0], title: p[1], url: p[2], publisher: p[3], published_at: p[4], excerpt: p[5], evidence: JSON.parse(p[6]), sql });
        return { rows: [{ inserted: true }] };
      }
      throw new Error('unexpected statement: ' + sql.slice(0, 60));
    },
  };
  return db;
}

test('the searches name the company and look back 7 days', () => {
  const q = queriesFor('Hindustan Aeronautics Limited');
  assert.equal(q.length, 3);
  assert.ok(q.every((x) => x.startsWith('Hindustan Aeronautics Limited') && x.endsWith('when:7d')));
});

test('a headline is kept only when it names the company', () => {
  assert.equal(relevant({ title: 'Hindustan Aeronautics wins order - Mint' }, 'Hindustan Aeronautics Limited', 'HAL'), true);
  assert.equal(relevant({ title: 'Markets rally on bank stocks - Mint' }, 'Hindustan Aeronautics Limited', 'HAL'), false);
  assert.equal(relevant({ title: 'Something about nothing', snippet: 'ITC dividend' }, '', 'ITC'), true);
});

test('held stocks are researched: relevant fresh headlines are saved as unverified web_news, old and unrelated ones are not, a repeat is not saved twice', async () => {
  const db = fakeDb(['HAL', 'ITC'], { HAL: 'Hindustan Aeronautics Limited' });
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(decodeURIComponent(url));
    const body = /Hindustan/.test(decodeURIComponent(url))
      ? item('Hindustan Aeronautics wins big order', 'https://news.example/hal-1', 1) + item('Hindustan Aeronautics results beat estimates', 'https://news.example/hal-2', 2) + item('Hindustan Aeronautics old story', 'https://news.example/hal-old', 60) + item('Sensex ends higher', 'https://news.example/other', 1)
      : item('ITC hotel demerger update', 'https://news.example/itc-1', 1);
    return { ok: true, status: 200, text: async () => '<rss>' + body + '</rss>' };
  };
  const out = await researchHeld({ db, fetchImpl, now: NOW });
  assert.equal(out.held, 2);
  assert.equal(out.researched, 2);
  assert.equal(out.remaining, 0);
  assert.deepEqual(db.saved.filter((r) => r.ticker === 'HAL').map((r) => r.url).sort(), ['https://news.example/hal-1', 'https://news.example/hal-2']);
  assert.deepEqual(db.saved.filter((r) => r.ticker === 'ITC').map((r) => r.url), ['https://news.example/itc-1']);
  assert.equal(out.stored, 3);
  assert.ok(seen.some((u) => u.includes('Hindustan Aeronautics Limited share news')));
  assert.ok(seen.some((u) => u.includes('ITC share news')), 'a stock with no stored company name is searched by its symbol');
  assert.ok(db.saved.every((r) => r.evidence.origin === 'google_news' && r.sql.includes("'web_news'") && r.sql.includes("'unverified'")));
  assert.ok(db.saved.every((r) => !('verification_status' in r)));

  const again = await researchHeld({ db, fetchImpl, now: NOW });
  assert.equal(again.stored, 0, 'the same headlines are refreshed, not saved again');
  assert.equal(db.saved.length, 3);
});

test('a stock whose search fails is counted and the others go on; the time budget leaves the rest as remaining', async () => {
  const db = fakeDb(['AAA', 'BBB', 'CCC', 'DDD', 'EEE', 'FFF']);
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => '' });
  const out = await researchHeld({ db, fetchImpl, now: NOW });
  assert.equal(out.researched, 6);
  assert.equal(out.stored, 0);
  const none = await researchHeld({ db, fetchImpl, now: NOW, startedAt: Date.now() - 1_000_000, budgetMs: 1 });
  assert.equal(none.researched, 0);
  assert.equal(none.remaining, 6);
});

test('the research action: secret holder only, no model, answers what the research returns', async () => {
  const KEY = 'k'.repeat(24);
  let called = 0;
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl: async () => { throw new Error('no network'); }, log: () => {}, researchImpl: async () => { called++; return { ok: true, held: 2, researched: 2, stored: 5, remaining: 0 }; } });
  assert.equal((await handle({ method: 'POST', headers: {}, body: { action: 'research' } })).status, 401);
  const out = await handle({ method: 'POST', headers: { authorization: 'Bearer ' + KEY }, body: { action: 'research' } });
  assert.equal(out.status, 200);
  assert.equal(out.body.stored, 5);
  assert.equal(called, 1);
});
