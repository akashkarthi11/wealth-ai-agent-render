import test from 'node:test';
import assert from 'node:assert/strict';

import { startTunnel, tunnelSettings } from '../lib/tunnel.js';

test('no tunnel without a host', async () => {
  assert.equal(tunnelSettings({}), null);
  assert.equal(await startTunnel({ env: {} }), null);
});

test('a host without both keys is flagged and not started', async () => {
  assert.equal(tunnelSettings({ WEALTH_TUNNEL_HOST: 'h' }).invalid, true);
  const warnings = [];
  assert.equal(await startTunnel({ env: { WEALTH_TUNNEL_HOST: 'h' }, log: { warn: (m) => warnings.push(m), info() {} } }), null);
  assert.equal(warnings.length, 1);
});

test('the host key is compared as the hex of its SHA256 hash', () => {
  const s = tunnelSettings({ WEALTH_TUNNEL_HOST: 'h', WEALTH_TUNNEL_KEY: 'a\\nb', WEALTH_TUNNEL_HOSTKEY: 'SHA256:AAEC' });
  assert.equal(s.hostHash, '000102');
  assert.equal(s.key, 'a\nb');
  assert.equal(s.username, 'agenttunnel');
  assert.equal(s.localPort, 15432);
});
