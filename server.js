import http from 'node:http';

import { createHandler } from './lib/handler.js';
import { startTunnel } from './lib/tunnel.js';

// Reaches the main database over SSH when WEALTH_TUNNEL_HOST is set; a tunnel that fails to start never stops the agent.
await startTunnel().catch((e) => console.warn('Database tunnel not started: ' + (e && e.message ? e.message : 'error')));

const handle = createHandler();
const MAX_BODY = 8 * 1024 * 1024;

// Same entry as api/agent.js for a plain Node host: POST /api/agent only.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex', ...headers });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  if (new URL(req.url, 'http://x').pathname !== '/api/agent') return send(res, 404, { ok: false, code: 'NOT_FOUND' });
  let parsed = {};
  try {
    const text = await readBody(req);
    parsed = text ? JSON.parse(text) : {};
  } catch {
    return send(res, 400, { ok: false, code: 'BAD_REQUEST' });
  }
  const result = await handle({ method: req.method, headers: req.headers, body: parsed });
  return send(res, result.status, result.body, result.headers);
});

server.requestTimeout = 0;
server.listen(Number(process.env.PORT || 8090), process.env.HOST || '127.0.0.1');
