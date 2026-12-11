# ai-agent

The Wealth AI agent. It runs **one Stock Advisor debate step** when the BSS asks, and hands the checked answer back. It is stateless: no database, no stored data, no dependency.
Plan: `wealth/docs/plans/2026-11-29-stock-advisor-plan.md` (sections 13 to 18).

```
Push (works today):  BSS --POST /api/agent {action:"step", step, pack}--> ai-agent --> AI Gateway --> model --> checked answer --> back to the BSS
Pull (needs the BSS reachable from Vercel): BSS --{action:"step", step, runToken}--> ai-agent --POST {WEALTH_BSS_URL}/.../advisor/agent/pack {runToken}--> BSS
```
**The BSS server is not reachable from the internet** (its firewall allows only SSH; checked 2026-11-30), so the BSS pushes the pack inside its request. Pull is built and tested for the day the BSS gets a public address.
The BSS decides everything that matters (it checks the evidence gate itself, re-checks the answer, saves it, paces the calls). The agent only builds the prompt, asks the model and checks the shape of the answer.

## Variables (Production)
| Name | What |
|---|---|
| `WEALTH_AGENT_KEY` | Secret the BSS shows as `Authorization: Bearer ...`. Held by the BSS Connections row `ai-agent`. |
| `WEALTH_BSS_URL` | `https://wealth-karthi.duckdns.org`. Fixed here; never taken from a request. Must be https. |
| `WEALTH_DB_URL` | The address of the database the BSS uses (`postgres://user:password@host:port/database`), a sensitive value. Since 2026-12-04 the Aiven service. It is the only database the agent works with: without it every database action answers `DB_OFF`. When the database password changes, set this again and redeploy. |
| `AI_GATEWAY_API_KEY` | Not set. The gateway is called with the deployment's Vercel sign-in token (OIDC). A key, if ever set, wins. |

## `POST /api/agent`
Always a JSON body with `action`. Anything else, a wrong or missing bearer, or a non-POST gets `401 {"ok":false,"code":"UNAUTHORIZED"}`.

| Action | Body | Does |
|---|---|---|
| `health` | `{action:"health", model?:true}` | Settings check; with `model:true` also one tiny model call. |
| `step` | `{action:"step", step:0..26, pack}` or `{action:"step", step:0..26, runToken}` | Runs the step on the pushed pack, or pulls the pack with the run token first; returns the answer. |
| `health` + `bss:true` | `{action:"health", bss:true}` | Also tells whether this project can reach the BSS (`bssOk`, or `bssError` with the reason). |
| `selftest` | `{action:"selftest", step?:0..26}` | Runs a made-up pack (fictional company) through the real model; used to prove prompts, model and parsing end to end. Reads nothing from the BSS. |

### Step answer (HTTP 200)
`ok, step, requestedStep, skippedDebate, speaker, agentKey (bull, bear, cio), round, messageType, content (the model's full answer, to be saved as the message), message, summary,
keyEvidence (only refs present in the pack), droppedEvidenceRefs, parseValid, model, provider, finishReason, evidenceGate, usage {promptTokens, completionTokens, totalTokens}`.
Bull and Bear add `position` (BUY, HOLD, SELL or DATA REQUIRED), `mainRisk`, `opponentArgumentChallenged`, `summaryRetryUsed`, `summaryFallback`.
The CIO adds `decision` (gated: DATA REQUIRED unless the gate is `EVIDENCE_READY`), `mainReason`, `biggestRisk`, `missingEvidence`, `changeConditions`, `confidence` (0 to 100 or null).
If the pack's gate is closed no model is called: the answer is the CIO's DATA REQUIRED result with `skippedDebate:true`, `step:8`, `provider:"evidence-gate"`.

### Failures `{ok:false, code, retryAfterMs?}`
| Code | HTTP | Meaning | BSS should |
|---|---|---|---|
| `UNAUTHORIZED` | 401 | Missing or wrong agent secret | Stop, fix the Connections row |
| `BAD_REQUEST` | 400 | Bad step, token, action, or the CIO without all twenty-six messages | Fix the call |
| `TOKEN_REJECTED` | 403 | The BSS refused the run token | Make a new token, retry |
| `BSS_UNREACHABLE` / `BSS_REFUSED` | 502 | The pack could not be fetched | Retry later |
| `PACK_INVALID` | 422 | The pack failed the checks (wrong step, ticker, gate, size, earlier messages) | Fix the BSS pack |
| `BAD_ANSWER` | 422 | Empty or oversize model answer | Retry later |
| `AI_DEFERRED` | 429 | Free-model rate limit; `Retry-After` / `retryAfterMs` says how long | Wait, then retry |
| `AI_GATEWAY_ERROR` / `AI_UNREACHABLE` | 502 | Gateway fault or unreachable | Retry later |
| `AI_OFF` | 503 | No gateway sign-in available | Show "AI is off" |
| `INTERNAL` | 500 | Unexpected; no detail is returned | Retry later |

## The pack (pushed in the request as `pack`, or given by `POST /wealth/api/v1/advisor/agent/pack` with body `{runToken}` and response `{status:200, data:{...}}`)
Same content and same checks either way. `pack`: `step` (must equal the requested step), `ticker` (`^[A-Z0-9&-]{1,20}$`), `name`, `assetType`, `evidence`, `prior` (the earlier messages of this run, at most 8, only steps below this one:
`{sequence_no, round_no, speaker, agent_key, content}`).
`evidence` keeps the old shape: `instrument {ticker, name, currency, record_type}`, `asset_type`, `prices`, `sources`, `verified_evidence_types`, `missing_evidence_types`, `action_gate`
(`EVIDENCE_READY` or `DATA_REQUIRED`), `evidence_refs [{type, id, ...}]`. **No owner figures**: quantity, values, balances and the portfolio snapshot are removed again here if they ever arrive.
The token is signed by the BSS, valid for one run and step, short lived; the agent only passes it back.

## Safety
- Bearer compared in constant time; one generic 401. The BSS address is fixed. The run token, the secret, prompts and answers are never logged (a log line holds action, step, status, code, model, token counts and time).
- The pack is validated before any prompt is built; evidence text is treated by the old prompts as untrusted data. The model's answer is only returned, never acted on.
- The summary check inherited from the old app accepts a figure that appears anywhere inside the message text (so "45" passes if the message holds "458.65"); the BSS can tighten it later.

## Tests
`npm test` (Node 20 or newer, no dependency): the copied debate logic, the pack checks, and every outcome of the step handler with a stubbed BSS and a stubbed model.

## Deploy
`vercel deploy --prod` (team `karthi-4a8f`). Region and time limit: 60 seconds per call (`vercel.json`); one step is one model call, so it fits.

## The debate (27 steps, 14 rounds) and web research
Bull and Bear fight in turn. Round 1 opening (stored evidence only) · round 2 **web research** · then **3 exchanges** (`DEBATE_CYCLES` in `lib/debate.js`), each of cross-examination, rebuttal and a **web fact-check research** round (rounds 3 to 11) · round 12 evidence challenge · round 13 final position · round 14 CIO (steps 0 to 26).
Each exchange has its own subject (shares: 1 business and financial statements, 2 valuation and price, 3 risks and the next 12 months); each research round prepares the exchange after it. The BSS constant `ADVISOR_STEPS` must equal `TOTAL_STEPS`.
In a research step the analyst's model call only chooses 1 to 3 search queries; the agent then runs them on **Google News** (public RSS feed, `news.google.com/rss/search`, fixed host, no key) and saves what it found
in the message (`metadata.web_queries`, `web_results`, `web_failed`). Every later prompt carries all web items found so far (ids like `WEB-BULL-R2-1`), so each side can use and attack the other's sources.
Web items are **unverified**: leads only; they never open the evidence gate and never alone justify an action. A failed search is reported in the message and the debate goes on. A run's key carries the step count (`SYMBOL:day:d27`), so a run of an older debate length is never resumed.

## Scheduled research (`action: "research"`, every 3 hours from the BSS)
No body. For every stock anyone holds (active `indian_equity` holdings), the least recently researched first, up to 4 at a time within a 45 second budget: three Google News searches (news, results/orders, SEBI/governance; last 7 days),
headlines kept only when fresh (30 days) and naming the company, saved as shared `web_news` rows (`run_id` NULL, `verification_status` `unverified`, unique per ticker and URL; a repeat only refreshes `retrieved_at`). No model call.
Answer: `{ok, held, researched, stored, failedStocks, remaining, stocks[]}`; `remaining > 0` means the budget ended first and the caller asks again. The evidence pack carries the newest 8 `web_news` rows (14 days) as unverified sources; they never open the gate.

## Keeping the debate a debate (2026-12-01)
The first real 27-step debates (HAL, IRCTC) showed the free model copying: from step 6 on the Bear repeated the Bull's message word for word, every research round ran the same searches, and no argument cited a headline. What stops that now:
- **Advocates.** Bull argues the bullish side and Bear the bearish side for the whole debate (positions BUY or HOLD, and SELL or HOLD); the CIO decides. They concede only what the evidence forces.
- **Prompt order.** Facts, then the debate so far as short extracts, then the opponent's latest argument in full, then the task last. A side sees its own last argument only as an extract.
- **Copy check** (`copiedShare`, `COPY_LIMIT` 0.5 in `lib/step.js`). An argument with half or more of its sentences copied from earlier arguments is rejected once and asked again, the other model first, temperature 0.7; the less copied answer is kept. Saved per message: `copied_share`, `copy_retry_used`.
- **Searches.** A search already made in the run (same words once the company name is set aside) is not run again; when fewer than two new ones are left the agent adds its own for the subject and side (`fallbackQueries`). A headline found earlier in the run is not kept again. Saved: `web_repeats_dropped`.
- **Summary.** A summary that is only too long is cut to its first whole sentences (`trimSummary`) instead of costing another model call. **Evidence ids.** A source cited by the start of its long id is resolved when only one source starts so.

## Models
`MODELS` in `lib/model.js` holds one model today: `nvidia/nemotron-3.5-lightning-free`. It is the only one this account can use for a debate step (tried live 2026-12-01): `reflection/beam`, `reflection/beam-free` and
`stealth/glyph-cluster` answer 403 without AI Gateway credits, and `recursive/flint-v1.0` answers a small prompt but not a debate step within 50 seconds. So there is no fallback until credits are bought or a faster free model appears.
The fallback itself is built and tested: `AI_MODELS` (comma separated ids) sets the list with no code change. The next model answers when one is busy (429), fails, cannot be reached or answers nothing; a slow first model cannot use the
whole step (20 seconds are kept for each model still to try); if all are busy the step waits without using an attempt. A second attempt at a step, and the retry of a copied answer, start with the next model.
The speaker label and `agent_key` carry the model that answered; `models_tried` lists the ones that failed first.
Statement reading (`extract_statement`) uses the first model only: statement text is never sent to a second provider.

## Checking tools
| Action | Body | Does |
|---|---|---|
| `health` | `{action:"health", model:true, modelIndex:0|1}` or `modelId:"<a free model id>"` | One small call to that model; a refusal is reported with the gateway's reason (`modelStatus`, `modelError`). |
| `replay` | `{action:"replay", runId, step, preferNext?:true, onlyModel?:"<a free model id>"}` | Asks one step of a saved run again with today's prompts and models, from the evidence and messages that run really had. Saves nothing. Returns the message, `copyShare`, the model, the evidence ids, the searches. |

## `judge_match` (bank line against stored transactions, 2026-12-01)
`{action:"judge_match", line:{description, source, amount, day, direction, reason}, candidates:[{id, description, amount, day, sameAccount, category}]}` (one to five candidates). One model call: is the held bank line the same payment as one
of the stored transactions? Answer `{ok, verdict:"same"|"different"|"unsure", candidateId, reason, confidence, model}`. Only text, amount, day and direction are sent: never an account number, a name or a balance. `same` needs a candidate id that
was in the request, else the verdict becomes `unsure`. A suggestion only: the BSS shows it on the Review tab and the user decides. Nothing is stored.
