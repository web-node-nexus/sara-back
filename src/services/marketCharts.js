/**
 * Historical chart rows for main markets.
 * Writes market_daily only. Does not declare today's live result or settle bids.
 */
const { query } = require('../config/db');
const { parseMatkaResult } = require('../utils/matkaResult');
const {
  isListedMarket,
  normalizeMarketName,
} = require('../utils/listedMarkets');

const CHART_CACHE_MS = 5 * 60 * 1000;
const CHART_CACHE_MAX = 60;
const chartCache = new Map();
let chartCacheGen = 0;

function clearChartCache() {
  chartCacheGen += 1;
  chartCache.clear();
}

/** Player-facing chart history, oldest first, served from memory between changes. */
async function getPublicChart(marketId, limit) {
  const key = `${marketId}|${limit}`;
  const hit = chartCache.get(key);
  if (hit) {
    if (hit.expiresAt > Date.now()) return hit.rows;
    chartCache.delete(key);
  }
  const gen = chartCacheGen;
  const rows = (await listChartHistory(marketId, limit)).reverse();
  if (gen === chartCacheGen) {
    if (chartCache.size >= CHART_CACHE_MAX) {
      chartCache.delete(chartCache.keys().next().value);
    }
    chartCache.set(key, { rows, expiresAt: Date.now() + CHART_CACHE_MS });
  }
  return rows;
}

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

async function loadMainMarket(id, { allowUnlisted = false } = {}) {
  if (isSlotMarket(id)) {
    throw httpError(400, 'INVALID_MARKET', 'Charts are only for main markets');
  }
  const rows = await query(
    `SELECT id, name, open_time AS openTime, close_time AS closeTime, source
     FROM markets WHERE id = :id LIMIT 1`,
    { id }
  );
  if (!rows[0] || (!allowUnlisted && !isListedMarket(rows[0]))) {
    throw httpError(404, 'NOT_FOUND', 'Market not found');
  }
  return rows[0];
}

/** Listed market plus scrape rows with the same name, so old chart history still loads. */
async function chartMarketIds(market) {
  const ids = [market.id];
  const key = normalizeMarketName(market.name);
  if (!key) return ids;

  const rows = await query(
    `SELECT id, name
     FROM markets
     WHERE id NOT LIKE 'starline-%'
       AND id NOT LIKE 'jackpot-%'`
  );
  for (const row of rows || []) {
    if (row.id === market.id) continue;
    if (normalizeMarketName(row.name) === key) ids.push(row.id);
  }
  return ids;
}

async function listChartHistory(marketId, limit = 400, { allowUnlisted = false } = {}) {
  const market = await loadMainMarket(marketId, { allowUnlisted });
  const ids = await chartMarketIds(market);
  const cap = Math.min(Math.max(Number(limit) || 5000, 1), 5000);
  const placeholders = ids.map((_, i) => `:id${i}`).join(', ');
  const params = {};
  ids.forEach((id, i) => {
    params[`id${i}`] = id;
  });

  const rows = await query(
    `SELECT md.market_id AS id, md.market_name AS name, md.result,
            DATE_FORMAT(md.result_date, '%Y-%m-%d') AS resultDate,
            md.open_time AS openTime, md.close_time AS closeTime,
            md.result_updated_at AS resultUpdatedAt,
            md.result_declared AS resultDeclared
     FROM market_daily md
     WHERE md.market_id IN (${placeholders})
       AND md.result_declared = 1
     ORDER BY md.result_date DESC`,
    params
  );

  const byDate = new Map();
  for (const row of rows || []) {
    const date = String(row.resultDate || '').slice(0, 10);
    if (!date) continue;
    const existing = byDate.get(date);
    if (!existing || row.id === market.id) {
      byDate.set(date, row);
    }
  }

  return Array.from(byDate.values())
    .sort((a, b) => String(b.resultDate).localeCompare(String(a.resultDate)))
    .slice(0, cap);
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
  if (input.length > 5000) {
    throw httpError(400, 'TOO_MANY_ROWS', 'Upload at most 5000 chart rows at a time');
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
  clearChartCache();
  return { ok: true, marketId: market.id, saved, skipped: skipped.length };
}

async function copyMarketChart({ targetId, sourceId }) {
  const target = await loadMainMarket(targetId);
  const source = await loadMainMarket(sourceId, { allowUnlisted: true });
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
  const history = await listChartHistory(source.id, 5000, { allowUnlisted: true });
  const rows = history
    .filter((row) => row.result)
    .map((row) => ({ resultDate: row.resultDate, result: row.result }))
    .reverse();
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
  clearChartCache();
  return {
    ok: true,
    targetId: target.id,
    sourceId: source.id,
    saved,
  };
}

async function listMarketChart(marketId, limit = 5000) {
  const rows = await listChartHistory(marketId, limit);
  return rows.map((row) => ({
    resultDate: row.resultDate,
    result: row.result,
  }));
}

module.exports = {
  uploadMarketChart,
  copyMarketChart,
  listMarketChart,
  listChartHistory,
  getPublicChart,
  clearChartCache,
};
