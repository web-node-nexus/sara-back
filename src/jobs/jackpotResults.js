/**
 * Jackpot auto-result:
 * - After close + 5 minutes, pick the 2-digit jodi (00–99) with least
 *   (or zero) money bet on pending bids for that slot/date.
 * - Declare via the same path as admin: market_daily + settle + push.
 */
const { query } = require('../config/db');
const { todayStrIST, nowMinutesIST } = require('../utils/istTime');
const { istDayBounds, toMysqlDatetime, shiftIstDate } = require('../utils/istDate');
const { getAppSettings } = require('../services/appSettings');
const { declareJackpotResult } = require('../services/declareJackpotResult');
const { heldSlotIds } = require('../services/slotResultHolds');
const {
  parseCloseMinutes,
  isSlotResultDue,
  isJackpotDeclaredResult,
  pickTiedLeast,
  normalizeRecentResults,
  isRecentRepeat,
} = require('../utils/slotTime');

function jodiKey(n) {
  return String(n).padStart(2, '0');
}

function normalizeBidJodi(number) {
  const digits = String(number || '').replace(/\D/g, '');
  if (/^\d{2}$/.test(digits)) return digits;
  if (/^\d$/.test(digits)) return digits.padStart(2, '0');
  return '';
}

function pickLeastJodi(totals, recentResults = []) {
  const forbidden = new Set(normalizeRecentResults(recentResults));
  const entries = Array.from({ length: 100 }, (_, i) => {
    const jodi = jodiKey(i);
    return { value: jodi, amount: totals[jodi] ?? 0 };
  });
  const allowed = entries.filter((entry) => !forbidden.has(entry.value));
  return pickTiedLeast(allowed.length ? allowed : entries);
}

async function loadRecentJackpotResults(slotId, date) {
  const rows = await query(
    `SELECT market_id AS slotId,
            DATE_FORMAT(result_date, '%Y-%m-%d') AS resultDate,
            result
     FROM market_daily
     WHERE market_id LIKE 'jackpot-%'
       AND result_declared = 1
     ORDER BY COALESCE(result_updated_at, last_seen_at, first_seen_at) DESC, id DESC
     LIMIT 24`
  );
  const recent = [];
  for (const row of rows) {
    if (String(row.slotId) === String(slotId) && String(row.resultDate) === String(date)) {
      continue;
    }
    if (!isJackpotDeclaredResult(row.result)) continue;
    recent.push(String(row.result).replace(/\D/g, '').padStart(2, '0'));
    if (recent.length >= 2) break;
  }
  return recent;
}

function emptyTotals() {
  const totals = {};
  for (let i = 0; i <= 99; i++) totals[jodiKey(i)] = 0;
  return totals;
}

async function loadPendingBids(slotId, today) {
  const bounds = istDayBounds(today);
  return query(
    `SELECT id, number_value AS number, points
     FROM bids
     WHERE market_id = :slotId
       AND status = 'pending'
       AND created_at >= :startSql
       AND created_at < :endSql`,
    {
      slotId,
      startSql: toMysqlDatetime(bounds.start),
      endSql: toMysqlDatetime(bounds.end),
    }
  );
}

async function declareSlot(slot, today, opts = {}) {
  const forced =
    opts.jodi != null ? String(opts.jodi).replace(/\D/g, '').padStart(2, '0') : '';
  const forcedJodi = /^\d{2}$/.test(forced) ? forced : null;

  const bids = await loadPendingBids(slot.id, today);
  const totals = emptyTotals();
  for (const b of bids) {
    const jodi = normalizeBidJodi(b.number);
    if (!jodi) continue;
    totals[jodi] += Number(b.points) || 0;
  }

  const recentResults = forcedJodi
    ? []
    : await loadRecentJackpotResults(slot.id, today);
  let jodi = forcedJodi || pickLeastJodi(totals, recentResults);
  if (!forcedJodi && isRecentRepeat(jodi, recentResults)) {
    jodi = pickLeastJodi(totals, recentResults);
  }
  const out = await declareJackpotResult({
    slotId: slot.id,
    result: jodi,
    resultDate: today,
  });

  console.log(
    `[jackpot] ${slot.id} ${today} → ${out.result} (${bids.length} bids)`
  );

  return out;
}

async function declareDueJackpotSlots(date, { isToday, nowM }) {
  const slots = await query(
    `SELECT id, name, close_minutes AS closeMinutes
     FROM jackpot_slots WHERE is_active = 1`
  );
  const held = await heldSlotIds(date);

  for (const slot of slots) {
    if (held.has(String(slot.id))) continue;
    const closeM = parseCloseMinutes(slot.closeMinutes);
    if (
      !isSlotResultDue({
        closeMinutes: closeM,
        nowMinutes: nowM,
        isToday,
      })
    ) {
      continue;
    }

    const existing = await query(
      `SELECT id, result, result_declared AS resultDeclared
       FROM market_daily
       WHERE market_id = :slotId
         AND DATE_FORMAT(result_date, '%Y-%m-%d') = :date
       LIMIT 1`,
      { slotId: slot.id, date }
    );
    const row = existing[0];
    if (
      row &&
      Number(row.resultDeclared) === 1 &&
      isJackpotDeclaredResult(row.result)
    ) {
      continue;
    }

    try {
      await declareSlot(slot, date);
    } catch (err) {
      console.error(`[jackpot] declare failed ${slot.id} ${date}:`, err.message);
    }
  }
}

async function runJackpotResultsOnce() {
  const settings = await getAppSettings();
  if (settings.jackpotAutoResult === false) return;
  if (settings.otherAutoResult === false) return;

  const today = todayStrIST();
  const nowM = nowMinutesIST();
  await declareDueJackpotSlots(shiftIstDate(today, -1), {
    isToday: false,
    nowM,
  });
  await declareDueJackpotSlots(today, { isToday: true, nowM });
}

function startJackpotJob() {
  const tick = () => {
    void runJackpotResultsOnce().catch((err) =>
      console.error('[jackpot] job error:', err.message)
    );
  };
  tick();
  setInterval(tick, 15_000);
  console.log('[jackpot] Auto-result job every 15s (+5 min after slot time)');
}

module.exports = {
  startJackpotJob,
  runJackpotResultsOnce,
  declareSlot,
  pickLeastJodi,
  loadRecentJackpotResults,
};
