// Fundamentals for the Order Block check, worked out in code from what the BSS stores for the share: the filed results of the last quarters (crore of rupees), the promoter holding of the
// last quarters and the board meetings NSE lists. Every fact gets a reading by a fixed plain rule; the model explains them and never writes a figure of its own.
// These rules are judgement, not measurement: no replay of past blocks covers fundamentals. So they can make a verdict more careful and never stronger (applyFundamentals).
const DAY = 86_400_000;
const STALE_DAYS = 270;
const EVENT_DAYS = 14;
const num = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const round = (value, places = 1) => (Number.isFinite(value) ? Math.round(value * 10 ** places) / 10 ** places : null);
const clip = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
const isDay = (value) => /^\d{4}-\d{2}-\d{2}/.test(String(value || '')) && Number.isFinite(Date.parse(String(value).slice(0, 10)));
const day = (value) => String(value || '').slice(0, 10);
const daysBetween = (later, earlier) => Math.round((Date.parse(day(later)) - Date.parse(day(earlier))) / DAY);
const growth = (now, before) => (now !== null && before !== null && before > 0 ? round(((now - before) / before) * 100) : null);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pretty = (value) => { const d = new Date(Date.parse(day(value))); return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear(); };
const signed = (value) => (value > 0 ? '+' : '') + value;
const crore = (value) => Math.round(value).toLocaleString('en-IN') + ' crore';
// A lender's balance sheet is mostly other people's money, so the equity share of assets says nothing about it.
const FINANCIAL = /\b(bank|banks|financ\w*|insurance|nbfc|capital markets|lending)\b/i;

// What the BSS sent, cleaned: null when nothing usable came. Unknown keys are dropped; nothing is trusted to be the right type.
export function validateFundamentals(given) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) return null;
  const history = given.history && typeof given.history === 'object' ? given.history : {};
  const periods = (Array.isArray(history.periods) ? history.periods : []).slice(0, 24).filter((p) => p && isDay(p.period_end)).map((p) => ({
    period_end: day(p.period_end), months: num(p.months), revenue_cr: num(p.revenue_cr), net_profit_cr: num(p.net_profit_cr), pbt_cr: num(p.profit_before_tax_cr), eps: num(p.eps),
    total_assets_cr: num(p.total_assets_cr), total_equity_cr: num(p.total_equity_cr),
  }));
  const holding = given.shareholding && typeof given.shareholding === 'object' ? given.shareholding : {};
  const holdings = (Array.isArray(holding.last_quarters) ? holding.last_quarters : []).slice(0, 8).filter((q) => q && isDay(q.period_end) && num(q.promoter_percent) !== null)
    .map((q) => ({ period_end: day(q.period_end), promoter_percent: num(q.promoter_percent) })).sort((a, b) => (a.period_end < b.period_end ? 1 : -1));
  const meetings = (Array.isArray(given.board_meetings) ? given.board_meetings : []).slice(0, 12).filter((m) => m && isDay(m.meeting_date)).map((m) => ({ date: day(m.meeting_date), purpose: clip(m.purpose, 80) }));
  if (!periods.length && !holdings.length && !meetings.length) return null;
  return { basis: clip(history.basis, 20).toLowerCase(), periods, holdings, pledged: typeof holding.promoter_shares_pledged === 'boolean' ? holding.promoter_shares_pledged : null, meetings };
}

// The quarter that must be filed next and the last day for it: 45 days after a quarter ends, 60 after the year-end quarter (March).
function nextResults(latestEnd) {
  const d = new Date(Date.parse(latestEnd));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 4, 0));
  const due = new Date(end.getTime() + (end.getUTCMonth() === 2 ? 60 : 45) * DAY);
  return { quarter_end: end.toISOString().slice(0, 10), due: due.toISOString().slice(0, 10) };
}

// The fundamentals of one share on one day. bias is the setup's direction (bullish = buy side), price the latest price, today the day of the last candle.
// quality says what a fact means for owning the share (good, poor, plain); reading says what that means for THIS setup (agrees, disagrees, neutral).
export function fundamentalsOf(input, { bias = '', price = null, today: asked = '', name = '', sector = '' } = {}) {
  const none = (reason) => ({ available: false, reason });
  const today = isDay(asked) ? day(asked) : new Date().toISOString().slice(0, 10);
  if (!input) return none('No filed results are stored for this share yet.');
  const quarters = input.periods.filter((p) => p.months === 3).sort((a, b) => (a.period_end < b.period_end ? 1 : -1));
  const current = quarters[0];
  const facts = [];
  const add = (fact) => facts.push(fact);
  let asOf = null;

  if (current && daysBetween(today, current.period_end) <= STALE_DAYS) {
    asOf = current.period_end;
    const yearBefore = (q) => quarters.find((p) => { const gap = daysBetween(q.period_end, p.period_end); return gap >= 355 && gap <= 375; }) || null;
    const prior = yearBefore(current);
    // The quarters that follow each other back from the newest (about three months apart): the base of the four-quarter totals.
    const chain = [current];
    for (const q of quarters.slice(1)) {
      const gap = daysBetween(chain.at(-1).period_end, q.period_end);
      if (gap < 80 || gap > 100) break;
      chain.push(q);
    }
    // Growth is read before tax when both quarters filed it: a one-off gain or a discontinued business then does not pass as growth.
    const key = current.pbt_cr !== null && prior && prior.pbt_cr !== null ? 'pbt_cr' : 'net_profit_cr';
    const profitName = key === 'pbt_cr' ? 'profit before tax' : 'net profit';
    // A quarter whose net profit is above its profit before tax carries a one-off or a discontinued business: the four-quarter figures that include it overstate the usual earnings.
    const lifted = (q) => q && q.pbt_cr !== null && q.net_profit_cr !== null && q.pbt_cr > 0 && q.net_profit_cr > q.pbt_cr * 1.05;
    const oneOff = [...chain.slice(0, 4), prior].find(lifted);
    const yearLifted = chain.slice(0, 4).find(lifted);
    const overstated = yearLifted ? ' The four quarters include one-off items (quarter ended ' + pretty(yearLifted.period_end) + '), so this overstates the usual earnings.' : '';

    const revenueYoy = growth(current.revenue_cr, prior?.revenue_cr ?? null);
    if (revenueYoy !== null) {
      add({ name: 'revenue_yoy', label: 'Revenue, year on year', value: revenueYoy, unit: '%', quality: revenueYoy >= 10 ? 'good' : revenueYoy <= 0 ? 'poor' : 'plain',
        short: 'revenue ' + (revenueYoy >= 0 ? 'up ' : 'down ') + Math.abs(revenueYoy) + '% year on year', why: crore(current.revenue_cr) + ' against ' + crore(prior.revenue_cr) + ' in the same quarter a year before.' });
    }

    const profit = current[key];
    const before = prior ? prior[key] : null;
    if (profit !== null && profit < 0) {
      add({ name: 'profit_yoy', label: 'Profit, latest quarter', value: null, unit: '', quality: 'poor', short: 'a loss in the latest quarter', why: 'The quarter ended ' + pretty(current.period_end) + ' closed with a loss of ' + crore(-profit) + ' (' + profitName + ').' });
    } else if (profit !== null && before !== null && before <= 0) {
      add({ name: 'profit_yoy', label: 'Profit, year on year', value: null, unit: '', quality: 'good', short: 'back in profit after a loss a year before', why: 'A ' + profitName + ' of ' + crore(profit) + ' against a loss in the same quarter a year before.' });
    } else if (growth(profit, before) !== null) {
      const g = growth(profit, before);
      add({ name: 'profit_yoy', label: profitName[0].toUpperCase() + profitName.slice(1) + ', year on year', value: g, unit: '%', quality: g >= 10 ? 'good' : g <= -10 ? 'poor' : 'plain',
        short: profitName + ' ' + (g >= 0 ? 'up ' : 'down ') + Math.abs(g) + '% year on year', why: crore(profit) + ' against ' + crore(before) + ' in the same quarter a year before.' });
    }

    // How many of the recent quarters grew against their own quarter a year before: one good quarter is not a trend.
    const pairs = chain.slice(0, 4).map((q) => [q, yearBefore(q)]).filter(([q, p]) => p && q[key] !== null && p[key] !== null && p[key] > 0);
    if (pairs.length >= 2) {
      const grew = pairs.filter(([q, p]) => q[key] > p[key]).length;
      add({ name: 'profit_trend', label: 'Quarters with higher ' + profitName + ' than a year before', value: grew, unit: 'of ' + pairs.length, quality: grew === pairs.length ? 'good' : grew === 0 ? 'poor' : 'plain',
        short: profitName + (grew === pairs.length ? ' higher than a year before in each of the last ' : grew === 0 ? ' lower than a year before in each of the last ' : ' higher than a year before in ' + grew + ' of the last ') + pairs.length + ' quarters',
        why: 'Each of the last ' + pairs.length + ' quarters against its own quarter a year before.' });
    }

    const margin = (q) => (q && q[key] !== null && q.revenue_cr > 0 ? round((q[key] / q.revenue_cr) * 100) : null);
    if (margin(current) !== null && margin(prior) !== null) {
      const change = round(margin(current) - margin(prior));
      add({ name: 'margin', label: (key === 'pbt_cr' ? 'Pre-tax' : 'Net') + ' margin', value: margin(current), unit: '%', quality: change >= 1 ? 'good' : change <= -1 ? 'poor' : 'plain',
        short: (key === 'pbt_cr' ? 'pre-tax' : 'net') + ' margin ' + margin(current) + '% (' + signed(change) + ' points in a year)', why: margin(current) + '% of revenue against ' + margin(prior) + '% a year before (' + signed(change) + ' points).' });
    }

    const total = (from, field) => (chain.length >= from + 4 && chain.slice(from, from + 4).every((q) => q[field] !== null) ? chain.slice(from, from + 4).reduce((a, q) => a + q[field], 0) : null);
    const yearProfit = total(0, 'net_profit_cr');
    const yearGrowth = growth(yearProfit, total(4, 'net_profit_cr'));
    if (yearGrowth !== null) {
      add({ name: 'profit_12m', label: 'Net profit, last four quarters against the four before', value: yearGrowth, unit: '%', quality: yearGrowth >= 10 ? 'good' : yearGrowth <= -10 ? 'poor' : 'plain',
        short: 'four-quarter net profit ' + (yearGrowth >= 0 ? 'up ' : 'down ') + Math.abs(yearGrowth) + '%', why: crore(yearProfit) + ' over the last four quarters against ' + crore(total(4, 'net_profit_cr')) + ' over the four before.' });
    }

    const balance = input.periods.filter((p) => p.total_equity_cr > 0).sort((a, b) => (a.period_end < b.period_end ? 1 : -1))[0] || null;
    if (yearProfit !== null && balance) {
      const roe = round((yearProfit / balance.total_equity_cr) * 100);
      add({ name: 'return_on_equity', label: 'Return on equity (last four quarters)', value: roe, unit: '%', quality: roe < 8 ? 'poor' : roe >= 15 && !yearLifted ? 'good' : 'plain',
        short: 'return on equity ' + roe + '%', why: 'Net profit of ' + crore(yearProfit) + ' on equity of ' + crore(balance.total_equity_cr) + ' (balance sheet of ' + pretty(balance.period_end) + ').' + overstated });
    }

    const yearEps = total(0, 'eps');
    if (price > 0 && yearEps !== null) {
      if (yearEps <= 0) {
        add({ name: 'price_to_earnings', label: 'Price to earnings (last four quarters)', value: null, unit: '', quality: 'poor', short: 'no earnings over the last four quarters', why: 'Earnings per share over the last four quarters add up to ' + round(yearEps, 2) + ' rupees, so there is no P/E.' });
      } else {
        const pe = round(price / yearEps);
        add({ name: 'price_to_earnings', label: 'Price to earnings (last four quarters)', value: pe, unit: 'times', quality: pe >= 80 ? 'poor' : 'plain',
          short: 'P/E ' + pe, why: 'Price ' + price + ' on earnings per share of ' + round(yearEps, 2) + ' rupees over the last four quarters' + (pe >= 80 ? ': a price that leaves little room for a miss.' : '.') + overstated });
      }
    }

    const sheet = input.periods.filter((p) => p.total_equity_cr > 0 && p.total_assets_cr > 0).sort((a, b) => (a.period_end < b.period_end ? 1 : -1))[0] || null;
    if (sheet && !FINANCIAL.test(name + ' ' + sector)) {
      const share = round((sheet.total_equity_cr / sheet.total_assets_cr) * 100);
      add({ name: 'equity_share', label: 'Equity share of total assets', value: share, unit: '%', quality: share >= 50 ? 'good' : share < 25 ? 'poor' : 'plain',
        short: 'equity funds ' + share + '% of the assets', why: 'Equity of ' + crore(sheet.total_equity_cr) + ' on assets of ' + crore(sheet.total_assets_cr) + ' (' + pretty(sheet.period_end) + '); the rest is debt and other liabilities.' });
    }

    if (oneOff) {
      add({ name: 'one_off', label: 'One-off items', value: null, unit: '', quality: 'plain', short: 'one-off items in the net profit',
        why: 'Net profit (' + crore(oneOff.net_profit_cr) + ') is above profit before tax (' + crore(oneOff.pbt_cr) + ') in the quarter ended ' + pretty(oneOff.period_end) + ': one-off or discontinued items, so growth is read before tax.' });
    }
  }

  const holdings = input.holdings;
  if (holdings.length && holdings[0].promoter_percent > 0 && daysBetween(today, holdings[0].period_end) <= STALE_DAYS) {
    const latest = holdings[0];
    const oldest = holdings.at(-1);
    const change = holdings.length > 1 ? round(latest.promoter_percent - oldest.promoter_percent, 2) : null;
    add({ name: 'promoter_holding', label: 'Promoter holding', value: round(latest.promoter_percent, 2), unit: '%', quality: change === null ? 'plain' : change <= -1 ? 'poor' : change >= 0.5 ? 'good' : 'plain',
      short: 'promoters hold ' + round(latest.promoter_percent, 2) + '%' + (change ? ' (' + signed(change) + ' points)' : ''),
      why: change === null ? 'As of ' + pretty(latest.period_end) + '.' : change === 0 ? 'Unchanged since ' + pretty(oldest.period_end) + '.' : signed(change) + ' points since ' + pretty(oldest.period_end) + ' (' + oldest.promoter_percent + '% then).' });
    if (input.pledged === true) add({ name: 'promoter_pledge', label: 'Promoter pledge', value: null, unit: '', quality: 'poor', short: 'promoter shares are pledged', why: 'The filed shareholding pattern declares promoter shares pledged or encumbered.' });
  }

  // What can move the price inside the ten days the past test looks at: a listed board meeting, or results that are due and not filed yet.
  const events = [];
  for (const m of [...input.meetings].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const days = daysBetween(m.date, today);
    if (days >= 0 && days <= EVENT_DAYS && !events.some((e) => e.date === m.date)) events.push({ type: 'board_meeting', date: m.date, days, text: 'Board meeting on ' + pretty(m.date) + (days === 0 ? ' (today)' : ' (in ' + days + ' days)') + ': results or a board decision can move the price sharply either way.' });
  }
  if (asOf) {
    const next = nextResults(asOf);
    const left = daysBetween(next.due, today);
    if (daysBetween(today, next.quarter_end) > 0 && left >= -30 && !events.length) {
      events.push({ type: 'results_due', date: next.due, days: left, text: 'Results for the quarter ended ' + pretty(next.quarter_end) + ' are not in the stored filings yet; they are due by ' + pretty(next.due) + ' and can move the price sharply either way.' });
    }
  }

  const rated = facts.filter((f) => f.quality !== 'plain');
  if (facts.filter((f) => f.name !== 'one_off').length < 2) return events.length ? { available: false, reason: 'Too few filed figures are stored for this share to judge the business.', events } : none('Too few filed figures are stored for this share to judge the business.');
  const good = rated.filter((f) => f.quality === 'good').length;
  const poor = rated.filter((f) => f.quality === 'poor').length;
  // Strong: the good facts outnumber the poor ones by three or more. Weak: the poor ones outnumber the good by two or more. Anything between is mixed.
  const business = good - poor >= 3 ? 'strong' : poor - good >= 2 ? 'weak' : 'mixed';
  const side = bias === 'bullish' ? 'buy' : bias === 'bearish' ? 'sell' : '';
  const fit = !side || business === 'mixed' ? 'neutral' : (business === 'strong') === (side === 'buy') ? 'supports' : 'against';
  const reading = (quality) => (quality === 'plain' || !side ? 'neutral' : (quality === 'good') === (side === 'buy') ? 'agrees' : 'disagrees');
  const goods = rated.filter((f) => f.quality === 'good').map((f) => f.short);
  const poors = rated.filter((f) => f.quality === 'poor').map((f) => f.short);
  // The sentence names what carries the view; a mixed picture names both sides.
  const told = business === 'strong' ? goods.slice(0, 3).join(', ') + (poors.length ? ' (but ' + poors[0] + ')' : '')
    : business === 'weak' ? poors.slice(0, 3).join(', ') + (goods.length ? ' (but ' + goods[0] + ')' : '')
      : goods.length && poors.length ? goods.slice(0, 2).join(', ') + ', but ' + poors.slice(0, 2).join(' and ') : [...goods, ...poors, ...facts.filter((f) => f.quality === 'plain' && f.name !== 'one_off').map((f) => f.short)].slice(0, 3).join(', ');
  const lead = { strong: 'The business looks strong', mixed: 'The business picture is mixed', weak: 'The business looks weak' }[business];
  const ending = { supports: side === 'buy' ? 'That supports a buy-side setup.' : 'That is in line with a sell-side setup.', against: side === 'buy' ? 'That argues against buying this dip.' : 'A strong business makes a sell-side setup less reliable.',
    neutral: side ? 'It neither supports nor argues against this setup.' : '' }[fit];
  return {
    available: true,
    as_of: asOf,
    basis: input.basis || null,
    business,
    fit,
    good,
    poor,
    text: (lead + ': ' + told + '. ' + ending).trim(),
    facts: facts.map(({ short, ...f }) => ({ ...f, reading: reading(f.quality) })),
    events,
    note: (asOf ? 'Worked out from the results filed with NSE up to ' + pretty(asOf) + (input.basis ? ' (' + input.basis + ')' : '') + '. ' : '')
      + 'These readings use fixed plain rules and were not part of the past test: they can make the verdict more careful, never stronger.',
  };
}

// The block the model reads. It may explain these figures and must not add one.
export function fundamentalsPrompt(f) {
  if (!f || !f.available) return 'FUNDAMENTALS: not available (' + (f?.reason || 'nothing stored') + ')' + ((f?.events || []).length ? '\nEVENTS: ' + f.events.map((e) => e.text).join(' ') : '');
  return 'FUNDAMENTALS (business ' + f.business + '; for this setup: ' + f.fit + '):\n' + f.facts.map((x) => '- ' + x.label + ': ' + (x.value === null ? '' : x.value + (x.unit === '%' ? '%' : ' ' + x.unit) + ', ') + x.reading + '. ' + x.why).join('\n')
    + (f.events.length ? '\nEVENTS: ' + f.events.map((e) => e.text).join(' ') : '');
}

// The model's two sentences on the fundamentals are kept only when every number in them is one it was given (or a small count, or a year): otherwise the code's own sentence stands alone.
export function checkedView(view, f) {
  const said = clip(view, 320);
  if (!said || !f || !f.available) return '';
  const numbers = (value) => [...String(value).replace(/(\d),(?=\d)/g, '$1').matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  const known = numbers(fundamentalsPrompt(f));
  const fine = (n) => (Number.isInteger(n) && n <= 12) || (n >= 2020 && n <= 2040) || known.some((k) => Math.abs(k - n) <= Math.max(0.6, Math.abs(k) * 0.03));
  return numbers(said).every(fine) ? said : '';
}

const ORDER = { reject: 0, caution: 1, confirm: 2 };

// Fundamentals against the setup make the verdict one step more careful when the past test allows that step, and hold the confidence down; an event inside the window is added to the risks.
// Fundamentals that support the setup change nothing: no past test says they help.
export function applyFundamentals(result, f, allowed) {
  if (!f) return result;
  const out = { ...result, risks: [...result.risks] };
  for (const event of [...(f.events || [])].reverse()) out.risks.unshift(clip(event.text, 200));
  out.risks = out.risks.slice(0, 4);
  if (!f.available || f.fit !== 'against') return out;
  const careful = allowed.filter((v) => ORDER[v] < ORDER[out.verdict]).sort((a, b) => ORDER[b] - ORDER[a])[0];
  const weak = f.business === 'weak';
  if (weak && careful) {
    out.rationale = clip('The past test allowed "' + out.verdict + '"; the business looks weak, so it is held at "' + careful + '". ' + out.rationale, 520);
    out.verdict = careful;
  }
  out.confidence = Math.min(out.confidence, 55);
  out.risks = [weak ? 'Weak fundamentals argue against buying this dip (see Fundamentals).' : 'Strong fundamentals work against a sell-side setup.', ...out.risks].slice(0, 4);
  return out;
}
