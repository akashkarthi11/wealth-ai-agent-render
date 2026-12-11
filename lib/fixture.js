// A made-up pack for the self-test and the tests. The company is fictional and the figures are invented; the owner amounts in it exist only to prove they are removed.
export function samplePack(step = 0, prior = []) {
  return {
    step,
    ticker: 'SAMPLE',
    name: 'Sample Industries Ltd',
    assetType: 'indian_equity',
    evidence: {
      captured_at: '2026-11-30T05:00:00.000Z',
      instrument: { ticker: 'SAMPLE', name: 'Sample Industries Ltd', currency: 'INR', record_type: 'EQUITY', quantity: 5, current_value: 123456, balance_as_of: '2026-11-29T00:00:00.000Z' },
      asset_type: 'indian_equity',
      prices: [{ instrument_id: 'p1', price: '458.65', currency: 'INR', as_of: '2026-11-28T11:19:55.452Z', source: 'sample', status: 'fresh' }],
      sources: [
        { id: 's1', source_type: 'financial_statement', title: 'Quarterly results Sep 2026 (sample)', url: 'https://example.com/results', publisher: 'sample', verification_status: 'verified', evidence: { figures: { revenue: { unit: 'INR', value: 12000000000, raw_value: '12000000000' }, net_profit: { unit: 'INR', value: 1500000000, raw_value: '1500000000' } }, reporting_period: '2026-09', reporting_period_end: '2026-09-30', consolidated: 'Consolidated' }, excerpt: 'Revenue 1,200 crore, profit after tax 150 crore, up 12 percent on the year.' },
        { id: 't1', source_type: 'technical_indicator', title: 'Price and technicals (sample)', url: 'https://example.com/tech', publisher: 'sample', verification_status: 'verified', excerpt: 'Close 458.65, SMA 50 at 441.20, RSI 58.' },
      ],
      portfolio_snapshot: { holding_count: 16, value_by_record_type: [{ record_type: 'EQUITY', value: 987654 }], mtf_exposure: 'UNKNOWN' },
      verified_evidence_types: ['market_price', 'financial_statement', 'technical_indicator'],
      missing_evidence_types: [],
      action_gate: 'EVIDENCE_READY',
      evidence_refs: [{ type: 'market_price', id: 'p1', status: 'verified' }, { type: 'financial_statement', id: 's1', status: 'verified' }, { type: 'technical_indicator', id: 't1', status: 'verified' }],
    },
    prior,
  };
}

// Made-up earlier messages (for the self-test of a later step): one per step below the one asked for.
export function samplePrior(step) {
  return Array.from({ length: step }, (_, i) => ({
    sequence_no: i,
    round_no: 1 + Math.floor(i / 2),
    speaker: (i % 2 ? 'Bear Analyst' : 'Bull Analyst') + ' · sample',
    agent_key: i % 2 ? 'bear' : 'bull',
    content: JSON.stringify({ message: (i % 2 ? 'The bear case: valuation and missing debt data limit the upside. ' : 'The bull case: revenue of 1,200 crore and profit of 150 crore are growing. ') + 'Sample message ' + i + '.' }),
  }));
}
