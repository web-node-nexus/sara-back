/**
 * Shared declare-result helper for markets / jackpot (scraped or admin).
 * Updates markets + market_daily and returns whether push should fire.
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const {
  upsertMarketDaily,
  isDeclaredResult,
  ensureDeclareColumns,
} = require('./marketDaily');
const {
  notifyResultToAllPlayersAsync,
  detectResultKind,
} = require('./pushNotifications');
const {
  istDateString,
  marketGameDateString,
  marketGameDateForMarket,
  marketBidBounds,
  isSlotMarketId,
  toMysqlDatetime,
} = require('../utils/istDate');
const {
  mergeOpenClose,
  parseMatkaResult,
  formatOpenResult,
} = require('../utils/matkaResult');
const { settleMarketBids, summarizeMarketBids } = require('./settleMarketBids');

/**
 * @returns {{ ok: boolean, notified: boolean, result: string|null, kind: string }}
 */
async function declareMarketResult({
  marketId,
  marketName,
  result,
  openTime,
  closeTime,
  scrapeTiming,
  source = 'admin',
  session = 'full',
  resultDate,
}) {
  const incoming = String(result || '').trim();
  if (!incoming || !isDeclaredResult(incoming)) {
    const err = new Error('Enter a valid declared result (must include digits)');
    err.status = 400;
    err.code = 'INVALID_RESULT';
    throw err;
  }

  let name = marketName;
  let open = openTime || null;
  let close = closeTime || null;

  if (!name || !open || !close) {
    const rows = await query(
      `SELECT name, open_time AS openTime, close_time AS closeTime
       FROM markets WHERE id = :id LIMIT 1`,
      { id: marketId }
    );
    if (!rows[0] && !name) {
      const err = new Error('Market not found');
      err.status = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (rows[0]) {
      name = name || rows[0].name;
      open = open || rows[0].openTime;
      close = close || rows[0].closeTime;
    }
  }

  const date =
    resultDate ||
    (isSlotMarketId(marketId)
      ? istDateString()
      : marketGameDateForMarket(open, close));
  let resultVal = incoming;
  if (session === 'open' || session === 'close') {
    const daily = await query(
      `SELECT result FROM market_daily
       WHERE market_id = :id AND result_date = :date
       LIMIT 1`,
      { id: marketId, date }
    );
    resultVal = mergeOpenClose(daily[0]?.result || '', session, incoming);
  }

  const kind = detectResultKind({ marketId, marketName: name });
  const todayIst = isSlotMarketId(marketId)
    ? istDateString()
    : marketGameDateForMarket(open, close);

  const dailyOut = await upsertMarketDaily({
    marketId,
    marketName: name,
    openTime: open,
    closeTime: close,
    scrapeTiming: scrapeTiming || null,
    result: resultVal,
    resultDate: date,
    resultSource: 'admin',
  });

  if (date === todayIst) {
    await query(
      `UPDATE markets
       SET result = :result,
           result_updated_at = NOW()
       WHERE id = :id`,
      { id: marketId, result: resultVal }
    );
  }

  // Apps refetch as soon as the push lands, well before settlement ends.
  await cache.del('markets:v3');

  const shouldNotify = !!dailyOut?.shouldNotify && !!dailyOut.result;
  if (shouldNotify) {
    notifyResultToAllPlayersAsync({
      kind,
      marketId,
      marketName: name,
      result: dailyOut.result,
      resultDate: dailyOut.resultDate || todayIst,
    });
  }

  const sessionKey = session === 'open' || session === 'close' ? session : 'full';
  let stats = {
    bidCount: 0,
    bidAmount: 0,
    winnerCount: 0,
    winAmount: 0,
    profit: 0,
  };
  try {
    stats = await summarizeMarketBids({
      marketId,
      result: dailyOut?.result || resultVal,
      resultDate: dailyOut?.resultDate || date,
      session: sessionKey,
      statuses: ['pending', 'won', 'lost'],
    });
  } catch (err) {
    console.error('[declareResult] stats failed', err);
  }

  let settle = null;
  try {
    settle = await settleMarketBids({
      marketId,
      marketName: name,
      result: dailyOut?.result || resultVal,
      resultDate: dailyOut?.resultDate || date,
    });
  } catch (err) {
    console.error('[declareResult] settle failed', err);
  }

  return {
    ok: true,
    notified: shouldNotify,
    result: dailyOut?.result || resultVal,
    resultDate: dailyOut?.resultDate || todayIst,
    kind,
    source,
    marketId,
    marketName: name,
    settle,
    sangamSettle: settle,
    session,
    parsed: parseMatkaResult(dailyOut?.result || resultVal),
    stats,
  };
}

async function previewMarketResult({
  marketId,
  marketName,
  result,
  session = 'open',
  resultDate,
}) {
  const incoming = String(result || '').trim();
  if (!incoming || !isDeclaredResult(incoming)) {
    const err = new Error('Enter a valid declared result (must include digits)');
    err.status = 400;
    err.code = 'INVALID_RESULT';
    throw err;
  }

  const marketRows = await query(
    `SELECT name, open_time AS openTime, close_time AS closeTime
     FROM markets WHERE id = :id LIMIT 1`,
    { id: marketId }
  );
  const date =
    resultDate ||
    (isSlotMarketId(marketId)
      ? istDateString()
      : marketGameDateForMarket(
          marketRows[0]?.openTime,
          marketRows[0]?.closeTime
        ));
  const daily = await query(
    `SELECT result FROM market_daily
     WHERE market_id = :id AND result_date = :date
     LIMIT 1`,
    { id: marketId, date }
  );
  const resultVal =
    session === 'open' || session === 'close'
      ? mergeOpenClose(daily[0]?.result || '', session, incoming)
      : incoming;

  const sessionKey = session === 'open' || session === 'close' ? session : 'full';
  const stats = await summarizeMarketBids({
    marketId,
    result: resultVal,
    resultDate: date,
    session: sessionKey,
    statuses: ['pending', 'won', 'lost'],
  });
  const winners = await listPreviewWinners({
    marketId,
    result: resultVal,
    resultDate: date,
    session: sessionKey,
    openTime: marketRows[0]?.openTime,
    closeTime: marketRows[0]?.closeTime,
  });

  return {
    ok: true,
    marketId,
    marketName: marketName || marketRows[0]?.name || marketId,
    date,
    session,
    result: resultVal,
    displayResult:
      session === 'close'
        ? parseMatkaResult(resultVal).closeText || incoming
        : parseMatkaResult(resultVal).openText || incoming,
    stats,
    winners,
    dummy: true,
  };
}

async function listPreviewWinners({
  marketId,
  result,
  resultDate,
  session,
  openTime,
  closeTime,
}) {
  const { isWinningBid } = require('./settleMarketBids');
  const { payoutFor } = require('./gameRates');
  const bounds = isSlotMarketId(marketId)
    ? require('../utils/istDate').istDayBounds(resultDate)
    : marketBidBounds(resultDate, openTime, closeTime);
  const bids = await query(
    `SELECT b.id, b.user_id AS userId, u.name, u.phone,
            b.game_id AS gameId, b.game_name AS gameName,
            b.number_value AS number, b.points, b.session, b.status
     FROM bids b
     JOIN users u ON u.id = b.user_id
     WHERE b.market_id = :marketId
       AND b.status IN ('pending', 'won', 'lost')
       AND b.created_at >= :startSql
       AND b.created_at < :endSql
     ORDER BY b.id DESC
     LIMIT 400`,
    {
      marketId,
      startSql: toMysqlDatetime(bounds.start),
      endSql: toMysqlDatetime(bounds.end),
    }
  );
  const kind = String(marketId || '').startsWith('jackpot-')
    ? 'jackpot'
    : String(marketId || '').startsWith('starline-')
      ? 'starline'
      : 'main';
  const winners = [];
  for (const bid of bids || []) {
    if (session === 'open') {
      const jodiSangam = [
        'jodi',
        'jodi-bulk',
        'jodi-family',
        'red-jodi',
        'cycle-jodi',
        'digit-based-jodi',
        'double-digit',
        'full-sangam',
        'half-sangam-a',
        'half-sangam-b',
      ].includes(bid.gameId);
      if (jodiSangam) continue;
      if (bid.session === 'close') continue;
    } else if (session === 'close') {
      const jodiSangam = [
        'jodi',
        'jodi-bulk',
        'jodi-family',
        'red-jodi',
        'cycle-jodi',
        'digit-based-jodi',
        'double-digit',
        'full-sangam',
        'half-sangam-a',
        'half-sangam-b',
      ].includes(bid.gameId);
      if (!jodiSangam && bid.session !== 'close') continue;
    }
    if (!isWinningBid(bid, result, marketId)) continue;
    const winAmount = await payoutFor(kind, bid.gameId, bid.points);
    winners.push({
      bidId: bid.id,
      userId: bid.userId,
      name: bid.name || 'User',
      phone: bid.phone || '',
      gameName: bid.gameName || bid.gameId,
      number: bid.number,
      points: Number(bid.points || 0),
      session: bid.session || 'open',
      winAmount,
    });
  }
  return winners;
}

async function reverseMarketResult({ marketId, session, resultDate }) {
  await ensureDeclareColumns();
  const markets = await query(
    `SELECT id, name, open_time AS openTime, close_time AS closeTime
     FROM markets WHERE id = :id LIMIT 1`,
    { id: marketId }
  );
  if (!markets[0]) {
    const err = new Error('Market not found');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  const date =
    resultDate ||
    (isSlotMarketId(marketId)
      ? istDateString()
      : marketGameDateForMarket(markets[0].openTime, markets[0].closeTime));
  const sess = session === 'open' ? 'open' : 'close';

  const daily = await query(
    `SELECT id, result, result_declared AS declared
     FROM market_daily
     WHERE market_id = :id AND result_date = :date
     LIMIT 1`,
    { id: marketId, date }
  );
  if (!daily[0] || !daily[0].result) {
    const err = new Error('No result found for this date');
    err.status = 400;
    err.code = 'NO_RESULT';
    throw err;
  }

  const parsed = parseMatkaResult(daily[0].result);
  if (sess === 'close' && !parsed.hasClose) {
    const err = new Error('Close result has not been declared');
    err.status = 400;
    err.code = 'NO_CLOSE';
    throw err;
  }
  if (sess === 'open' && !parsed.hasOpen) {
    const err = new Error('Open result has not been declared');
    err.status = 400;
    err.code = 'NO_OPEN';
    throw err;
  }
  if (sess === 'open' && parsed.hasClose) {
    const err = new Error('Reverse the Close result first');
    err.status = 400;
    err.code = 'CLOSE_EXISTS';
    throw err;
  }

  const { start, end } = isSlotMarketId(marketId)
    ? require('../utils/istDate').istDayBounds(date)
    : marketBidBounds(date, markets[0].openTime, markets[0].closeTime);
  const startSql = toMysqlDatetime(start);
  const endSql = toMysqlDatetime(end);
  const sessionSql =
    sess === 'close'
      ? `AND (
           b.session = 'close'
           OR b.game_id IN (
             'jodi','jodi-bulk','jodi-family','red-jodi','cycle-jodi',
             'digit-based-jodi','double-digit',
             'full-sangam','half-sangam-a','half-sangam-b'
           )
         )`
      : `AND (b.session = 'open' OR b.session IS NULL)
         AND b.game_id NOT IN (
           'jodi','jodi-bulk','jodi-family','red-jodi','cycle-jodi',
           'digit-based-jodi','double-digit',
           'full-sangam','half-sangam-a','half-sangam-b'
         )`;

  const out = await withTransaction(async (conn) => {
    const [bids] = await conn.execute(
      `SELECT id, user_id AS userId, win_amount AS winAmount, status
       FROM bids b
       WHERE b.market_id = :marketId
         AND b.created_at >= :startSql
         AND b.created_at < :endSql
         AND b.status IN ('won', 'lost')
         ${sessionSql}
       FOR UPDATE`,
      { marketId, startSql, endSql }
    );

    let reversedWins = 0;
    let deducted = 0;
    const affected = new Set();

    for (const bid of bids || []) {
      const payout = Number(bid.winAmount || 0);
      if (bid.status === 'won' && payout > 0) {
        affected.add(bid.userId);
        const [wallets] = await conn.execute(
          `SELECT balance FROM wallets WHERE user_id = :userId FOR UPDATE`,
          { userId: bid.userId }
        );
        if (wallets[0]) {
          const nextBal = Math.max(0, Number(wallets[0].balance) - payout);
          await conn.execute(
            `UPDATE wallets SET balance = :balance, version = version + 1
             WHERE user_id = :userId`,
            { balance: nextBal, userId: bid.userId }
          );
          await conn.execute(
            `DELETE FROM wallet_ledger
             WHERE user_id = :userId
               AND type = 'win'
               AND ref_type = 'bids'
               AND ref_id = :refId`,
            { userId: bid.userId, refId: String(bid.id) }
          );
          deducted += payout;
        }
        reversedWins += 1;
      }
    }

    await conn.execute(
      `UPDATE bids b
       SET status = 'pending', win_amount = 0
       WHERE b.market_id = :marketId
         AND b.created_at >= :startSql
         AND b.created_at < :endSql
         AND b.status IN ('won', 'lost')
         ${sessionSql}`,
      { marketId, startSql, endSql }
    );

    let nextResult = null;
    let nextDeclared = 0;
    if (sess === 'close' && parsed.hasOpen) {
      nextResult = parsed.openText || formatOpenResult(daily[0].result);
      nextDeclared = nextResult ? 1 : 0;
    }

    await conn.execute(
      `UPDATE market_daily
       SET result = :result,
           result_declared = :declared,
           result_updated_at = NOW(),
           open_declared_at = IF(:keepOpen = 1, open_declared_at, NULL),
           close_declared_at = NULL,
           result_source = IF(:declared = 1, result_source, NULL)
       WHERE id = :id`,
      {
        id: daily[0].id,
        result: nextResult,
        declared: nextDeclared,
        keepOpen: sess === 'close' && parsed.hasOpen ? 1 : 0,
      }
    );

    const liveDate = isSlotMarketId(marketId)
      ? istDateString()
      : marketGameDateForMarket(markets[0].openTime, markets[0].closeTime);
    if (date === liveDate) {
      await conn.execute(
        `UPDATE markets SET result = :result, result_updated_at = NOW() WHERE id = :id`,
        { id: marketId, result: nextResult }
      );
    }

    return {
      reversedWins,
      deducted,
      nextResult,
      bidCount: (bids || []).length,
      affectedUsers: affected.size,
    };
  });

  await cache.del('markets:v3');

  return {
    ok: true,
    marketId,
    marketName: markets[0].name,
    date,
    session: sess,
    bidsUpdated: out.bidCount,
    winnersDeleted: out.reversedWins,
    amountDeducted: out.deducted,
    affectedUsers: out.affectedUsers,
    ...out,
  };
}

module.exports = {
  declareMarketResult,
  previewMarketResult,
  reverseMarketResult,
};
