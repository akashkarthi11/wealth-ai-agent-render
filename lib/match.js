// Is a bank line that waits for review the same payment as one of the transactions already stored? One model call. Only the text of the payment, its amount, its day and its direction are sent:
// never an account number, a name of the owner or a balance. The answer is a suggestion; the user decides.
import { AgentError, callModels, modelOrder } from './model.js';

const MAX_CANDIDATES = 5;
const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// The request is checked before anything reaches a prompt; anything wrong is refused, never repaired.
export function validateMatch(body) {
  const bad = (why) => new AgentError('BAD_REQUEST', 'The match request is not usable: ' + why);
  const line = body?.line;
  if (!line || typeof line !== 'object') throw bad('line');
  if (!text(line.description, 200) && !text(line.source, 40)) throw bad('line text');
  if (!Number.isFinite(Number(line.amount)) || Number(line.amount) <= 0) throw bad('line amount');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(line.day || ''))) throw bad('line day');
  const candidates = Array.isArray(body.candidates) ? body.candidates.slice(0, MAX_CANDIDATES) : [];
  if (candidates.length === 0) throw bad('candidates');
  const clean = candidates.map((c) => {
    if (!c || typeof c !== 'object' || !/^[A-Za-z0-9-]{8,64}$/.test(String(c.id || ''))) throw bad('candidate id');
    if (!Number.isFinite(Number(c.amount)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(c.day || ''))) throw bad('candidate amount or day');
    return { id: String(c.id), description: text(c.description, 200), amount: Number(c.amount), day: String(c.day), sameAccount: c.sameAccount === true, category: text(c.category, 60) };
  });
  return {
    line: { description: text(line.description, 200), source: text(line.source, 40), amount: Number(line.amount), day: String(line.day), direction: line.direction === 'credit' ? 'credit' : 'debit', reason: text(line.reason, 40) },
    candidates: clean,
  };
}

export function matchPrompt({ line, candidates }) {
  const list = candidates.map((c, i) => (i + 1) + '. id ' + c.id + ' | "' + c.description + '" | ' + c.amount.toFixed(2) + ' | day ' + c.day + ' | ' + (c.sameAccount ? 'same account as the line' : 'account not confirmed') + (c.category ? ' | category ' + c.category : '')).join('\n');
  return {
    system: 'You decide whether a bank line is the same payment as a transaction already stored. Banks word the same payment differently in an SMS, a mail and a statement: "UPI-ZOMATO-ORDER123" and "Zomato" can be one payment, while two purchases at the same shop on one day can be two. '
      + 'The amount must be exactly equal. A day within one day is normal (statements post a day late). Answer only with JSON: {"verdict": "same" | "different" | "unsure", "candidate_id": the id of the stored transaction it matches or null, "reason": one plain sentence, "confidence": 0 to 100}. '
      + 'Say "same" only when one candidate clearly is the payment; "different" when none can be; "unsure" otherwise. Never invent details.',
    user: 'THE BANK LINE (' + line.direction + ', from ' + (line.source || 'a bank message') + (line.reason ? ', held because: ' + line.reason : '') + '):\n"' + line.description + '" | ' + line.amount.toFixed(2) + ' | day ' + line.day
      + '\nSTORED TRANSACTIONS IT MAY BE:\n' + list + '\nYOUR TASK NOW: is the bank line the same payment as one of these?',
  };
}

export function readVerdict(raw, candidates) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''));
  } catch {
    // an unreadable answer becomes "unsure" below
  }
  const verdict = ['same', 'different', 'unsure'].includes(String(parsed?.verdict || '').toLowerCase()) ? String(parsed.verdict).toLowerCase() : 'unsure';
  const id = String(parsed?.candidate_id || '');
  const known = candidates.some((c) => c.id === id);
  const confidence = Number(parsed?.confidence);
  // "same" needs a stored transaction that exists; without one the answer is only a suggestion that is not usable
  const usable = verdict === 'same' && known;
  return {
    verdict: verdict === 'same' && !known ? 'unsure' : verdict,
    candidateId: usable ? id : null,
    // the stored transactions are named by id in the prompt; the user never sees an id, so the reason says "the stored transaction" instead
    reason: text(String(parsed?.reason ?? '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'the stored transaction'), 300) || (parsed ? 'No reason was given.' : 'The AI answer could not be read.'),
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(100, Math.round(confidence))) : null,
  };
}

export async function judgeMatch({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 45000 }) {
  const request = validateMatch(body);
  const prompt = matchPrompt(request);
  const model = await callModels({ fetchImpl, token, models: modelOrder({ env }), deadline: startedAt + budgetMs, maxTokens: 400, temperature: 0.1,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  return { ok: true, ...readVerdict(model.raw, request.candidates), model: model.model };
}
