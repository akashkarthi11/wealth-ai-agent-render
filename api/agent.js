import { createHandler } from '../lib/handler.js';

const handle = createHandler();

// The only entry the BSS calls: POST /api/agent {action: "health" | "step" | "selftest"}.
export default async function agent(req, res) {
  const result = await handle(req);
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  res.status(result.status).json(result.body);
}
