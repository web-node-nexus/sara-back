/**
 * Historical chart rows for main markets.
 * Writes market_daily only. Does not declare today's live result or settle bids.
 */
const { query } = require('../config/db');
const { parseMatkaResult } = require('../utils/matkaResult');
const { isListedMarket } = require('../utils/listedMarkets');

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function isSlotMarket(id) {
  const value = String(id || '');
  return value.startsWith('starline-') || value.startsWith('jackpot-');
}

function normalizeDate(raw) {
  const value = String(raw || '').trim();
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = value.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (!dmy) return null;
  const day = String(dmy[1]).padStart(2, '0');
  const month = String(dmy[2]).padStart(2, '0');
  return `${dmy[3]}-${month}-${day}`;
}

function normalizeResult(raw) {
  const parsed = parseMatkaResult(raw);
  if (!parsed.hasOpen || !parsed.openPana) return null;
  if (parsed.hasClose && parsed.closePana && parsed.openDigit && parsed.closeDigit) {
    return `${parsed.openPana}-${parsed.openDigit}${parsed.closeDigit}-${parsed.closePana}`;
  }
  if (parsed.openPana && parsed.openDigit) return `${parsed.openPana}-${parsed.openDigit}`;
  return null;
}

function parseChartText(text) {
  const rows = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(
      /^(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{4})\s*[,|\t ]+\s*(.+)$/
    );
    if (!match) {
      throw httpError(400, 'INVALID_LINE', `Could not read line: ${trimmed}`);
    }
    rows.push({ date: match[1], result: match[2] });
  }
  return rows;
}

async function loadMainMarket(id) {
  if (isSlotMarket(id)) {
    throw httpError(400, 'INVALID_MARKET', 'Charts are only for main markets');
  }
  const rows = await query(
    `SELECT id, name, open_time AS openTime, close_time AS closeTime, source
     FROM markets WHERE id = :id LIMIT 1`,
    { id }
  );
  if (!rows[0] || !isListedMarket(rows[0])) {
    throw httpError(404, 'NOT_FOUND', 'Market not found');
  }
  return rows[0];
}

async function upsertChartRow(market, date, result) {
  await query(
    `INSERT INTO market_daily
      (market_id, market_name, result_date, open_time, close_time,
       result, result_declared, first_seen_at, last_seen_at, result_updated_at)
     VALUES
      (:marketId, :marketName, :resultDate, :openTime, :closeTime,
       :result, 1, NOW(), NOW(), NOW())
     ON DUPLICATE KEY UPDATE
       market_name = VALUES(market_name),
       open_time = VALUES(open_time),
       close_time = VALUES(close_time),
       result = VALUES(result),
       result_declared = 1,
       last_seen_at = NOW(),
       result_updated_at = NOW()`,
    {
      marketId: market.id,
      marketName: market.name,
      resultDate: date,
      openTime: market.openTime,
      closeTime: market.closeTime,
      result,
    }
  );
}

async function uploadMarketChart({ marketId, rows, text }) {
  const market = await loadMainMarket(marketId);
  const input = Array.isArray(rows) && rows.length ? rows : parseChartText(text);
  if (!input.length) {
    throw httpError(400, 'EMPTY_CHART', 'Paste at least one date and result');
  }
  if (input.length > 800) {
    throw httpError(400, 'TOO_MANY_ROWS', 'Upload at most 800 chart rows at a time');
  }

  let saved = 0;
  const skipped = [];
  for (const row of input) {
    const date = normalizeDate(row.date);
    const result = normalizeResult(row.result);
    if (!date || !result) {
      skipped.push(row);
      continue;
    }
    await upsertChartRow(market, date, result);
    saved += 1;
  }
  if (!saved) {
    throw httpError(400, 'INVALID_CHART', 'No valid chart rows were found');
  }
  return { ok: true, marketId: market.id, saved, skipped: skipped.length };
}

async function copyMarketChart({ targetId, sourceId }) {
  const target = await loadMainMarket(targetId);
  const source = await loadMainMarket(sourceId);
  if (target.source !== 'admin') {
    throw httpError(
      400,
      'PERSONAL_ONLY',
      'Copy a chart only onto a personal market'
    );
  }
  if (target.id === source.id) {
    throw httpError(400, 'SAME_MARKET', 'Choose a different source market');
  }
  const rows = await query(
    `SELECT DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate, result
     FROM market_daily
     WHERE market_id = :sourceId
       AND result_declared = 1
       AND result IS NOT NULL
       AND result <> ''
     ORDER BY result_date ASC`,
    { sourceId: source.id }
  );
  let saved = 0;
  for (const row of rows) {
    const result = normalizeResult(row.result);
    if (!result) continue;
    await upsertChartRow(target, row.resultDate, result);
    saved += 1;
  }
  if (!saved) {
    throw httpError(400, 'EMPTY_SOURCE', 'The source market has no chart rows');
  }
  return {
    ok: true,
    targetId: target.id,
    sourceId: source.id,
    saved,
  };
}

async function listMarketChart(marketId, limit = 400) {
  await loadMainMarket(marketId);
  const rows = await query(
    `SELECT DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate, result
     FROM market_daily
     WHERE market_id = :marketId AND result_declared = 1
     ORDER BY result_date DESC
     LIMIT ${Math.min(Math.max(Number(limit) || 400, 1), 800)}`,
    { marketId }
  );
  return rows;
}

module.exports = {
  uploadMarketChart,
  copyMarketChart,
  listMarketChart,
};
