// The final decision is asked up to three times and the majority is kept: the same evidence asked again gave another decision for about one share in three (measured 2026-12-25).
export const VOTES_NEEDED = 2;
export const MAX_VOTES = 3;
// Answers that contradict themselves are not counted; after this many, the next one is.
export const MAX_REJECTED = 2;
export const NOT_SURE_CONFIDENCE = 30;

const CALLS = ['BUY', 'HOLD', 'SELL'];
// One decision named alone: "mandates HOLD or SELL" quotes the rule and decides nothing.
const CALL = '(BUY|HOLD|SELL)\\b(?![*"\']*\\s*(?:/|,|or\\b|and\\b))';
const OWN = new RegExp('\\b(?:final|my|our|cio(?:\'s)?|committee(?:\'s)?) (?:decision|verdict|call|recommendation)(?: is| remains|:| =)(?: therefore| thus)?(?: to)?(?: an?)? ?[*"\']*' + CALL, 'g');
const LEADS_TO = new RegExp('\\b(?:mandat|forc|compell?|necessitat|dictat)(?:es|e|ing|s)(?: an?| the)? [*"\']*' + CALL, 'g');
const EARLIER = '(?:earlier|previous|prior|last) (?:committee )?(?:decision|call|opinion|view|verdict|recommendation)';
const KEPT = '(?:upheld|maintained|retained|reaffirmed|confirmed|unchanged|still stands|stands)';
const KEEPS = '(?:uphold|maintain|retain|reaffirm|confirm|keep)(?:s|ing)?';
const KEPT_EARLIER = new RegExp(EARLIER + '[^.;]{0,40}\\b(?:is|was|remains|therefore) (?:therefore |thus )?' + KEPT + '\\b|\\b' + KEEPS + ' (?:the |that |its |our )?' + '(?:' + EARLIER + '|stance)', 'i');
const NEGATED = /\b(?:not|never|no|cannot|can't|without|rather than|instead of|nor|would|could|might|if|failed|bear|bull)\b[^.;]{0,120}$/i;

// Just before "keeps the earlier decision": only a negation right next to it counts.
const NOT_KEPT = /\b(?:not|never|cannot|can't|without|rather than|instead of)\b[^.;]{0,25}$/i;

const plain = (value) => String(value || '').replace(/\s+/g, ' ');

// Why an answer cannot stand (its own words name another decision than the one it gives), or null. Only plain statements count, never what the Bull or the Bear asked for.
export function contradiction({ decision, message, mainReason, earlier }) {
  if (!CALLS.includes(decision)) return null;
  for (const text of [plain(mainReason), plain(message)]) {
    for (const pattern of [OWN, LEADS_TO]) {
      const named = [...text.matchAll(pattern)].filter((m) => !NEGATED.test(text.slice(0, m.index))).map((m) => m[1]);
      if (named.length && !named.includes(decision)) return 'its text says ' + named[0] + ' but the decision is ' + decision;
    }
    const kept = CALLS.includes(earlier) && earlier !== decision ? text.match(KEPT_EARLIER) : null;
    if (kept && !NOT_KEPT.test(text.slice(0, kept.index))) return 'its text keeps the earlier ' + earlier + ' but the decision is ' + decision;
  }
  return null;
}

// Where the asking stands. votes: [{ decision, answer }] in the order given. done with `answer` (the first readable one of the majority), or done and not sure when all differ, or not done yet.
// closing: no further answer will come (the model kept failing), so what there is decides.
export function tally(votes, { closing = false } = {}) {
  const count = {};
  for (const vote of votes) count[vote.decision] = (count[vote.decision] || 0) + 1;
  const [decision, most] = Object.entries(count).sort((a, b) => b[1] - a[1])[0] || [null, 0];
  if (most < VOTES_NEEDED && votes.length < MAX_VOTES && !closing) return { done: false };
  if (!votes.length) return { done: false };
  if (most < VOTES_NEEDED && votes.length > 1) return { done: true, sure: false, answer: notSure(votes) };
  const same = votes.filter((vote) => vote.decision === decision).map((vote) => vote.answer);
  return { done: true, sure: true, answer: same.find((answer) => answer.parseValid) || same[0] };
}

export const votesText = (votes) => votes.map((vote) => vote.decision).join(', ');

// All answers differ: no BUY and no SELL comes out of that. It is saved as a HOLD that says it is not sure, with a low confidence.
function notSure(votes) {
  const base = (votes.find((vote) => vote.decision === 'HOLD') || votes[0]).answer;
  const why = 'Not sure: asked ' + votes.length + ' times on the same evidence, the answers were ' + votesText(votes) + '.';
  return {
    ...base, decision: 'HOLD', notSure: true, confidence: Math.min(NOT_SURE_CONFIDENCE, base.confidence ?? NOT_SURE_CONFIDENCE), buyPrice: null, allocationPct: null, sellPrice: null,
    mainReason: (why + ' ' + (base.mainReason || '')).trim().slice(0, 700), summary: ('Decision: HOLD, not sure. ' + why + ' ' + String(base.summary || '').replace(/^Decision: [A-Z ]+\. /, '')).slice(0, 900),
  };
}
