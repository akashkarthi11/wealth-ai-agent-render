// Started from the old Wealth app (api/_lib/stock-advisor-debate.js): the summary check and the evidence gate are unchanged. The sequence, the prompts, the web research steps, the summary trim and the copy check are new.
// The debate: openings from the stored evidence, a web research round, then DEBATE_CYCLES exchanges of cross-examination, rebuttal and a web fact-check round, then an evidence challenge,
// final positions and the CIO. Research steps search Google News and save what they found; the other steps are arguments. The BSS shows the step count (ADVISOR_STEPS there must equal TOTAL_STEPS).
export const DEBATE_CYCLES = 3;
function buildSequence() {
  const rows = [];
  let round = 0;
  const pair = (type) => {
    round += 1;
    for (const side of ['bull', 'bear']) rows.push({ step: rows.length, round, side, type, speaker: side === 'bull' ? 'Bull Analyst' : 'Bear Analyst' });
  };
  pair('opening');
  pair('research');
  for (let i = 0; i < DEBATE_CYCLES; i++) { pair('cross_examination'); pair('rebuttal'); pair('fact_check'); }
  pair('evidence_challenge');
  pair('final_position');
  rows.push({ step: rows.length, round: round + 1, side: 'cio', type: 'cio_decision', speaker: 'Chief Investment Officer' });
  return rows.map((row) => Object.freeze(row));
}
export const DEBATE_SEQUENCE = Object.freeze(buildSequence());
export const TOTAL_STEPS = DEBATE_SEQUENCE.length;
export const CIO_STEP = TOTAL_STEPS - 1;
export const ANALYST_STEPS = CIO_STEP;
export const FINAL_STEPS = Object.freeze({ bull: DEBATE_SEQUENCE.findIndex((s) => s.type === 'final_position' && s.side === 'bull'), bear: DEBATE_SEQUENCE.findIndex((s) => s.type === 'final_position' && s.side === 'bear') });
export const isResearch = (step) => ['research', 'fact_check'].includes(DEBATE_SEQUENCE[step]?.type);
// Which exchange (1 to DEBATE_CYCLES) a cross-examination, rebuttal or fact-check step belongs to.
const cycleOf = (plan) => Math.floor((plan.round - 3) / 3) + 1;

const ETF_GOLD = new Set(['TATAGOLD','GOLDBEES','GOLDIETF','GOLDCASE','HDFCGOLD','AXISGOLD','SETFGOLD','KOTAKGOLD','LICMFGOLD']);
const ETF_SILVER = new Set(['TATSILV','SILVERBEES','SILVERIETF','SILVERCASE','HDFCSILVER','AXISSILVER']);
const WORDS = s => String(s || '').trim().split(/\s+/).filter(Boolean).length;

export function classifyAsset(input = {}) {
  const ticker = String(input.ticker || '').trim().toUpperCase();
  const record = String(input.record_type || '').trim().toUpperCase();
  const name = String(input.name || '').toLowerCase();
  if (ETF_GOLD.has(ticker) || /gold\s*(etf|exchange traded fund)/i.test(name)) return 'gold_etf';
  if (ETF_SILVER.has(ticker) || /silver\s*(etf|exchange traded fund)/i.test(name)) return 'silver_etf';
  if (record === 'ETF' || record.endsWith('_ETF')) return 'other_etf';
  if (record === 'MUTUAL_FUND') return 'mutual_fund';
  if (record === 'FIXED_DEPOSIT') return 'fixed_deposit';
  if (record === 'BOND' || record.includes('BOND')) return 'bond';
  if (record === 'EPF' || record === 'PENSION' || record === 'RETIREMENT') return 'retirement_asset';
  if (record === 'CASH' || record === 'BANK_BALANCE') return 'cash_balance';
  if (record === 'GOLD' || record === 'SILVER') return 'precious_metal';
  if (record === 'EQUITY' && String(input.currency || 'INR').toUpperCase() === 'INR') return 'indian_equity';
  if (record === 'US_EQUITY') return 'other_equity';
  return 'other_instrument';
}

export function extractMessageText(raw) {
  const text = String(raw || '').trim();
  try {
    const value = JSON.parse(text.replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''));
    if (value && typeof value.message === 'string' && value.message.trim()) return value.message.trim();
    if (value && typeof value.thesis === 'string' && value.thesis.trim()) return value.thesis.trim();
  } catch {}
  return text;
}

export function extractiveSummary(raw) {
  const text = extractMessageText(raw).replace(/\s+/g,' ').trim();
  if (!text) return 'The model returned no readable argument. The original response is retained for diagnosis and this debate step must be retried.';
  const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [text];
  let out = '';
  for (const sentence of sentences) {
    const next = (out ? out + ' ' : '') + sentence.trim();
    if (WORDS(next) > 76) break;
    out = next;
    if (WORDS(out) >= 25 && (out.match(/[.!?]/g) || []).length >= 2) break;
  }
  if (!out) out = text.slice(0, 650);
  return out.slice(0, 900);
}

export function validateSummary(summary, fullText) {
  const value = String(summary || '').replace(/\s+/g,' ').trim();
  if (WORDS(value) < 18 || WORDS(value) > 100 || value.length > 900) return false;
  const full = String(fullText || '');
  const numbers = value.match(/\b\d+(?:[,.]\d+)*(?:%|x|₹|Rs\.?|INR)?\b/g) || [];
  if (numbers.some(n => !full.includes(n))) return false;
  const urls = value.match(/https?:\/\/\S+/g) || [];
  if (urls.some(u => !full.includes(u))) return false;
  return true;
}

export function parseModelEnvelope(raw) {
  const full = String(raw || '');
  if (!full.trim()) throw new Error('AI Gateway returned an empty completion.');
  let parsed = null;
  try {
    const clean = full.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'');
    parsed = JSON.parse(clean);
  } catch {}
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { full, parsed:null, message:full, summary:extractiveSummary(full), parseValid:false };
  }
  const message = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : full;
  const proposed = typeof parsed.summary === 'string' ? parsed.summary : '';
  // A summary that is only too long (the usual fault of the free model: 101 to 124 words) is cut to its first whole sentences instead of being thrown away.
  const trimmed = !validateSummary(proposed, message) && validateSummary(trimSummary(proposed), message);
  const accepted = trimmed ? trimSummary(proposed) : proposed;
  const valid = validateSummary(accepted, message);
  const summary = valid ? accepted.replace(/\s+/g,' ').trim() : extractiveSummary(message);
  return { full, parsed, message, summary, parseValid:!!(parsed.message && parsed.summary && valid), summaryTrimmed:Boolean(trimmed) };
}

// The first whole sentences of a summary that fit the word limit (never fewer than one sentence).
export function trimSummary(summary, limit = 90) {
  const text = String(summary || '').replace(/\s+/g,' ').trim();
  let out = '';
  for (const sentence of sentencesOf(text)) {
    const next = (out ? out + ' ' : '') + sentence;
    if (out && WORDS(next) > limit) break;
    out = next;
  }
  return out;
}

// Sentences end at a full stop, ! or ? that is followed by a space, so a figure like 76.13 stays whole.
const sentencesOf = (text) => String(text || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/).filter(Boolean);

// How much of a new message is copied: the share of its sentences that already stand, word for word, in an earlier message. Short sentences are not counted.
const normalSentences = (text) => sentencesOf(text).map((s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 40);
export function copiedShare(message, earlierTexts) {
  const mine = normalSentences(message);
  if (mine.length === 0) return 0;
  const seen = new Set((Array.isArray(earlierTexts) ? earlierTexts : []).flatMap(normalSentences));
  return mine.filter((s) => seen.has(s)).length / mine.length;
}

export function gatedDecision(decision, actionGate) {
  const value = String(decision || '').trim().toUpperCase().replace(/\s+/g,' ');
  if (actionGate !== 'EVIDENCE_READY') return 'DATA REQUIRED';
  return ['BUY','HOLD','SELL','DATA REQUIRED'].includes(value) ? value : 'DATA REQUIRED';
}

const ARGUMENTS = new Set(['opening', 'cross_examination', 'rebuttal', 'evidence_challenge', 'final_position']);
const typeOf = (m) => DEBATE_SEQUENCE[Number(m.sequence_no)]?.type;
const latestArgument = (prior, side) => [...prior].reverse().find(m => String(m.agent_key || '').startsWith(side) && ARGUMENTS.has(typeOf(m)));

// What the analysts found on the web so far, as one block for a prompt. Third-party text: leads only.
export function webText(web) {
  const rows = Array.isArray(web) ? web : [];
  if (!rows.length) return 'WEB RESEARCH: none was found or searched.';
  return 'WEB RESEARCH FOUND DURING THIS DEBATE (UNVERIFIED third-party Google News headlines; may be wrong, old or biased; leads only, never verified facts, and never enough alone to justify an action; cite by id in key_evidence; challenge weak ones):\n' +
    rows.map(r => '[' + r.id + '] ' + r.title + ' - ' + (r.publisher || 'unknown') + ', ' + (r.published_at ? r.published_at.slice(0, 10) : 'undated') + (r.snippet ? '. ' + r.snippet : '')).join('\n');
}

function assetRuleOf(assetType) {
  return assetType === 'gold_etf' || assetType === 'silver_etf' || assetType === 'other_etf'
    ? 'ETF TEMPLATE: analyse underlying exposure, tracking error, expense ratio, liquidity/spread, NAV versus market price, underlying commodity/benchmark drivers and concentration. Do NOT discuss operating-company revenue, management, mining operations or company debt.'
    : assetType === 'mutual_fund'
      ? 'MUTUAL FUND TEMPLATE: analyse mandate, benchmark, portfolio composition, expense ratio, tracking difference, concentration, liquidity and manager/process risk. Do not analyse it as an operating company.'
      : assetType === 'fixed_deposit' || assetType === 'bond'
        ? 'FIXED INCOME TEMPLATE: analyse issuer/credit risk, yield, maturity, duration, liquidity, reinvestment and rate risk. Do not use equity valuation multiples.'
        : assetType === 'retirement_asset'
          ? 'RETIREMENT TEMPLATE: analyse contribution, allocation, lock-in, liquidity, policy and long-horizon risk. Do not use operating-company metrics.'
          : 'EQUITY TEMPLATE: analyse business quality, financial statements, valuation, governance, sector exposure, market data and technical evidence.';
}

function commonText(evidence, assetType) {
  return 'Investment: ' + evidence.instrument.name + ' (' + evidence.instrument.ticker + '). Asset type: ' + assetType + '. ' + assetRuleOf(assetType) +
    '\nEVIDENCE PACK (the only source of verified facts): ' + JSON.stringify(evidence) +
    '\nFINANCIAL SNAPSHOT RULES: every money figure is in evidence.financial_snapshot, in INR crore; quote it with that unit and never convert it yourself. Growth is a computed figure: financial_snapshot.comparatives holds the same quarter a year before, the quarter before, the last four quarters and each growth percentage, and financial_snapshot.valuation holds P/E, P/B and return on equity at the latest price. Quote those figures exactly and never work out or estimate a growth rate yourself; when comparatives is null there is no growth figure at all. NPA, provision and capital-adequacy figures exist only if listed there; everything in not_available is unknown, so do not state it, not even from memory. A claim that needs a number absent from the snapshot is unsupported. If snapshot.status is partial, say what is not known.' +
    '\nEvidence rules: distinguish VERIFIED FACTS, UNVERIFIED THIRD-PARTY DATA, ASSUMPTIONS and OPINIONS. Unverified values (including web research) may be discussed only as leads and must never be presented as verified facts or used alone to justify an action. Cite only evidence_ref IDs present in the pack or web research IDs listed below. No invented figures, dates, URLs, sources, ratios, technical indicators or broker data. State stale/missing data. If evidence is missing, say so. MTF is UNKNOWN unless explicit current verified broker evidence is present; never assume zero.';
}

// What each exchange is about, so the three exchanges cover different ground instead of repeating the first one.
const FOCUS_EQUITY = [
  'business quality and the financial statements: revenue, profit, margins and the balance sheet',
  'valuation and price: what the price already assumes, the technical indicators, and what the latest results and announcements change',
  'risks and the next 12 months: governance and management changes, orders, the sector, regulation and the news found on the web',
];
const FOCUS_FUND = [
  'what the fund holds, what it costs and how closely it tracks',
  'the price against the NAV, liquidity and spreads',
  'what drives the underlying asset and the main risks of the next 12 months',
];
const FINAL_TOPIC = 'the final verdict: anything new this week that could change the case';
const focusList = (assetType) => (assetType === 'indian_equity' || assetType === 'other_equity' ? FOCUS_EQUITY : FOCUS_FUND);
const focusOf = (plan, assetType) => focusList(assetType)[Math.min(Math.max(cycleOf(plan), 1), 3) - 1];
// A research step prepares the exchange that follows it: the first research the first exchange, each fact-check the next exchange, the last one the closing rounds.
const topicIndex = (plan) => (plan.type === 'research' ? 0 : Math.min(cycleOf(plan), 3));
export const researchTopic = (plan, assetType) => (topicIndex(plan) < 3 ? focusList(assetType)[topicIndex(plan)] : FINAL_TOPIC);

// Searches the agent runs itself when the analyst only repeats searches already made: per subject and side, so the two sides never get the same ones.
const FALLBACK_QUERIES = [
  { bull: ['{n} quarterly results profit growth', '{n} revenue margin record'], bear: ['{n} quarterly earnings miss decline', '{n} debt cash flow concern'] },
  { bull: ['{n} target price upgrade', '{n} stock rally momentum'], bear: ['{n} downgrade overvalued', '{n} shares slump selling pressure'] },
  { bull: ['{n} order win contract', '{n} expansion new project'], bear: ['{n} SEBI penalty investigation', '{n} management resignation governance'] },
  { bull: ['{n} outlook guidance growth', '{n} latest news this week'], bear: ['{n} risk warning outlook', '{n} negative news concerns'] },
];
export function fallbackQueries(step, name) {
  const plan = DEBATE_SEQUENCE[step];
  const set = FALLBACK_QUERIES[topicIndex(plan)][plan.side] || [];
  return set.map((q) => q.replace('{n}', String(name || '').trim()));
}

const SIDES = { bull: { word: 'bullish', other: 'Bear', positions: 'BUY or HOLD' }, bear: { word: 'bearish', other: 'Bull', positions: 'SELL or HOLD' } };
const NO_COPY = ' Write new sentences: do not copy sentences from any message above.';

function taskText(plan, assetType) {
  const side = SIDES[plan.side];
  const exchange = ['cross_examination', 'rebuttal'].includes(plan.type) ? ' (exchange ' + cycleOf(plan) + ' of ' + DEBATE_CYCLES + ')' : '';
  const label = 'ROUND ' + plan.round + ' ' + plan.type.toUpperCase().replace(/_/g, ' ') + exchange + ': ';
  if (plan.type === 'opening') return label + 'make the strongest honest ' + side.word + ' case from the evidence pack. You have not seen the ' + side.other + ' argument. Do not speculate as fact.';
  if (plan.type === 'cross_examination') {
    return label + 'this exchange is about ' + focusOf(plan, assetType) + ". Attack the opponent's argument above: name at least two of its specific claims and show, with evidence ids, why each is wrong, weak or unproven. Then give your own " + side.word
      + " points on this exchange's subject. Use the web research where it helps and say that it is unverified." + NO_COPY;
  }
  if (plan.type === 'rebuttal') {
    return label + 'this exchange is about ' + focusOf(plan, assetType) + '. The opponent has just attacked your case in the argument above. Answer their two strongest points directly with evidence ids; concede only what the evidence forces. Then strike back at the weakest part of their case.' + NO_COPY;
  }
  if (plan.type === 'evidence_challenge') {
    return label + 'audit the evidence of the whole debate. Name the claims, on either side, that no verified evidence id supports; say which web headlines are too weak or too old to rely on; say which missing evidence matters most for the decision. Finish with what this means for your '
      + side.word + ' case.' + NO_COPY;
  }
  return label + 'give your closing case in new words: the three strongest ' + side.word + ' points that survived the debate, the one opponent point you could not fully answer, and what would change your view.' + NO_COPY;
}

// The prompt of an argument step. Order matters for a weak model: the facts first, then the debate, then the opponent's argument, and the task last, so the last thing it reads is what to do (not a text it can copy).
export function rolePrompt(step, prior, evidence, assetType, web = []) {
  const current = DEBATE_SEQUENCE[step];
  const own = current.side;
  const side = SIDES[own];
  const opponentSide = own === 'bull' ? 'bear' : 'bull';
  const debated = prior.filter(m => ARGUMENTS.has(typeOf(m)));
  const firstCross = current.type === 'cross_examination' && cycleOf(current) === 1;
  const target = current.type === 'opening' ? null
    : firstCross ? debated.find(m => Number(m.sequence_no) === (opponentSide === 'bull' ? 0 : 1)) || null
      : latestArgument(prior, opponentSide) || null;
  const ownLatest = latestArgument(prior, own);
  const output = 'Return one JSON object only with: message (your argument in your own words, 180-320 words), summary (2-3 sentences, at most 60 words, simple English, only what the message says), key_evidence (array: the evidence_ref ids and web research ids you used; at least one), main_risk (string), current_position ('
    + side.positions + '; DATA REQUIRED only if the evidence is missing), opponent_argument_challenged (the opponent claim you attacked, one sentence; empty in the opening). The summary may not add claims, numbers or sources absent from the message.';
  const others = debated.filter(m => m !== target);
  const soFar = others.length ? 'THE DEBATE SO FAR (short extracts, oldest first):\n' + others.map(m => 'Round ' + m.round_no + ', ' + m.speaker + ': ' + extractiveSummary(extractMessageText(m.content))).join('\n') + '\n' : '';
  const toAnswer = target ? "THE OPPONENT'S ARGUMENT YOU MUST ANSWER (" + target.speaker + ', round ' + target.round_no + '):\n' + extractMessageText(target.content) + '\n' : '';
  const mine = ownLatest ? 'YOUR SIDE SO FAR (an extract; do not repeat it): ' + extractiveSummary(extractMessageText(ownLatest.content)) + '\n' : '';
  return { system:'You are the ' + current.speaker + ' in an Indian investment committee debate. You are the advocate of the ' + side.word + ' side for the whole debate; the Chief Investment Officer decides, not you. Fight to win with honest arguments: concede a point only when the evidence forces you to, and then press your strongest remaining '
      + side.word + " points. Never invent evidence. Write in your own words: never copy or repeat sentences from an earlier message, yours or the opponent's. " + output,
    user:commonText(evidence, assetType) + '\n' + (current.type === 'opening' ? '' : webText(web) + '\n') + soFar + toAnswer + mine + 'YOUR TASK NOW - ' + taskText(current, assetType) };
}

// A research step: the analyst chooses Google News searches for the subject of the exchange that follows. The answer is only the queries; the agent runs them and drops any search already made.
export function researchPrompt(step, prior, evidence, assetType, web = []) {
  const current = DEBATE_SEQUENCE[step];
  const side = SIDES[current.side];
  const opponent = latestArgument(prior, current.side === 'bull' ? 'bear' : 'bull');
  const own = latestArgument(prior, current.side);
  const asked = [...new Set((Array.isArray(web) ? web : []).map(r => r.query).filter(Boolean))];
  return { system:'You are the ' + current.speaker + ' in an Indian investment committee debate, now doing web research for the ' + side.word + ' side. Return one JSON object only with: queries (array of 1 to 3 search strings), goal (one sentence on what you are trying to find). Never invent facts.',
    user:'Investment: ' + evidence.instrument.name + ' (' + evidence.instrument.ticker + '). Asset type: ' + assetType + '.\n'
      + (own ? 'YOUR SIDE SO FAR: ' + extractiveSummary(extractMessageText(own.content)) + '\n' : '')
      + (opponent ? "THE OPPONENT'S LATEST CLAIMS: " + extractiveSummary(extractMessageText(opponent.content)) + '\n' : '')
      + (asked.length ? 'SEARCHES ALREADY MADE (do not repeat or rephrase any of them): ' + asked.join(' | ') + '\n' : '')
      + 'YOUR TASK NOW - ROUND ' + current.round + ' WEB RESEARCH: this search is about ' + researchTopic(current, assetType) + '. Choose 1 to 3 new Google News searches (each at most 8 words, with the company name) that could help the '
      + side.word + " side or test the opponent's claims on this subject." };
}

// The searches for what the CIO named as missing: the company's name with the first words of each item (a long sentence is cut short, signs a search does not need are dropped).
export function gapQueries(missing, name) {
  const company = String(name || '').trim();
  return (Array.isArray(missing) ? missing : [])
    .map((item) => String(item || '').replace(/[^A-Za-z0-9 %&.-]/g, ' ').replace(/ +/g, ' ').trim().split(' ').slice(0, 8).join(' '))
    .filter((text) => text.length >= 3)
    .map((text) => (company + ' ' + text).trim());
}

// The CIO reads the whole debate: the final exchanges in full, the earlier ones as short extracts, so a long debate still fits. The task comes last.
const CIO_FULL_MESSAGES = 10;

// gap: set on the second ask only, after the CIO answered DATA REQUIRED with a ready evidence gate: what it named as missing and how many new items the search for it found.
export function cioPrompt(prior, evidence, assetType, web = [], gap = null) {
  const again = gap
    ? '\nYOU ANSWERED DATA REQUIRED BEFORE and named this as missing: ' + (gap.missing.length ? gap.missing.join('; ') : 'nothing specific') + '. A further web search was made for it and found ' + gap.found
      + (gap.found === 1 ? ' new item' : ' new items') + ' (ids starting WEB-CIO-GAP, in the web research above; unverified leads). No more data will come. DECIDE NOW from the verified evidence and these leads: BUY, HOLD or SELL, '
      + 'with a lower confidence for what is still not known, and keep the open gaps in missing_evidence. Answer DATA REQUIRED again only if the verified evidence cannot support any view at all.'
    : '';
  const debated = prior.filter(m => ARGUMENTS.has(typeOf(m)));
  const debate = debated.map((m, i) => {
    const text = extractMessageText(m.content);
    return 'ROUND ' + m.round_no + ' / ' + m.speaker + ' (' + (typeOf(m) || 'message').replace(/_/g, ' ') + (i < debated.length - CIO_FULL_MESSAGES ? ', extract' : '') + '):\n' + (i < debated.length - CIO_FULL_MESSAGES ? extractiveSummary(text) : text);
  }).join('\n\n');
  const output = 'Return JSON only with message (complete adjudication, 300-500 words), summary (2-3 simple English sentences, at most 60 words), decision (BUY/HOLD/SELL/DATA REQUIRED), main_reason, biggest_risk, downside_scenario (required for every decision except DATA REQUIRED: the concrete path, in one or two sentences, by which the biggest_risk actually plays out over the next 12 months, with its approximate price level in rupees), missing_evidence (array), change_conditions (array), confidence (0-100), buy_price (only when the decision is BUY, else null: the highest price in rupees you would still buy at, at or below the latest price in the evidence pack), sell_price (only when the decision is SELL, else null: the price in rupees in the downside_scenario, i.e. the level this call expects on the way down), allocation_pct (only when the decision is BUY, else null: a number from 0.5 to 5, the share of a diversified equity portfolio this position deserves, smaller when the risk is higher), key_evidence (array of evidence_ref IDs or web research IDs). The summary must explicitly include final decision, main reason, biggest risk, missing evidence and what would change the decision. Never create facts or citations.';
  return { system:'You are the Chief Investment Officer. The Bull and the Bear are advocates: each argued one side on purpose. Adjudicate the complete debate (openings, web research, the exchanges of cross-examination and rebuttal, evidence challenge and final positions), not just the openings. Be decisive but evidence-led, and acknowledge valid counterarguments. Reject a claim only when it is unsupported by any evidence id; a thesis that the debate kept returning to across multiple rounds is not "only repeated" - that persistence, on its own, is evidence the side could not be argued out of it, and must be weighed as such, not discounted. '
      + "A deteriorating leading indicator (funding or deposit strain, a margin or guidance trend heading the wrong way, a broken technical support level, narrowing forward guidance) is never secondary to a strong trailing headline (profit growth, a past quarter's NPA or margin print): the leading indicator describes where the business is heading, the trailing number only where it has been. If such an indicator is raised anywhere in the debate and the opposing side's final position does not actually refute it with an evidence id - only out-argue it with unrelated strengths - decision MUST NOT be BUY; call it HOLD or SELL instead, specifically because an unresolved deteriorating signal survived the debate. "
      + 'FINANCIAL SNAPSHOT: all money figures are in evidence.financial_snapshot in INR crore; quote them with that unit, never convert, and never state growth, year-on-year, NPA or provision figures that the snapshot lists as not_available. Growth percentages, the trend of the last quarters and the valuation come only from financial_snapshot.comparatives and financial_snapshot.valuation: quote them exactly and weigh them (is profit growing, are margins holding, is the price high against earnings). When snapshot.status is partial, lower your confidence and name what is unknown. ' 
      + 'Web research is unverified: weigh it on its content, not its tier - a forward-looking risk is often only visible in web research well before it reaches a verified filing, so do not discount it for that reason alone; still never treat it as verified fact. ' + output,
    user:'Investment: ' + evidence.instrument.name + ' (' + evidence.instrument.ticker + '). Asset type: ' + assetType +
      '\nEvidence gate: ' + evidence.action_gate + '. Missing evidence: ' + JSON.stringify(evidence.missing_evidence_types) +
      '\nEvidence pack: ' + JSON.stringify(evidence) + '\n' + webText(web) +
      '\nAll ' + debated.length + ' debate arguments (the earlier ones as extracts; web research is listed above):\n' + debate +
      '\nYOUR TASK NOW: decide. ' + (gap ? '' : 'If essential evidence is missing, the decision MUST be DATA REQUIRED. ') + 'BUY is prohibited unless evidence gate is EVIDENCE_READY, the thesis is supported, and no unresolved deteriorating leading indicator survived the debate unrefuted. Include portfolio concentration only where data exists; MTF only if verified broker evidence exists. ' + again };
}

const HOW_TO_FIX = {
  market_price: 'Run Data collection so a fresh end-of-day price is stored for this stock.',
  technical_indicator: 'Needs the stored end-of-day price history; Data collection calculates SMA, RSI and MACD from it.',
  financial_statement: 'Needs the latest financial statement filed with NSE (XBRL) for this company; Data collection reads and verifies it.'
};

export function shouldSkipDebate(evidence, env = process.env) {
  if (String(env?.STOCK_ADVISOR_ALWAYS_DEBATE || '').trim().toLowerCase() === 'true') return false;
  return !!evidence && evidence.action_gate !== 'EVIDENCE_READY';
}
// The CIO result saved without any model call when the evidence gate is closed.
export function dataRequiredResult({ evidence, ticker, name }) {
  const missing = Array.isArray(evidence?.missing_evidence_types) ? evidence.missing_evidence_types : [];
  const label = String(name || ticker || 'This investment');
  const main_reason = 'Critical evidence is missing, so no BUY, HOLD or SELL view is given for ' + label + '.';
  const biggest_risk = 'Acting without verified ' + (missing.join(', ') || 'evidence') + ' would rely on unverified data.';
  const change_conditions = missing.map(t => String(t).replace(/_/g, ' ') + ': ' + (HOW_TO_FIX[t] || 'No automatic source exists yet for this evidence.'));
  const summary = ('Decision: DATA REQUIRED. Main reason: ' + main_reason + ' Biggest risk: ' + biggest_risk + ' Missing evidence: ' + (missing.join('; ') || 'none listed') + '. This decision changes if: verified evidence for these gaps is stored.').slice(0, 900);
  const message = 'Evidence check for ' + label + ' (' + ticker + '). The debate was not run because critical evidence is missing. Missing: ' + (missing.join(', ') || 'none listed') + '.' + '\n\n' + change_conditions.map(x => '• ' + x).join('\n');
  return { decision:'DATA REQUIRED', main_reason, biggest_risk, missing_evidence:missing, change_conditions, summary, message,
    parsed:{ decision:'DATA REQUIRED', main_reason, biggest_risk, missing_evidence:missing, change_conditions, summary } };
}

export function cioReady(prior) { return Array.isArray(prior) && Array.from({length:ANALYST_STEPS},(_,i)=>prior.some(m=>Number(m.sequence_no)===i)).every(Boolean); }
