import { AgentError } from './model.js';
import { ANALYST_STEPS, CIO_STEP } from './debate.js';
import { withSnapshot } from './snapshot.js';

const MAX_PACK_CHARS = 200000;
const MAX_MESSAGE_CHARS = 30000;
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

// The pack from the BSS is checked before anything reaches a prompt. Anything wrong is refused with PACK_INVALID, never repaired.
export function validatePack(data, step) {
  const bad = (why) => new AgentError('PACK_INVALID', 'The pack is not usable: ' + why);
  if (!data || typeof data !== 'object') throw bad('not an object');
  if (Number(data.step) !== step) throw bad('wrong step');
  if (!/^[A-Z0-9&-]{1,20}$/.test(String(data.ticker || ''))) throw bad('ticker');
  if (!text(data.name, 200) || !text(data.assetType, 40)) throw bad('name or asset type');
  const evidence = data.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw bad('evidence');
  if (!text(evidence.action_gate, 40) || !Array.isArray(evidence.missing_evidence_types) || !Array.isArray(evidence.evidence_refs) || evidence.evidence_refs.length > 200) throw bad('gate or refs');
  if (!evidence.instrument || !text(String(evidence.instrument.name || ''), 200)) throw bad('instrument');
  if (!Array.isArray(data.prior) || data.prior.length > ANALYST_STEPS) throw bad('earlier messages');
  const prior = [];
  for (const message of data.prior) {
    const n = Number(message?.sequence_no);
    if (!Number.isInteger(n) || n < 0 || n >= step || !text(message.content, MAX_MESSAGE_CHARS) || !text(message.speaker, 160)) throw bad('an earlier message');
    prior.push({ sequence_no: n, round_no: Number(message.round_no) || 1, speaker: message.speaker, agent_key: String(message.agent_key || '').slice(0, 60), content: message.content });
  }
  prior.sort((a, b) => a.sequence_no - b.sequence_no);
  if (JSON.stringify(evidence).length > MAX_PACK_CHARS) throw new AgentError('PACK_INVALID', 'The pack is too large.');
  return { ticker: data.ticker, name: data.name, assetType: data.assetType, evidence: withSnapshot(forStep(withoutOwnerFigures(evidence), step)), prior };
}

// The earlier decision on the share is for the CIO alone (memory.js).
function forStep(evidence, step) {
  if (step !== CIO_STEP) delete evidence.earlier_decision;
  return evidence;
}

// Defence in depth: the BSS must not send the owner's amounts, and if it ever does they are removed here before any prompt is built.
export function withoutOwnerFigures(evidence) {
  const copy = structuredClone(evidence);
  if (copy.instrument && typeof copy.instrument === 'object') {
    for (const key of ['quantity', 'current_value', 'balance_as_of', 'invested_value', 'average_price']) delete copy.instrument[key];
  }
  copy.portfolio_snapshot = { note: 'Portfolio figures are not shared with the model. Do not discuss position size or portfolio concentration.' };
  return copy;
}
