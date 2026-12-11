// Scheduled web research: for every stock anyone holds, a few Google News searches, the relevant new headlines saved as shared, unverified `web_news` evidence (run_id NULL), so every debate
// starts with fresh headlines. No model is called, so it never touches the free-model rate limit. The BSS timer calls it every 3 hours.
import { getPool } from './db.js';
import { searchWeb } from './web.js';

const HELD_SQL = "SELECT upper(i.symbol) AS symbol, last.at AS last_at FROM wealth_instruments i "
  + "LEFT JOIN (SELECT upper(ticker) AS ticker, max(retrieved_at) AS at FROM wealth_stock_advisor_research_sources WHERE source_type = 'web_news' AND run_id IS NULL GROUP BY upper(ticker)) last ON last.ticker = upper(i.symbol) "
  + "WHERE i.asset_class = 'indian_equity' AND EXISTS (SELECT 1 FROM wealth_holdings h WHERE h.instrument_id = i.id AND h.status = 'active') "
  + 'GROUP BY upper(i.symbol), last.at ORDER BY last.at ASC NULLS FIRST, upper(i.symbol)';
const NAME_SQL = "SELECT evidence->>'company' AS company FROM wealth_stock_advisor_research_sources WHERE upper(ticker) = $1 AND coalesce(evidence->>'company', '') <> '' ORDER BY retrieved_at DESC LIMIT 1";
const SAVE_SQL = "INSERT INTO wealth_stock_advisor_research_sources (ticker, source_type, title, url, publisher, published_at, retrieved_at, excerpt, evidence, verification_status) "
  + "VALUES ($1, 'web_news', $2, $3, $4, $5, now(), $6, $7::jsonb, 'unverified') ON CONFLICT (ticker, url) WHERE run_id IS NULL DO UPDATE SET retrieved_at = now() RETURNING (xmax = 0) AS inserted";

export const MAX_AGE_DAYS = 30;
export const MAX_NEW_PER_STOCK = 12;
export const BUDGET_MS = 45000;
const PARALLEL = 4;
const GENERIC = new Set(['limited', 'ltd', 'the', 'india', 'indian', 'company', 'corporation', 'corp', 'industries', 'and', 'etf', 'fund']);

// The searches for one stock: its news, its results and orders, and regulatory or governance events; each limited to the last 7 days.
export function queriesFor(name) {
  return [name + ' share news when:7d', name + ' results order contract when:7d', name + ' SEBI regulator governance when:7d'];
}

// A headline is kept only when it names the company (its first distinctive word) or, for a short ticker-like name, the whole name; this drops the loosely matched results Google News sometimes adds.
export function relevant(row, name, symbol) {
  const text = (row.title + ' ' + (row.snippet || '')).toLowerCase();
  const words = String(name || '').toLowerCase().replace(/[^a-z0-9& ]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !GENERIC.has(w));
  const key = words[0] || String(symbol || '').toLowerCase();
  return key.length >= 2 && text.includes(key);
}

async function researchOne({ db, symbol, fetchImpl, now }) {
  const company = (await db.query(NAME_SQL, [symbol])).rows[0]?.company;
  const name = company || symbol;
  const found = await searchWeb({ queries: queriesFor(name), fetchImpl, label: 'R' });
  const fresh = found.results.filter((r) => r.url && r.published_at && now - Date.parse(r.published_at) <= MAX_AGE_DAYS * 86_400_000 && relevant(r, name, symbol));
  let stored = 0;
  for (const row of fresh) {
    const saved = await db.query(SAVE_SQL, [symbol, row.title, row.url, row.publisher || null, row.published_at, row.snippet || null, JSON.stringify({ company: name, query: row.query, origin: 'google_news' })]);
    if (saved.rows[0]?.inserted && ++stored >= MAX_NEW_PER_STOCK) break;
  }
  return { ticker: symbol, searched: found.queries.length, failed: found.failed.length, relevant: fresh.length, stored };
}

// Researches the held stocks, the least recently researched first, a few at a time, until the time budget is used. `remaining` is how many were not reached (the caller asks again).
export async function researchHeld({ db, fetchImpl, now = Date.now(), startedAt = Date.now(), budgetMs = BUDGET_MS }) {
  const held = (await db.query(HELD_SQL)).rows.map((row) => row.symbol);
  const queue = [...held];
  const done = [];
  const worker = async () => {
    while (queue.length > 0 && Date.now() - startedAt < budgetMs) {
      const symbol = queue.shift();
      try {
        done.push(await researchOne({ db, symbol, fetchImpl, now }));
      } catch {
        done.push({ ticker: symbol, error: true });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  return { ok: true, held: held.length, researched: done.length, stored: done.reduce((sum, r) => sum + (r.stored || 0), 0), failedStocks: done.filter((r) => r.error).length, remaining: queue.length, stocks: done };
}

export async function researchHeldFromDatabase({ env = process.env, ...args } = {}) {
  return researchHeld({ db: await getPool({ env }), ...args });
}
