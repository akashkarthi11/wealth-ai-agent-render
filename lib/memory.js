// What the last debate about this share decided and what its price has done since. Only the CIO is shown it: the two analysts would argue from it instead of from the evidence.
const LAST_SQL = "SELECT r.created_at, p.report_json->'cio' AS cio FROM wealth_stock_advisor_runs r JOIN wealth_stock_advisor_reports p ON p.run_id = r.id "
  + "WHERE upper(r.ticker) = $1 AND r.status = 'completed' AND r.created_at < $2 AND p.report_json#>>'{cio,decision}' IN ('BUY', 'HOLD', 'SELL') ORDER BY r.created_at DESC LIMIT 1";
// Both prices come from the stored daily closes, which are corrected for splits; the price written down in the old debate is not.
const SINCE_SQL = "SELECT (SELECT price FROM wealth_instrument_prices WHERE instrument_id = $1 AND source = 'angel-one-eod' AND rejected_at IS NULL AND as_of <= $2 ORDER BY as_of DESC LIMIT 1) AS price_then, "
  + "(SELECT price FROM wealth_instrument_prices WHERE instrument_id = $1 AND source = 'angel-one-eod' AND rejected_at IS NULL ORDER BY as_of DESC LIMIT 1) AS price_now";
const DAY = 86_400_000;
const IST = 5.5 * 3_600_000;
const MAX_AGE_DAYS = 180;

const positive = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
const short = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 400);
const round = (value) => Math.round(value * 100) / 100;

export const HOW_TO_USE = 'An earlier opinion of this committee, not evidence. Decide from the evidence of today first. If your decision differs from it, say in main_reason what changed since then; '
  + 'if nothing important changed, do not switch between HOLD and SELL or HOLD and BUY for a small difference in weighing. Never repeat it only because it was said before, and never cite it as proof.';

// null when there is no earlier decision. A decision of the same Indian day is left out: a share looked at twice in a day is looked at again because something was wrong the first time.
export async function earlierDecision(db, { ticker, instrumentId, now = Date.now() }) {
  const today = new Date(Math.floor((now + IST) / DAY) * DAY - IST);
  const last = (await db.query(LAST_SQL, [String(ticker || '').toUpperCase(), today.toISOString()])).rows[0];
  const at = last ? new Date(last.created_at).getTime() : NaN;
  if (!Number.isFinite(at) || !last.cio || now - at > MAX_AGE_DAYS * DAY) return null;
  const prices = (await db.query(SINCE_SQL, [instrumentId, new Date(at).toISOString()])).rows[0] || {};
  const then = positive(prices.price_then);
  const latest = positive(prices.price_now);
  return {
    how_to_use: HOW_TO_USE,
    decided_on: new Date(at + IST).toISOString().slice(0, 10), days_ago: Math.max(1, Math.round((now - at) / DAY)),
    decision: last.cio.decision, confidence: positive(last.cio.confidence), main_reason: short(last.cio.main_reason), biggest_risk: short(last.cio.biggest_risk),
    price_then: then, price_now: latest, price_change_pct: then && latest ? round((latest / then - 1) * 100) : null,
  };
}
