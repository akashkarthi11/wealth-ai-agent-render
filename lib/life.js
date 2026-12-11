// AI Life: words a plan from figures the BSS already worked out. One model call. Only totals are sent: never a name, an account, a payee or a holding.
// The model chooses nothing numeric: a step names a finding, and every rupee figure in its words must be one that was sent.
import { AgentError, callModels, modelOrder } from './model.js';

const MAX_FINDINGS = 24;
const MAX_STEPS = 6;
const MAX_PAYEES = 60;
const MAX_INSIGHTS = 6;
const text = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value) => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

export function validateLife(body) {
  const bad = (why) => new AgentError('BAD_REQUEST', 'The plan request is not usable: ' + why);
  const facts = body?.facts;
  if (!facts || typeof facts !== 'object') throw bad('facts');
  const findings = Array.isArray(facts.findings) ? facts.findings.slice(0, MAX_FINDINGS) : [];
  if (findings.length === 0) throw bad('findings');
  const clean = findings.map((f) => {
    if (!f || !/^F\d{1,3}$/.test(String(f.id || ''))) throw bad('finding id');
    return { id: String(f.id), level: ['act', 'watch', 'good'].includes(f.level) ? f.level : 'watch', title: text(f.title, 160), detail: text(f.detail, 300), amount: num(f.amount) };
  });
  const groups = (Array.isArray(facts.groups) ? facts.groups : []).slice(0, 20).map((g) => ({ label: text(g.label, 40), type: text(g.type, 10), last30: num(g.last30), usual: num(g.usual), sharePercent: num(g.sharePercent), aboveUsual: g.aboveUsual === true }));
  const payees = (Array.isArray(facts.payees) ? facts.payees : []).slice(0, MAX_PAYEES).filter((p) => p && text(p.payee, 60)).map((p) => ({ payee: text(p.payee, 60), group: text(p.group, 20), count: Number(p.count) || 0, last30: num(p.last30), last90: num(p.last90), lastDay: text(p.lastDay, 10) }));
  const figures = {};
  for (const key of ['windowDays', 'historyDays', 'income30', 'spending30', 'invested30', 'debtPaid30', 'usualIncome', 'usualSpending', 'incomePerMonth', 'spendingPerMonth', 'savingsRatePercent', 'keepGoalPerMonth', 'bankGapToThreeMonths', 'bankBalanceMonths', 'bankBalance', 'investments', 'debts', 'netWorth', 'owedToYou', 'cardBillToPay', 'cardOwed', 'cardLimit']) {
    const value = num(facts[key]);
    if (value !== null) figures[key] = value;
  }
  return { figures, groups, payees, findings: clean };
}

export function lifePrompt({ figures, groups, payees = [], findings }) {
  const lines = Object.entries(figures).map(([k, v]) => k + ': ' + v).join('\n');
  const grp = groups.map((g) => '- ' + g.label + ' (' + g.type + '): ' + g.last30 + ' in 30 days, usual ' + (g.usual ?? 'unknown') + (g.sharePercent !== null ? ', ' + g.sharePercent + '% of spending' : '') + (g.aboveUsual ? ', ABOVE USUAL' : '')).join('\n');
  const pay = payees.map((p) => '- ' + p.payee + ' [' + p.group + ']: ' + p.count + ' payments, ' + p.last90 + ' in 90 days, ' + p.last30 + ' in the last 30, last on ' + p.lastDay).join('\n');
  const list = findings.map((f) => f.id + ' [' + f.level + '] ' + f.title + ' - ' + f.detail).join('\n');
  return {
    system: 'You help a person understand their own money from figures already worked out for them. You give plain, practical wording only. You are not a licensed financial adviser: never say to buy, sell or hold any investment, never promise returns, never give tax or legal advice. '
      + 'Use only the figures and findings given; never invent a figure, a name or a fact. Write amounts in rupees exactly as given. Answer only with JSON: {"summary": 2 to 4 plain sentences on where the person stands and the one or two things that matter most, '
      + '"steps": [{"finding": the id of ONE finding, "action": one concrete thing to do about it this month, "why": one short sentence}], "insights": [{"title": a short heading, "detail": one or two sentences}]}. The insights are 3 to ' + MAX_INSIGHTS + ' patterns you see in the PAYMENTS list: a payee paid again and again (a subscription or habit), one large payment that explains a jump, payees that look like they belong in another group (name them as written), anything odd. Use only payees and figures in the lists; "People (names withheld)" is people, never guess who. At most ' + MAX_STEPS + ' steps, most important first, each naming a different finding that needs attention (level act or watch). The finding about how much to save a month is always a step: say how much to keep and what comes first (bank, then investing), using only its figures, and never name a product. Do not make a step for a finding that is good.',
    user: 'THE FIGURES (last 30 days unless said):\n' + lines + '\nSPENDING GROUPS:\n' + grp + '\nPAYMENTS BY PAYEE, LAST 90 DAYS (biggest first):\n' + pay + '\nFINDINGS:\n' + list + '\nYOUR TASK NOW: write the summary and the steps.',
  };
}

// Every number of 3 digits or more (or 3,000-style) in the model's words must be one that was sent, within a rupee.
function allowedNumbers({ figures, groups, payees = [], findings }) {
  const set = new Set();
  const add = (value) => { const n = Number(String(value).replace(/,/g, '')); if (Number.isFinite(n)) set.add(Math.round(Math.abs(n))); };
  Object.values(figures).forEach(add);
  groups.forEach((g) => { [g.last30, g.usual, g.sharePercent].forEach((v) => v !== null && add(v)); });
  payees.forEach((p) => {
    [p.last30, p.last90].forEach((v) => v !== null && add(v));
    (p.payee.match(/\d[\d,]*(?:\.\d+)?/g) || []).forEach(add);
  });
  findings.forEach((f) => {
    if (f.amount !== null) add(f.amount);
    for (const m of (f.title + ' ' + f.detail).match(/\d[\d,]*(?:\.\d+)?/g) || []) add(m);
  });
  return set;
}

function figuresOk(words, allowed) {
  for (const m of String(words).match(/\d[\d,]*(?:\.\d+)?/g) || []) {
    const n = Math.round(Number(m.replace(/,/g, '')));
    if (Number.isFinite(n) && n > 100 && !allowed.has(n) && !allowed.has(n - 1) && !allowed.has(n + 1)) return false;
  }
  return true;
}

export function readPlan(raw, request) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw || '').trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''));
  } catch {
    // unreadable becomes BAD_ANSWER below
  }
  const allowed = allowedNumbers(request);
  // a sentence with a figure that was not sent is left out; the rest of the summary stands
  const summary = text(parsed?.summary, 1400).split(/(?<=[.!?])\s+/).filter((sentence) => figuresOk(sentence, allowed)).join(' ').slice(0, 700);
  if (!summary) throw new AgentError('BAD_ANSWER', 'The AI plan could not be used.');
  const known = new Map(request.findings.map((f) => [f.id, f]));
  const used = new Set();
  const steps = [];
  for (const step of Array.isArray(parsed?.steps) ? parsed.steps : []) {
    const id = String(step?.finding || '');
    const finding = known.get(id);
    const action = text(step?.action, 400);
    const why = text(step?.why, 400);
    if (!finding || finding.level === 'good' || used.has(id) || !action || !figuresOk(action + ' ' + why, allowed)) continue;
    used.add(id);
    steps.push({ finding: id, action, why });
    if (steps.length >= MAX_STEPS) break;
  }
  const insights = [];
  for (const item of Array.isArray(parsed?.insights) ? parsed.insights : []) {
    const title = text(item?.title, 120);
    const detail = text(item?.detail, 400);
    if (title && detail && figuresOk(title + ' ' + detail, allowed)) insights.push({ title, detail });
    if (insights.length >= MAX_INSIGHTS) break;
  }
  return { summary, steps, insights };
}

export async function makeLifePlan({ body, fetchImpl, token, startedAt = Date.now(), env = process.env, budgetMs = 50000 }) {
  const request = validateLife(body);
  const prompt = lifePrompt(request);
  const model = await callModels({ fetchImpl, token, models: modelOrder({ env }), deadline: startedAt + budgetMs, maxTokens: 2000, temperature: 0.2,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] });
  return { ok: true, ...readPlan(model.raw, request), model: model.model };
}
