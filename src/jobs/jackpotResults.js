/**
 * Jackpot auto-result:
 * - After close + 5 minutes, pick the 2-digit jodi (00–99) with least
 *   (or zero) money bet on pending bids for that slot/date.
 * - Declare via the same path as admin: market_daily + settle + push.
 */
const { query } = require('../config/db');
const { todayStrIST, nowMinutesIST } = require('../utils/istTime');
const { istDayBounds, toMysqlDatetime } = require('../utils/istDate');
const { getAppSettings } = require('../services/appSettings');
const { declareJackpotResult } = require('../services/declareJackpotResult');

function jodiKey(n) {
  return String(n).padStart(2, '0');
}

function normalizeBidJodi(number) {
  const digits = String(number || '').replace(/\D/g, '');
  if (/^\d{2}$/.test(digits)) return digits;
  if (/^\d$/.test(digits)) return digits.padStart(2, '0');
  return '';
}

function pickLeastJodi(totals) {
  let best = '00';
  let bestAmt = totals['00'] ?? 0;
  for (let i = 1; i <= 99; i++) {
    const jodi = jodiKey(i);
    const amt = totals[jodi] ?? 0;
    if (amt < bestAmt) {
      best = jodi;
      bestAmt = amt;
    }
  }
  return best;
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

  const jodi = forcedJodi || pickLeastJodi(totals);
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

async function runJackpotResultsOnce() {
  const settings = await getAppSettings();
  if (settings.jackpotAutoResult === false) return;

  const today = todayStrIST();
  const nowM = nowMinutesIST();
  const slots = await query(
    `SELECT id, name, close_minutes AS closeMinutes
     FROM jackpot_slots WHERE is_active = 1`
  );

  for (const slot of slots) {
    const closeM = Number(slot.closeMinutes);
    if (!Number.isFinite(closeM) || nowM < closeM + 5) continue;

    const existing = await query(
      `SELECT id FROM market_daily
       WHERE market_id = :slotId
         AND result_date = :today
         AND result_declared = 1
       LIMIT 1`,
      { slotId: slot.id, today }
    );
    if (existing.length) continue;

    try {
      await declareSlot(slot, today);
    } catch (err) {
      console.error(`[jackpot] declare failed ${slot.id}:`, err.message);
    }
  }
}

function startJackpotJob() {
  const tick = () => {
    void runJackpotResultsOnce().catch((err) =>
      console.error('[jackpot] job error:', err.message)
    );
  };
  tick();
  setInterval(tick, 60_000);
  console.log('[jackpot] Auto-result job every 60s (+5 min after close)');
}

module.exports = {
  startJackpotJob,
  runJackpotResultsOnce,
  declareSlot,
  pickLeastJodi,
};
