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
  marketGameDayBounds,
  toMysqlDatetime,
  marketGameDateString,
  shiftIstDate,
} = require('../utils/istDate');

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

  const date = resultDate || marketGameDateString();
  const bounds = isSlotMarketId(marketId)
    ? istDayBounds(date)
    : marketGameDayBounds(date);

  const bids = await query(
    `SELECT id, user_id AS userId, game_id AS gameId, game_name AS gameName,
            number_value AS number, points, session, status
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
      const won = isWinningBid(b, result, marketId);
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

/** Pay any pending winners whose result is already declared. */
async function settleDeclaredPendingBids() {
  const from = shiftIstDate(marketGameDateString(), -14);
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
  isWinningBid,
  JODI_GAMES,
  SANGAM_GAMES,
};
