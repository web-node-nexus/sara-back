/**
 * A reversed starline / jackpot result is "held" for that slot + day so the
 * auto-result jobs do not immediately declare a new one. The hold is released
 * when the admin declares the slot again.
 */
const { query } = require('../config/db');
const { memoizeSchema } = require('./schemaUtils');

/** Mirrors migration 049 so a deploy without `migrate` cannot break reversals. */
const ensureSlotHoldSchema = memoizeSchema(async () => {
  await query(
    `CREATE TABLE IF NOT EXISTS slot_result_holds (
       market_id VARCHAR(64) NOT NULL,
       result_date DATE NOT NULL,
       held_by BIGINT UNSIGNED NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (market_id, result_date)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
});

async function holdSlotResult(conn, marketId, resultDate, actorId) {
  await ensureSlotHoldSchema();
  await conn.execute(
    `INSERT INTO slot_result_holds (market_id, result_date, held_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE held_by = VALUES(held_by), created_at = CURRENT_TIMESTAMP`,
    [marketId, resultDate, actorId || null]
  );
}

async function releaseSlotHold(marketId, resultDate) {
  await ensureSlotHoldSchema();
  await query(
    `DELETE FROM slot_result_holds WHERE market_id = :marketId AND result_date = :resultDate`,
    { marketId, resultDate }
  );
}

/** Slot ids held for one day, as a Set. */
async function heldSlotIds(resultDate) {
  await ensureSlotHoldSchema();
  const rows = await query(
    `SELECT market_id AS marketId FROM slot_result_holds WHERE result_date = :resultDate`,
    { resultDate }
  );
  return new Set(rows.map((r) => String(r.marketId)));
}

module.exports = { ensureSlotHoldSchema, holdSlotResult, releaseSlotHold, heldSlotIds };
