const mysql = require('mysql2/promise');
const { config } = require('./env');

let pool;
const utcReady = new WeakSet();

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: config.mysql.host,
      port: config.mysql.port,
      user: config.mysql.user,
      password: config.mysql.password,
      database: config.mysql.database,
      waitForConnections: true,
      connectionLimit: config.mysql.connectionLimit,
      namedPlaceholders: true,
      timezone: 'Z',
      enableKeepAlive: true,
      // Keep queries fast — fail early rather than hang past SLA
      connectTimeout: 1500,
    });
  }
  return pool;
}

/** TIMESTAMP values follow the session clock; force UTC before mysql2 reads them. */
async function ensureUtc(conn) {
  if (utcReady.has(conn)) return;
  await conn.query("SET time_zone = '+00:00'");
  utcReady.add(conn);
}

async function query(sql, params) {
  const conn = await getPool().getConnection();
  try {
    await ensureUtc(conn);
    const [rows] = await conn.execute(sql, params);
    return rows;
  } finally {
    conn.release();
  }
}

async function withTransaction(fn) {
  const conn = await getPool().getConnection();
  try {
    await ensureUtc(conn);
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { getPool, query, withTransaction };
