/**
 * Settle pending Full / Half Sangam bids after a full market result is declared.
 * Full Sangam: both open + close panas must match (jodi alone is not enough).
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { payoutFor } = require('./gameRates');
const { parseMatkaResult } = require('../utils/matkaResult');
const { isSangamWin } = require('./sangamRules');
const { marketGameDayBounds, toMysqlDatetime } = require('../utils/istDate');

const SANGAM_GAMES = new Set([
  'full-sangam',
  'half-sangam-a',
  'half-sangam-b',
]);

async function settleSangamBids({
  marketId,
  marketName,
  result,
  resultDate,
}) {
  const parsed = parseMatkaResult(result);
  if (!parsed.hasOpen || !parsed.hasClose || !parsed.openPana || !parsed.closePana) {
    return { settled: 0, won: 0, skipped: true };
  }

  const date = resultDate;
  const { start, end } = marketGameDayBounds(date);
  const bids = await query(
    `SELECT id, user_id AS userId, game_id AS gameId, game_name AS gameName,
            number_value AS number, points, status
     FROM bids
     WHERE market_id = :marketId
       AND status = 'pending'
       AND game_id IN ('full-sangam', 'half-sangam-a', 'half-sangam-b')
       AND created_at >= :startSql
       AND created_at < :endSql`,
    {
      marketId,
      startSql: toMysqlDatetime(start),
      endSql: toMysqlDatetime(end),
    }
  );

  if (!bids.length) return { settled: 0, won: 0, skipped: false };

  let wonCount = 0;
  const touchedUsers = new Set();

  await withTransaction(async (conn) => {
    for (const b of bids) {
      if (!SANGAM_GAMES.has(b.gameId)) continue;
      const won = !!isSangamWin(b.gameId, b.number, result);
      await conn.execute(
        `UPDATE bids
         SET status = :status, win_amount = :winAmount
         WHERE id = :id AND status = 'pending'`,
        {
          status: won ? 'won' : 'lost',
          winAmount: 0,
          id: b.id,
        }
      );

      if (!won) continue;

      const payout = await payoutFor('main', b.gameId, b.points);
      wonCount += 1;
      touchedUsers.add(b.userId);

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
        `UPDATE bids SET win_amount = :winAmount WHERE id = :id`,
        { winAmount: payout, id: b.id }
      );
      await conn.execute(
        `INSERT INTO wallet_ledger
          (user_id, type, amount, balance_after, note, ref_type, ref_id)
         VALUES (:userId, 'win', :amount, :balanceAfter, :note, 'bids', :refId)`,
        {
          userId: b.userId,
          amount: payout,
          balanceAfter: balance,
          note: `Sangam win · ${marketName || marketId} · ${b.number}`,
          refId: String(b.id),
        }
      );
    }
  });

  for (const uid of touchedUsers) {
    await cache.del(`wallet:${uid}`);
  }

  return { settled: bids.length, won: wonCount, skipped: false };
}

module.exports = { settleSangamBids };
