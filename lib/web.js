// Web research for the analysts: Google News search (public RSS, no key). The host is fixed; only the query text comes from the model and is cleaned first.
// Everything found is third-party text: it is trimmed, labelled unverified and only ever used as a lead.
const FEED = 'https://news.google.com/rss/search';
// The country and language of the news feed, unless the caller names another.
const INDIA = 'hl=en-IN&gl=IN&ceid=IN:en';
const PER_QUERY = 5;
const MAX_QUERIES = 3;
const SNIPPET_CHARS = 280;

const entity = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const plain = (text) => entity(String(text || '').replace(/<!\[CDATA\[|\]\]>/g, '')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
export const tag = (item, name) => plain((new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i').exec(item) || [])[1]);

// The model's search strings: short, printable, at most three, no duplicates.
export function cleanQueries(raw, max = MAX_QUERIES) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const query = String(item || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (query.length >= 3 && !out.some((q) => q.toLowerCase() === query.toLowerCase())) out.push(query);
    if (out.length === max) break;
  }
  return out;
}

// max: how many items of the feed are read (five for a search of the debate).
export function parseFeed(xml, max = PER_QUERY) {
  const items = String(xml || '').match(/<item>[\s\S]*?<\/item>/gi) || [];
  return items.slice(0, max).map((item) => {
    const link = tag(item, 'link');
    const published = Date.parse(tag(item, 'pubDate'));
    const title = tag(item, 'title');
    const publisher = tag(item, 'source');
    const desc = tag(item, 'description');
    const snippet = desc && !title.startsWith(desc.slice(0, 40)) ? desc.slice(0, SNIPPET_CHARS) : '';
    return { title: title.slice(0, 240), publisher: publisher.slice(0, 80), published_at: Number.isFinite(published) ? new Date(published).toISOString() : null, url: link.startsWith('https://') ? link.slice(0, 600) : '', snippet };
  }).filter((r) => r.title);
}

async function searchOne(query, fetchImpl, locale) {
  const url = FEED + '?q=' + encodeURIComponent(query) + '&' + locale;
  try {
    const response = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; wealth-ai-agent)' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return { query, ok: false, results: [] };
    return { query, ok: true, results: parseFeed(await response.text()) };
  } catch {
    return { query, ok: false, results: [] };
  }
}

// Runs the searches side by side; a failed search is reported, never thrown. A link already found earlier in the debate (skipUrls) is not kept again. Result ids are unique per speaker and round, e.g. WEB-BULL-R2-3.
export async function searchWeb({ queries, fetchImpl, label, skipUrls = [], locale = INDIA }) {
  const cleaned = cleanQueries(queries);
  const searched = await Promise.all(cleaned.map((query) => searchOne(query, fetchImpl, locale)));
  const seen = new Set(skipUrls);
  const results = [];
  for (const search of searched) {
    for (const row of search.results) {
      if (seen.has(row.title)) continue;
      const key = row.url || row.title;
      if (seen.has(key)) continue;
      seen.add(key);
      seen.add(row.title);
      results.push({ id: label + '-' + (results.length + 1), query: search.query, ...row });
    }
  }
  return { queries: cleaned, failed: searched.filter((s) => !s.ok).map((s) => s.query), results };
}

const wordsOf = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
// Two searches are the same when, the company's own name set aside, they share most of their words (6 of 10), whatever the order.
export function sameSearch(a, b, nameWords = []) {
  const drop = new Set([...nameWords.flatMap(wordsOf), 'limited', 'ltd']);
  const x = new Set(wordsOf(a).filter((w) => !drop.has(w)));
  const y = new Set(wordsOf(b).filter((w) => !drop.has(w)));
  if (x.size === 0 || y.size === 0) return x.size === y.size;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared) >= 0.6;
}

// The candidates that are not a repeat of an earlier search or of each other, three at most. nameWords: the company name and symbol, which every search carries.
export function freshQueries(candidates, earlier, nameWords = []) {
  const kept = [];
  for (const query of cleanQueries(candidates, 10)) {
    if ([...(Array.isArray(earlier) ? earlier : []), ...kept].some((old) => sameSearch(old, query, nameWords))) continue;
    kept.push(query);
  }
  return kept.slice(0, MAX_QUERIES);
}
