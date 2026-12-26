// The debate run engine: creates a run for a held stock and advances it one step per call, saving into the advisor tables of the database the BSS uses. A run keeps all its state in the database
// (runs.next_step, runs.progress_json, run_jobs), so a call that stops half way is picked up again by the next one and nothing is done twice (messages are unique per run and step).
import { createHash } from 'node:crypto';

import { getPool } from './db.js';
import { ANALYST_STEPS, CIO_STEP, DEBATE_SEQUENCE, FINAL_STEPS, TOTAL_STEPS } from './debate.js';
import { buildPack } from './evidence.js';
import { validatePack } from './pack.js';
import { AgentError, modelInfo, modelOrder } from './model.js';
import { savePredictions } from './predictions.js';
import { runStep } from './step.js';
import { MAX_REJECTED, tally, votesText } from './votes.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKER = /^[A-Za-z0-9&-]{1,30}$/;
const KEY = /^[A-Za-z0-9_-]{8,100}$/;
// Gap between two model calls across all runs; was 13 s, cut to 4 s on 2026-12-10 (a free-model answer takes about 3 s; a 429 still waits).
export const PAUSE_MS = 4000;

const HOLDING_SQL = "SELECT i.id, i.symbol FROM wealth_instruments i WHERE i.asset_class = 'indian_equity' AND upper(i.symbol) = upper($1) AND EXISTS ("
  + "SELECT 1 FROM wealth_holdings h JOIN wealth_accounts a ON a.id = h.account_id WHERE h.instrument_id = i.id AND h.status = 'active' AND a.user_id = $2) LIMIT 1";
// AI Discover: a share nobody has to hold, but only one the BSS search has picked (its row in the discovery list is not waiting).
const DISCOVER_SQL = "SELECT i.id, i.symbol FROM wealth_instruments i WHERE i.asset_class = 'indian_equity' AND upper(i.symbol) = upper($1) AND EXISTS ("
  + "SELECT 1 FROM wealth_discovery_universe u WHERE u.symbol = upper($1) AND u.status <> 'waiting') LIMIT 1";
// The run key of an AI Discover run starts with this; such a run saves no predictions, because the prices of a share nobody holds are not kept up afterwards.
const DISCOVER_KEY = 'discover:';
// The most AI Discover runs of one share in a day; the search itself asks for one, a share put back in the queue by hand for another.
const DISCOVER_RUNS_A_DAY = 10;
const FINISHED = ['completed', 'failed', 'partially_completed'];
const MESSAGE_COLUMNS = 'id, sequence_no, round_no, speaker, agent_key, message_type, content, summary, metadata, evidence_refs, created_at';

const istDay = (now) => new Date(now + 5.5 * 3_600_000).toISOString().slice(0, 10);

async function transaction(db, work) {
  if (typeof db.connect !== 'function') return work(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Creates the run of this user's held stock (one per stock and day unless an idempotency key says otherwise) and its job. A failed or partly done run is put back in the queue; a completed one is returned as it is.
// discover = true is AI Discover: the stock need not be held, it must be one the BSS search has picked; the user is then only the owner of the run. A share examined again on the same day gets a new
// run with today's evidence: its finished run is never handed back as the new answer. One still going is.
export async function startRun({ db, userId, ticker, idempotencyKey = '', discover = false, now = Date.now() }) {
  if (!UUID.test(String(userId || ''))) throw new AgentError('BAD_REQUEST', 'A valid user is required.');
  if (!TICKER.test(String(ticker || ''))) throw new AgentError('BAD_REQUEST', 'A valid ticker is required.');
  if (idempotencyKey && !KEY.test(String(idempotencyKey))) throw new AgentError('BAD_REQUEST', 'The idempotency key is not valid.');
  const symbol = String(ticker).toUpperCase();
  if (discover) {
    const picked = (await db.query(DISCOVER_SQL, [symbol])).rows[0];
    if (!picked) throw new AgentError('NOT_FOUND', 'That stock is not being examined by AI Discover.');
  } else {
    const held = (await db.query(HOLDING_SQL, [symbol, userId])).rows[0];
    if (!held) throw new AgentError('NOT_HELD', 'That stock is not an active holding of this user.');
  }
  const runKey = idempotencyKey ? 'debate:' + symbol + ':' + idempotencyKey : (discover ? DISCOVER_KEY : '') + symbol + ':' + istDay(now) + ':d' + TOTAL_STEPS;
  const key = idempotencyKey || istDay(now);
  const create = async (rowKey) => {
    const inserted = (await db.query(
      "INSERT INTO wealth_stock_advisor_runs (user_id, run_key, status, agent_count, ticker, stock_name, asset_type, idempotency_key, total_steps, next_step, progress_json) VALUES ($1, $2, 'queued', 9, $3, $3, 'indian_equity', $4, " + TOTAL_STEPS + ", 0, '{}'::jsonb) "
      + 'ON CONFLICT (user_id, run_key) DO NOTHING RETURNING id, status, next_step',
      [userId, rowKey, symbol, key],
    )).rows[0];
    return { inserted, run: inserted || (await db.query('SELECT id, status, next_step FROM wealth_stock_advisor_runs WHERE user_id = $1 AND run_key = $2', [userId, rowKey])).rows[0] };
  };
  let { inserted, run } = await create(runKey);
  if (discover && !idempotencyKey) {
    for (let nth = 2; !inserted && FINISHED.includes(run?.status); nth++) {
      if (nth > DISCOVER_RUNS_A_DAY) throw new AgentError('BAD_REQUEST', 'That stock was examined too often today.');
      ({ inserted, run } = await create(runKey + ':' + nth));
    }
  }
  if (!run) throw new AgentError('INTERNAL', 'The run could not be created.');
  await db.query(
    "INSERT INTO wealth_stock_advisor_run_jobs (run_id, stage, status, step_no, step_attempts, max_attempts, idempotency_key, payload) VALUES ($1, 'debate', 'pending', $4, 0, 3, $2, $3::jsonb) ON CONFLICT (run_id, stage) DO NOTHING",
    [run.id, 'debate:' + run.id, JSON.stringify({ ticker: symbol }), run.next_step],
  );
  if (run.status === 'failed' || run.status === 'partially_completed') {
    await db.query("UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', step_attempts = 0, available_at = now(), last_error = NULL, locked_at = NULL, updated_at = now() WHERE run_id = $1 AND stage = 'debate' AND status = 'failed'", [run.id]);
    await db.query("UPDATE wealth_stock_advisor_runs SET status = 'running', last_error = NULL, updated_at = now() WHERE id = $1", [run.id]);
  }
  return { runId: run.id, created: Boolean(inserted), status: run.status === 'failed' || run.status === 'partially_completed' ? 'running' : run.status, nextStep: run.next_step, totalSteps: TOTAL_STEPS };
}

export async function runStatus({ db, runId }) {
  if (!UUID.test(String(runId || ''))) throw new AgentError('BAD_REQUEST', 'A valid run is required.');
  const run = (await db.query('SELECT id, user_id, ticker, stock_name, asset_type, status, next_step, total_steps, last_completed_speaker, last_error, updated_at FROM wealth_stock_advisor_runs WHERE id = $1', [runId])).rows[0];
  if (!run) throw new AgentError('RUN_NOT_FOUND', 'No such run.');
  const job = (await db.query("SELECT status, step_no, step_attempts, max_attempts, available_at FROM wealth_stock_advisor_run_jobs WHERE run_id = $1 AND stage = 'debate'", [runId])).rows[0] || null;
  const messages = (await db.query('SELECT sequence_no, speaker, message_type, summary FROM wealth_stock_advisor_messages WHERE run_id = $1 ORDER BY sequence_no', [runId])).rows;
  return { run, job, messages };
}

// The web items the analysts found so far, from the research messages saved earlier in this run; a link found twice is kept once.
function webFrom(rows) {
  const seen = new Set();
  return rows.flatMap((row) => (Array.isArray(row.metadata?.web_results) ? row.metadata.web_results : [])).filter((item) => {
    const key = item.url || item.title;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Every search already made in this run, also the ones that found nothing.
function queriesFrom(rows) {
  return [...new Set(rows.flatMap((row) => (Array.isArray(row.metadata?.web_queries) ? row.metadata.web_queries : [])))];
}

// One step of a saved run asked again from the model, with the evidence and the earlier messages the run really had. Nothing is saved: it shows what the prompts and models do now on real data.
export async function replayStep({ db, runId, step, fetchImpl, token, startedAt = Date.now(), env = process.env, preferNext = false, onlyModel = '' }) {
  if (!UUID.test(String(runId || ''))) throw new AgentError('BAD_REQUEST', 'A valid run is required.');
  if (!Number.isInteger(step) || step < 0 || step >= TOTAL_STEPS) throw new AgentError('BAD_REQUEST', 'A valid step is required.');
  const run = (await db.query('SELECT id, ticker, stock_name, asset_type, progress_json FROM wealth_stock_advisor_runs WHERE id = $1', [runId])).rows[0];
  if (!run) throw new AgentError('RUN_NOT_FOUND', 'No such run.');
  const evidence = run.progress_json && typeof run.progress_json === 'object' ? run.progress_json.evidence_package : null;
  if (!evidence) throw new AgentError('BAD_REQUEST', 'That run has no evidence snapshot.');
  const prior = (await db.query('SELECT ' + MESSAGE_COLUMNS + ' FROM wealth_stock_advisor_messages WHERE run_id = $1 AND sequence_no < $2 ORDER BY sequence_no', [runId, step])).rows;
  const pack = { ...validatePack({ step, ticker: run.ticker, name: run.stock_name || run.ticker, assetType: run.asset_type || evidence.asset_type, evidence, prior: priorFrom(prior) }, step), web: webFrom(prior), webQueries: queriesFrom(prior) };
  const answer = await runStep({ pack, step, fetchImpl, token, startedAt, models: onlyModel ? [onlyModel] : modelOrder({ env, preferNext }) });
  return {
    ok: true, step, speaker: answer.speaker, messageType: answer.messageType, model: answer.model, modelsTried: answer.modelsTried || [], modelsTriedWhy: answer.modelsTriedWhy || [], position: answer.position ?? answer.decision ?? null, parseValid: answer.parseValid,
    summaryTrimmed: Boolean(answer.summaryTrimmed), summaryFallback: Boolean(answer.summaryFallback), copyShare: answer.copyShare ?? 0, copyRetryUsed: Boolean(answer.copyRetryUsed), keyEvidence: answer.keyEvidence,
    droppedEvidenceRefs: answer.droppedEvidenceRefs, summary: answer.summary, message: answer.message, queries: answer.web?.queries, found: answer.web?.results.length, repeatsDropped: answer.web?.repeatsDropped, usage: answer.usage,
  };
}

function priorFrom(rows) {
  return rows.map((row) => ({ sequence_no: row.sequence_no, round_no: row.round_no, speaker: row.speaker, agent_key: row.agent_key, content: row.content }));
}

// One call, one step. Returns what happened; the caller (the BSS timer) calls again after retryAfterMs while status is running.
export async function advanceRun({ db, runId, fetchImpl, token, now = Date.now(), startedAt = Date.now(), env = process.env }) {
  if (!UUID.test(String(runId || ''))) throw new AgentError('BAD_REQUEST', 'A valid run is required.');
  const run = (await db.query('SELECT id, user_id, ticker, stock_name, asset_type, status, progress_json, run_key FROM wealth_stock_advisor_runs WHERE id = $1', [runId])).rows[0];
  if (!run) throw new AgentError('RUN_NOT_FOUND', 'No such run.');
  if (run.status === 'completed') return { ok: true, status: 'completed', done: true };

  // One free-model call at a time across all runs: wait until the last one is far enough back.
  const last = (await db.query("SELECT max(completed_at) AS at FROM wealth_stock_advisor_agent_outputs WHERE status = 'completed' AND provider IS DISTINCT FROM 'evidence-gate'")).rows[0]?.at;
  const waitMs = last ? PAUSE_MS - (now - new Date(last).getTime()) : 0;
  if (waitMs > 0) return { ok: true, status: 'running', waiting: true, retryAfterMs: waitMs };

  const claimed = (await db.query(
    "UPDATE wealth_stock_advisor_run_jobs SET status = 'running', locked_at = now(), attempts = attempts + 1, step_attempts = step_attempts + 1, updated_at = now() WHERE id = (SELECT id FROM wealth_stock_advisor_run_jobs "
    + "WHERE run_id = $1 AND stage = 'debate' AND available_at <= now() AND step_no < " + TOTAL_STEPS + " AND step_attempts < max_attempts AND (status = 'pending' OR (status = 'running' AND locked_at < now() - interval '90 seconds')) "
    + 'ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id, step_no, step_attempts, max_attempts', [runId],
  )).rows[0];
  if (!claimed) {
    const job = (await db.query("SELECT status, available_at FROM wealth_stock_advisor_run_jobs WHERE run_id = $1 AND stage = 'debate'", [runId])).rows[0];
    const wait = job?.available_at ? Math.max(0, new Date(job.available_at).getTime() - now) : 0;
    return { ok: true, status: job?.status === 'failed' ? 'failed' : 'running', idle: true, retryAfterMs: wait || 5000 };
  }
  const step = Number(claimed.step_no);
  try {
    return await doStep({ db, run, job: claimed, step, fetchImpl, token, startedAt, env });
  } catch (error) {
    // The last try for a further vote failed: the votes already given decide, so a finished debate is not lost.
    if (step === CIO_STEP && error?.code !== 'AI_DEFERRED' && Number(claimed.step_attempts) >= Number(claimed.max_attempts) && votesOf(run).votes.length) {
      return doStep({ db, run, job: claimed, step, fetchImpl, token, startedAt, env, closing: true }).catch((again) => failStep({ db, run, job: claimed, error: again }));
    }
    return failStep({ db, run, job: claimed, error });
  }
}

// The CIO answers given so far in this run (see holdForVote).
function votesOf(run) {
  const kept = run.progress_json && typeof run.progress_json === 'object' ? run.progress_json.cio_votes : null;
  return { votes: Array.isArray(kept?.votes) ? kept.votes : [], rejected: Number(kept?.rejected) || 0, web: kept?.web || null };
}

async function doStep({ db, run, job, step, fetchImpl, token, startedAt, env, closing = false }) {
  const plan = DEBATE_SEQUENCE[step];
  if (!plan) throw new AgentError('INTERNAL', 'The run is past its last step.');
  const prior = (await db.query('SELECT ' + MESSAGE_COLUMNS + ' FROM wealth_stock_advisor_messages WHERE run_id = $1 ORDER BY sequence_no', [run.id])).rows;
  let evidence = run.progress_json && typeof run.progress_json === 'object' ? run.progress_json.evidence_package : null;
  const existing = prior.find((row) => row.metadata?.idempotency_key === 'debate:' + run.id + ':' + step);
  if (existing) return finish({ db, run, job, step, plan, message: existing, cio: null, evidence });

  if (!evidence) {
    if (step !== 0) throw new AgentError('BAD_REQUEST', 'The evidence snapshot is missing; the run must start again from its first step.');
    evidence = await buildPack(db, run.ticker);
    if (!evidence) throw new AgentError('NOT_FOUND', 'The stock is not in the instruments table.');
    evidence.package_hash = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    await db.query("UPDATE wealth_stock_advisor_runs SET progress_json = jsonb_set(coalesce(progress_json, '{}'::jsonb), '{evidence_package}', $2::jsonb, true), stock_name = $3, asset_type = $4, updated_at = now() WHERE id = $1",
      [run.id, JSON.stringify(evidence), evidence.instrument.name, evidence.asset_type]);
    run = { ...run, stock_name: evidence.instrument.name, asset_type: evidence.asset_type };
  }
  const pack = { ...validatePack({ step, ticker: run.ticker, name: run.stock_name || run.ticker, assetType: run.asset_type || evidence.asset_type, evidence, prior: step === 0 ? [] : priorFrom(prior) }, step), web: webFrom(prior), webQueries: queriesFrom(prior) };
  // What the CIO named as missing on its first answer, when it asked for more data (see holdForGapSearch): this time it is searched for and the CIO is asked again.
  const gap = step === CIO_STEP && run.progress_json && typeof run.progress_json === 'object' ? run.progress_json.cio_gap || null : null;
  const asked = votesOf(run);
  if (gap) pack.gap = { ...gap, web: asked.web };
  // A second attempt at a step starts with the next model: the first one has just failed on it.
  let answer = closing ? tally(asked.votes, { closing }).answer : await runStep({ pack, step, fetchImpl, token, startedAt, models: modelOrder({ env, preferNext: Number(job.step_attempts) >= 2 }), again: Number(job.step_attempts) >= 2 || asked.votes.length + asked.rejected > 0 });
  const savedStep = answer.skippedDebate ? CIO_STEP : step;
  const savedPlan = DEBATE_SEQUENCE[savedStep];
  // DATA REQUIRED with a ready evidence gate is not taken as the result the first time: the run keeps what was named as missing and the step is asked again after a search for it.
  if (savedStep === CIO_STEP && !answer.skippedDebate && !gap && !asked.votes.length && answer.decision === 'DATA REQUIRED' && evidence.action_gate === 'EVIDENCE_READY') {
    return holdForGapSearch({ db, run, job, step, plan: savedPlan, answer });
  }
  let votes = asked.votes;
  if (savedStep === CIO_STEP && !answer.skippedDebate && !closing) {
    const web = answer.web || asked.web;
    if (answer.contradiction && asked.rejected < MAX_REJECTED) return holdForVote({ db, run, job, step, plan: savedPlan, answer, asked: { votes, rejected: asked.rejected + 1, web } });
    votes = [...votes, { decision: answer.decision, answer }];
    const result = tally(votes);
    if (!result.done) return holdForVote({ db, run, job, step, plan: savedPlan, answer, asked: { votes, rejected: asked.rejected, web } });
    answer = { ...result.answer, usage: answer.usage };
  }
  if (votes.length > 1 && !answer.notSure) answer = { ...answer, summary: answer.summary + ' Asked ' + votes.length + ' times: ' + votesText(votes) + '.' };
  const key = 'debate:' + run.id + ':' + savedStep;
  const meta = {
    model: answer.model, provider: answer.provider, finish_reason: answer.finishReason,
    usage: { prompt_tokens: answer.usage.promptTokens, completion_tokens: answer.usage.completionTokens, total_tokens: answer.usage.totalTokens },
    parse_valid: answer.parseValid, summary_retry_used: answer.summaryRetryUsed, summary_fallback: answer.summaryFallback, summary_trimmed: Boolean(answer.summaryTrimmed),
    copied_share: answer.copyShare ?? 0, copy_retry_used: Boolean(answer.copyRetryUsed), models_tried: answer.modelsTried || [], no_model: Boolean(answer.skippedDebate), skipped_debate: Boolean(answer.skippedDebate),
    key_evidence: answer.keyEvidence, main_risk: answer.mainRisk || answer.biggestRisk || 'Not separately stated in the model response.',
    current_position: savedStep === CIO_STEP ? answer.decision : answer.position, opponent_argument_challenged: answer.opponentArgumentChallenged || '',
    missing_evidence: answer.missingEvidence || evidence.missing_evidence_types, change_conditions: answer.changeConditions || [], confidence: answer.confidence ?? null,
    evidence_gate: evidence.action_gate, missing_evidence_types: evidence.missing_evidence_types, evidence_refs: evidence.evidence_refs, evidence_package_hash: evidence.package_hash, idempotency_key: key,
    ...(answer.web ? { web_queries: answer.web.queries, web_goal: answer.web.goal, web_results: answer.web.results, web_failed: answer.web.failed, web_repeats_dropped: answer.web.repeatsDropped || 0 } : {}), web_items_total: pack.web.length + (answer.gapSearch ? answer.web.results.length : 0),
    ...(answer.gapSearch ? { gap_search: true, gap_missing: gap?.missing || [] } : {}),
    ...(savedStep === CIO_STEP && !answer.skippedDebate ? { unsupported_claims: answer.unsupportedClaims || [], figure_retry_used: Boolean(answer.figureRetryUsed) } : {}),
    ...(votes.length ? { votes: votes.map((vote) => vote.decision), votes_rejected: asked.rejected, not_sure: Boolean(answer.notSure) } : {}),
  };
  const speaker = answer.skippedDebate ? 'Chief Investment Officer · Evidence check (no AI model used)' : savedPlan.speaker + ' · ' + modelInfo(answer.model).label;
  const agentKey = answer.skippedDebate ? 'cio-evidence-gate' : savedPlan.side + '-' + modelInfo(answer.model).key;
  const message = await transaction(db, async (tx) => {
    await tx.query(
      'INSERT INTO wealth_stock_advisor_messages (run_id, sequence_no, round_no, speaker, agent_key, message_type, content, summary, metadata, ticker, asset_type, evidence_refs, idempotency_key, created_at) '
      + 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13, now()) ON CONFLICT DO NOTHING',
      [run.id, savedStep, savedPlan.round, speaker, agentKey, savedPlan.type, answer.content, answer.summary, JSON.stringify(meta), run.ticker, run.asset_type, JSON.stringify(evidence.evidence_refs), key],
    );
    await tx.query(
      "INSERT INTO wealth_stock_advisor_agent_outputs (run_id, ticker, agent_key, stage, round_no, provider, model, status, output, input_hash, prompt_tokens, completion_tokens, started_at, completed_at) "
      + "VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8::jsonb, $9, $10, $11, now(), now())",
      [run.id, run.ticker, agentKey, savedPlan.type, savedPlan.round, answer.provider, answer.model, JSON.stringify({ summary: answer.summary, metadata: meta }), savedStep + ':' + run.ticker, answer.usage.promptTokens, answer.usage.completionTokens],
    );
    return (await tx.query('SELECT ' + MESSAGE_COLUMNS + ' FROM wealth_stock_advisor_messages WHERE run_id = $1 AND sequence_no = $2', [run.id, savedStep])).rows[0];
  });
  if (!message) throw new AgentError('INTERNAL', 'The message could not be saved.');
  const cio = savedStep === CIO_STEP ? { decision: answer.decision, summary: answer.summary, mainReason: answer.mainReason, biggestRisk: answer.biggestRisk, downsideScenario: answer.downsideScenario || '', missingEvidence: answer.missingEvidence, changeConditions: answer.changeConditions, confidence: answer.confidence ?? null, buyPrice: answer.buyPrice ?? null, allocationPct: answer.allocationPct ?? null, sellPrice: answer.sellPrice ?? null, votes: votes.map((vote) => vote.decision), evidenceGate: evidence.action_gate } : null;
  return finish({ db, run, job, step: savedStep, plan: savedPlan, message, cio, evidence });
}

// The CIO asked for more data although the evidence gate is ready. That answer is not the result: what it named as missing is kept with the run and the same step is left to be asked
// again, when the agent first searches for it. Once only: a second DATA REQUIRED is saved as the result. The call is recorded, so the pause between model calls counts it.
async function holdForGapSearch({ db, run, job, step, plan, answer }) {
  const gap = { missing: (Array.isArray(answer.missingEvidence) ? answer.missingEvidence : []).map(String).slice(0, 6), first_summary: String(answer.summary || '').slice(0, 900) };
  await transaction(db, async (tx) => {
    await tx.query("UPDATE wealth_stock_advisor_runs SET progress_json = jsonb_set(coalesce(progress_json, '{}'::jsonb), '{cio_gap}', $2::jsonb, true), status = 'running', updated_at = now(), last_error = NULL WHERE id = $1",
      [run.id, JSON.stringify(gap)]);
    await tx.query(
      "INSERT INTO wealth_stock_advisor_agent_outputs (run_id, ticker, agent_key, stage, round_no, provider, model, status, output, input_hash, prompt_tokens, completion_tokens, started_at, completed_at) "
      + "VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8::jsonb, $9, $10, $11, now(), now())",
      [run.id, run.ticker, 'cio-gap-request', 'cio_gap_request', plan.round, answer.provider, answer.model, JSON.stringify({ summary: answer.summary, missing: gap.missing }), step + ':' + run.ticker + ':gap', answer.usage.promptTokens, answer.usage.completionTokens],
    );
    await tx.query("UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', locked_at = NULL, step_no = $2, step_attempts = 0, available_at = now(), updated_at = now(), last_error = NULL WHERE id = $1", [job.id, step]);
  });
  return { ok: true, status: 'running', step, nextStep: step, gapSearch: true, missing: gap.missing, retryAfterMs: PAUSE_MS };
}

// The CIO is asked again on the same evidence until two answers agree (votes.js). What it said so far is kept with the run and the same step is left to be asked again; every call is recorded,
// so the pause between model calls counts it. An answer that contradicts itself is recorded and not counted.
async function holdForVote({ db, run, job, step, plan, answer, asked }) {
  await transaction(db, async (tx) => {
    await tx.query("UPDATE wealth_stock_advisor_runs SET progress_json = jsonb_set(coalesce(progress_json, '{}'::jsonb), '{cio_votes}', $2::jsonb, true), status = 'running', updated_at = now(), last_error = NULL WHERE id = $1",
      [run.id, JSON.stringify(asked)]);
    await tx.query(
      "INSERT INTO wealth_stock_advisor_agent_outputs (run_id, ticker, agent_key, stage, round_no, provider, model, status, output, input_hash, prompt_tokens, completion_tokens, started_at, completed_at) "
      + "VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8::jsonb, $9, $10, $11, now(), now())",
      [run.id, run.ticker, 'cio-vote', 'cio_vote', plan.round, answer.provider, answer.model, JSON.stringify({ decision: answer.decision, summary: answer.summary, contradiction: answer.contradiction || null }), step + ':' + run.ticker + ':vote' + (asked.votes.length + asked.rejected), answer.usage.promptTokens, answer.usage.completionTokens],
    );
    await tx.query("UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', locked_at = NULL, step_no = $2, step_attempts = 0, available_at = now(), updated_at = now(), last_error = NULL WHERE id = $1", [job.id, step]);
  });
  return { ok: true, status: 'running', step, nextStep: step, votes: asked.votes.map((vote) => vote.decision), rejected: asked.rejected, retryAfterMs: PAUSE_MS };
}

// After a saved step: the run moves on; steps 6 and 7 write the Bull and Bear case; the CIO step writes the report, saves one prediction per horizon (BUY/HOLD/SELL only) and completes the run.
async function finish({ db, run, job, step, plan, message, cio, evidence }) {
  const next = step + 1;
  const meta = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  let predictionsSaved = 0;
  await transaction(db, async (tx) => {
    await tx.query("UPDATE wealth_stock_advisor_runs SET next_step = $2, last_completed_round = $3, last_completed_speaker = $4, status = 'running', updated_at = now(), last_error = NULL WHERE id = $1", [run.id, next, plan.round, plan.speaker]);
    if (step === FINAL_STEPS.bull || step === FINAL_STEPS.bear) {
      const side = step === FINAL_STEPS.bull ? 'bull' : 'bear';
      await tx.query(
        "INSERT INTO wealth_stock_advisor_bull_bear_cases (run_id, ticker, stock_name, exchange, side, agent_key, agent_name, thesis, key_points, confidence, verdict) VALUES ($1, $2, $3, 'NSE', $4, $5, $6, $7, $8::jsonb, $9, $10) "
        + 'ON CONFLICT (run_id, ticker, side, agent_key) DO UPDATE SET thesis = EXCLUDED.thesis, key_points = EXCLUDED.key_points, confidence = EXCLUDED.confidence, verdict = EXCLUDED.verdict, updated_at = now()',
        [run.id, run.ticker, run.stock_name || run.ticker, side, message.agent_key, message.speaker, message.summary, JSON.stringify(Array.isArray(meta.key_evidence) ? meta.key_evidence : []),
          Number.isFinite(Number(meta.confidence)) && meta.confidence !== null ? Number(meta.confidence) : null, String(meta.current_position || 'DATA REQUIRED')],
      );
    }
    if (next === TOTAL_STEPS) {
      const summary = String(cio?.summary || message.summary || 'The CIO could not provide a validated conclusion. DATA REQUIRED: review missing evidence before acting.');
      const decision = cio?.decision || meta.current_position || 'DATA REQUIRED';
      const reportJson = {
        summary, decision,
        recommendations: [{ ticker: run.ticker, symbol: run.ticker, company: run.stock_name, asset_type: run.asset_type, action: decision, reason: cio?.mainReason || summary, risk: cio?.biggestRisk || 'Not stated', confidence: cio?.confidence ?? null }],
        cio: { decision, main_reason: cio?.mainReason || '', biggest_risk: cio?.biggestRisk || '', downside_scenario: cio?.downsideScenario || '', missing_evidence: cio?.missingEvidence || [], change_conditions: cio?.changeConditions || [], confidence: cio?.confidence ?? null, buy_price: cio?.buyPrice ?? null, allocation_pct: cio?.allocationPct ?? null, sell_price: cio?.sellPrice ?? null, votes: cio?.votes || meta.votes || [], not_sure: Boolean(meta.not_sure) },
        debate: { rounds: DEBATE_SEQUENCE[CIO_STEP].round - 1, analyst_messages: meta.skipped_debate ? 0 : ANALYST_STEPS, web_items: Number(meta.web_items_total) || 0, gap_search: Boolean(meta.gap_search), complete: true }, evidence_gate: cio?.evidenceGate || meta.evidence_gate || 'DATA_REQUIRED',
      };
      await tx.query(
        'INSERT INTO wealth_stock_advisor_reports (user_id, run_id, run_at, report_text, report_json) VALUES ($1, $2, clock_timestamp(), $3, $4::jsonb) '
        + 'ON CONFLICT (run_id) WHERE run_id IS NOT NULL DO UPDATE SET run_at = EXCLUDED.run_at, report_text = EXCLUDED.report_text, report_json = EXCLUDED.report_json',
        [run.user_id, run.id, summary, JSON.stringify(reportJson)],
      );
      predictionsSaved = String(run.run_key || '').startsWith(DISCOVER_KEY) || meta.not_sure ? 0 : await savePredictions({ tx, runId: run.id, ticker: run.ticker, decision, mainReason: message.summary, price: evidence?.prices?.[0] });
      await tx.query("UPDATE wealth_stock_advisor_runs SET status = 'completed', next_step = " + TOTAL_STEPS + ", progress_json = coalesce(progress_json, '{}'::jsonb) - 'cio_votes', updated_at = now(), last_error = NULL WHERE id = $1", [run.id]);
      await tx.query("UPDATE wealth_stock_advisor_run_jobs SET status = 'completed', locked_at = NULL, completed_at = now(), step_no = " + TOTAL_STEPS + ", step_attempts = 0, last_error = NULL, updated_at = now() WHERE id = $1", [job.id]);
    } else {
      await tx.query("UPDATE wealth_stock_advisor_run_jobs SET status = 'pending', locked_at = NULL, step_no = $2, step_attempts = 0, available_at = now(), updated_at = now(), last_error = NULL WHERE id = $1", [job.id, next]);
    }
  });
  return next === TOTAL_STEPS
    ? { ok: true, status: 'completed', done: true, step, decision: cio?.decision || meta.current_position || null, predictionsSaved }
    : { ok: true, status: 'running', step, nextStep: next, retryAfterMs: meta.no_model ? 0 : PAUSE_MS };
}

// A step that failed: a model slot that is busy waits without using an attempt; anything else is retried with growing pauses until the attempts are used, then the run is marked failed or partly done.
async function failStep({ db, run, job, error }) {
  const deferred = error?.code === 'AI_DEFERRED';
  const exhausted = !deferred && Number(job.step_attempts) >= Number(job.max_attempts);
  const delay = deferred ? Math.min(30000, Math.max(1000, Number(error.retryAfterMs) || PAUSE_MS)) : Math.min(60000, Math.max(1000, Number(error?.retryAfterMs) || 2 ** Math.max(0, Number(job.step_attempts) - 1) * 3000));
  const count = Number((await db.query('SELECT count(*)::int AS n FROM wealth_stock_advisor_messages WHERE run_id = $1', [run.id])).rows[0]?.n || 0);
  const finalStatus = count > 0 ? 'partially_completed' : 'failed';
  const text = deferred ? null : String(error?.code || 'ERROR') + ': ' + String(error?.message || error).slice(0, 400);
  await db.query(
    "UPDATE wealth_stock_advisor_run_jobs SET status = $2, step_attempts = CASE WHEN $5 THEN GREATEST(step_attempts - 1, 0) ELSE step_attempts END, locked_at = NULL, available_at = now() + ($3::text || ' milliseconds')::interval, last_error = $4, updated_at = now() WHERE id = $1",
    [job.id, exhausted ? 'failed' : 'pending', delay, text, deferred],
  );
  await db.query('UPDATE wealth_stock_advisor_runs SET status = $2, last_error = $3, updated_at = now() WHERE id = $1', [run.id, exhausted ? finalStatus : 'running', text]);
  return { ok: false, status: exhausted ? finalStatus : deferred ? 'queued' : 'retrying', code: error?.code || 'INTERNAL', retryAfterMs: exhausted ? 0 : delay };
}

export async function startRunFromDatabase({ env = process.env, ...args } = {}) {
  return startRun({ db: await getPool({ env }), ...args });
}
export async function advanceRunFromDatabase({ env = process.env, ...args } = {}) {
  return advanceRun({ db: await getPool({ env }), env, ...args });
}
export async function replayStepFromDatabase({ env = process.env, ...args } = {}) {
  return replayStep({ db: await getPool({ env }), env, ...args });
}
export async function runStatusFromDatabase({ env = process.env, ...args } = {}) {
  return runStatus({ db: await getPool({ env }), ...args });
}
