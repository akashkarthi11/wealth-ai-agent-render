// The evidence pack of one stock, built from the database the BSS fills: the fresh stored evidence, the latest prices and the decision gate. It is the same pack and the same gate the BSS shows on its
// Stock evidence screen (the Java StockAdvisorPackServiceImple). Reads only; no quantity, value or account figure is ever read or returned.
const HOUR = 3_600_000;
const GOLD = new Set(['TATAGOLD', 'GOLDBEES', 'GOLDIETF', 'GOLDCASE', 'HDFCGOLD', 'AXISGOLD', 'SETFGOLD', 'KOTAKGOLD', 'LICMFGOLD']);
const SILVER = new Set(['TATSILV', 'SILVERBEES', 'SILVERIETF', 'SILVERCASE', 'HDFCSILVER', 'AXISSILVER']);
const SHARE_REQUIRED = ['market_price', 'financial_statement', 'technical_indicator'];
const ETF_REQUIRED = ['market_price', 'expense_ratio', 'tracking_error', 'liquidity_spread', 'nav_premium_discount', 'underlying_exposure', 'commodity_drivers'];
const EXCERPT_CHARS = 600;
const SYMBOL = /^[A-Z0-9&-]{1,30}$/;

const INSTRUMENT_SQL = "SELECT id, symbol, exchange FROM wealth_instruments WHERE asset_class = 'indian_equity' AND upper(symbol) = upper($1) LIMIT 1";
const PRICES_SQL = 'SELECT as_of, price, source, fetched_at FROM wealth_instrument_prices WHERE instrument_id = $1 AND rejected_at IS NULL ORDER BY as_of DESC LIMIT 5';
// Per source type only the newest 8, so a stock with many filings does not fill the pack. Announcements are read further back and the 8 that matter most are chosen here (relevance.js).
const ANNOUNCEMENTS_READ = 60;
const SOURCES_SQL = 'SELECT id, source_type, title, url, publisher, published_at, retrieved_at, excerpt, evidence, verification_status FROM ('
  + 'SELECT s.id, s.source_type, s.title, s.url, s.publisher, s.published_at, s.retrieved_at, s.excerpt, s.evidence, s.verification_status, '
  + 'ROW_NUMBER() OVER (PARTITION BY s.source_type ORDER BY s.published_at DESC NULLS LAST, s.retrieved_at DESC) AS rn '
  + "FROM wealth_stock_advisor_research_sources s WHERE s.run_id IS NULL AND upper(s.ticker) = upper($1)) t WHERE t.rn <= CASE WHEN t.source_type = 'corporate_announcement' THEN " + ANNOUNCEMENTS_READ + ' ELSE 8 END ORDER BY t.source_type, t.rn';

import { getPool } from './db.js';
import { earlierDecision } from './memory.js';
import { chooseAnnouncements } from './relevance.js';

export function assetType(symbol, name) {
  const ticker = String(symbol || '').toUpperCase();
  const label = String(name || '');
  if (GOLD.has(ticker) || /gold\s*(etf|exchange traded fund)/i.test(label)) return 'gold_etf';
  if (SILVER.has(ticker) || /silver\s*(etf|exchange traded fund)/i.test(label)) return 'silver_etf';
  return /\betf\b/i.test(label) ? 'other_etf' : 'indian_equity';
}

// Prices and technical figures are refreshed on every collection, so their age is the retrieval time; the rest is as old as the day it was published.
function counted(source) {
  const refreshed = source.source_type === 'technical_indicator' || source.source_type === 'market_price';
  return refreshed ? source.retrieved_at : source.published_at || source.retrieved_at;
}

function withinLimit(type, ageMs) {
  if (ageMs < -HOUR) return false;
  const hours = type === 'market_price' || type === 'technical_indicator' ? 36
    : type === 'financial_statement' || type === 'segment_results' || type === 'financial_history' || type === 'exchange_filing' || type === 'company_filing' ? 24 * 400
      : type === 'news' || type === 'web_news' ? 24 * 14
        : type === 'corporate_announcement' ? 24 * 120 : type === 'shareholding_pattern' ? 24 * 150 : 24 * 45;
  return ageMs <= hours * HOUR;
}

// The pack straight from the database this deployment is connected to.
export async function packFromDatabase({ env = process.env, ticker, importImpl } = {}) {
  return buildPack(await getPool({ env, importImpl }), ticker);
}

const iso = (value) => (value ? new Date(value).toISOString() : null);

// db = { query(sql, params) -> { rows } }. Returns null when the symbol is not an Indian share held in the instruments table.
export async function buildPack(db, ticker, { now = Date.now() } = {}) {
  const symbol = String(ticker || '').toUpperCase();
  if (!SYMBOL.test(symbol)) return null;
  const instrument = (await db.query(INSTRUMENT_SQL, [symbol])).rows[0];
  if (!instrument) return null;
  const priceRows = (await db.query(PRICES_SQL, [instrument.id])).rows;
  const sourceRows = (await db.query(SOURCES_SQL, [symbol])).rows;

  const prices = [];
  let freshPrice = false;
  for (const row of priceRows) {
    const fetched = row.fetched_at ? new Date(row.fetched_at).getTime() : null;
    const fresh = fetched !== null && now - fetched <= 36 * HOUR && now >= fetched;
    freshPrice ||= fresh;
    prices.push({ price: Number(row.price), currency: 'INR', as_of: iso(row.as_of), fetched_at: iso(row.fetched_at), source: row.source, status: fresh ? 'fresh' : 'stale' });
  }

  const sources = [];
  const refs = [];
  const verified = [];
  let company = null;
  const young = sourceRows.filter((row) => counted(row) && withinLimit(row.source_type, now - new Date(counted(row)).getTime()));
  const isAnnouncement = (row) => row.source_type === 'corporate_announcement';
  const chosen = new Map(chooseAnnouncements(young.filter(isAnnouncement), now).map((row) => [row.id, row]));
  for (const listed of young) {
    const row = isAnnouncement(listed) ? chosen.get(listed.id) : listed;
    if (!row) continue;
    const at = counted(row);
    if (row.verification_status === 'verified' && !verified.includes(row.source_type)) verified.push(row.source_type);
    const evidence = row.evidence && typeof row.evidence === 'object' ? row.evidence : {};
    if (!company && typeof evidence.company === 'string' && evidence.company.trim()) company = evidence.company.trim();
    sources.push({
      id: row.id, source_type: row.source_type, title: row.title, url: row.url, publisher: row.publisher, published_at: iso(row.published_at), retrieved_at: iso(row.retrieved_at),
      excerpt: row.excerpt ? String(row.excerpt).slice(0, EXCERPT_CHARS) : null, evidence, verification_status: row.verification_status,
    });
    refs.push({ type: row.source_type, id: row.id, title: row.title, url: row.url, status: row.verification_status, as_of: iso(at) });
  }
  if (freshPrice && !verified.includes('market_price')) verified.push('market_price');

  const type = assetType(symbol, company);
  const required = type === 'indian_equity' ? SHARE_REQUIRED : ETF_REQUIRED;
  const missing = required.filter((name) => !verified.includes(name));
  // Without it the debate is as before, so a failure here never stops one.
  const earlier = await earlierDecision(db, { ticker: symbol, instrumentId: instrument.id, now }).catch(() => null);
  return {
    captured_at: new Date(now).toISOString(),
    instrument: { ticker: symbol, name: company || symbol, currency: 'INR', exchange: instrument.exchange },
    asset_type: type,
    prices,
    sources,
    required_evidence_types: required,
    verified_evidence_types: verified,
    missing_evidence_types: missing,
    action_gate: missing.length ? 'DATA_REQUIRED' : 'EVIDENCE_READY',
    evidence_refs: refs,
    ...(earlier ? { earlier_decision: earlier } : {}),
  };
}
