/**
 * Persist one scraped market into market_daily for today's IST date.
 * - First seen today → INSERT
 * - Same market + date again → UPDATE timing/last_seen (no new row)
 * - When a real result appears → update result + result_declared
 * - Never overwrite a declared result with a placeholder
 */

const { query } = require('../config/db');
const {
  marketGameDateString,
  marketGameDateForMarket,
  toMysqlDatetime,
} = require('../utils/istDate');
const { parseMatkaResult } = require('../utils/matkaResult');

let declareColsReady = false;

async function ensureDeclareColumns() {
  if (declareColsReady) return;
  const cols = await query(
    `SELECT COLUMN_NAME AS name
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'market_daily'
       AND COLUMN_NAME IN ('open_declared_at', 'close_declared_at')`
  );
  const names = new Set((cols || []).map((c) => c.name));
  if (!names.has('open_declared_at')) {
    await query(
      `ALTER TABLE market_daily
       ADD COLUMN open_declared_at DATETIME NULL AFTER result_updated_at`
    );
  }
  if (!names.has('close_declared_at')) {
    await query(
      `ALTER TABLE market_daily
       ADD COLUMN close_declared_at DATETIME NULL AFTER open_declared_at`
    );
  }
  declareColsReady = true;
}

function isPlaceholderResult(result) {
  const r = String(result || '').trim();
  if (!r) return true;
  if (/loading/i.test(r)) return true;
  if (/^[\*\-\s]+$/.test(r)) return true;
  if (/^\*+\s*-?\s*\*+$/.test(r)) return true;
  return false;
}

function normalizeResult(result) {
  return String(result || '')
    .replace(/\s+/g, '')
    .replace(/–/g, '-')
    .toLowerCase();
}

function isDeclaredResult(result) {
  if (isPlaceholderResult(result)) return false;
  const raw = String(result || '').trim();
  const parsed = parseMatkaResult(raw);
  // Main market: open pana + digit, or full close.
  if (parsed.openPana && parsed.openDigit) return true;
  // Starline / jackpot single or jodi ank.
  if (/^\d{1,2}$/.test(raw.replace(/\s+/g, ''))) return true;
  return false;
}

async function upsertMarketDaily({
  marketId,
  marketName,
  openTime,
  closeTime,
  scrapeTiming,
  result,
  now = new Date(),
  resultDate: dateOverride,
}) {
  await ensureDeclareColumns();
  const resultDate =
    dateOverride ||
    marketGameDateForMarket(openTime, closeTime, now) ||
    marketGameDateString(now);
  const nowSql = toMysqlDatetime(now);
  const resultVal = (result || '').trim() || null;
  const declared = isDeclaredResult(resultVal) ? 1 : 0;
  const parsed = parseMatkaResult(resultVal);

  const existing = await query(
    `SELECT id, result, result_declared, open_declared_at, close_declared_at
     FROM market_daily
     WHERE market_id = :marketId AND result_date = :resultDate
     LIMIT 1`,
    { marketId, resultDate }
  );

  if (!existing[0]) {
    await query(
      `INSERT INTO market_daily
        (market_id, market_name, result_date, open_time, close_time,
         scrape_timing, result, result_declared, first_seen_at, last_seen_at,
         result_updated_at, open_declared_at, close_declared_at)
       VALUES
        (:marketId, :marketName, :resultDate, :openTime, :closeTime,
         :scrapeTiming, :result, :declared, :now, :now,
         IF(:declared = 1, :now, NULL),
         IF(:declared = 1 AND :hasOpen = 1, :now, NULL),
         IF(:declared = 1 AND :hasClose = 1, :now, NULL))`,
      {
        marketId,
        marketName: marketName.trim(),
        resultDate,
        openTime: openTime || null,
        closeTime: closeTime || null,
        scrapeTiming: scrapeTiming || null,
        result: resultVal,
        declared,
        now: nowSql,
        hasOpen: parsed.hasOpen ? 1 : 0,
        hasClose: parsed.hasClose ? 1 : 0,
      }
    );
    return {
      action: 'insert',
      resultDate,
      declared: !!declared,
      resultChanged: !!declared,
      shouldNotify: !!declared,
      result: resultVal,
      marketName: marketName.trim(),
      marketId,
    };
  }

  const row = existing[0];
  const alreadyDeclared = Number(row.result_declared) === 1;
  let nextResult = row.result;
  let nextDeclared = alreadyDeclared ? 1 : 0;
  let touchResultAt = null;
  let shouldNotify = false;

  if (declared) {
    // Real result arrived or changed → notify once per new/changed value
    if (
      !alreadyDeclared ||
      normalizeResult(row.result) !== normalizeResult(resultVal)
    ) {
      nextResult = resultVal;
      nextDeclared = 1;
      touchResultAt = nowSql;
      shouldNotify = true;
    }
  } else if (!alreadyDeclared && resultVal) {
    // Still placeholder / live text — keep latest text until declared
    nextResult = resultVal;
  }
  // If already declared and new scrape is placeholder → keep old result

  const nextParsed = parseMatkaResult(nextResult);
  await query(
    `UPDATE market_daily SET
       market_name = :marketName,
       open_time = COALESCE(:openTime, open_time),
       close_time = COALESCE(:closeTime, close_time),
       scrape_timing = COALESCE(:scrapeTiming, scrape_timing),
       result = :result,
       result_declared = :declared,
       last_seen_at = :now,
       result_updated_at = COALESCE(:resultUpdatedAt, result_updated_at),
       open_declared_at = CASE
         WHEN :hasOpen = 1 THEN COALESCE(open_declared_at, :touchOpenAt, open_declared_at)
         ELSE NULL
       END,
       close_declared_at = CASE
         WHEN :hasClose = 1 THEN COALESCE(close_declared_at, :touchCloseAt, close_declared_at)
         ELSE NULL
       END
     WHERE id = :id`,
    {
      id: row.id,
      marketName: marketName.trim(),
      openTime: openTime || null,
      closeTime: closeTime || null,
      scrapeTiming: scrapeTiming || null,
      result: nextResult,
      declared: nextDeclared,
      now: nowSql,
      resultUpdatedAt: touchResultAt,
      hasOpen: nextParsed.hasOpen ? 1 : 0,
      hasClose: nextParsed.hasClose ? 1 : 0,
      touchOpenAt: nextParsed.hasOpen ? touchResultAt || nowSql : null,
      touchCloseAt: nextParsed.hasClose ? touchResultAt || nowSql : null,
    }
  );

  return {
    action: 'update',
    resultDate,
    declared: !!nextDeclared,
    resultChanged: !!touchResultAt,
    shouldNotify,
    result: nextResult,
    marketName: marketName.trim(),
    marketId,
  };
}

module.exports = {
  upsertMarketDaily,
  isDeclaredResult,
  isPlaceholderResult,
  ensureDeclareColumns,
};
