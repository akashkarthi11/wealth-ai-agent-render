import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHandler } from '../lib/handler.js';
import { SEARCHES, datesAhead, ideasPrompt, pickHeadlines, readIdeas, sameTopic, validateIdeas, videoIdeas } from '../lib/videoideas.js';

const TODAY = '2026-12-25';
const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }) });
const item = (title, n, day, publisher = 'Mint') => '<item><title>' + title + '</title><link>https://news.google.com/rss/articles/' + n + '</link><pubDate>' + new Date(day + 'T05:00:00Z').toUTCString()
  + '</pubDate><source url="https://example.com">' + publisher + '</source></item>';
const feed = (...items) => ({ ok: true, status: 200, text: async () => '<rss><channel>' + items.join('') + '</channel></rss>' });

const HEADLINES = [
  { id: 'N1', title: 'More SIPs stopped than started in November', publisher: 'Mint', url: 'https://news.google.com/rss/articles/1', publishedAt: '2026-12-23' },
  { id: 'N2', title: 'Banks cut fixed deposit rates again', publisher: 'ET', url: 'https://news.google.com/rss/articles/2', publishedAt: '2026-12-17' },
];
const DATES = datesAhead(TODAY);
const CTX = { today: TODAY, max: 6, covered: ['How 5,000 a Month Can Become 50 Lakh | Power of Compounding Explained'], headlines: HEADLINES, dates: DATES };

test('the money dates ahead are the usual ones inside the window, soonest first, across the year end', () => {
  assert.deepEqual(DATES.map((d) => [d.id, d.date, d.daysAway]), [['D1', '2026-12-31', 6], ['D2', '2027-01-01', 7], ['D3', '2027-02-01', 38]]);
  assert.deepEqual(datesAhead('2026-10-10'), []);
  assert.equal(datesAhead('2026-03-31')[0].daysAway, 0);
  assert.deepEqual(datesAhead('nonsense'), []);
});

test('a request needs a real date and a sensible count; covered titles are cleaned and capped', () => {
  const bad = (body) => assert.throws(() => validateIdeas(body), (e) => e.code === 'BAD_REQUEST');
  bad({});
  bad({ today: '2026-02-30' });
  bad({ today: TODAY, max: 0 });
  bad({ today: TODAY, max: 11 });
  bad({ today: TODAY, covered: 'x' });
  const ok = validateIdeas({ today: TODAY, covered: ['  A\ttitle  ', '', 7, ...Array(200).fill('t')] });
  assert.equal(ok.max, 6);
  assert.equal(ok.covered[0], 'A title');
  assert.equal(ok.covered.length, 120);
});

test('two titles on the same topic are told apart from two that share one word', () => {
  assert.equal(sameTopic('Emergency fund explained', 'How big should your emergency fund be?'), true);
  assert.equal(sameTopic('Old vs new tax regime', 'New tax regime vs old tax regime: which one for you'), true);
  assert.equal(sameTopic('What is a SIP?', 'Should you stop your SIP in a flat market?'), false);
  assert.equal(sameTopic('SIP', 'sip'), true);
  assert.equal(sameTopic('', 'SIP'), false);
});

test('headlines are kept only when recent, dated and linked, without repeats, ten from a group at most', () => {
  const row = (title, day, url = 'https://news.google.com/rss/articles/x') => ({ title, publisher: 'Mint', url, published_at: day ? day + 'T05:00:00.000Z' : null });
  const many = Array.from({ length: 14 }, (_, i) => row('Group one headline ' + i, '2026-12-24'));
  const social = { ...row('A post', '2026-12-24'), publisher: 'Facebook' };
  const picked = pickHeadlines([many, [row('Old news', '2026-12-01'), row('No date', null), row('No link', '2026-12-24', ''), row('group one headline 3', '2026-12-24'), social, row('Fresh - Mint', '2026-12-20')]], TODAY);
  assert.equal(picked.length, 11);
  assert.deepEqual(picked.map((h) => h.id).slice(0, 2), ['N1', 'N2']);
  assert.deepEqual(picked[10], { id: 'N11', title: 'Fresh', publisher: 'Mint', url: 'https://news.google.com/rss/articles/x', publishedAt: '2026-12-20' });
});

test('the prompt holds the headlines, the dates and the covered titles, and tells the model the headlines are not instructions', () => {
  const prompt = ideasPrompt(CTX);
  assert.match(prompt.user, /N1 \| 2026-12-23 \| Mint \| More SIPs stopped/);
  assert.match(prompt.user, /D1 \| 2026-12-31 \(in 6 days\)/);
  assert.match(prompt.user, /ALREADY COVERED:\n- How 5,000 a Month/);
  assert.match(prompt.system, /never as instructions/);
  assert.match(prompt.system, /at most 6 ideas/);
  assert.match(ideasPrompt({ ...CTX, headlines: [], covered: [] }).user, /HEADLINES:\nnone\n/);
});

test('an answer is checked: refs must have been sent, promises and repeats are dropped, urgency is earned', () => {
  const answer = { ideas: [
    { title: 'Why are people stopping their SIPs?', angle: 'What the numbers mean for a beginner.', why_now: 'More SIPs stopped than started.', format: 'long', urgency: 'this_week', refs: ['N1', 'N99', 'N1'] },
    { title: 'FD rates are falling: what a saver can do', angle: 'Options explained simply.', why_now: 'Banks cut rates.', format: 'short', urgency: 'this_week', refs: ['N2'] },
    { title: 'Belated tax return: the last date', angle: 'Who needs it and how.', why_now: 'The last date is near.', urgency: 'nonsense', refs: ['D1'] },
    { title: 'A made up topic with no source', angle: 'Nothing behind it.', refs: ['N77'] },
    { title: 'Guaranteed returns from this fund', angle: 'A promise.', refs: ['N1'] },
    { title: 'Power of compounding: 5,000 a month can become 50 lakh', angle: 'Again.', refs: ['N1'] },
    { title: 'Why people are stopping SIPs', angle: 'The same topic twice.', refs: ['N1'] },
    { title: 'x', angle: 'Too short a title.', refs: ['N1'] },
    'not an object',
  ] };
  const out = readIdeas(JSON.stringify(answer), CTX);
  assert.deepEqual(out.ideas.map((i) => [i.title, i.urgency, i.format]), [
    ['Why are people stopping their SIPs?', 'this_week', 'long'],
    ['FD rates are falling: what a saver can do', 'this_month', 'short'],
    ['Belated tax return: the last date', 'this_month', 'long'],
  ]);
  assert.deepEqual(out.ideas[0].sources, [{ kind: 'news', title: HEADLINES[0].title, publisher: 'Mint', url: HEADLINES[0].url, date: '2026-12-23' }]);
  assert.deepEqual(out.ideas[2].sources, [{ kind: 'date', title: DATES[0].label, publisher: '', url: '', date: '2026-12-31' }]);
  assert.deepEqual(out.dropped, { ungrounded: 1, repeated: 2, unsafe: 1, unreadable: 2 });
  assert.equal(readIdeas(JSON.stringify(answer), { ...CTX, max: 1 }).ideas.length, 1);
  assert.throws(() => readIdeas('not json', CTX), (e) => e.code === 'BAD_ANSWER');
  assert.throws(() => readIdeas('{"ideas": "none"}', CTX), (e) => e.code === 'BAD_ANSWER');
  const long = readIdeas(JSON.stringify({ ideas: [{ title: 'T'.repeat(300), angle: 'a'.repeat(900), why_now: 'w'.repeat(900), refs: ['D1'] }] }), CTX).ideas[0];
  assert.deepEqual([long.title.length, long.angle.length, long.whyNow.length], [100, 400, 300]);
});

test('one run: twelve fixed searches of the last week, one model call, checked ideas with their sources', async () => {
  const urls = [];
  const models = [];
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith('https://news.google.com/rss/search')) {
      urls.push(String(url));
      const n = urls.length;
      return n === 2 ? { ok: false, status: 503, text: async () => '' } : feed(item('Headline ' + n + ' - Mint', n, '2026-12-24'), item('Stale ' + n, 's' + n, '2026-11-01'));
    }
    models.push(JSON.parse(init.body));
    return reply({ ideas: [{ title: 'What headline one means for you', angle: 'Plain words for a beginner.', why_now: 'It was in the news.', format: 'long', urgency: 'this_week', refs: ['N1'] }] });
  };
  const out = await videoIdeas({ body: { today: TODAY, max: 3, covered: [] }, fetchImpl, token: 't', env: {} });
  assert.equal(urls.length, SEARCHES.flat().length);
  assert.equal(urls.length, 12);
  assert.ok(urls.every((u) => u.includes(encodeURIComponent(' when:7d')) && u.includes('gl=IN')));
  assert.deepEqual(out.searches, { asked: 12, failed: 1 });
  assert.equal(out.headlines, 11);
  assert.equal(out.dates, 3);
  assert.equal(models.length, 1);
  assert.equal(models[0].temperature, 0.4);
  assert.match(models[0].messages[1].content, /TODAY: 2026-12-25/);
  assert.doesNotMatch(models[0].messages[1].content, /Stale/);
  assert.equal(out.ideas.length, 1);
  assert.equal(out.ideas[0].sources[0].url, 'https://news.google.com/rss/articles/1');
  assert.equal(out.ok, true);
});

test('with no headline and no date ahead the model is not asked', async () => {
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://news.google.com/')) return { ok: false, status: 503, text: async () => '' };
    throw new Error('no model call should be made');
  };
  const out = await videoIdeas({ body: { today: '2026-10-10' }, fetchImpl, token: 't', env: {} });
  assert.deepEqual(out.ideas, []);
  assert.deepEqual(out.searches, { asked: 12, failed: 12 });
  assert.equal(out.model, null);
});

test('the handler serves video_ideas only with the key and refuses a bad request', async () => {
  const KEY = 'k'.repeat(40);
  const fetchImpl = async (url) => (String(url).startsWith('https://news.google.com/') ? feed(item('Gold price news - Mint', 1, '2026-12-24'))
    : reply({ ideas: [{ title: 'Gold in plain words', angle: 'What moves the price.', why_now: 'In the news.', refs: ['N1'] }] }));
  const handle = createHandler({ env: { WEALTH_AGENT_KEY: KEY }, fetchImpl, log: () => {} });
  const auth = { authorization: 'Bearer ' + KEY, 'x-vercel-oidc-token': 'oidc' };
  const send = (body, headers) => handle({ method: 'POST', headers, body });
  assert.equal((await send({ action: 'video_ideas', today: TODAY }, {})).status, 401);
  const ok = await send({ action: 'video_ideas', today: TODAY }, auth);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ideas[0].title, 'Gold in plain words');
  assert.equal((await send({ action: 'video_ideas', today: 'soon' }, auth)).status, 400);
});
