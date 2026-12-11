import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cleanQueries, freshQueries, parseFeed, sameSearch, searchWeb } from '../lib/web.js';

const ITEM = (n) => '<item><title>Headline ' + n + ' - Mint</title><link>https://news.google.com/rss/articles/' + n + '</link><pubDate>Mon, 30 Nov 2026 05:00:00 GMT</pubDate>'
  + '<description>&lt;a href="x"&gt;Headline ' + n + '&lt;/a&gt;&amp;nbsp;&lt;font color="#6f6f6f"&gt;Mint&lt;/font&gt;</description><source url="https://livemint.com">Mint</source></item>';

test('queries are cleaned: control characters out, short ones dropped, duplicates removed, three at most', () => {
  assert.deepEqual(cleanQueries(['  HAL order\nbook ', 'hal order book', 'x', 7, 'a'.repeat(300), 'one', 'two', 'three']), ['HAL order book', 'a'.repeat(120), 'one']);
  assert.deepEqual(cleanQueries('not a list'), []);
});

test('the feed is read into titles, publishers, dates and https links; tags in the text are removed', () => {
  const rows = parseFeed('<rss><channel>' + [1, 2, 3, 4, 5, 6, 7].map(ITEM).join('') + '</channel></rss>');
  assert.equal(rows.length, 5, 'five items per search');
  assert.equal(rows[0].title, 'Headline 1 - Mint');
  assert.equal(rows[0].publisher, 'Mint');
  assert.equal(rows[0].published_at, '2026-11-30T05:00:00.000Z');
  assert.equal(rows[0].url, 'https://news.google.com/rss/articles/1');
  assert.doesNotMatch(JSON.stringify(rows), /<|&lt;/);
});

test('a link that is not https is dropped and an empty feed gives nothing', () => {
  const rows = parseFeed('<item><title>T</title><link>http://insecure.example/x</link></item>');
  assert.equal(rows[0].url, '');
  assert.deepEqual(parseFeed(''), []);
});

test('searches run against the fixed Google News host with the query encoded; the same story from two searches is kept once; a failed search is reported', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('q=bad')) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => '<rss>' + ITEM(1) + ITEM(2) + '</rss>' };
  };
  const out = await searchWeb({ queries: ['HAL order & book', 'HAL results', 'bad query'], fetchImpl, label: 'WEB-BULL-R2' });
  assert.ok(urls.every((u) => u.startsWith('https://news.google.com/rss/search?q=')));
  assert.match(urls[0], /q=HAL%20order%20%26%20book/);
  assert.deepEqual(out.results.map((r) => r.id), ['WEB-BULL-R2-1', 'WEB-BULL-R2-2']);
  assert.equal(out.results[0].query, 'HAL order & book');
  assert.deepEqual(out.failed, ['bad query']);
});

test('a search that throws or times out is a failed search, never an error', async () => {
  const out = await searchWeb({ queries: ['HAL news'], fetchImpl: async () => { throw new Error('offline'); }, label: 'W' });
  assert.deepEqual(out.results, []);
  assert.deepEqual(out.failed, ['HAL news']);
});

test('two searches are the same when, the company name aside, they share most of their words', () => {
  const name = ['Hindustan Aeronautics Limited', 'HAL'];
  assert.equal(sameSearch('Hindustan Aeronautics Limited director change November 2026 Ajay Kumar Shrivastava details', 'HAL director Ajay Kumar Shrivastava resignation details November 2026', name), true);
  assert.equal(sameSearch('Hindustan Aeronautics Limited results', 'Hindustan Aeronautics Limited orders', name), false, 'only the company name is shared');
  assert.equal(sameSearch('HAL order book update', 'Hindustan Aeronautics order book update defence', name), true);
  assert.equal(sameSearch('HAL target price upgrade', 'HAL SEBI penalty investigation', name), false);
});

test('only searches not made before are kept, and a search is not kept twice in one step', () => {
  const name = ['Sample Industries Ltd', 'SAMPLE'];
  const earlier = ['Sample Industries order book', 'Sample Industries governance'];
  assert.deepEqual(freshQueries(['Sample Industries Ltd order book', 'SAMPLE target price upgrade', 'Sample Industries target price upgrade', 'Sample Industries debt cash flow'], earlier, name),
    ['SAMPLE target price upgrade', 'Sample Industries debt cash flow']);
  assert.deepEqual(freshQueries(['Sample Industries governance'], earlier, name), []);
  assert.deepEqual(freshQueries('not a list', earlier, name), []);
});

test('a headline already found earlier in the debate is not kept again, by link or by title', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '<rss>' + ITEM(1) + ITEM(2) + ITEM(3) + '</rss>' });
  const out = await searchWeb({ queries: ['HAL news'], fetchImpl, label: 'WEB-BEAR-R5', skipUrls: ['https://news.google.com/rss/articles/1', 'Headline 2 - Mint'] });
  assert.deepEqual(out.results.map((r) => r.title), ['Headline 3 - Mint']);
  assert.equal(out.results[0].id, 'WEB-BEAR-R5-1');
});
