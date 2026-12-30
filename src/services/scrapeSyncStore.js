/**
 * Saved output of the once-a-day market scrape: the website's market list
 * (name, timing, chart link) and the day that sync last completed.
 */
const { query } = require('../config/db');
const { memoizeSchema } = require('./schemaUtils');
const { toMysqlDatetime } = require('../utils/istDate');
const { normalizeMarketName } = require('../utils/listedMarkets');

/** Mirrors migration 058 so a deploy without `migrate` keeps working. */
const ensureScrapeSyncSchema = memoizeSchema(async () => {
  await query(
    `CREATE TABLE IF NOT EXISTS scrape_sync_state (
       id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
       last_sync_date DATE NOT NULL,
       synced_at DATETIME NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  await query(
    `CREATE TABLE IF NOT EXISTS scrape_market_catalog (
       name_key VARCHAR(120) NOT NULL PRIMARY KEY,
       name VARCHAR(120) NOT NULL,
       timing VARCHAR(255) NULL,
       chart_slug VARCHAR(160) NULL,
       updated_at DATETIME NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
});

async function lastSyncDate() {
  await ensureScrapeSyncSchema();
  const rows = await query(
    `SELECT DATE_FORMAT(last_sync_date, '%Y-%m-%d') AS syncDate
     FROM scrape_sync_state WHERE id = 1 LIMIT 1`
  );
  return rows[0]?.syncDate || null;
}

async function markSynced(syncDate) {
  await ensureScrapeSyncSchema();
  await query(
    `INSERT INTO scrape_sync_state (id, last_sync_date, synced_at)
     VALUES (1, :syncDate, :now)
     ON DUPLICATE KEY UPDATE last_sync_date = VALUES(last_sync_date), synced_at = VALUES(synced_at)`,
    { syncDate, now: toMysqlDatetime(new Date()) }
  );
}

async function saveCatalog(rows, slugMap) {
  await ensureScrapeSyncSchema();
  const now = toMysqlDatetime(new Date());
  const entries = (rows || [])
    .map((row) => {
      const key = normalizeMarketName(row.market);
      return {
        key: key.slice(0, 120),
        name: String(row.market).slice(0, 120),
        timing: row.timing ? String(row.timing).slice(0, 255) : null,
        slug: slugMap.get(key) ? String(slugMap.get(key)).slice(0, 160) : null,
      };
    })
    .filter((e) => e.key);

  for (let i = 0; i < entries.length; i += 100) {
    const params = { now };
    const values = entries.slice(i, i + 100).map((e, n) => {
      params[`k${n}`] = e.key;
      params[`n${n}`] = e.name;
      params[`t${n}`] = e.timing;
      params[`s${n}`] = e.slug;
      return `(:k${n}, :n${n}, :t${n}, :s${n}, :now)`;
    });
    await query(
      `INSERT INTO scrape_market_catalog (name_key, name, timing, chart_slug, updated_at)
       VALUES ${values.join(', ')}
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         timing = COALESCE(VALUES(timing), timing),
         chart_slug = COALESCE(VALUES(chart_slug), chart_slug),
         updated_at = VALUES(updated_at)`,
      params
    );
  }
  return entries.length;
}

/** Map of normalized market name → { name, timing, chartSlug }. */
async function loadCatalog() {
  await ensureScrapeSyncSchema();
  const rows = await query(
    `SELECT name_key AS nameKey, name, timing, chart_slug AS chartSlug
     FROM scrape_market_catalog`
  );
  return new Map((rows || []).map((r) => [r.nameKey, r]));
}

module.exports = { lastSyncDate, markSynced, saveCatalog, loadCatalog };
