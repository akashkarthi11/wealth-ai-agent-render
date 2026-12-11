// What the CIO's decision is checked against later: one row per horizon, saved once a completed debate ends in BUY, HOLD or SELL (never for DATA REQUIRED, which is not a call to score).
// reference_price is the freshest stored price at decision time (evidence.prices[0], the same table the BSS later reads to find the observed price). No index price is stored for this account,
// so benchmark is recorded as 'none': the BSS judges a prediction against the stock's own move, never against an invented comparison.
import { createHash } from 'node:crypto';

export const HORIZON_DAYS = Object.freeze([30, 90]);
const SCORED = new Set(['BUY', 'HOLD', 'SELL']);

export function thesisHash(ticker, decision, reason) {
  return createHash('sha256').update(String(ticker || '') + '|' + String(decision || '') + '|' + String(reason || '')).digest('hex').slice(0, 16);
}

// One prediction row per horizon for a just-completed debate; skipped entirely for DATA REQUIRED or when no price was ever stored. Idempotent: a run already holding predictions is left alone,
// so a retried finish() (there is no unique constraint on the table to rely on instead) never doubles them.
export async function savePredictions({ tx, runId, ticker, decision, mainReason, price }) {
  const action = String(decision || '').toUpperCase();
  if (!SCORED.has(action) || !price || !Number.isFinite(Number(price.price)) || Number(price.price) <= 0) return 0;
  const existing = (await tx.query('SELECT 1 FROM wealth_stock_advisor_predictions WHERE run_id = $1 LIMIT 1', [runId])).rows[0];
  if (existing) return 0;
  const hash = thesisHash(ticker, action, mainReason);
  let saved = 0;
  for (const horizon of HORIZON_DAYS) {
    await tx.query(
      "INSERT INTO wealth_stock_advisor_predictions (run_id, ticker, action, reference_price, horizon_days, benchmark, thesis_hash) VALUES ($1, $2, $3, $4, $5, 'none', $6)",
      [runId, ticker, action, price.price, horizon, hash],
    );
    saved++;
  }
  return saved;
}
