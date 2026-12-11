// Calls to the Vercel AI Gateway. The sign-in is this deployment's own token (or an API key if one is ever set); it is never logged or returned.
export const GATEWAY = 'https://ai-gateway.vercel.sh/v1/chat/completions';

// The debate models in order: the first is used, the next takes over when it fails or is busy. Today the list has one model: it is the only one this account can use for a debate step.
// Tried live on 2026-12-01: reflection/beam, reflection/beam-free and stealth/glyph-cluster answer 403 without AI Gateway credits; recursive/flint-v1.0 answers small prompts but
// not a debate step within 50 seconds. AI_MODELS (comma separated ids) replaces the list, so a second model needs no code change.
// `body` holds request fields only that model takes.
export const MODELS = Object.freeze([
  Object.freeze({ id: 'nvidia/nemotron-3.5-lightning-free', label: 'Nemotron Free', key: 'nemotron-free', body: { reasoning: { effort: 'none' } } }),
]);
export const MODEL = MODELS[0].id;
// The language models the gateway lists at no cost (2026-12-01); the health check may try any of them.
export const FREE_MODELS = Object.freeze(['nvidia/nemotron-3.5-lightning-free', 'reflection/beam-free', 'reflection/beam', 'recursive/flint-v1.0', 'stealth/glyph-cluster', 'recursive/flint-v1.1', 'reflection/beam-contributor', 'subquadratic/subq-savant-1.4', 'meta/muse-ember-1.1']);

export class AgentError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function gatewayToken(req, env) {
  return String(env.AI_GATEWAY_API_KEY || '').trim() || String(req?.headers?.['x-vercel-oidc-token'] || '') || String(env.VERCEL_OIDC_TOKEN || '');
}

// What a model is called on the screen and in agent keys; a model outside the list is shown by its id.
export function modelInfo(id) {
  const known = MODELS.find((m) => m.id === id);
  if (known) return known;
  const text = String(id || 'unknown');
  return { id: text, label: text, key: text.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'model', body: {} };
}

// The ids to try, in order. preferNext puts the first model last: used for a second attempt at a step and for an answer that was rejected.
export function modelOrder({ env = process.env, preferNext = false } = {}) {
  const fromEnv = String(env?.AI_MODELS || '').split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9._/-]{3,80}$/i.test(s));
  const ids = fromEnv.length ? [...new Set(fromEnv)] : MODELS.map((m) => m.id);
  return preferNext && ids.length > 1 ? [...ids.slice(1), ids[0]] : ids;
}

function retryAfterMs(response) {
  const header = String(response.headers?.get?.('retry-after') || '').trim();
  if (!header) return response.status === 429 ? 30000 : 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const until = Date.parse(header) - Date.now();
  return Number.isFinite(until) ? Math.max(1000, until) : 30000;
}

// One call to one model: JSON answer, low temperature unless asked otherwise.
export async function callModel({ fetchImpl, token, messages, maxTokens = 2200, timeoutMs = 40000, model = MODEL, temperature = 0.2 }) {
  if (!token) throw new AgentError('AI_OFF', 'No AI Gateway sign-in is available.');
  let response;
  try {
    response = await fetchImpl(GATEWAY, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, ...modelInfo(model).body, response_format: { type: 'json_object' } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AgentError('AI_UNREACHABLE', 'The AI Gateway could not be reached.', { retryAfterMs: 15000 });
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const limited = response.status === 429;
    throw new AgentError(limited ? 'AI_DEFERRED' : 'AI_GATEWAY_ERROR', 'AI Gateway error ' + response.status + ': ' + String(payload?.error?.message || payload?.message || 'provider unavailable').slice(0, 180), {
      retryAfterMs: Math.max(1000, retryAfterMs(response) || 30000),
    });
  }
  const choice = payload?.choices?.[0];
  const raw = choice?.message?.content;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AgentError('BAD_ANSWER', 'Empty model response; finish=' + String(choice?.finish_reason || 'unknown') + ', completion_tokens=' + Number(payload?.usage?.completion_tokens || 0));
  }
  return { raw, usage: payload?.usage || {}, finishReason: choice?.finish_reason || null, model, provider: 'Vercel AI Gateway' };
}

const FALLBACK_ON = new Set(['AI_DEFERRED', 'AI_GATEWAY_ERROR', 'AI_UNREACHABLE', 'BAD_ANSWER']);
const MIN_CALL_MS = 8000;
// Time kept back for each model still to be tried, so a slow first model cannot use the whole step.
const RESERVE_MS = 20000;

// The same call tried on each model in turn until one answers or the time is used. When all fail: "busy" wins (the step waits without using an attempt), else the last failure.
// tried: the models that failed before the one that answered; triedWhy: why each failed.
export async function callModels({ models, deadline, ...call }) {
  const ids = Array.isArray(models) && models.length ? models : [MODEL];
  const failures = [];
  for (let i = 0; i < ids.length; i++) {
    const left = deadline ? deadline - Date.now() : 40000;
    if (failures.length && left < MIN_CALL_MS) break;
    const share = Math.max(MIN_CALL_MS, left - (ids.length - 1 - i) * RESERVE_MS);
    try {
      // the last model to try may use all the time that is left
      const cap = call.timeoutMs || (i === ids.length - 1 ? 50000 : 40000);
      const answer = await callModel({ ...call, model: ids[i], timeoutMs: Math.max(1000, Math.min(cap, share, left)) });
      return { ...answer, tried: failures.map((f) => f.model), triedWhy: failures.map((f) => f.model + ': ' + f.error.code + ' ' + String(f.error.message).slice(0, 160)) };
    } catch (error) {
      if (!(error instanceof AgentError) || !FALLBACK_ON.has(error.code)) throw error;
      failures.push({ model: ids[i], error });
    }
  }
  const busy = failures.find((f) => f.error.code === 'AI_DEFERRED');
  throw (busy || failures[failures.length - 1]).error;
}
