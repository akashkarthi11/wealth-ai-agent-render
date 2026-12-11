// The agent's connection to the Postgres database the BSS uses: only the address in WEALTH_DB_URL (the Aiven service since 2026-12-04). The settings the old Neon integration left are never worked
// with, so nothing is read from or written to the retired copy. The driver is loaded only when a database action runs. One small pool per warm function; every statement is parameterised.
import { AgentError } from './model.js';

const pools = new Map();

// The connection is made from the parts of the address, so an sslmode written in the address cannot change what is set here: the line is always encrypted, and the certificate is not checked
// against the public authorities (the provider signs it with its own).
export function poolOptions(url, extra = {}) {
  let parts = null;
  try { parts = new URL(String(url || '')); } catch { parts = null; }
  if (!parts || !/^postgres(ql)?:$/.test(parts.protocol) || !parts.hostname) throw new AgentError('DB_OFF', 'The database address cannot be read.');
  return {
    host: parts.hostname,
    port: Number(parts.port || 5432),
    database: decodeURIComponent(parts.pathname.replace(/^\//, '')) || 'postgres',
    user: decodeURIComponent(parts.username),
    password: decodeURIComponent(parts.password),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 8000,
    ...extra,
  };
}

export async function getPool({ env = process.env, importImpl = () => import('pg') } = {}) {
  const url = String(env.WEALTH_DB_URL || '');
  if (!url) throw new AgentError('DB_OFF', 'No database address is set.');
  if (!pools.has(url)) {
    const options = poolOptions(url, { max: 2, idleTimeoutMillis: 10000 });
    const pg = await importImpl();
    const Pool = pg.Pool || pg.default?.Pool;
    const made = new Pool(options);
    made.on?.('error', () => {});
    pools.set(url, made);
  }
  return pools.get(url);
}

// The agent works only in the address in WEALTH_DB_URL; the standby number the BSS sends changes nothing.
export function withStandby(env) {
  return env;
}

// Which databases the settings point to, without credentials: per setting the first name of the host, the database, the role, how many tables it has and whether it has the advisor tables.
// Only WEALTH_DB_URL is worked with (used: true).
const SETTINGS = ['WEALTH_DB_URL'];

export async function dbWho({ env = process.env, importImpl = () => import('pg') } = {}) {
  const pg = await importImpl();
  const Pool = pg.Pool || pg.default?.Pool;
  const out = [];
  for (const name of SETTINGS) {
    const url = String(env[name] || '');
    const used = name === SETTINGS[0];
    if (!url) {
      out.push({ setting: name, used, set: false });
      continue;
    }
    let host = '';
    let options = null;
    try {
      options = poolOptions(url, { max: 1 });
      host = options.host.replace(/-pooler/, '').split('.')[0];
    } catch {
      out.push({ setting: name, used, set: true, endpoint: 'unreadable', reachable: false });
      continue;
    }
    const one = new Pool(options);
    try {
      const row = (await one.query("SELECT current_database() AS database, current_user AS role, (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables, to_regclass('public.wealth_stock_advisor_runs') IS NOT NULL AS advisor_tables")).rows[0];
      out.push({ setting: name, used, set: true, endpoint: host, database: row.database, role: row.role, tables: row.tables, advisorTables: row.advisor_tables });
    } catch {
      out.push({ setting: name, used, set: true, endpoint: host, reachable: false });
    } finally {
      await one.end().catch(() => {});
    }
  }
  return { ok: true, databases: out };
}

export function resetDb() {
  pools.clear();
}

const ADVISOR_TABLES = [
  'wealth_stock_advisor_runs', 'wealth_stock_advisor_messages', 'wealth_stock_advisor_agent_outputs', 'wealth_stock_advisor_bull_bear_cases', 'wealth_stock_advisor_reports',
  'wealth_stock_advisor_predictions', 'wealth_stock_advisor_evaluations', 'wealth_stock_advisor_run_jobs', 'wealth_stock_advisor_research_sources',
];

// What the connection can do, without reading any row: the database and role, and per advisor table the row count and whether the role may read and write it.
export async function dbCheck({ env = process.env, importImpl } = {}) {
  const db = await getPool({ env, importImpl });
  try {
    const who = (await db.query('SELECT current_database() AS database, current_user AS role')).rows[0];
    const tables = [];
    for (const name of ADVISOR_TABLES) {
      const row = (await db.query(
        'SELECT (SELECT COUNT(*)::int FROM ' + name + ') AS rows, has_table_privilege(current_user, $1, \'SELECT\') AS can_read, has_table_privilege(current_user, $1, \'INSERT\') AS can_insert, has_table_privilege(current_user, $1, \'UPDATE\') AS can_update',
        [name],
      )).rows[0];
      tables.push({ table: name.replace('wealth_stock_advisor_', ''), rows: row.rows, read: row.can_read, insert: row.can_insert, update: row.can_update });
    }
    return { ok: true, database: who.database, role: who.role, tables };
  } catch {
    pools.delete(String(env.WEALTH_DB_URL || ""));
    throw new AgentError('DB_ERROR', 'The database refused the check.');
  }
}
