import { AgentError } from './model.js';

// The BSS address is fixed in WEALTH_BSS_URL, never taken from a request.
export const PACK_PATH = '/wealth/api/v1/advisor/agent/pack';

// Reachability only: the BSS health address, with the reason when it fails (error code or name, never a body).
export async function pingBss({ fetchImpl, baseUrl, timeoutMs = 8000 }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/i.test(base)) return { bssOk: false, bssError: 'NOT_HTTPS' };
  try {
    const response = await fetchImpl(base + '/actuator/health', { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    return { bssOk: response.ok, bssStatus: response.status };
  } catch (error) {
    return { bssOk: false, bssError: String(error?.cause?.code || error?.name || 'ERROR').slice(0, 40) };
  }
}

// The pack of one step: POST {runToken} to the BSS. The BSS answers {status, data, errorCode, errorMessage, meta}; only data is used.
export async function fetchPack({ fetchImpl, baseUrl, runToken, timeoutMs = 10000 }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/i.test(base)) throw new AgentError('BSS_UNREACHABLE', 'WEALTH_BSS_URL is not set to an https address.');
  let response;
  try {
    response = await fetchImpl(base + PACK_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ runToken }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AgentError('BSS_UNREACHABLE', 'The BSS could not be reached.');
  }
  if (response.status === 401 || response.status === 403) throw new AgentError('TOKEN_REJECTED', 'The BSS refused the run token.');
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.data == null || (typeof body.status === 'number' && body.status !== 200)) {
    throw new AgentError('BSS_REFUSED', 'The BSS did not give the pack (HTTP ' + response.status + ').');
  }
  return body.data;
}
