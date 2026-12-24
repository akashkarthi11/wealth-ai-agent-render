// AI Discover 2: nine research agents (one model call each, d2_agent) and the portfolio manager (d2_rank). Stateless: the BSS sends the figures and the stored sources, nothing is read or saved here.
// The prompts come from the owner's brief ("ai discover.md"). Every agent may use only what is in the request; a criterion without its figure is "not available", never a guess.
import { AgentError, callModels, modelOrder } from './model.js';

const TICKER = /^[A-Z0-9&-]{1,30}$/;
const MAX_BODY_CHARS = 200000;
const MAX_SOURCES = 60;
const MAX_CANDIDATES = 100;
const CHUNK = 15;
const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value) => (value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null);
const typeOf = (s) => String(s.type || '').toLowerCase();

const RULES = 'Use ONLY the figures in SCREEN and the facts in SOURCES. If a figure your criteria need is not there, say so and answer available=false: never invent or estimate a number, a growth rate, ROCE, a valuation or a fair value, and never use what you remember about the company. '
  + 'Cite only ids that appear in SOURCES. Evidence, not hype. Answer only with JSON: {"available": true or false, "score": 0 to 10 (0 when not available), "finding": what the figures show in at most 3 plain sentences, "concern": the main weakness in one sentence or "", "evidence_ids": [source ids you used]}.';

const hasStatement = (sources) => sources.some((s) => /financial_statement|segment/.test(typeOf(s)));
// The filed-results history the BSS computes (type financial_history): its metrics, periods and what it could not compute. Read from the request, never from the model.
const history = (sources) => sources.map((s) => s.hist).filter(Boolean);
const metric = (sources, ...keys) => history(sources).some((h) => keys.some((k) => num(h.metrics[k]) !== null));
const inPeriods = (sources, ...keys) => history(sources).some((h) => h.periods.some((p) => keys.some((k) => num(p[k]) !== null)));
const hasHistory = (sources) => history(sources).some((h) => h.periods.length > 0 || Object.keys(h.metrics).length > 0);
const HISTORY_KEYS = 'The source of type financial_history (computed by Wealth from NSE filings, amounts in crore of rupees) holds data.metrics (only the metrics that could be computed are present: a key that is absent was NOT computed), data.periods (newest first) and data.not_computable (figures that cannot be worked out, for example roce or debt: report these as not available, never estimate them). Cite the financial_history source id when you use it. ';
const hasHolding = (sources) => sources.some((s) => /sharehold|holding/.test(typeOf(s)));

// key: the agent; title for the prompt; criteria: the brief's own wording; needs: why the agent cannot work when the data is missing (null = it can).
export const ROLES = Object.freeze({
  growth: { title: 'Growth scanner', criteria: 'Find accelerating revenue and earnings. Preferred: revenue CAGR above 15%, profit CAGR above 20%, consistent earnings growth, capacity expansion, new products and export opportunities, improving margins. Do not reject an exceptional emerging business only for a short history; explain.',
    allowed: 'From financial_history you may use these metrics: revenue_growth_yoy_pct and profit_growth_yoy_pct (latest quarter against the same quarter a year earlier), ttm_revenue_growth_pct and ttm_profit_growth_pct (last 4 quarters against the 4 before), revenue_cagr_2y_pct and profit_cagr_2y_pct (2-year compound rate of the last-4-quarter total), quarters_used (how many quarters were read), net_margin_pct, and the revenue_cr and net_profit_cr of each period. A growth metric counts only for the span it names; quarters_used tells how much history stands behind it.',
    needs: ({ sources }) => (metric(sources, 'revenue_growth_yoy_pct', 'profit_growth_yoy_pct', 'ttm_revenue_growth_pct', 'ttm_profit_growth_pct', 'revenue_cagr_2y_pct', 'profit_cagr_2y_pct') || history(sources).some((h) => h.periods.length >= 2) || hasStatement(sources) ? null : 'no financial statement or results history is stored') },
  smart_money: { title: 'Smart-money scanner', criteria: 'Find institutional ownership accumulation. Separate genuine institutional accumulation from speculative operator activity.',
    needs: ({ sources }) => (hasHolding(sources) ? null : 'no shareholding pattern is stored') },
  volume: { title: 'Volume scanner', criteria: 'Detect unusual delivery volume and price breakouts; rising delivery volumes.',
    needs: ({ screen }) => (num(screen.deliveryPct) !== null || num(screen.turnoverLacs) !== null ? null : 'no delivery or turnover figure is stored') },
  financial: { title: 'Financial analyst', criteria: 'Investigate financial performance: revenue and profit, ROCE above 18% preferred, positive operating cash flow, low or manageable debt, margins. Only years and figures present in the sources count.',
    allowed: 'From financial_history you may use these metrics: net_margin_pct (last-4-quarter profit over revenue), return_on_equity_pct (last-4-quarter profit over latest equity), equity_to_assets_pct, revenue_growth_yoy_pct, profit_growth_yoy_pct, ttm_revenue_growth_pct, ttm_profit_growth_pct, and the figures of each period (revenue_cr, net_profit_cr, profit_before_tax_cr, eps, total_assets_cr, total_equity_cr, operating_cash_flow_cr). ROCE and debt are not computed: say not available.',
    needs: ({ sources }) => (hasHistory(sources) || hasStatement(sources) ? null : 'no financial statement or results history is stored') },
  forensic: { title: 'Forensic analyst', criteria: 'Detect accounting irregularities and cash-flow weaknesses: operating cash flow versus profit, working capital, debt and dilution, related-party transactions, auditor reports.',
    allowed: 'From financial_history you may use operating_cash_flow_to_profit (the latest half-yearly or annual period that carries a cash flow), operating_cash_flow_cr and net_profit_cr of the periods, total_equity_cr and total_assets_cr, equity_to_assets_pct, and sudden swings of revenue or profit between periods. Working capital, debt, dilution, related-party items and auditor reports are not computed: say not available.',
    needs: ({ sources }) => (metric(sources, 'operating_cash_flow_to_profit', 'equity_to_assets_pct') || inPeriods(sources, 'operating_cash_flow_cr', 'total_equity_cr', 'total_assets_cr') || hasStatement(sources) ? null : 'no cash-flow, equity or asset figure is stored') },
  promoter: { title: 'Promoter analyst', criteria: 'Investigate ownership, pledges and governance. Strong promoter ownership is preferred; promoter pledging and governance concerns count against.',
    needs: ({ sources }) => (hasHolding(sources) ? null : 'no shareholding pattern is stored') },
  industry: { title: 'Industry analyst', criteria: 'Find structural growth opportunities in the company\'s industry and whether industry leadership is emerging; new products, exports, capacity expansion.',
    needs: ({ sector, sources }) => (sector || sources.length ? null : 'no sector or source is stored') },
  valuation: { title: 'Valuation analyst', criteria: 'Identify undervalued compounders: is the current price reasonable for the earnings the sources show? Do not state a PE or fair value unless the figures to work it out are present.',
    allowed: 'From financial_history you may use pe_ratio (close over last-4-quarter EPS), price_to_book, shares_crore, and the eps of the periods, set against ttm_revenue_growth_pct, ttm_profit_growth_pct, revenue_cagr_2y_pct and profit_cagr_2y_pct. A pe_ratio or price_to_book that is absent was not computed: do not work one out yourself.',
    needs: ({ screen, sources }) => (metric(sources, 'pe_ratio', 'price_to_book') || (num(screen.close) !== null && (inPeriods(sources, 'eps') || hasStatement(sources))) ? null : 'no price with earnings figures is stored') },
  technical: { title: 'Technical analyst', criteria: 'Identify early accumulation and breakout patterns: 2 to 5 years of consolidation if the data shows it, price against its 52-week range, trend.',
    needs: ({ screen }) => (num(screen.close) !== null && (num(screen.high52w) !== null || num(screen.low52w) !== null || num(screen.pctFromHigh) !== null) ? null : 'no price range is stored') },
});

function cleanScreen(screen) {
  const out = {};
  if (screen && typeof screen === 'object' && !Array.isArray(screen)) {
    for (const [key, value] of Object.entries(screen).slice(0, 40)) {
      if (!/^[A-Za-z0-9_]{1,40}$/.test(key)) continue;
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      else if (typeof value === 'string' && value.trim()) out[key] = text(value, 80);
    }
  }
  return out;
}

// The numbers of a financial_history source, kept as numbers only: metrics by name, the newest 8 periods, the names of what could not be computed.
function cleanHistory(evidence) {
  const e = evidence && typeof evidence === 'object' && !Array.isArray(evidence) ? evidence : {};
  const metrics = {};
  for (const [key, value] of Object.entries(e.metrics && typeof e.metrics === 'object' ? e.metrics : {}).slice(0, 30)) {
    if (/^[a-z0-9_]{1,40}$/.test(key) && num(value) !== null) metrics[key] = num(value);
  }
  const periods = (Array.isArray(e.periods) ? e.periods : []).slice(0, 8).filter((p) => p && typeof p === 'object').map((p) => {
    const row = {};
    for (const [key, value] of Object.entries(p).slice(0, 14)) {
      if (key === 'period_end') row[key] = text(value, 12);
      else if (/^[a-z0-9_]{1,40}$/.test(key) && num(value) !== null) row[key] = num(value);
    }
    return row;
  });
  const not_computable = (Array.isArray(e.not_computable) ? e.not_computable : []).map((v) => text(v, 40)).filter(Boolean).slice(0, 12);
  return { metrics, periods, not_computable };
}

export function validateAgent(body) {
  const bad = (why) => new AgentError('BAD_REQUEST', 'The Discover 2 request is not usable: ' + why);
  if (!body || typeof body !== 'object') throw bad('body');
  if (JSON.stringify(body).length > MAX_BODY_CHARS) throw bad('too large');
  if (!Object.hasOwn(ROLES, String(body.role || ''))) throw bad('role');
  if (!TICKER.test(String(body.ticker || ''))) throw bad('ticker');
  if (!Array.isArray(body.sources) || body.sources.length > MAX_SOURCES) throw bad('sources');
  const sources = body.sources.map((s) => {
    if (!s || typeof s !== 'object' || !/^[A-Za-z0-9._:-]{1,80}$/.test(String(s.id || ''))) throw bad('source id');
    const type = text(s.type, 40);
    const hist = /financial_history/i.test(type) ? cleanHistory(s.evidence) : null;
    return {
      id: String(s.id), type, title: text(s.title, 200), publisher: text(s.publisher, 80), publishedAt: text(s.publishedAt, 40), excerpt: text(s.excerpt, 600),
      evidence: hist ? text(JSON.stringify({ metrics: hist.metrics, not_computable: hist.not_computable, periods: hist.periods }), 2600) : s.evidence && typeof s.evidence === 'object' ? text(JSON.stringify(s.evidence), 700) : '',
      hist, status: text(s.status, 20),
    };
  });
  return { role: String(body.role), ticker: String(body.ticker), name: text(body.name, 200) || String(body.ticker), sector: text(body.sector, 80), screen: cleanScreen(body.screen), sources };
}

export function agentPrompt(req) {
  const role = ROLES[req.role];
  const list = req.sources.map((s) => 'id ' + s.id + ' | ' + s.type + ' | ' + s.title + (s.publishedAt ? ' | ' + s.publishedAt : '') + (s.status ? ' | ' + s.status : '') + (s.excerpt ? '\n  ' + s.excerpt : '') + (s.evidence ? '\n  data: ' + s.evidence : '')).join('\n');
  return {
    system: 'You are the ' + role.title + ' of an Indian equity research firm. ' + role.criteria + ' ' + (role.allowed ? role.allowed + ' ' + HISTORY_KEYS : '') + RULES,
    user: 'COMPANY: ' + req.name + ' (NSE ' + req.ticker + ')' + (req.sector ? ', sector ' + req.sector : '') + '\nSCREEN: ' + (Object.keys(req.screen).length ? JSON.stringify(req.screen) : 'none')
      + '\nSOURCES:\n' + (list || 'none') + '\nYOUR TASK NOW: as the ' + role.title + ', what do SCREEN and SOURCES show, and how strong is it from 0 to 10?',
  };
}

// A model's answer as an object: plain JSON, JSON in a code fence or after a few words, or JSON cut off by the token limit (cut back to its last complete value, with maxDepth the deepest
// nesting a cut may be made at: 1 keeps a flat answer's finished fields, 2 keeps the finished entries of {"ranked": [...]}).
export function parseJson(raw, maxDepth = 1) {
  const clean = String(raw || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, '');
  try {
    return JSON.parse(clean);
  } catch {
    // fall through to the repair
  }
  const start = clean.indexOf('{');
  if (start < 0) return null;
  const body = clean.slice(start);
  try {
    return JSON.parse(body.slice(0, body.lastIndexOf('}') + 1));
  } catch {
    // cut off: keep what was finished
  }
  const stack = [];
  let inString = false;
  let escaped = false;
  let keep = -1;
  let closers = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === ',' && stack.length > 0 && stack.length <= maxDepth) { keep = i; closers = stack.slice().reverse().join(''); }
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length <= maxDepth && stack.length > 0) { keep = i + 1; closers = stack.slice().reverse().join(''); }
    }
  }
  if (keep < 0) return null;
  try {
    return JSON.parse(body.slice(0, keep) + closers);
  } catch {
    return null;
  }
}

// Why an answer was not read, for the log: how the model stopped and the two ends of what it said (public company text, no secrets).
function unreadable(what, model) {
  const raw = String(model?.raw || '');
  return new AgentError('BAD_ANSWER', what, { detail: 'finish=' + String(model?.finishReason || 'unknown') + ' chars=' + raw.length + ' head=' + JSON.stringify(raw.slice(0, 70)) + ' tail=' + JSON.stringify(raw.slice(-70)) });
}

export function readAgent(raw, req) {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AgentError('BAD_ANSWER', 'The research answer could not be read.');
  const known = new Set(req.sources.map((s) => s.id));
  const available = parsed.available === true;
  const score = Number(parsed.score);
  const ids = Array.isArray(parsed.evidence_ids) ? parsed.evidence_ids : Array.isArray(parsed.evidenceIds) ? parsed.evidenceIds : [];
  return {
    available,
    score: available && Number.isFinite(score) ? Math.max(0, Math.min(10, Math.round(score))) : 0,
    finding: text(parsed.finding, 400) || (available ? '' : 'Not available.'),
    concern: text(parsed.concern, 250),
    evidenceIds: [...new Set(ids.map((id) => String(id)).filter((id) => known.has(id)))].slice(0, 12),
  };
}

export async function d2Agent({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 45000 }) {
  const req = validateAgent(body);
  const why = ROLES[req.role].needs(req);
  if (why) return { ok: true, role: req.role, available: false, score: 0, finding: 'Not available: ' + why + '.', concern: '', evidenceIds: [], model: null, usage: {} };
  const prompt = agentPrompt(req);
  const model = await callModels({ fetchImpl, token, models: modelOrder({ env }), deadline: startedAt + budgetMs, maxTokens: 500, temperature: 0.2,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  let read;
  try {
    read = readAgent(model.raw, req);
  } catch (error) {
    throw error instanceof AgentError && error.code === 'BAD_ANSWER' ? unreadable(error.message, model) : error;
  }
  return { ok: true, role: req.role, ...read, model: model.model, usage: model.usage || {} };
}

// ---- the portfolio manager ----

const NOTE_ROLES = Object.keys(ROLES);

export function validateRank(body) {
  const bad = (why) => new AgentError('BAD_REQUEST', 'The Discover 2 ranking request is not usable: ' + why);
  if (!body || typeof body !== 'object') throw bad('body');
  if (JSON.stringify(body).length > MAX_BODY_CHARS * 3) throw bad('too large');
  const top = body.top === undefined ? 10 : Number(body.top);
  if (!Number.isInteger(top) || top < 1 || top > 10) throw bad('top');
  if (!Array.isArray(body.candidates) || body.candidates.length === 0 || body.candidates.length > MAX_CANDIDATES) throw bad('candidates');
  const seen = new Set();
  const candidates = body.candidates.map((c) => {
    if (!c || typeof c !== 'object' || !TICKER.test(String(c.ticker || '')) || seen.has(c.ticker)) throw bad('candidate ticker');
    seen.add(c.ticker);
    const notes = {};
    for (const key of NOTE_ROLES) {
      const n = c.notes?.[key];
      if (!n || typeof n !== 'object') continue;
      const available = n.available === true;
      notes[key] = { available, score: available ? Math.max(0, Math.min(10, Math.round(Number(n.score) || 0))) : 0, finding: text(n.finding, 300), concern: text(n.concern, 200) };
    }
    return { ticker: String(c.ticker), name: text(c.name, 200) || String(c.ticker), sector: text(c.sector, 80), screen: cleanScreen(c.screen), notes };
  });
  return { top, candidates };
}

export function rankPrompt(chunk, top) {
  const lines = chunk.map((c) => {
    const notes = NOTE_ROLES.filter((k) => c.notes[k]).map((k) => k + ': ' + (c.notes[k].available ? c.notes[k].score + '/10 ' + c.notes[k].finding + (c.notes[k].concern ? ' Concern: ' + c.notes[k].concern : '') : 'not available')).join('\n  ');
    return c.ticker + ' | ' + c.name + (c.sector ? ' | ' + c.sector : '') + ' | screen ' + JSON.stringify(c.screen) + '\n  ' + (notes || 'no notes');
  }).join('\n');
  return {
    system: 'You are the Portfolio Manager of an Indian equity research firm. Nine analysts have each reported on every candidate. Rank the candidates by: fundamental quality, earnings growth, cash-flow quality, institutional accumulation, promoter governance, industry opportunity, valuation, liquidity, risk-adjusted upside. '
      + 'Prefer long-term wealth creation and capital preservation. Use ONLY the analysts\' notes and the screen figures; a criterion with no note is "not available" and counts against, never as a pass. Never invent a number. '
      + 'A fair_value may be given only when a note holds the figures to derive it (for example an EPS and a multiple the note states, or a book value per share); otherwise fair_value is null. Never copy a price or a pe_ratio into fair_value. '
      + 'Do not promise returns. If fewer than ' + top + ' deserve a place, return fewer: never pad. Keep every field short: the thesis at most 2 sentences, each scenario line under 20 words, at most 3 financial_evidence and 3 risks, each under 15 words, and answer with the JSON only. '
      + 'Answer only with JSON: {"ranked": [{"ticker", "score": 0 to 100, "thesis": at most 3 sentences, "financial_evidence": [short strings of figures from the notes], "risks": [short strings], "not_available": [what could not be assessed], '
      + '"scenario": {"bear": one sentence, "base": one sentence, "bull": one sentence, "assumptions": one sentence}, "fair_value": a number ONLY if the notes or screen hold the figures to work it out, else null}]} best first, at most ' + top + '.',
    user: 'CANDIDATES:\n' + lines + '\nYOUR TASK NOW: rank the best of these (at most ' + top + ') and say why, from the notes only.',
  };
}

const list = (value, count, max) => (Array.isArray(value) ? value.map((v) => text(v, max)).filter(Boolean).slice(0, count) : []);

export function readRanked(raw, chunk) {
  const parsed = parseJson(raw, 2);
  if (!parsed || !Array.isArray(parsed.ranked)) throw new AgentError('BAD_ANSWER', 'The ranking answer could not be read.');
  const byTicker = new Map(chunk.map((c) => [c.ticker, c]));
  const out = [];
  const dropped = [];
  const used = new Set();
  for (const entry of parsed.ranked) {
    const ticker = String(entry?.ticker || '').toUpperCase();
    const candidate = byTicker.get(ticker);
    if (!candidate || used.has(ticker)) continue;
    used.add(ticker);
    const thesis = text(entry.thesis, 500);
    if (!thesis) { dropped.push({ ticker, reason: 'The portfolio manager gave no thesis.' }); continue; }
    const close = num(candidate.screen.close);
    let fairValue = num(entry.fair_value ?? entry.fairValue);
    // a fair value far from the price is not trusted; none is better than a wrong one
    if (fairValue !== null && (fairValue <= 0 || (close !== null && (fairValue > close * 10 || fairValue < close * 0.1)))) fairValue = null;
    const scenario = entry.scenario && typeof entry.scenario === 'object' ? entry.scenario : {};
    const score = Number(entry.score);
    out.push({
      ticker, name: candidate.name, sector: candidate.sector, thesis, financialEvidence: list(entry.financial_evidence ?? entry.financialEvidence, 5, 200), risks: list(entry.risks, 5, 200),
      notAvailable: list(entry.not_available ?? entry.notAvailable, 8, 120),
      scenario: { bear: text(scenario.bear, 200), base: text(scenario.base, 200), bull: text(scenario.bull, 200), assumptions: text(scenario.assumptions, 200), illustrative: true },
      fairValue: fairValue === null ? null : Math.round(fairValue * 100) / 100, entryPrice: fairValue === null ? null : Math.round(fairValue * 0.75 * 100) / 100,
      score: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score * 10) / 10)) : 0,
    });
  }
  return { ranked: out, dropped };
}

export async function d2Rank({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 52000 }) {
  const { top, candidates } = validateRank(body);
  const dropped = [];
  const usable = [];
  for (const c of candidates) {
    if (Object.values(c.notes).some((n) => n.available)) usable.push(c);
    else dropped.push({ ticker: c.ticker, reason: 'No analyst had any figure for it.' });
  }
  if (usable.length === 0) return { ok: true, ranked: [], dropped, model: null, usage: {} };
  const chunks = [];
  for (let i = 0; i < usable.length; i += CHUNK) chunks.push(usable.slice(i, i + CHUNK));
  const models = modelOrder({ env });
  const answers = await Promise.all(chunks.map(async (chunk) => {
    const prompt = rankPrompt(chunk, Math.min(top, chunk.length));
    const model = await callModels({ fetchImpl, token, models, deadline: startedAt + budgetMs, maxTokens: 4200, temperature: 0.2,
      messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
    let read;
    try {
      read = readRanked(model.raw, chunk);
    } catch (error) {
      throw error instanceof AgentError && error.code === 'BAD_ANSWER' ? unreadable(error.message, model) : error;
    }
    return { ...read, model: model.model, usage: model.usage || {} };
  }));
  const merged = answers.flatMap((a) => a.ranked).sort((a, b) => b.score - a.score);
  for (const a of answers) dropped.push(...a.dropped);
  const ranked = merged.slice(0, top).map((r, i) => ({ ...r, rank: i + 1 }));
  for (const r of merged.slice(top)) dropped.push({ ticker: r.ticker, reason: 'Ranked below the top ' + top + '.' });
  const usage = answers.reduce((sum, a) => ({ prompt_tokens: (sum.prompt_tokens || 0) + (a.usage.prompt_tokens || 0), completion_tokens: (sum.completion_tokens || 0) + (a.usage.completion_tokens || 0) }), {});
  return { ok: true, ranked, dropped, model: answers[0].model, usage };
}
