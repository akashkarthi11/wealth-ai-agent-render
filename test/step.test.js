import assert from 'node:assert/strict';
import { test } from 'node:test';

import { samplePack } from '../lib/fixture.js';
import { validatePack } from '../lib/pack.js';
import { buyTerms, runStep } from '../lib/step.js';

const MESSAGE = 'Sample Industries shows revenue of 1,200 crore and profit after tax of 150 crore, up 12% on the year. The price of 458.65 sits above the 50 day average of 441.20, and the RSI of 58 is neutral. These facts support the case, but the valuation is not yet shown.';
const SUMMARY = 'Revenue of 1,200 crore and profit after tax of 150 crore are up 12% on the year. The price of 458.65 is above the average of 441.20 and the RSI of 58 is neutral, so the case is supported but valuation is still open.';
const reply = (content) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) });

test('a source cited by the start of its long id is taken as that source when only one starts so; an unclear or unknown id is dropped', async () => {
  const raw = samplePack(0);
  raw.evidence.evidence_refs = [{ type: 'financial_statement', id: 'e52dde52-1111-2222-3333-444444444444', status: 'verified' }, { type: 'technical_indicator', id: 'e52dde99-1111-2222-3333-444444444444', status: 'verified' },
    { type: 'market_price', id: 'abcdef12-1111-2222-3333-444444444444', status: 'verified' }];
  const pack = { ...validatePack(raw, 0), web: [{ id: 'WEB-BULL-R2-1', title: 'T', url: 'https://x/1', query: 'q' }] };
  const fetchImpl = async () => reply({ message: MESSAGE, summary: SUMMARY, current_position: 'BUY', key_evidence: ['e52dde52', 'E52DDE99-1111', 'e52dde', 'abcdef12-1111-2222-3333-444444444444', 'WEB-BULL-R2-1', 'made-up', 'abc'] });
  const out = await runStep({ pack, step: 0, fetchImpl, token: 't' });
  assert.deepEqual(out.keyEvidence, ['e52dde52-1111-2222-3333-444444444444', 'e52dde99-1111-2222-3333-444444444444', 'abcdef12-1111-2222-3333-444444444444', 'WEB-BULL-R2-1']);
  assert.equal(out.droppedEvidenceRefs, 3, 'e52dde fits two sources, made-up fits none, abc is too short');
});

test('a BUY keeps its price only near the latest stored price and its portfolio share within 0.5% and 5%', () => {
  assert.deepEqual(buyTerms({ buy_price: 440, allocation_pct: 3 }, 458.65), { buyPrice: 440, allocationPct: 3 });
  assert.deepEqual(buyTerms({ buy_price: 300, allocation_pct: 40 }, 458.65), { buyPrice: 458.65, allocationPct: 5 }, 'a price far below the market becomes the latest price; the share is capped');
  assert.deepEqual(buyTerms({ buy_price: 900, allocation_pct: 0.1 }, 458.65), { buyPrice: 458.65, allocationPct: 0.5 }, 'a price above the market becomes the latest price');
  assert.deepEqual(buyTerms({ buy_price: null, allocation_pct: 'much' }, 458.65), { buyPrice: 458.65, allocationPct: 1 });
  assert.deepEqual(buyTerms({ buy_price: 120.456 }, NaN), { buyPrice: 120.46, allocationPct: 1 }, 'no stored price: the stated one is kept');
  assert.deepEqual(buyTerms({}, NaN), { buyPrice: null, allocationPct: 1 });
});
