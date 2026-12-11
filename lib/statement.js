// Reads the text of one bank or credit card statement and answers its transactions and its headline figures as JSON. The BSS has already hidden the personal details (name, PAN, e-mail, long numbers)
// before sending; this file never stores or logs the text or the answer.
//
// A long statement is cut into a few chunks that are read side by side (one model call each) so the call stays inside the function time limit. Whatever the model answers is checked against the text
// itself: a row whose amount is nowhere in the text is dropped, an amount cannot be listed more often than it appears in the text (this removes a row the model repeated, and keeps two real identical
// rows), and the rows are compared with the totals the statement prints.
import { AgentError, callModel } from './model.js';

export const MAX_STATEMENT_CHARS = 22000;
export const CHUNK_CHARS = 4500;
const OVERLAP_LINES = 3;
const HEADER_CHARS = 1000;
export const MAX_CHUNKS = 4;
const MAX_TOKENS = 9000;

const SYSTEM = 'You read statement text and answer strict JSON only. Never invent a row or a figure; leave out what the statement does not print.';

const ROW_RULES = 'List every individual transaction in it (a purchase, payment, refund, repayment, fee, interest or cashback), one entry each, exactly once. '
  + 'Do not list summary figures such as totals, limits, balances, minimum due or due dates as transactions, and never use a heading (such as Spends, Cashback or Refunds) as a description: the description is the merchant or narration of that row. '
  + 'A row can be printed as the merchant and the amount on one line and its date on the next line; keep each date with the row it follows. '
  + 'direction is debit for money spent or paid out, credit for money received (refund, repayment, cashback, a payment made to the card). amount is a positive number. '
  + 'When the statement prints a running balance after each row, give it as balance (a plain number) and decide the direction from it: the balance goes down after a debit and up after a credit. '
  + 'Use the statement\'s own dates, adding the year of the statement when a date has none.';

export function statementPrompt(text, { first = true, header = '' } = {}) {
  const shape = first
    ? '{"figures":{"Closing Balance":"₹40,000.00 Cr"},"printedTotals":{"debit":61630.60,"credit":10184.00},"rows":[{"day":"YYYY-MM-DD","description":"merchant or narration","amount":123.45,"direction":"debit","balance":1000.00}]}'
    : '{"rows":[{"day":"YYYY-MM-DD","description":"merchant or narration","amount":123.45,"direction":"debit","balance":1000.00}]}';
  const extra = first
    ? 'Also give the headline figures the statement prints, only from these labels: Closing Balance, Opening Balance, Total Amount Due, Minimum Amount Due, Credit Limit, Available Credit Limit, Statement Balance. '
      + 'Write each figure as the rupee sign, the number with two decimals, and " Cr" or " Dr" only when the statement prints it. '
      + 'printedTotals are the totals the statement itself prints for the period: debit = all money spent or paid out (for example Spends), credit = all money received (refunds, repayments and cashback added together); use null for one it does not print. '
    : 'This is a later part of the same statement; give rows only. ';
  const context = header ? 'Start of the statement, only for the year, the card and the period (do not list anything from it):\n' + header + '\n\nThis part of the statement:\n' : 'Statement text:\n';
  return 'You read the text of a bank or credit card statement. ' + ROW_RULES + ' ' + extra
    + 'Answer with JSON only, in this shape: ' + shape + '. When there is no transaction answer "rows":[].\n\n' + context + text;
}

// The text cut at line boundaries into parts of about CHUNK_CHARS, each part starting with the last few lines of the one before it (so a row split by the cut is whole in one of them).
export function splitStatement(text) {
  if (text.length <= CHUNK_CHARS * 1.3) return [{ text, first: true }];
  const lines = text.split(/\r?\n/);
  const parts = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length > CHUNK_CHARS && current.length > OVERLAP_LINES) {
      parts.push(current);
      current = current.slice(-OVERLAP_LINES);
      size = current.reduce((sum, item) => sum + item.length + 1, 0);
    }
    current.push(line);
    size += line.length + 1;
  }
  parts.push(current);
  return parts.map((part, index) => ({ text: part.join('\n'), first: index === 0 }));
}

const cents = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value) * 100) : null);
const figureCents = (text) => {
  const match = /([\d,]+\.\d{2})/.exec(String(text || ''));
  return match ? cents(match[1].replace(/,/g, '')) : null;
};

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
// Dates are taken out before numbers are counted, so the day in "10 Oct" does not count as a printed amount of 10.
const DATES = [
  new RegExp('\\b\\d{1,2}(?:st|nd|rd|th)?[ -]' + MONTH + "\\.?,?(?:[ -]'?\\d{2,4})?", 'gi'),
  new RegExp('\\b' + MONTH + "\\.?,? \\d{1,2}(?:st|nd|rd|th)?(?:,? '?\\d{2,4})?", 'gi'),
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/g,
  /'\d{2}\b/g,
];

// How many times each amount (in cents) is printed in the text: every number in it except those inside a date, thousands commas removed.
export function amountCounts(text) {
  const counts = new Map();
  let clean = String(text);
  for (const date of DATES) clean = clean.replace(date, ' ');
  for (const match of clean.replace(/(?<=\d),(?=\d)/g, '').matchAll(/(?<![\d.])(\d+(?:\.\d{1,2})?)(?![\d])/g)) {
    const key = cents(match[1]);
    if (key !== null) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

// A row whose amount is not in the text is invented and is dropped; an amount is listed at most as often as it is printed, so a row the model repeated is dropped and two real identical rows stay.
export function groundRows(rows, text) {
  const printed = amountCounts(text);
  const used = new Map();
  const kept = [];
  let dropped = 0;
  let repeated = 0;
  for (const row of rows) {
    const key = cents(row?.amount);
    if (key === null || key <= 0 || !printed.has(key)) {
      dropped += 1;
      continue;
    }
    const seen = used.get(key) || 0;
    if (seen >= printed.get(key)) {
      repeated += 1;
      continue;
    }
    used.set(key, seen + 1);
    kept.push(row);
  }
  return { rows: kept, dropped, repeated };
}

// When the statement prints a running balance, the direction of a row follows from it: a balance that went down was a debit, up was a credit. The model is often wrong about the withdrawal and
// deposit columns of a text statement, so a direction that disagrees with the arithmetic (balance change equals the amount) is corrected. The first row is checked against the opening balance when there is one.
export function correctDirections(answer) {
  let fixed = 0;
  const rows = Array.isArray(answer?.rows) ? answer.rows : [];
  let previous = figureCents(answer?.figures?.['Opening Balance']);
  for (const row of rows) {
    const after = cents(row?.balance);
    const amount = cents(row?.amount);
    if (after !== null && previous !== null && amount !== null && amount > 0) {
      const change = after - previous;
      const direction = change === amount ? 'credit' : change === -amount ? 'debit' : null;
      if (direction && direction !== row.direction) {
        row.direction = direction;
        fixed += 1;
      }
    }
    previous = after;
  }
  return fixed;
}

// The rows' totals against the totals the statement prints: reconciled is true or false when a printed total is known, null when the statement printed none to compare with.
export function reconcile(rows, printed) {
  const total = (direction) => rows.filter((row) => row.direction === direction).reduce((sum, row) => sum + (cents(row.amount) || 0), 0);
  const rowTotals = { debit: total('debit') / 100, credit: total('credit') / 100 };
  const checks = [];
  for (const side of ['debit', 'credit']) {
    const want = printed?.[side] === null || printed?.[side] === undefined ? null : cents(printed[side]);
    if (want !== null) checks.push(Math.abs(total(side) - want) <= 1);
  }
  return { reconciled: checks.length === 0 ? null : checks.every(Boolean), printedTotals: { debit: printed?.debit ?? null, credit: printed?.credit ?? null }, rowTotals };
}

function parsed(raw) {
  const clean = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(clean);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The text in; the model's JSON answer (as text) out, with the checks above applied. The caller checks every row and figure again.
export async function extractStatement({ text, fetchImpl, token, startedAt = Date.now(), budgetMs = 55000 }) {
  if (typeof text !== 'string' || text.trim().length < 20 || text.length > MAX_STATEMENT_CHARS) throw new AgentError('BAD_REQUEST', 'The statement text is missing or too long.');
  const parts = splitStatement(text);
  if (parts.length > MAX_CHUNKS) throw new AgentError('BAD_REQUEST', 'The statement is too long to read in one call.');
  const remaining = budgetMs - (Date.now() - startedAt);
  if (remaining < 15000) throw new AgentError('AI_DEFERRED', 'Not enough time left for this call.', { retryAfterMs: 5000 });
  const header = text.slice(0, HEADER_CHARS);
  const answers = await Promise.all(parts.map(async (part) => {
    const model = await callModel({
      fetchImpl, token, maxTokens: MAX_TOKENS, timeoutMs: Math.min(50000, remaining),
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: statementPrompt(part.text, { first: part.first, header: part.first ? '' : header }) }],
    });
    const answer = parsed(model.raw);
    if (answer === null) throw new AgentError('BAD_ANSWER', 'The answer is not a JSON object.');
    return { answer, model };
  }));
  const first = answers[0].answer;
  const merged = { figures: first.figures && typeof first.figures === 'object' && !Array.isArray(first.figures) ? first.figures : {}, rows: answers.flatMap(({ answer }) => (Array.isArray(answer.rows) ? answer.rows : [])) };
  const grounded = groundRows(merged.rows, text);
  merged.rows = grounded.rows;
  const directionsCorrected = correctDirections(merged);
  const check = reconcile(merged.rows, first.printedTotals);
  const usage = answers.reduce((sum, { model }) => ({ promptTokens: sum.promptTokens + Number(model.usage?.prompt_tokens || 0), completionTokens: sum.completionTokens + Number(model.usage?.completion_tokens || 0) }), { promptTokens: 0, completionTokens: 0 });
  return { ok: true, answer: JSON.stringify(merged), directionsCorrected, chunks: parts.length, droppedRows: grounded.dropped, repeatedRows: grounded.repeated, ...check, model: answers[0].model.model, usage };
}
