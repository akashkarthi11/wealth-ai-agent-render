import { figureTracer } from './figures.js';
import { unsupportedClaims } from './snapshot.js';
import { CIO_STEP, DEBATE_SEQUENCE, cioPrompt, cioReady, copiedShare, dataRequiredResult, extractMessageText, extractiveSummary, fallbackQueries, gapQueries, gatedDecision, isResearch, parseModelEnvelope, researchPrompt, rolePrompt, shouldSkipDebate, validateSummary } from './debate.js';
import { AgentError, MODEL, callModels } from './model.js';
import { contradiction } from './votes.js';
import { cleanQueries, freshQueries, searchWeb } from './web.js';

const POSITIONS = new Set(['BUY', 'HOLD', 'SELL', 'DATA REQUIRED']);
const MAX_ANSWER_CHARS = 30000;
// An argument is rejected once and asked again when half or more of its sentences are copied from earlier messages.
export const COPY_LIMIT = 0.5;
const COPY_RETRY_MIN_MS = 20000;
// Every question of a debate is asked at 0, so the same evidence gives the same answer as far as the model allows. A question asked again (a further vote, an answer that was rejected or could not be
// read) gets a little freedom: at 0 it would only bring the same answer back.
export const FIRST_ASK = 0;
export const ASKED_AGAIN = 0.2;
const strings = (value, limit) => (Array.isArray(value) ? value.filter((x) => typeof x === 'string').slice(0, limit) : []);
// Cuts at the limit on a word boundary (never mid-word) so a shortened section still reads as a sentence fragment.
const clip = (value, limit) => {
  const text = String(value);
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd();
};
const nextFirst = (models) => (models.length > 1 ? [...models.slice(1), models[0]] : models);

// What a BUY also says: at what price and how much. The price is kept only from 15% below to 2% above the latest stored price (anything else becomes the latest price); the portfolio share is kept
// within 0.5% and 5%, and is 1% when the model gave none.
export function buyTerms(parsed, lastPrice) {
  const asked = Number(parsed?.buy_price);
  const known = Number.isFinite(lastPrice) && lastPrice > 0;
  const price = known ? (Number.isFinite(asked) && asked >= lastPrice * 0.85 && asked <= lastPrice * 1.02 ? asked : lastPrice) : (Number.isFinite(asked) && asked > 0 ? asked : null);
  const share = Number(parsed?.allocation_pct);
  return { buyPrice: price === null ? null : Math.round(price * 100) / 100, allocationPct: Number.isFinite(share) && share > 0 ? Math.max(0.5, Math.min(5, Math.round(share * 100) / 100)) : 1 };
}

// The SELL counterpart of buyTerms: the price the downside_scenario names, kept only if it is a real number (no clamp to a range - unlike a BUY it commits no position).
export function sellTerms(parsed) {
  const named = Number(parsed?.sell_price);
  return { sellPrice: Number.isFinite(named) && named > 0 ? Math.round(named * 100) / 100 : null };
}

function tokens(...usages) {
  const prompt = usages.reduce((sum, u) => sum + Number(u?.prompt_tokens || 0), 0);
  const completion = usages.reduce((sum, u) => sum + Number(u?.completion_tokens || 0), 0);
  return { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion };
}

// The old strict summarizer: one small call; any failure falls back to the extractive summary, so a step never fails only because of its summary.
async function retrySummary({ fetchImpl, token, models, messageText, remainingMs }) {
  if (remainingMs < 9000) return { summary: extractiveSummary(messageText), usage: {}, fallback: true };
  try {
    const result = await callModels({
      fetchImpl, token, models, temperature: FIRST_ASK, maxTokens: 320, timeoutMs: Math.min(15000, remainingMs - 3000), deadline: Date.now() + remainingMs - 3000,
      messages: [
        { role: 'system', content: 'You are a strict extractive summarizer. Return JSON only with one field: summary. Write 2-3 sentences, 40-60 words, simple English. Use only claims, figures and sources explicitly present in the supplied original response. Add no new facts, numbers, dates or sources.' },
        { role: 'user', content: 'Summarize this original analyst response without changing its meaning:\n' + String(messageText || '').slice(0, 14000) },
      ],
    });
    const parsed = JSON.parse(String(result.raw || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''));
    if (parsed && validateSummary(parsed.summary, messageText)) return { summary: String(parsed.summary).replace(/\s+/g, ' ').trim(), usage: result.usage || {}, fallback: false };
  } catch {
    // fall through to the extractive summary
  }
  return { summary: extractiveSummary(messageText), usage: {}, fallback: true };
}

// The evidence gate is closed: the CIO's DATA REQUIRED result, with no model call.
function gateClosed(pack, step) {
  const result = dataRequiredResult({ evidence: pack.evidence, ticker: pack.ticker, name: pack.name });
  return {
    ok: true, step: CIO_STEP, requestedStep: step, skippedDebate: true, speaker: DEBATE_SEQUENCE[CIO_STEP].speaker, agentKey: 'cio', round: DEBATE_SEQUENCE[CIO_STEP].round, messageType: DEBATE_SEQUENCE[CIO_STEP].type,
    content: JSON.stringify({ message: result.message, ...result.parsed, no_model: true }), message: result.message, summary: result.summary,
    decision: 'DATA REQUIRED', mainReason: result.main_reason, biggestRisk: result.biggest_risk, missingEvidence: result.missing_evidence, changeConditions: result.change_conditions,
    confidence: null, keyEvidence: [], droppedEvidenceRefs: 0, parseValid: true, summaryRetryUsed: false, summaryFallback: false,
    model: null, provider: 'evidence-gate', finishReason: null, usage: tokens(), evidenceGate: pack.evidence.action_gate,
  };
}

// A research step: one model call picks the searches, the agent drops any search already made in this debate (and adds its own for the subject when too few are left), runs them on Google News and keeps
// only links not found before (unverified leads for the later steps).
async function runResearch({ pack, step, fetchImpl, token, models, deadline, temperature }) {
  const plan = DEBATE_SEQUENCE[step];
  const { evidence, prior, assetType } = pack;
  const web = pack.web || [];
  const earlier = [...new Set([...(pack.webQueries || []), ...web.map((r) => r.query)].filter(Boolean))];
  const nameWords = [pack.name, pack.ticker];
  const prompt = researchPrompt(step, prior, evidence, assetType, web);
  const model = await callModels({ fetchImpl, token, models, deadline, temperature, maxTokens: 500, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  let parsed = {};
  try {
    parsed = JSON.parse(String(model.raw).trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, '')) || {};
  } catch {
    // no readable queries: the agent's own ones below are used
  }
  const asked = cleanQueries(parsed.queries);
  const own = freshQueries(asked, earlier, nameWords);
  const added = own.length >= 2 ? [] : freshQueries(fallbackQueries(step, pack.name), [...earlier, ...own], nameWords);
  const queries = [...own, ...added].slice(0, 3);
  const found = await searchWeb({ queries, fetchImpl, label: 'WEB-' + plan.side.toUpperCase() + '-R' + plan.round, skipUrls: web.flatMap((r) => [r.url, r.title]).filter(Boolean) });
  const goal = String(parsed.goal || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const recent = found.results.filter((r) => r.published_at && Date.now() - Date.parse(r.published_at) <= 30 * 86_400_000).length;
  const lines = found.results.map((r) => '[' + r.id + '] ' + r.title + ' - ' + (r.publisher || 'unknown') + ', ' + (r.published_at ? r.published_at.slice(0, 10) : 'undated') + ' (search: ' + r.query + ')' + (r.snippet ? '\n    ' + r.snippet : ''));
  const quoted = queries.map((q) => '"' + q + '"');
  const repeats = asked.length - own.length;
  const message = (queries.length ? plan.speaker + ' searched Google News for: ' + quoted.join('; ') + '.' : plan.speaker + ' had no new search left to run.') + (goal ? ' Looking for: ' + goal : '')
    + (repeats > 0 ? ' (' + repeats + (repeats === 1 ? ' search it asked for was' : ' searches it asked for were') + ' already made earlier in this debate and not run again.)' : '') + '\n\n'
    + (lines.length ? 'Found ' + lines.length + ' new items (unverified third-party headlines, leads only):\n' + lines.join('\n') : 'Nothing new was found.') + (found.failed.length ? '\n\nSearch failed for: ' + found.failed.join('; ') + '.' : '');
  const summary = (queries.length ? plan.speaker + ' searched Google News for ' + quoted.join(', ') + ' and found ' + lines.length + (lines.length === 1 ? ' new item' : ' new items') + (lines.length ? ' (' + recent + ' from the last 30 days)' : '') + '.'
    : plan.speaker + ' had no new search left to run.') + ' Unverified: used as leads only.';
  return {
    ok: true, step, requestedStep: step, skippedDebate: false, speaker: plan.speaker, agentKey: plan.side, round: plan.round, messageType: plan.type,
    content: JSON.stringify({ message, queries, goal, results: found.results, failed: found.failed }), message, summary, keyEvidence: found.results.map((r) => r.id), droppedEvidenceRefs: 0,
    parseValid: own.length > 0, summaryRetryUsed: false, summaryFallback: false, position: null, web: { queries, goal, results: found.results, failed: found.failed, repeatsDropped: repeats },
    model: model.model, modelsTried: model.tried, provider: model.provider, finishReason: model.finishReason, evidenceGate: evidence.action_gate, usage: tokens(model.usage),
  };
}

// One debate step: prompt, the model call (the next model when one fails), the answer checked. Nothing is read from or written to any database.
// models: the model ids in the order to try. again: this question was asked before in this run.
export async function runStep({ pack, step, fetchImpl, token, startedAt = Date.now(), budgetMs = 55000, models = [MODEL], again = false }) {
  const plan = DEBATE_SEQUENCE[step];
  if (!plan) throw new AgentError('BAD_REQUEST', 'Unknown step.');
  const { evidence, prior, assetType } = pack;
  if (shouldSkipDebate(evidence)) return gateClosed(pack, step);
  const deadline = startedAt + budgetMs;
  const remaining = () => deadline - Date.now();
  const warmth = again ? ASKED_AGAIN : FIRST_ASK;
  if (isResearch(step)) return runResearch({ pack, step, fetchImpl, token, models, deadline, temperature: warmth });
  if (step === CIO_STEP && !cioReady(prior)) throw new AgentError('BAD_REQUEST', 'The CIO needs every analyst message.');
  // The CIO asked for more data on its first answer (pack.gap, kept by the run): what it named as missing is searched for now, and it is asked again with what was found.
  let web = pack.web || [];
  let gapWeb = null;
  if (step === CIO_STEP && pack.gap?.web) {
    // Already searched for an earlier vote: every vote is given on the same evidence.
    gapWeb = pack.gap.web;
    web = [...web, ...gapWeb.results];
  } else if (step === CIO_STEP && pack.gap) {
    const earlier = [...new Set([...(pack.webQueries || []), ...web.map((r) => r.query)].filter(Boolean))];
    const queries = freshQueries(gapQueries(pack.gap.missing, pack.name), earlier, [pack.name, pack.ticker]);
    const found = await searchWeb({ queries, fetchImpl, label: 'WEB-CIO-GAP', skipUrls: web.flatMap((r) => [r.url, r.title]).filter(Boolean) });
    gapWeb = { queries: found.queries, goal: 'What the CIO named as missing: ' + strings(pack.gap.missing, 6).join('; ').slice(0, 260), results: found.results, failed: found.failed, repeatsDropped: 0 };
    web = [...web, ...found.results];
  }
  // A figure of an earlier message that is nowhere in the evidence is taken out, so that it is not repeated until it looks proven.
  const snap = evidence.financial_snapshot;
  const tracer = snap ? figureTracer(evidence, web) : null;
  const argued = prior.filter((m) => !isResearch(Number(m.sequence_no)));
  const clean = tracer ? tracer.hidden(argued.map((m) => m.content)) : null;
  const read = clean ? prior.map((m) => (argued.includes(m) ? { ...m, content: clean[argued.indexOf(m)] } : m)) : prior;
  const prompt = step === CIO_STEP ? cioPrompt(read, evidence, assetType, web, gapWeb ? { missing: strings(pack.gap.missing, 6), found: gapWeb.results.length } : null) : rolePrompt(step, read, evidence, assetType, web);
  const ask = (extra, order, temperature) => callModels({ fetchImpl, token, models: order, deadline, temperature, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user + extra }] });
  let model = await ask('', models, warmth);
  let envelope = parseModelEnvelope(model.raw);
  if (envelope.full.length > MAX_ANSWER_CHARS) throw new AgentError('BAD_ANSWER', 'The answer is longer than the safe limit.');
  const usages = [model.usage];
  const tried = [...(model.tried || [])];
  const triedWhy = [...(model.triedWhy || [])];

  // An analyst's answer that mostly copies earlier arguments is rejected once and asked again, the other model first and with more freedom; the less copied of the two is kept.
  let copyShare = 0;
  let copyRetryUsed = false;
  if (step !== CIO_STEP) {
    const earlier = prior.filter((m) => !isResearch(Number(m.sequence_no))).map((m) => extractMessageText(m.content));
    copyShare = copiedShare(envelope.message, earlier);
    if (copyShare >= COPY_LIMIT && remaining() >= COPY_RETRY_MIN_MS) {
      copyRetryUsed = true;
      try {
        const again = await ask('\nYOUR LAST ANSWER WAS REJECTED: it copied sentences from earlier messages. Write a completely new argument in your own words that does the task above.', nextFirst(models), 0.7);
        const second = parseModelEnvelope(again.raw);
        const share = copiedShare(second.message, earlier);
        usages.push(again.usage);
        if (second.full.length <= MAX_ANSWER_CHARS && share < copyShare) {
          model = again;
          envelope = second;
          copyShare = share;
        }
      } catch {
        // the first answer is kept
      }
    }
  }

  // The final decision states figures that are nowhere in the evidence: it is told which and asked once more. The answer with fewer of them is kept.
  const claimsOf = (answer) => {
    const said = [answer.message, answer.parsed?.main_reason, answer.parsed?.biggest_risk].join('\n');
    const claims = unsupportedClaims(said + ' ' + (answer.parsed?.downside_scenario || ''), snap, tracer);
    const more = tracer ? tracer.untraced(said).filter((figure) => !claims.some((claim) => claim.includes(figure.replace(/^\w+ /, '')))) : [];
    return [...new Set(claims), ...more.map((figure) => figure + ' is nowhere in the evidence')].slice(0, 8);
  };
  const decided = (answer) => POSITIONS.has(String(answer.parsed?.decision || '').trim().toUpperCase().replace(/\s+/g, ' '));
  let claims = step === CIO_STEP ? claimsOf(envelope) : [];
  let figureRetryUsed = false;
  if (claims.length && decided(envelope) && remaining() >= COPY_RETRY_MIN_MS) {
    figureRetryUsed = true;
    try {
      const again = await ask('\nYOUR LAST ANSWER WAS NOT ACCEPTED: these figures are not in the evidence: ' + claims.join('; ') + '. Decide again from the evidence. State only figures that stand in it, exactly as they stand, and leave out any you cannot find.', models, ASKED_AGAIN);
      const second = parseModelEnvelope(again.raw);
      const left = claimsOf(second);
      usages.push(again.usage);
      if (second.full.length <= MAX_ANSWER_CHARS && decided(second) && left.length < claims.length) {
        model = again;
        envelope = second;
        claims = left;
      }
    } catch {
      // the first answer is kept, marked as before
    }
  }

  const parsed = envelope.parsed || {};
  const refIds = new Set([...evidence.evidence_refs.map((ref) => ref.id), ...web.map((r) => r.id)]);
  const proposedRefs = strings(parsed.key_evidence, 40);
  // The model often cites a stored source by the start of its long id (e52dde52 for e52dde52-...): such a short id is taken as the full one when exactly one source starts with it.
  const all = [...refIds];
  const resolve = (id) => {
    if (refIds.has(id)) return id;
    const short = String(id).trim().toLowerCase();
    const hits = short.length >= 6 ? all.filter((full) => String(full).toLowerCase().startsWith(short)) : [];
    return hits.length === 1 ? hits[0] : null;
  };
  const keyEvidence = [...new Set(proposedRefs.map(resolve).filter(Boolean))].slice(0, 12);
  const base = {
    ok: true, step, requestedStep: step, skippedDebate: false, speaker: plan.speaker, agentKey: plan.side, round: plan.round, messageType: plan.type,
    content: envelope.full, message: envelope.message, keyEvidence, droppedEvidenceRefs: proposedRefs.length - keyEvidence.length, parseValid: envelope.parseValid, summaryTrimmed: Boolean(envelope.summaryTrimmed),
    copyShare: Math.round(copyShare * 100) / 100, copyRetryUsed, model: model.model, modelsTried: tried, modelsTriedWhy: triedWhy, provider: model.provider, finishReason: model.finishReason, evidenceGate: evidence.action_gate,
  };
  if (step === CIO_STEP) {
    // An answer that cannot be read, or names no decision, is no decision: the run asks again (the next model first) instead of saving it as DATA REQUIRED.
    if (!decided(envelope)) throw new AgentError('BAD_ANSWER', 'The final decision could not be read.');
    const decision = gatedDecision(parsed.decision, evidence.action_gate);
    const quality = !snap ? 'unchecked' : snap.status === 'failed' ? 'failed' : claims.length ? 'unsupported_claims' : snap.status;
    const cap = quality === 'unsupported_claims' || quality === 'failed' ? 50 : quality === 'partial' ? 65 : 100;
    const note = quality === 'verified' || quality === 'unchecked' ? '' : ' Evidence check: ' + (claims.length ? 'UNVERIFIED, ' + clip(claims[0], 100) : 'partial, ' + clip(snap.issues.filter((i) => i.severity !== 'info').map((i) => i.code).join(', '), 100)) + '.';
    const missing = strings(parsed.missing_evidence, 20);
    const conditions = strings(parsed.change_conditions, 12);
    const summary = [
      'Decision: ' + decision + '. Main reason: ' + clip(parsed.main_reason || 'Available evidence is insufficient for a stronger action.', 140),
      'Biggest risk: ' + clip(parsed.biggest_risk || 'Key assumptions may not hold.', 120),
      'Missing evidence: ' + clip(missing.length ? missing.slice(0, 2).join('; ') : evidence.missing_evidence_types.join('; ') || 'No additional gap was identified.', 130),
      'This decision changes if: ' + clip(conditions.length ? conditions.slice(0, 2).join('; ') : 'Verified updated evidence resolves the stated gaps.', 130),
    ].join(' ').slice(0, 760) + note;
    const confidence = Number(parsed.confidence);
    return {
      ...base, summary, decision, mainReason: String(parsed.main_reason || '').slice(0, 700), biggestRisk: String(parsed.biggest_risk || '').slice(0, 700),
      missingEvidence: missing.length ? missing : evidence.missing_evidence_types, changeConditions: conditions,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(cap, confidence)) : null, evidenceQuality: quality, unsupportedClaims: claims, figureRetryUsed,
      downsideScenario: String(parsed.downside_scenario || '').slice(0, 500),
      ...(decision === 'BUY' ? buyTerms(parsed, Number(evidence?.prices?.[0]?.price)) : { buyPrice: null, allocationPct: null }),
      ...(decision === 'SELL' ? sellTerms(parsed) : { sellPrice: null }),
      contradiction: contradiction({ decision, message: envelope.message, mainReason: parsed.main_reason, earlier: evidence.earlier_decision?.decision }),
      ...(gapWeb ? { web: gapWeb, gapSearch: true } : {}),
      summaryRetryUsed: false, summaryFallback: !parsed.summary, usage: tokens(...usages),
    };
  }
  const retry = envelope.parseValid ? { summary: envelope.summary, usage: {}, fallback: false } : await retrySummary({ fetchImpl, token, models, messageText: envelope.message, remainingMs: remaining() });
  const position = String(parsed.current_position || 'DATA REQUIRED').toUpperCase();
  return {
    ...base, summary: retry.summary, position: POSITIONS.has(position) ? position : 'DATA REQUIRED', mainRisk: String(parsed.main_risk || 'Not separately stated in the model response.').slice(0, 700),
    opponentArgumentChallenged: String(parsed.opponent_argument_challenged || '').slice(0, 1200), summaryRetryUsed: !envelope.parseValid, summaryFallback: retry.fallback, usage: tokens(...usages, retry.usage),
  };
}
