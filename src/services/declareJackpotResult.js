/**
 * Admin-declared Jackpot result for one slot/date.
 * Saves market_daily, settles pending bids, and notifies players.
 */
const { query } = require('../config/db');
const { upsertMarketDaily, isDeclaredResult } = require('./marketDaily');
const { settleMarketBids } = require('./settleMarketBids');
const { notifyResultToAllPlayersAsync } = require('./pushNotifications');
const { todayStrIST } = require('../utils/istTime');
const { releaseSlotHold } = require('./slotResultHolds');

function minutesToSqlTime(mins) {
  const total = Math.max(0, Number(mins) || 0);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
}

function normalizeJackpotJodi(result) {
  const digits = String(result || '').replace(/\D/g, '');
  if (/^\d{2}$/.test(digits)) return digits;
  if (/^\d$/.test(digits)) return digits.padStart(2, '0');
  return '';
}

async function declareJackpotResult({ slotId, result, resultDate }) {
  const jodi = normalizeJackpotJodi(result);
  if (!jodi || !isDeclaredResult(jodi)) {
    const err = new Error('Enter a 2-digit Jackpot result, like 07 or 45');
    err.status = 400;
    err.code = 'INVALID_RESULT';
    throw err;
  }

  const slots = await query(
    `SELECT id, name, time_label AS timeLabel, close_minutes AS closeMinutes
     FROM jackpot_slots WHERE id = :id LIMIT 1`,
    { id: slotId }
  );
  if (!slots[0]) {
    const err = new Error('Jackpot slot not found');
    err.status = 404;
    err.code = 'SLOT_NOT_FOUND';
    throw err;
  }

  const slot = slots[0];
  const date = resultDate || todayStrIST();
  await releaseSlotHold(slot.id, date);
  const closeTime = minutesToSqlTime(slot.closeMinutes);

  const dailyOut = await upsertMarketDaily({
    marketId: slot.id,
    marketName: slot.name,
    openTime: closeTime,
    closeTime,
    result: jodi,
    resultDate: date,
    resultSource: 'admin',
  });

  if (dailyOut?.shouldNotify && dailyOut.result) {
    notifyResultToAllPlayersAsync({
      kind: 'jackpot',
      marketId: slot.id,
      marketName: slot.name,
      result: dailyOut.result,
      resultDate: date,
    });
  }

  let settle = null;
  try {
    settle = await settleMarketBids({
      marketId: slot.id,
      marketName: slot.name,
      result: dailyOut?.result || jodi,
      resultDate: date,
    });
  } catch (err) {
    console.error('[jackpot] settle failed', slot.id, err);
  }

  return {
    ok: true,
    slotId: slot.id,
    name: slot.name,
    resultDate: date,
    result: dailyOut?.result || jodi,
    notified: !!dailyOut?.shouldNotify,
    isNew: dailyOut?.action === 'insert',
    settle,
  };
}

module.exports = {
  declareJackpotResult,
  normalizeJackpotJodi,
  minutesToSqlTime,
};
