import test from 'node:test';
import assert from 'node:assert/strict';

import { getPool, resetDb, withStandby } from '../lib/db.js';

const FIRST = 'postgres://u:p@first.example/db';
const SECOND = 'postgres://u:p@second.example/db';

test('the BSS number never changes the address: always WEALTH_DB_URL', () => {
  const env = { WEALTH_DB_URL: SECOND, DATABASE_URL: FIRST };
  assert.equal(withStandby(env, 1).WEALTH_DB_URL, SECOND);
  for (const other of [2, 0, undefined, '1', 'postgres://evil/db']) assert.equal(withStandby(env, other).WEALTH_DB_URL, SECOND);
  assert.equal(withStandby({ WEALTH_DB_URL: SECOND }, 1).WEALTH_DB_URL, SECOND);
});

test('each address keeps its own pool', async () => {
  resetDb();
  const hosts = [];
  const importImpl = async () => ({ Pool: class { constructor(options) { this.host = options.host; hosts.push(options.host); } on() {} } });
  const a = await getPool({ env: { WEALTH_DB_URL: FIRST }, importImpl });
  const b = await getPool({ env: { WEALTH_DB_URL: SECOND }, importImpl });
  assert.notEqual(a, b);
  assert.equal(await getPool({ env: { WEALTH_DB_URL: FIRST }, importImpl }), a);
  assert.deepEqual(hosts, ['first.example', 'second.example']);
});
