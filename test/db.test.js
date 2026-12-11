import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dbCheck, getPool, poolOptions, resetDb } from '../lib/db.js';

const LIVE = 'postgres://agent:p%40ss%2Fword@pg-live-acct.x.aivencloud.com:20873/defaultdb?sslmode=require';

function fakePg({ fail = false } = {}) {
  const log = { statements: [], options: null };
  class Pool {
    constructor(options) { log.options = options; }
    on() {}
    async query(sql, params) {
      log.statements.push({ sql, params });
      if (fail) throw new Error('postgres://u:secret@host refused');
      if (/current_database/.test(sql)) return { rows: [{ database: 'defaultdb', role: 'agent_role' }] };
      return { rows: [{ rows: 3, can_read: true, can_insert: true, can_update: false }] };
    }
  }
  return { importImpl: async () => ({ Pool }), log };
}

test('no address set answers DB_OFF', async () => {
  resetDb();
  await assert.rejects(() => getPool({ env: {} }), (error) => error.code === 'DB_OFF');
});

test('the settings of the retired database alone are never worked with', async () => {
  resetDb();
  const driver = fakePg();
  const old = { DATABASE_URL: 'postgres://u:secret@ep-main.x.neon.tech/neondb', DB_AI_URL_DATABASE_URL: 'postgres://u:secret@ep-main.x.neon.tech/neondb', DB_URL_DATABASE_URL: 'postgres://u:secret@ep-other.x.neon.tech/neondb' };
  await assert.rejects(() => getPool({ env: old, importImpl: driver.importImpl }), (error) => error.code === 'DB_OFF');
  assert.equal(driver.log.options, null, 'no connection was made');
  resetDb();
  await getPool({ env: { ...old, WEALTH_DB_URL: LIVE }, importImpl: driver.importImpl });
  assert.equal(driver.log.options.host, 'pg-live-acct.x.aivencloud.com');
  resetDb();
});

test('the connection is made from the parts of the address, encrypted, whatever sslmode the address carries', () => {
  for (const mode of ['?sslmode=require', '?sslmode=verify-full', '?sslmode=disable', '']) {
    const options = poolOptions(LIVE.replace('?sslmode=require', mode), { max: 2 });
    assert.deepEqual(options, { host: 'pg-live-acct.x.aivencloud.com', port: 20873, database: 'defaultdb', user: 'agent', password: 'p@ss/word', ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000, max: 2 });
    assert.equal(options.connectionString, undefined);
  }
  assert.equal(poolOptions('postgresql://u:p@host.example/db').port, 5432);
});

test('an address that cannot be read answers DB_OFF and its text is not repeated', async () => {
  for (const bad of ['not an address secret', 'https://u:secret@host.example/db', 'postgres://']) {
    assert.throws(() => poolOptions(bad), (error) => error.code === 'DB_OFF' && !/secret/.test(error.message));
  }
  resetDb();
  await assert.rejects(() => getPool({ env: { WEALTH_DB_URL: 'jdbc:postgresql://host.example/secret' }, importImpl: fakePg().importImpl }), (error) => error.code === 'DB_OFF' && !/secret/.test(error.message));
});

test('the check reports the database, the role and the rights per advisor table, and writes nothing', async () => {
  resetDb();
  const driver = fakePg();
  const out = await dbCheck({ env: { WEALTH_DB_URL: LIVE }, importImpl: driver.importImpl });
  assert.equal(out.ok, true);
  assert.equal(out.database, 'defaultdb');
  assert.equal(out.tables.length, 9);
  assert.deepEqual(out.tables[0], { table: 'runs', rows: 3, read: true, insert: true, update: false });
  assert.equal(driver.log.options.host, 'pg-live-acct.x.aivencloud.com');
  assert.equal(driver.log.options.max, 2);
  assert.deepEqual(driver.log.options.ssl, { rejectUnauthorized: false });
  assert.ok(driver.log.statements.every((entry) => !/(INSERT INTO|UPDATE |DELETE)/i.test(entry.sql)), 'only reads');
});

test('a database failure gives a plain code without the driver text', async () => {
  resetDb();
  await assert.rejects(() => dbCheck({ env: { WEALTH_DB_URL: LIVE }, importImpl: fakePg({ fail: true }).importImpl }), (error) => error.code === 'DB_ERROR' && !/secret/.test(error.message));
});

test('dbwho lists the settings with the host name and what the database has, marks the one worked with, never an address with credentials', async () => {
  const { dbWho } = await import('../lib/db.js');
  class Pool {
    constructor(options) { this.host = options.host; }
    async query() {
      if (this.host.includes('gone')) throw new Error('postgres://u:secret@host refused');
      return { rows: [{ database: this.host.includes('aiven') ? 'defaultdb' : 'neondb', role: 'r', tables: this.host.includes('other') ? 0 : 86, advisor_tables: !this.host.includes('other') }] };
    }
    async end() {}
  }
  const env = { WEALTH_DB_URL: LIVE };
  const out = await dbWho({ env, importImpl: async () => ({ Pool }) });
  assert.deepEqual(out.databases.map((d) => [d.setting, d.used, d.endpoint, d.database, d.tables, d.advisorTables]),
    [['WEALTH_DB_URL', true, 'pg-live-acct', 'defaultdb', 86, true]]);
  assert.ok(!JSON.stringify(out).includes('secret') && !JSON.stringify(out).includes('p@ss'));

  const broken = await dbWho({ env: { WEALTH_DB_URL: 'postgres://u:secret@pg-gone.x.aivencloud.com:1/defaultdb'  }, importImpl: async () => ({ Pool }) });
  assert.deepEqual(broken.databases, [{ setting: 'WEALTH_DB_URL', used: true, set: true, endpoint: 'pg-gone', reachable: false }]);
  assert.ok(!JSON.stringify(broken).includes('secret'));
});
