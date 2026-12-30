/**
 * Settle pending main-market / jackpot bids after a result is declared.
 * Winning payout goes to wallet + passbook ledger (type=win).
 * Safe to re-run: only pending rows are settled.
 */

const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { payoutFor } = require('./gameRates');
const { parseMatkaResult } = require('../utils/matkaResult');
const { isSangamWin } = require('./sangamRules');
const { buildBidLedgerNote } = require('./bidLedgerNote');
const {
  isSlotMarketId,
  istDayBounds,
  marketBidBounds,
  toMysqlDatetime,
  marketGameDateString,
  marketGameDateForMarket,
  shiftIstDate,
} = require('../utils/istDate');
const { ensureDeclareColumns } = require('./marketDaily');

const JODI_GAMES = new Set([
  'jodi',
  'jodi-bulk',
  'jodi-family',
  'red-jodi',
  'cycle-jodi',
  'digit-based-jodi',
  'double-digit',
]);

const SANGAM_GAMES = new Set([
  'full-sangam',
  'half-sangam-a',
  'half-sangam-b',
]);

const DIGIT_GAMES = new Set([
  'single-digit',
  'single-digit-bulk',
  'odd-even',
]);

function rateKind(marketId) {
  if (String(marketId || '').startsWith('jackpot-')) return 'jackpot';
  if (String(marketId || '').startsWith('starline-')) return 'starline';
  return 'main';
}

function productLine(marketId) {
  if (String(marketId || '').startsWith('jackpot-')) return 'jackpot';
  if (String(marketId || '').startsWith('starline-')) return 'starline';
  return 'main';
}

function jackpotJodi(result) {
  const raw = String(result || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (/^\d{2}$/.test(raw)) return raw;
  if (digits.length === 2) return digits;
  const parsed = parseMatkaResult(raw);
  if (parsed.openDigit && parsed.closeDigit) {
    return `${parsed.openDigit}${parsed.closeDigit}`;
  }
  return '';
}

function canSettleBid(bid, parsed, marketId) {
  if (String(marketId || '').startsWith('starline-')) return false;
  if (String(marketId || '').startsWith('jackpot-')) {
    return !!jackpotJodi(parsed.raw || '');
  }
  if (SANGAM_GAMES.has(bid.gameId) || JODI_GAMES.has(bid.gameId)) {
    return !!(parsed.hasOpen && parsed.hasClose);
  }
  const session = bid.session === 'close' ? 'close' : 'open';
  if (session === 'close') return !!parsed.hasClose;
  return !!parsed.hasOpen;
}

function isWinningBid(bid, result, marketId) {
  const number = String(bid.number || '').trim();
  if (String(marketId || '').startsWith('jackpot-')) {
    return number === jackpotJodi(result);
  }

  const parsed = parseMatkaResult(result);
  if (SANGAM_GAMES.has(bid.gameId)) {
    return !!isSangamWin(bid.gameId, number, result);
  }
  if (JODI_GAMES.has(bid.gameId)) {
    if (!parsed.hasOpen || !parsed.hasClose) return false;
    return number === `${parsed.openDigit}${parsed.closeDigit}`;
  }

  const session = bid.session === 'close' ? 'close' : 'open';
  const digit = session === 'close' ? parsed.closeDigit : parsed.openDigit;
  const pana = session === 'close' ? parsed.closePana : parsed.openPana;

  if (DIGIT_GAMES.has(bid.gameId) || /^\d$/.test(number)) {
    if (/^\d$/.test(number)) return number === String(digit);
    const odd = Number(digit) % 2 === 1;
    return (
      (number.toLowerCase() === 'odd' && odd) ||
      (number.toLowerCase() === 'even' && !odd)
    );
  }

  if (/^\d{3}$/.test(number)) return number === String(pana);
  if (/^\d{1,2}$/.test(number) && parsed.hasOpen && parsed.hasClose) {
    const jodi = number.replace(/\D/g, '').padStart(2, '0').slice(-2);
    return jodi === `${parsed.openDigit}${parsed.closeDigit}`;
  }
  return false;
}

async function settleMarketBids({
  marketId,
  marketName,
  result,
  resultDate,
}) {
  if (!marketId || String(marketId).startsWith('starline-')) {
    return { settled: 0, won: 0, skipped: true };
  }

  const parsed = parseMatkaResult(result);
  const jackpot = String(marketId).startsWith('jackpot-');
  if (jackpot) {
    if (!jackpotJodi(result)) return { settled: 0, won: 0, skipped: true };
  } else if (!parsed.hasOpen) {
    return { settled: 0, won: 0, skipped: true };
  }

  await ensureDeclareColumns();
  const marketRows = await query(
    `SELECT open_time AS openTime, close_time AS closeTime
     FROM markets WHERE id = :id LIMIT 1`,
    { id: marketId }
  );
  const openTime = marketRows[0]?.openTime;
  const closeTime = marketRows[0]?.closeTime;
  const date =
    resultDate ||
    (isSlotMarketId(marketId)
      ? require('../utils/istDate').istDateString()
      : marketGameDateForMarket(openTime, closeTime));
  const bounds = isSlotMarketId(marketId)
    ? istDayBounds(date)
    : marketBidBounds(date, openTime, closeTime);

  const daily = await query(
    `SELECT result, result_updated_at AS resultUpdatedAt,
            open_declared_at AS openDeclaredAt,
            close_declared_at AS closeDeclaredAt
     FROM market_daily
     WHERE market_id = :marketId AND result_date = :date
     LIMIT 1`,
    { marketId, date }
  );

  const bids = await query(
    `SELECT id, user_id AS userId, game_id AS gameId, game_name AS gameName,
            number_value AS number, points, session, status, created_at AS createdAt
     FROM bids
     WHERE market_id = :marketId
       AND status = 'pending'
       AND created_at >= :startSql
       AND created_at < :endSql`,
    {
      marketId,
      startSql: toMysqlDatetime(bounds.start),
      endSql: toMysqlDatetime(bounds.end),
    }
  );

  const ready = bids.filter((b) =>
    canSettleBid(b, jackpot ? { raw: result, hasOpen: true } : parsed, marketId)
  );
  if (!ready.length) return { settled: 0, won: 0, skipped: false };

  let wonCount = 0;
  const touchedUsers = new Set();
  const kind = rateKind(marketId);
  const line = productLine(marketId);

  await withTransaction(async (conn) => {
    for (const b of ready) {
      const late = bidPlacedAfterResult(b, daily[0], parsed, marketId);
      const won = !late && isWinningBid(b, result, marketId);
      const [upd] = await conn.execute(
        `UPDATE bids
         SET status = :status, win_amount = 0
         WHERE id = :id AND status = 'pending'`,
        { status: won ? 'won' : 'lost', id: b.id }
      );
      if (!upd.affectedRows) continue;
      if (!won) continue;

      const payout = await payoutFor(kind, b.gameId, b.points);
      if (!(payout > 0)) continue;

      wonCount += 1;
      touchedUsers.add(b.userId);

      const [wallets] = await conn.execute(
        `SELECT balance FROM wallets WHERE user_id = :userId FOR UPDATE`,
        { userId: b.userId }
      );
      if (!wallets[0]) continue;

      const balance =
        Math.round((Number(wallets[0].balance) + payout) * 100) / 100;
      await conn.execute(
        `UPDATE wallets SET balance = :balance, version = version + 1
         WHERE user_id = :userId`,
        { balance, userId: b.userId }
      );
      await conn.execute(
        `UPDATE bids SET win_amount = :winAmount WHERE id = :id`,
        { winAmount: payout, id: b.id }
      );

      const session =
        SANGAM_GAMES.has(b.gameId) || JODI_GAMES.has(b.gameId)
          ? b.session === 'close' || b.session === 'open'
            ? b.session
            : 'jodi'
          : b.session === 'close'
            ? 'close'
            : 'open';
      const note = buildBidLedgerNote({
        marketName: marketName || marketId,
        gameName: b.gameName || b.gameId,
        session,
        numbers: [b.number],
        line,
      });

      await conn.execute(
        `INSERT INTO wallet_ledger
          (user_id, type, amount, balance_after, note, ref_type, ref_id)
         VALUES
          (:userId, 'win', :amount, :balanceAfter, :note, 'bids', :refId)`,
        {
          userId: b.userId,
          amount: payout,
          balanceAfter: balance,
          note,
          refId: String(b.id),
        }
      );
    }
  });

  for (const uid of touchedUsers) {
    await cache.del(`wallet:${uid}`);
  }

  if (wonCount) {
    console.log(
      `[settle] ${marketId} ${date} → settled ${ready.length}, won ${wonCount}`
    );
  }

  return { settled: ready.length, won: wonCount, skipped: false };
}

function bidDeclareCutoff(bid, daily, parsed, marketId) {
  if (!daily) return null;
  if (String(marketId || '').startsWith('jackpot-')) {
    return daily.closeDeclaredAt || daily.openDeclaredAt || daily.resultUpdatedAt;
  }
  if (SANGAM_GAMES.has(bid.gameId) || JODI_GAMES.has(bid.gameId)) {
    return daily.closeDeclaredAt || daily.resultUpdatedAt;
  }
  const session = bid.session === 'close' ? 'close' : 'open';
  if (session === 'close') {
    return daily.closeDeclaredAt || (parsed?.hasClose ? daily.resultUpdatedAt : null);
  }
  return daily.openDeclaredAt || daily.resultUpdatedAt;
}

function bidPlacedAfterResult(bid, daily, parsed, marketId) {
  const cutoff = bidDeclareCutoff(bid, daily, parsed, marketId);
  if (!cutoff) return false;
  const bidTs = new Date(bid.createdAt).getTime();
  const cutTs = new Date(cutoff).getTime();
  if (!Number.isFinite(bidTs) || !Number.isFinite(cutTs)) return false;
  return bidTs >= cutTs;
}

function bidInSession(bid, session) {
  if (session !== 'open' && session !== 'close') return true;
  if (session === 'close') {
    return (
      bid.session === 'close' ||
      JODI_GAMES.has(bid.gameId) ||
      SANGAM_GAMES.has(bid.gameId)
    );
  }
  return (
    (bid.session === 'open' || !bid.session) &&
    !JODI_GAMES.has(bid.gameId) &&
    !SANGAM_GAMES.has(bid.gameId)
  );
}

/**
 * Count bids / winners / profit for a session result without writing.
 * statuses: pending for preview, won+lost after declare.
 */
async function summarizeMarketBids({
  marketId,
  result,
  resultDate,
  session,
  statuses = ['pending'],
}) {
  const empty = {
    bidCount: 0,
    bidAmount: 0,
    winnerCount: 0,
    winAmount: 0,
    profit: 0,
  };
  if (!marketId || String(marketId).startsWith('starline-')) return empty;

  const parsed = parseMatkaResult(result);
  if (!parsed.hasOpen && session !== 'close') return empty;

  await ensureDeclareColumns();
  const marketRows = await query(
    `SELECT open_time AS openTime, close_time AS closeTime
     FROM markets WHERE id = :id LIMIT 1`,
    { id: marketId }
  );
  const date =
    resultDate ||
    marketGameDateForMarket(marketRows[0]?.openTime, marketRows[0]?.closeTime);
  const bounds = isSlotMarketId(marketId)
    ? istDayBounds(date)
    : marketBidBounds(date, marketRows[0]?.openTime, marketRows[0]?.closeTime);
  const allowed = new Set(['pending', 'won', 'lost']);
  const statusList = (statuses || ['pending'])
    .map((s) => String(s))
    .filter((s) => allowed.has(s));
  if (!statusList.length) return empty;
  const statusSql = statusList.map((s) => `'${s}'`).join(', ');

  const daily = await query(
    `SELECT result_updated_at AS resultUpdatedAt,
            open_declared_at AS openDeclaredAt,
            close_declared_at AS closeDeclaredAt
     FROM market_daily
     WHERE market_id = :marketId AND result_date = :date
     LIMIT 1`,
    { marketId, date }
  );

  const bids = await query(
    `SELECT id, user_id AS userId, game_id AS gameId, game_name AS gameName,
            number_value AS number, points, session, status, win_amount AS winAmount,
            created_at AS createdAt
     FROM bids
     WHERE market_id = :marketId
       AND status IN (${statusSql})
       AND created_at >= :startSql
       AND created_at < :endSql`,
    {
      marketId,
      startSql: toMysqlDatetime(bounds.start),
      endSql: toMysqlDatetime(bounds.end),
    }
  );

  const kind = rateKind(marketId);
  let bidCount = 0;
  let bidAmount = 0;
  let winnerCount = 0;
  let winAmount = 0;

  for (const bid of bids || []) {
    if (!bidInSession(bid, session)) continue;
    if (
      statuses.includes('pending') &&
      !canSettleBid(bid, parsed, marketId)
    ) {
      continue;
    }
    bidCount += 1;
    bidAmount += Number(bid.points || 0);
    const late = bidPlacedAfterResult(bid, daily[0], parsed, marketId);
    const won =
      !late &&
      (bid.status === 'won' ||
        (bid.status === 'pending' && isWinningBid(bid, result, marketId)));
    if (!won) continue;
    winnerCount += 1;
    const stored = Number(bid.winAmount || 0);
    winAmount += stored > 0 ? stored : await payoutFor(kind, bid.gameId, bid.points);
  }

  bidAmount = Math.round(bidAmount * 100) / 100;
  winAmount = Math.round(winAmount * 100) / 100;
  return {
    bidCount,
    bidAmount,
    winnerCount,
    winAmount,
    profit: Math.round((bidAmount - winAmount) * 100) / 100,
  };
}

/** Pay any pending winners whose result is already declared. */
let catchUpRunning = false;

async function settleDeclaredPendingBids() {
  if (catchUpRunning) return { markets: 0, won: 0 };
  catchUpRunning = true;
  try {
    return await runSettleCatchUp();
  } finally {
    catchUpRunning = false;
  }
}

async function runSettleCatchUp() {
  const from = shiftIstDate(marketGameDateString(), -14);
  // Only days that have a pending bid. The window is padded by a day on each
  // side to cover UTC storage and overnight markets.
  const rows = await query(
    `SELECT md.market_id AS marketId, md.market_name AS marketName,
            md.result, DATE_FORMAT(md.result_date, '%Y-%m-%d') AS resultDate
     FROM market_daily md
     WHERE md.result_declared = 1
       AND md.result_date >= :fromDate
       AND md.market_id NOT LIKE 'starline-%'
       AND EXISTS (
         SELECT 1 FROM bids b
         WHERE b.market_id = md.market_id AND b.status = 'pending'
           AND b.created_at >= DATE_SUB(md.result_date, INTERVAL 1 DAY)
           AND b.created_at < DATE_ADD(md.result_date, INTERVAL 2 DAY)
       )
     ORDER BY md.result_date ASC`,
    { fromDate: from }
  );

  let won = 0;
  for (const row of rows) {
    try {
      const out = await settleMarketBids({
        marketId: row.marketId,
        marketName: row.marketName,
        result: row.result,
        resultDate: row.resultDate,
      });
      won += Number(out.won || 0);
    } catch (err) {
      console.error('[settle] catch-up failed', row.marketId, err.message);
    }
  }
  if (rows.length) {
    console.log(`[settle] Catch-up scanned ${rows.length} declared markets, won ${won}`);
  }
  return { markets: rows.length, won };
}

module.exports = {
  settleMarketBids,
  settleDeclaredPendingBids,
  summarizeMarketBids,
  isWinningBid,
  bidPlacedAfterResult,
  JODI_GAMES,
  SANGAM_GAMES,
};
