import crypto from 'node:crypto';

import { fetchPack, pingBss } from './bss.js';
import { dbCheck, dbWho, withStandby } from './db.js';
import { packFromDatabase } from './evidence.js';
import { researchHeldFromDatabase } from './research.js';
import { judgeMatch } from './match.js';
import { makeLifePlan } from './life.js';
import { d2Agent, d2Rank } from './discover2.js';
import { verifyOrderBlock } from './obverify.js';
import { videoIdeas } from './videoideas.js';
import { extractStatement } from './statement.js';
import { advanceRunFromDatabase, replayStepFromDatabase, runStatusFromDatabase, startRunFromDatabase } from './run.js';
import { samplePack, samplePrior } from './fixture.js';
import { AgentError, FREE_MODELS, MODEL, callModel, gatewayToken, modelOrder } from './model.js';
import { validatePack } from './pack.js';
import { TOTAL_STEPS } from './debate.js';
import { runStep } from './step.js';

const HTTP = { UNAUTHORIZED: 401, TOKEN_REJECTED: 403, BAD_REQUEST: 400, NOT_FOUND: 404, NOT_HELD: 404, RUN_NOT_FOUND: 404, PACK_INVALID: 422, BAD_ANSWER: 422, AI_DEFERRED: 429, AI_OFF: 503, AI_GATEWAY_ERROR: 502, AI_UNREACHABLE: 502, BSS_UNREACHABLE: 502, BSS_REFUSED: 502, DB_OFF: 503, DB_UNREACHABLE: 502, DB_ERROR: 502 };

// Only the BSS may call: a bearer secret compared in constant time. Anything else gets one generic 401.
function allowed(req, env) {
  const given = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const wanted = String(env.WEALTH_AGENT_KEY || '');
  if (!wanted || !given) return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(wanted).digest());
}

// Returns {status, body, headers}. The log line holds metadata only: never a prompt, an answer, a token or a key.
export function createHandler({ env: baseEnv = process.env, fetchImpl = fetch, log = (line) => console.log(JSON.stringify(line)), now = () => Date.now(), dbImpl = dbCheck, dbWhoImpl = dbWho, packImpl = packFromDatabase,
  runImpl = { start: startRunFromDatabase, advance: advanceRunFromDatabase, status: runStatusFromDatabase, replay: replayStepFromDatabase }, researchImpl = researchHeldFromDatabase } = {}) {
  return async function handle(req) {
    const started = now();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = typeof body.action === 'string' ? body.action : '';
    const env = withStandby(baseEnv);
    const record = { event: 'agent', action, step: Number.isInteger(body.step) ? body.step : null };
    const done = (status, payload, headers = {}, detail = null) => {
      log({ ...record, status, code: payload.code || null, model: payload.model || null, promptTokens: payload.usage?.promptTokens ?? null, completionTokens: payload.usage?.completionTokens ?? null, ms: now() - started, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) });
      return { status, body: payload, headers: { 'Cache-Control': 'no-store', ...headers } };
    };
    try {
      if (req.method !== 'POST' || !allowed(req, env)) return done(401, { ok: false, code: 'UNAUTHORIZED' });
      const token = gatewayToken(req, env);

      if (action === 'health') {
        const out = { ok: true, service: 'ai-agent', model: MODEL, auth: env.AI_GATEWAY_API_KEY ? 'key' : token ? 'oidc' : 'none', bss: Boolean(env.WEALTH_BSS_URL) };
        if (body.bss === true) Object.assign(out, await pingBss({ fetchImpl, baseUrl: env.WEALTH_BSS_URL }));
        if (body.model === true) {
          // modelIndex picks one of the debate models (0 the first, 1 the fallback); modelId one of the gateway's free models. A model asked for this way is reported with the gateway's reason when it
          // refuses, so a model can be checked before it is put in the list.
          const ids = modelOrder({ env });
          const picked = FREE_MODELS.includes(body.modelId) || Number.isInteger(body.modelIndex);
          const id = FREE_MODELS.includes(body.modelId) ? body.modelId : ids[Number.isInteger(body.modelIndex) ? body.modelIndex : 0] || ids[0];
          const began = now();
          try {
            await callModel({ fetchImpl, token, model: id, messages: [{ role: 'user', content: body.long === true ? 'Write the JSON {"summary":"...","message":"..."}: message is a 250 word argument for buying an Indian bank share, summary two sentences.' : 'Reply with the JSON {"ok":true}.' }], maxTokens: body.long === true ? 700 : picked ? 300 : 20, timeoutMs: 40000 });
            out.modelStatus = 200;
          } catch (error) {
            if (!picked || !(error instanceof AgentError)) throw error;
            out.modelStatus = error.code;
            out.modelError = String(error.message).slice(0, 220);
          }
          out.modelUsed = id;
          out.modelMs = now() - began;
        }
        return done(200, out);
      }

      if (action === 'dbcheck') {
        return done(200, await dbImpl({ env }));
      }

      if (action === 'dbwho') {
        return done(200, await dbWhoImpl({ env }));
      }

      // The BSS starts a run for a user's held stock, then calls advance until it says completed; every step is saved in the database by this agent.
      if (action === 'run') return done(200, { ok: true, ...(await runImpl.start({ env, userId: body.userId, ticker: body.ticker, idempotencyKey: body.idempotencyKey, discover: body.discover === true })) });
      if (action === 'advance') return done(200, await runImpl.advance({ env, runId: body.runId, fetchImpl, token, startedAt: started }));
      if (action === 'status') return done(200, { ok: true, ...(await runImpl.status({ env, runId: body.runId })) });

      // The BSS timer (every 3 hours): Google News research of every held stock, saved as shared unverified evidence. No model call.
      if (action === 'research') return done(200, await researchImpl({ env, fetchImpl, startedAt: started }));

      // A bank line held for review against the stored transactions it may copy: the model says same, different or unsure (a suggestion; the BSS shows it and the user decides). Nothing is stored here.
      if (action === 'judge_match') return done(200, await judgeMatch({ body, fetchImpl, token, startedAt: started, env }));

      // AI Life: a plan worded from the user's own totals (no names, accounts or payees); every step names a finding and every rupee figure in it was sent. Nothing is stored here.
      if (action === 'life_plan') return done(200, await makeLifePlan({ body, fetchImpl, token, startedAt: started, env }));

      // AI Discover 2: one research agent on one share (d2_agent) and the portfolio manager's ranking (d2_rank). The BSS sends every figure; nothing is read or stored here.
      if (action === 'd2_agent') return done(200, await d2Agent({ body, fetchImpl, token, startedAt: started, env }));
      if (action === 'd2_rank') return done(200, await d2Rank({ body, fetchImpl, token, startedAt: started, env }));

      // Order Blocks: one share's candles and setup in; the verdict, the indicators the model relied on (values computed here) and its rationale out. Nothing is read or stored here.
      if (action === 'ob_verify') return done(200, await verifyOrderBlock({ body, fetchImpl, token, startedAt: started, env }));

      // Video ideas: the week's personal-finance headlines, Google's trending searches, the watched videos the BSS sends (public figures, never its YouTube key) and the money dates ahead
      // as topics for explainer videos; every idea names what it came from and how much it is in the news. Nothing is read or stored here.
      if (action === 'video_ideas') return done(200, await videoIdeas({ body, fetchImpl, token, startedAt: started, env }));

      // One step of a saved run asked again with today's prompts and models; nothing is saved. For checking a change on real data.
      if (action === 'replay') return done(200, await runImpl.replay({ env, runId: body.runId, step: body.step, preferNext: body.preferNext === true, onlyModel: FREE_MODELS.includes(body.onlyModel) ? body.onlyModel : '', fetchImpl, token, startedAt: started }));

      // The BSS sends the text of one statement (personal details already hidden) and gets back the model's JSON answer: transactions and headline figures. Nothing is stored here.
      if (action === 'extract_statement') {
        return done(200, await extractStatement({ text: body.text, fetchImpl, token, startedAt: started }));
      }

      if (action === 'pack') {
        const ticker = typeof body.ticker === 'string' ? body.ticker : '';
        if (!/^[A-Za-z0-9&-]{1,30}$/.test(ticker)) return done(400, { ok: false, code: 'BAD_REQUEST' });
        const pack = await packImpl({ env, ticker });
        if (!pack) return done(404, { ok: false, code: 'NOT_FOUND' });
        if (body.full === true) return done(200, { ok: true, pack });
        const counts = {};
        for (const source of pack.sources) counts[source.source_type] = (counts[source.source_type] || 0) + 1;
        return done(200, { ok: true, ticker: pack.instrument.ticker, name: pack.instrument.name, assetType: pack.asset_type, actionGate: pack.action_gate, missing: pack.missing_evidence_types, verified: pack.verified_evidence_types, sources: counts, prices: pack.prices.map((p) => p.status) });
      }

      if (action === 'step') {
        const step = body.step;
        // The pack comes in the BSS's own request (pushed) or, when the BSS is reachable from here, is pulled with the run token.
        const pushed = body.pack && typeof body.pack === 'object' && !Array.isArray(body.pack) ? body.pack : null;
        const tokenOk = typeof body.runToken === 'string' && body.runToken.length >= 8 && body.runToken.length <= 2000;
        if (!Number.isInteger(step) || step < 0 || step >= TOTAL_STEPS || (!pushed && !tokenOk)) return done(400, { ok: false, code: 'BAD_REQUEST' });
        record.mode = pushed ? 'push' : 'pull';
        const data = pushed || (await fetchPack({ fetchImpl, baseUrl: env.WEALTH_BSS_URL, runToken: body.runToken }));
        const pack = validatePack(data, step);
        const answer = await runStep({ pack, step, fetchImpl, token, startedAt: started, models: modelOrder({ env }) });
        return done(200, answer);
      }

      if (action === 'selftest') {
        const step = Number.isInteger(body.step) && body.step >= 0 && body.step < TOTAL_STEPS ? body.step : 0;
        const pack = validatePack(samplePack(step, samplePrior(step)), step);
        const answer = await runStep({ pack, step, fetchImpl, token, startedAt: started, models: modelOrder({ env }) });
        return done(200, { ok: true, step, speaker: answer.speaker, parseValid: answer.parseValid, summaryFallback: answer.summaryFallback, position: answer.position, droppedEvidenceRefs: answer.droppedEvidenceRefs,
          decision: answer.decision, confidence: answer.confidence, messageWords: String(answer.message).split(/\s+/).length, summary: answer.summary, model: answer.model, usage: answer.usage });
      }

      return done(400, { ok: false, code: 'BAD_REQUEST' });
    } catch (error) {
      if (error instanceof AgentError) {
        const retry = error.retryAfterMs ? { 'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)) } : {};
        return done(HTTP[error.code] || 500, { ok: false, code: error.code, ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}) }, retry, error.detail);
      }
      return done(500, { ok: false, code: 'INTERNAL' });
    }
  };
}
