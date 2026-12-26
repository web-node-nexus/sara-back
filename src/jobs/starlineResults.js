/**
 * Starline auto-result:
 * - After close + 5 minutes, pick the ank (0-9) with least (or zero) money.
 * - Then open one pana of that ank (SP / DP / TP). Any pana of the ank can
 *   open; pick the pana with least (or zero) amount bet, not by pana type.
 * - Single digit / odd-even settle on the ank; pana games settle on exact pana.
 */
const { query, withTransaction } = require('../config/db');
const { todayStrIST, nowMinutesIST } = require('../utils/istTime');
const { istDayBounds, toMysqlDatetime } = require('../utils/istDate');
const { notifyResultToAllPlayersAsync } = require('../services/pushNotifications');
const { getAppSettings } = require('../services/appSettings');
const { payoutFor } = require('../services/gameRates');
const {
  panasForAnk,
  panaAnk,
  isChartPana,
} = require('../data/starlinePanas');

function bidAnks(gameId, number) {
  const n = String(number || '');
  if (gameId === 'single-digit' || gameId === 'single-digit-bulk') {
    if (/^\d$/.test(n)) return [Number(n)];
    return [];
  }
  if (gameId === 'odd-even') {
    if (/^\d$/.test(n)) return [Number(n)];
    const odd = n.toLowerCase() === 'odd';
    const even = n.toLowerCase() === 'even';
    if (!odd && !even) return [];
    return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].filter((d) =>
      odd ? d % 2 === 1 : d % 2 === 0
    );
  }
  const ank = panaAnk(n);
  return ank == null ? [] : [ank];
}

function pickLeastAnk(totals) {
  let best = 0;
  let bestAmt = totals[0] ?? 0;
  for (let d = 1; d <= 9; d++) {
    const amt = totals[d] ?? 0;
    if (amt < bestAmt) {
      best = d;
      bestAmt = amt;
    }
  }
  return best;
}

function pickLeastPana(ank, panaTotals) {
  const panas = panasForAnk(ank);
  if (!panas.length) return null;
  let best = panas[0];
  let bestAmt = panaTotals[best] ?? 0;
  for (let i = 1; i < panas.length; i++) {
    const pana = panas[i];
    const amt = panaTotals[pana] ?? 0;
    if (amt < bestAmt) {
      best = pana;
      bestAmt = amt;
    }
  }
  return best;
}

function formatStarlineResult(pana, openDigit) {
  return `${pana}-${openDigit}`;
}

function parseStarlinePana(result) {
  const raw = String(result || '').trim();
  const m = raw.match(/^(\d{3})\s*[-–]\s*(\d)$/);
  if (m) return m[1];
  if (/^\d{3}$/.test(raw)) return raw;
  return '';
}

/** Live origin job stored `***-0` / `***-5`. Apps treat *** as pending. */
function isDummyStarlineResult(result) {
  const raw = String(result || '').trim();
  if (!raw) return true;
  if (/^\*{2,3}\s*[-–]?\s*\d$/.test(raw)) return true;
  if (/^\*{2,3}\s*[-–]\s*\*{1,3}$/.test(raw)) return true;
  return !parseStarlinePana(raw);
}

function dummyResultDigit(result) {
  const raw = String(result || '').trim();
  const m = raw.match(/(\d)\s*$/);
  return m ? Number(m[1]) : null;
}

function isWinningBid(gameId, number, openDigit, openPana) {
  const n = String(number || '');
  if (gameId === 'single-digit' || gameId === 'single-digit-bulk') {
    return Number(n) === openDigit;
  }
  if (gameId === 'odd-even') {
    if (/^\d$/.test(n)) return Number(n) === openDigit;
    const odd = openDigit % 2 === 1;
    return (
      (n.toLowerCase() === 'odd' && odd) ||
      (n.toLowerCase() === 'even' && !odd)
    );
  }
  if (/^\d{3}$/.test(n) && openPana) return n === openPana;
  return false;
}

async function winAmount(gameId, points) {
  return payoutFor('starline', gameId, points);
}

async function loadSlotBids(slotId, today) {
  const bounds = istDayBounds(today);
  return query(
    `SELECT id, user_id AS userId, game_id AS gameId, number_value AS number, points, status
     FROM bids
     WHERE market_id = :slotId
       AND created_at >= :startSql
       AND created_at < :endSql`,
    {
      slotId,
      startSql: toMysqlDatetime(bounds.start),
      endSql: toMysqlDatetime(bounds.end),
    }
  );
}

function tallyBids(bids) {
  const ankTotals = Array.from({ length: 10 }, () => 0);
  const panaTotals = {};
  for (const b of bids) {
    const anks = bidAnks(b.gameId, b.number);
    const share = anks.length ? Number(b.points) / anks.length : 0;
    for (const a of anks) ankTotals[a] += share;

    const n = String(b.number || '');
    if (/^\d{3}$/.test(n)) {
      panaTotals[n] = (panaTotals[n] || 0) + (Number(b.points) || 0);
    }
  }
  return { ankTotals, panaTotals };
}

async function declareSlot(slot, today, opts = {}) {
  const forcedPanaRaw = String(opts.openPana || '').replace(/\D/g, '');
  const forcedPana = isChartPana(forcedPanaRaw) ? forcedPanaRaw : null;
  const forcedDigit =
    opts.openDigit != null && Number.isFinite(Number(opts.openDigit))
      ? Math.max(0, Math.min(9, Number(opts.openDigit)))
      : forcedPana
        ? panaAnk(forcedPana)
        : null;

  if (forcedPana && forcedDigit != null && panaAnk(forcedPana) !== forcedDigit) {
    const err = new Error('Pana ank does not match open digit');
    err.status = 400;
    err.code = 'PANA_DIGIT_MISMATCH';
    throw err;
  }

  const prev = await query(
    `SELECT open_digit AS openDigit, result_display AS result
     FROM starline_results
     WHERE slot_id = :slotId AND result_date = :today
     LIMIT 1`,
    { slotId: slot.id, today }
  );

  const allBids = await loadSlotBids(slot.id, today);
  const pendingBids = allBids.filter((b) => b.status === 'pending');
  const { ankTotals, panaTotals } = tallyBids(allBids);

  const openDigit =
    forcedDigit != null ? forcedDigit : pickLeastAnk(ankTotals);
  const openPana = forcedPana || pickLeastPana(openDigit, panaTotals);
  if (!openPana) {
    throw new Error(`No chart pana for ank ${openDigit}`);
  }
  const resultDisplay = formatStarlineResult(openPana, openDigit);

  const prevPana = parseStarlinePana(prev[0]?.result);
  const isNew = !prev[0];
  const changed =
    isNew ||
    Number(prev[0].openDigit) !== openDigit ||
    String(prev[0].result || '') !== resultDisplay ||
    prevPana !== openPana;

  await withTransaction(async (conn) => {
    try {
      await conn.execute(
        `INSERT INTO starline_results
          (slot_id, result_date, open_digit, open_pana, result_display, declared_at)
         VALUES (:slotId, :today, :digit, :pana, :display, NOW())
         ON DUPLICATE KEY UPDATE
           open_digit = VALUES(open_digit),
           open_pana = VALUES(open_pana),
           result_display = VALUES(result_display),
           declared_at = VALUES(declared_at)`,
        {
          slotId: slot.id,
          today,
          digit: openDigit,
          pana: openPana,
          display: resultDisplay,
        }
      );
    } catch (err) {
      if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
      await conn.execute(
        `INSERT INTO starline_results
          (slot_id, result_date, open_digit, result_display, declared_at)
         VALUES (:slotId, :today, :digit, :display, NOW())
         ON DUPLICATE KEY UPDATE
           open_digit = VALUES(open_digit),
           result_display = VALUES(result_display),
           declared_at = VALUES(declared_at)`,
        {
          slotId: slot.id,
          today,
          digit: openDigit,
          display: resultDisplay,
        }
      );
    }

    for (const b of pendingBids) {
      const won = isWinningBid(b.gameId, b.number, openDigit, openPana);
      await conn.execute(
        `UPDATE bids SET status = :status WHERE id = :id AND status = 'pending'`,
        { status: won ? 'won' : 'lost', id: b.id }
      );
      if (won) {
        const payout = await winAmount(b.gameId, b.points);
        const [wallets] = await conn.execute(
          `SELECT balance FROM wallets WHERE user_id = :userId FOR UPDATE`,
          { userId: b.userId }
        );
        if (!wallets[0]) continue;
        const balance = Number(wallets[0].balance) + payout;
        await conn.execute(
          `UPDATE wallets SET balance = :balance, version = version + 1 WHERE user_id = :userId`,
          { balance, userId: b.userId }
        );
        await conn.execute(
          `INSERT INTO wallet_ledger
            (user_id, type, amount, balance_after, note, ref_type)
           VALUES (:userId, 'win', :amount, :balanceAfter, :note, 'starline')`,
          {
            userId: b.userId,
            amount: payout,
            balanceAfter: balance,
            note: `Starline win · ${slot.name} · ${b.number}`,
          }
        );
      }
    }
  });

  console.log(
    `[starline] ${slot.id} ${today} → ${resultDisplay} (${pendingBids.length} pending bids)`
  );

  if (changed) {
    notifyResultToAllPlayersAsync({
      kind: 'starline',
      marketId: slot.id,
      marketName: slot.name,
      result: resultDisplay,
      resultDate: today,
    });
  }

  return {
    openDigit,
    openPana,
    result: resultDisplay,
    notified: changed,
    isNew,
  };
}

async function runStarlineResultsOnce() {
  const settings = await getAppSettings();
  if (!settings.starlineAutoResult) return;

  const today = todayStrIST();
  const nowM = nowMinutesIST();
  const slots = await query(
    `SELECT id, name, close_minutes AS closeMinutes
     FROM starline_slots WHERE is_active = 1`
  );

  for (const slot of slots) {
    const closeM = Number(slot.closeMinutes);
    if (!Number.isFinite(closeM) || nowM < closeM + 5) continue;

    const existing = await query(
      `SELECT id, open_digit AS openDigit, result_display AS result
       FROM starline_results
       WHERE slot_id = :slotId AND result_date = :today LIMIT 1`,
      { slotId: slot.id, today }
    );
    const current = existing[0];
    if (current && !isDummyStarlineResult(current.result)) continue;

    try {
      const keepDigit =
        current && current.openDigit != null
          ? Number(current.openDigit)
          : dummyResultDigit(current?.result);
      await declareSlot(
        slot,
        today,
        keepDigit != null && Number.isFinite(keepDigit)
          ? { openDigit: keepDigit }
          : {}
      );
    } catch (err) {
      console.error(`[starline] declare failed ${slot.id}:`, err.message);
    }
  }
}

function startStarlineJob() {
  const tick = () => {
    void runStarlineResultsOnce().catch((err) =>
      console.error('[starline] job error:', err.message)
    );
  };
  tick();
  setInterval(tick, 60_000);
  console.log('[starline] Auto-result job every 60s (+5 min after close)');
}

module.exports = {
  startStarlineJob,
  runStarlineResultsOnce,
  declareSlot,
  pickLeastAnk,
  pickLeastPana,
  isWinningBid,
  isDummyStarlineResult,
};
