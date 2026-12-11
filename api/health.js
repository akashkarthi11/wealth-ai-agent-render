// Which settings this project has (yes or no only, never values).
export default function health(req, res) {
  const has = (name) => Boolean(process.env[name]);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    service: 'ai-agent',
    settings: { AI_GATEWAY_API_KEY: has('AI_GATEWAY_API_KEY'), WEALTH_AGENT_KEY: has('WEALTH_AGENT_KEY'), WEALTH_BSS_URL: has('WEALTH_BSS_URL') },
    oidc: has('VERCEL_OIDC_TOKEN') || Boolean(req.headers['x-vercel-oidc-token']),
  });
}
