// Where a figure in an answer can come from besides the main results: segment margins, holdings, filed documents, headlines, and plain arithmetic on two figures of the same sentence.
// The snapshot check (snapshot.js) knows the main results only; without this it called a filed segment margin or a promoter holding unsupported.
const PERCENT = /(\d[\d,]*(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/gi;
const AMOUNT = /(\d[\d,]*(?:\.\d+)?)\s*(lakh crores?|crores?|cr\b|billion|bn\b|lakhs?|million|mn\b|trillion)/gi;
// Words that say the percentage is a level of something, not a growth figure.
const LEVEL = /\b(margins?|holdings?|stake|promoters?|public|pledged?|roe|roa|return on|yield|coverage|discount|premium|52-week|sma\d*|ratio)\b/i;
// What may happen, or the answer's own terms: no claim about the evidence.
const NOT_A_CLAIM = /\b(if|unless|would|could|may|might|should|expect\w*|forecast\w*|target\w*|scenario|exceed\w*|more than|over|threshold|confidence|allocat\w+|upside|downside)\b/i;
// An answer that says a figure is unproven does not claim it.
export const DISOWNED = /\b(not in the evidence|unverified|unsupported|unproven|not verified|cannot be verified|no evidence)\b/i;
const HIDDEN = '[a figure that is not in the evidence]';
const IN_CRORE = { 'lakh crore': 1e5, 'lakh crores': 1e5, crore: 1, crores: 1, cr: 1, billion: 100, bn: 100, lakh: 0.01, lakhs: 0.01, million: 0.1, mn: 0.1, trillion: 1e5 };
const number = (text) => Number(String(text).replace(/,/g, ''));
const crore = (match) => number(match[1]) * IN_CRORE[match[2].toLowerCase()];
const close = (a, b, share) => Math.abs(Math.abs(a) - Math.abs(b)) <= Math.max(0.051, Math.abs(b) * share);

// Percentages that follow from two stored figures: the price against its averages and its range, and one quarter against the one before it and the one a year earlier.
function derivedPercents(evidence) {
  const change = (now, then) => (Number(then) > 0 && Number.isFinite(Number(now)) ? [(Number(now) / Number(then) - 1) * 100] : []);
  const indicators = (evidence?.sources || []).map((source) => source.evidence?.indicators).find(Boolean) || {};
  const prices = [evidence?.prices?.[0]?.price, indicators.close];
  const marks = Object.entries(indicators).filter(([name]) => /^(sma\d+|low_52w|high_52w|bollinger_\w+)$/.test(name)).map(([, value]) => value);
  const quarters = evidence?.financial_snapshot?.comparatives?.quarters || [];
  const year = evidence?.financial_snapshot?.comparatives?.trailing_12m;
  const snapshot = evidence?.financial_snapshot;
  const segments = (evidence?.sources || []).flatMap((source) => (Array.isArray(source.evidence?.segments) ? source.evidence.segments : [])).map((segment) => segment.revenue_crore);
  const totals = [quarters[0]?.revenue_cr, snapshot?.segments?.revenue_crore].filter((total) => total > 0);
  return [
    ...segments.flatMap((part) => totals.map((total) => part / total * 100)),
    ...(Number.isFinite(snapshot?.history?.equity_to_assets_pct) ? [100 - snapshot.history.equity_to_assets_pct] : []),
    ...prices.flatMap((price) => marks.flatMap((mark) => change(price, mark))),
    ...quarters.flatMap((quarter, i) => [1, 4].flatMap((back) => ['revenue_cr', 'net_profit_cr', 'eps'].flatMap((key) => change(quarter[key], quarters[i + back]?.[key])))),
    ...(year?.revenue_cr > 0 ? [year.net_profit_cr / year.revenue_cr * 100] : []),
  ];
}

// Equity, and what is owed, worked out from the total assets.
function derivedAmounts(snapshot) {
  const assets = snapshot?.metrics?.find((metric) => metric.name === 'total_assets' || metric.metric === 'total_assets' || metric.key === 'total_assets')?.normalized_value;
  const share = snapshot?.history?.equity_to_assets_pct;
  return assets > 0 && Number.isFinite(share) ? [assets * share / 100, assets * (1 - share / 100)] : [];
}

// evidence: the pack of the debate; web: what its searches found. percent(value, clause, sentence) and amount(inCrore) are true when the figure can be traced;
// hidden(texts) are the messages without the figures that untraced finds.
// untraced(text) lists the percentages and crore amounts of an answer that stand nowhere in the evidence and do not follow from it.
export function figureTracer(evidence, web = []) {
  const levels = [];
  const written = [];
  const amounts = derivedAmounts(evidence?.financial_snapshot);
  const all = derivedPercents(evidence);
  const read = (text) => {
    for (const match of text.matchAll(PERCENT)) written.push(number(match[1]));
    for (const match of text.matchAll(AMOUNT)) amounts.push(crore(match));
  };
  const walk = (value, key) => {
    if (typeof value === 'string') read(value);
    else if (typeof value === 'number' && Number.isFinite(value)) {
      all.push(value);
      if (/percent|pct|margin/i.test(key)) levels.push(value);
      else if (/crore|_cr$|values/i.test(key)) amounts.push(value);
    } else if (Array.isArray(value)) value.forEach((item) => walk(item, key));
    else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) walk(item, name);
  };
  // The earlier decision is an opinion of this committee: a figure in it proves nothing.
  for (const source of evidence?.sources || []) walk([source.title, source.excerpt, source.evidence], '');
  walk([evidence?.financial_snapshot], '');
  for (const item of web) walk([item.title, item.snippet], '');
  // A whole number stands for the level a person rounded to it.
  const isLevel = (stated) => levels.some((level) => (Number.isInteger(stated) ? Math.abs(Math.abs(level) - stated) <= 0.5 : close(stated, level, 0)));
  const isWritten = (stated) => written.some((value) => close(stated, value, 0));
  const isWorkedOut = (stated, sentence) => [[...sentence.matchAll(PERCENT)].map((m) => number(m[1])).filter((v) => v !== stated), [...sentence.matchAll(/(\d[\d,]*(?:\.\d+)?)(?=\s*(?:crore|cr\b|→|to\b|,|\)))/gi)].map((m) => number(m[1])).filter((v) => v >= 100)]
    .some((list) => list.some((from) => from > 0 && list.some((to) => to !== from && (Math.abs(Math.abs(to / from - 1) * 100 - stated) <= 0.6 || (from > 100 && Math.abs(to / from * 100 - stated) <= 0.1)))));
  // A difference or a sum of two amounts of the same sentence.
  const isDifference = (value, sentence) => {
    const others = [...sentence.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => number(m[0])).filter((v) => v >= 10 && v !== value);
    return others.some((a, i) => others.slice(i + 1).some((b) => close(value, a - b, 0.002) || close(value, a + b, 0.002)));
  };
  const isKnown = (stated) => [all, written].some((list) => list.some((value) => Math.abs(Math.abs(value) - stated) <= (Number.isInteger(stated) ? 0.5 : 0.11)));
  const untraced = (text) => {
    const found = [];
    for (const sentence of String(text || '').split(/(?<=[.!?;])\s+/)) {
      if (NOT_A_CLAIM.test(sentence) || DISOWNED.test(sentence)) continue;
      for (const match of sentence.matchAll(PERCENT)) if (!isKnown(number(match[1])) && !isWorkedOut(number(match[1]), sentence)) found.push('figure ' + match[1] + '%');
      for (const match of sentence.matchAll(AMOUNT)) if (/cr/i.test(match[2]) && !amounts.some((value) => close(crore(match), value, 0.02)) && !all.some((value) => close(crore(match), value, 0.001)) && !isDifference(number(match[1]), sentence)) found.push('amount ' + match[0].trim());
    }
    return [...new Set(found)];
  };
  // The same messages with each such figure taken out, so that the next to read them cannot repeat it. One found in two messages or more is taken out of all of them, also where the
  // sentence around it made it look worked out.
  const hide = (text, figures) => figures.reduce((body, figure) => {
    const value = figure.replace(/^\w+ /, '').replace(/%$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const end = figure.startsWith('figure') ? '\\s*(?:%|percent\\b|per cent\\b)' : '';
    return body.replace(new RegExp('(?<![\\d.,])' + value + end + '(?![\\d])', 'g'), HIDDEN);
  }, String(text || ''));
  const hidden = (texts) => {
    const own = texts.map(untraced);
    const often = [...new Set(own.flat())].filter((figure) => own.filter((list) => list.includes(figure)).length > 1);
    return texts.map((text, i) => hide(text, [...new Set([...own[i], ...often])]));
  };
  return {
    untraced,
    hidden,
    percent: (stated, clause, sentence) => isWritten(stated) || (LEVEL.test(clause) && isLevel(stated)) || isWorkedOut(stated, sentence),
    amount: (inCrore) => amounts.some((value) => close(inCrore, value, 0.02)),
  };
}
