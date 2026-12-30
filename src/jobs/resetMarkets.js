/**
 * Main-market daily reset at 02:00 AM IST.
 * - Clears live result on scrape / seed / admin markets
 * - Keeps market_daily, bids, charts, and market rows
 * - Then scrapes so the new game day list can refresh
 */

const cron = require('node-cron');
const { query } = require('../config/db');
const cache = require('../config/redis');
const {
  marketGameDateString,
  istMinutes,
  MARKET_RESET_MINUTES,
  shiftIstDate,
  toMysqlDatetime,
  isOvernightMarket,
  timeToMinutes,
} = require('../utils/istDate');

let running = false;

async function ensureResetTable() {
  await query(
    `CREATE TABLE IF NOT EXISTS market_reset_state (
       id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
       last_game_date DATE NOT NULL,
       reset_at DATETIME NOT NULL
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
}

async function lastResetGameDate() {
  await ensureResetTable();
  const rows = await query(
    `SELECT DATE_FORMAT(last_game_date, '%Y-%m-%d') AS gameDate
     FROM market_reset_state WHERE id = 1 LIMIT 1`
  );
  return rows[0]?.gameDate || null;
}

async function markReset(gameDate) {
  const now = toMysqlDatetime(new Date());
  await query(
    `INSERT INTO market_reset_state (id, last_game_date, reset_at)
     VALUES (1, :gameDate, :now)
     ON DUPLICATE KEY UPDATE last_game_date = VALUES(last_game_date), reset_at = VALUES(reset_at)`,
    { gameDate, now }
  );
}

/** Clear live board only. History tables stay intact. Overnight markets still before close keep yesterday's live result. */
async function clearLiveMarketResults() {
  const rows = await query(
    `SELECT id, open_time AS openTime, close_time AS closeTime
     FROM markets
     WHERE id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'`
  );
  const nowMins = istMinutes();
  const ids = (rows || [])
    .filter((row) => {
      if (
        isOvernightMarket(row.openTime, row.closeTime) &&
        nowMins < timeToMinutes(row.closeTime)
      ) {
        return false;
      }
      return true;
    })
    .map((row) => row.id);
  if (ids.length) {
    const placeholders = ids.map((_, i) => `:id${i}`).join(', ');
    const params = {};
    ids.forEach((id, i) => {
      params[`id${i}`] = id;
    });
    await query(
      `UPDATE markets
       SET result = NULL,
           result_updated_at = NULL
       WHERE id IN (${placeholders})`,
      params
    );
  }
  await cache.del('markets:v3');
}

/** Drop yesterday's live result for overnight markets that close after the 2 AM reset. */
async function clearFinishedOvernightLiveResults() {
  const rows = await query(
    `SELECT id, open_time AS openTime, close_time AS closeTime, result
     FROM markets
     WHERE id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'
       AND result IS NOT NULL`
  );
  const nowMins = istMinutes();
  const ids = (rows || [])
    .filter((row) => {
      if (!isOvernightMarket(row.openTime, row.closeTime)) return false;
      const closeMins = timeToMinutes(row.closeTime);
      const openMins = timeToMinutes(row.openTime);
      return (
        closeMins > MARKET_RESET_MINUTES &&
        nowMins >= closeMins &&
        nowMins < openMins
      );
    })
    .map((row) => row.id);
  if (!ids.length) return;
  const placeholders = ids.map((_, i) => `:id${i}`).join(', ');
  const params = {};
  ids.forEach((id, i) => {
    params[`id${i}`] = id;
  });
  await query(
    `UPDATE markets
     SET result = NULL,
         result_updated_at = NULL
     WHERE id IN (${placeholders})`,
    params
  );
  await cache.del('markets:v3');
}

/**
 * If this game day has not been reset yet, clear live results.
 * First boot after deploy records the current game day without wiping
 * results that already belong to the open session.
 */
async function resetLiveMarketsIfDue({ scrape } = {}) {
  if (running) return { skipped: true, reason: 'busy' };
  running = true;
  try {
    const gameDate = marketGameDateString();
    const last = await lastResetGameDate();

    // `last` can be ahead only if the old midnight reset already ran before
    // this deploy. Leave the board alone; the scraper refills it.
    if (last && last >= gameDate) {
      await clearFinishedOvernightLiveResults();
      return { skipped: true, reason: 'already-reset', gameDate };
    }

    if (!last) {
      // First run: do not wipe an in-progress day. Still clear leftovers
      // that match yesterday's declared result and have no result today.
      await clearStaleLiveResults(gameDate);
      await markReset(gameDate);
      await cache.del('markets:v3');
      console.log(`[market-reset] Armed for game day ${gameDate} (first run)`);
      return { skipped: false, firstRun: true, gameDate };
    }

    await clearLiveMarketResults();
    await markReset(gameDate);
    console.log(`[market-reset] Live markets cleared for game day ${gameDate}`);

    if (typeof scrape === 'function') {
      await scrape();
    }

    return { skipped: false, gameDate };
  } finally {
    running = false;
  }
}

/** Live result still showing yesterday after the new game day started. */
async function clearStaleLiveResults(gameDate = marketGameDateString()) {
  const prev = shiftIstDate(gameDate, -1);
  const result = await query(
    `UPDATE markets m
     INNER JOIN market_daily prev
       ON prev.market_id = m.id
      AND prev.result_date = :prev
      AND prev.result_declared = 1
     LEFT JOIN market_daily today
       ON today.market_id = m.id
      AND today.result_date = :gameDate
      AND today.result_declared = 1
     SET m.result = NULL,
         m.result_updated_at = NULL
     WHERE m.id NOT LIKE 'starline-%'
       AND m.id NOT LIKE 'jackpot-%'
       AND m.result IS NOT NULL
       AND today.id IS NULL
       AND REPLACE(REPLACE(m.result, ' ', ''), '–', '-')
         = REPLACE(REPLACE(prev.result, ' ', ''), '–', '-')`,
    { prev, gameDate }
  );
  await cache.del('markets:v3');
  return result;
}

function startMarketResetJob(scrapeAndStore) {
  const run = () =>
    resetLiveMarketsIfDue({ scrape: scrapeAndStore }).catch((err) =>
      console.error('[market-reset] Failed:', err.message)
    );

  run();

  cron.schedule(
    `${MARKET_RESET_MINUTES % 60} ${Math.floor(MARKET_RESET_MINUTES / 60)} * * *`,
    () => {
      run();
    },
    { timezone: 'Asia/Kolkata' }
  );

  // Catch a missed 2 AM tick if the process was down.
  cron.schedule(
    '*/2 * * * *',
    () => {
      run();
    },
    { timezone: 'Asia/Kolkata' }
  );

  console.log('[market-reset] Scheduled: 02:00 AM IST daily (history kept)');
}

module.exports = {
  startMarketResetJob,
  resetLiveMarketsIfDue,
  clearLiveMarketResults,
  clearStaleLiveResults,
};
