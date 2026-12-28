/**
 * Bid reverse for starline / jackpot slots — same effect as the main-market
 * reverse: winners' payouts are taken back, every settled bid returns to
 * pending, and the slot result for that day is removed (and held, so the
 * auto-result job waits for the admin to declare again).
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { istDayBounds, toMysqlDatetime } = require('../utils/istDate');
const { payoutFor } = require('./gameRates');
const { ensureSlotHoldSchema, holdSlotResult } = require('./slotResultHolds');

const SLOT_TABLE = { starline: 'starline_slots', jackpot: 'jackpot_slots' };
const DAY_MS = 24 * 60 * 60 * 1000;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

async function loadSlot(kind, slotId) {
  const rows = await query(
    `SELECT id, name FROM ${SLOT_TABLE[kind]} WHERE id = :id LIMIT 1`,
    { id: slotId }
  );
  if (!rows[0]) throw httpError(404, 'SLOT_NOT_FOUND', 'Slot not found');
  return rows[0];
}

async function loadCurrentResult(kind, slotId, date) {
  if (kind === 'starline') {
    const rows = await query(
      `SELECT result_display AS result FROM starline_results
       WHERE slot_id = :slotId AND result_date = :date LIMIT 1`,
      { slotId, date }
    );
    return rows[0]?.result ? String(rows[0].result) : null;
  }
  const rows = await query(
    `SELECT result FROM market_daily
     WHERE market_id = :slotId AND result_date = :date LIMIT 1`,
    { slotId, date }
  );
  return rows[0]?.result && /\d/.test(rows[0].result) ? String(rows[0].result) : null;
}

/**
 * Find the win ledger row for one settled bid. Jackpot (and new starline)
 * rows carry the bid id; older starline rows only have the note + amount.
 */
async function findWinLedger(conn, { kind, bid, slotName, bounds, used }) {
  const refType = kind === 'jackpot' ? 'bids' : 'starline';
  const [byRef] = await conn.execute(
    `SELECT id, amount FROM wallet_ledger
     WHERE user_id = ? AND type = 'win' AND ref_type = ? AND ref_id = ?
     ORDER BY id DESC LIMIT 1`,
    [bid.userId, refType, String(bid.id)]
  );
  if (byRef[0] && !used.has(Number(byRef[0].id))) return byRef[0];
  if (kind !== 'starline') return null;

  const [legacy] = await conn.execute(
    `SELECT id, amount FROM wallet_ledger
     WHERE user_id = ? AND type = 'win' AND ref_type = 'starline' AND ref_id IS NULL
       AND note = ? AND created_at >= ? AND created_at < ?
     ORDER BY id DESC LIMIT 5`,
    [
      bid.userId,
      `Starline win · ${slotName} · ${bid.number}`,
      toMysqlDatetime(bounds.start),
      toMysqlDatetime(new Date(bounds.start.getTime() + 2 * DAY_MS)),
    ]
  );
  return legacy.find((row) => !used.has(Number(row.id))) || null;
}

/**
 * @param {{ kind: 'starline'|'jackpot', slotId: string, resultDate: string, actorId?: number }} input
 */
async function reverseSlotResult({ kind, slotId, resultDate, actorId }) {
  if (!SLOT_TABLE[kind]) throw httpError(400, 'BAD_KIND', 'Choose starline or jackpot');
  const slot = await loadSlot(kind, slotId);
  const result = await loadCurrentResult(kind, slot.id, resultDate);
  if (!result) throw httpError(400, 'NO_RESULT', 'No result is declared for this slot on that date');

  await ensureSlotHoldSchema();
  const bounds = istDayBounds(resultDate);
  const startSql = toMysqlDatetime(bounds.start);
  const endSql = toMysqlDatetime(bounds.end);

  const out = await withTransaction(async (conn) => {
    const [bids] = await conn.execute(
      `SELECT id, user_id AS userId, game_id AS gameId, number_value AS number,
              points, status, win_amount AS winAmount
       FROM bids
       WHERE market_id = ? AND created_at >= ? AND created_at < ?
         AND status IN ('won', 'lost')
       FOR UPDATE`,
      [slot.id, startSql, endSql]
    );

    let winnersDeleted = 0;
    let deducted = 0;
    const affected = new Set();
    const used = new Set();

    for (const bid of bids) {
      if (bid.status !== 'won') continue;
      const ledger = await findWinLedger(conn, { kind, bid, slotName: slot.name, bounds, used });
      const payout = ledger
        ? round2(ledger.amount)
        : round2(Number(bid.winAmount) > 0 ? bid.winAmount : await payoutFor(kind, bid.gameId, bid.points));
      winnersDeleted += 1;
      if (!(payout > 0)) continue;

      const [wallets] = await conn.execute(
        `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
        [bid.userId]
      );
      if (!wallets[0]) continue;
      const nextBal = Math.max(0, round2(Number(wallets[0].balance) - payout));
      await conn.execute(
        `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
        [nextBal, bid.userId]
      );
      if (ledger) {
        used.add(Number(ledger.id));
        await conn.execute(`DELETE FROM wallet_ledger WHERE id = ?`, [ledger.id]);
      }
      deducted = round2(deducted + payout);
      affected.add(bid.userId);
    }

    if (bids.length) {
      await conn.execute(
        `UPDATE bids SET status = 'pending', win_amount = 0
         WHERE market_id = ? AND created_at >= ? AND created_at < ?
           AND status IN ('won', 'lost')`,
        [slot.id, startSql, endSql]
      );
    }

    if (kind === 'starline') {
      await conn.execute(
        `DELETE FROM starline_results WHERE slot_id = ? AND result_date = ?`,
        [slot.id, resultDate]
      );
    } else {
      await conn.execute(
        `UPDATE market_daily
         SET result = NULL, result_declared = 0, result_updated_at = NOW()
         WHERE market_id = ? AND result_date = ?`,
        [slot.id, resultDate]
      );
    }
    await holdSlotResult(conn, slot.id, resultDate, actorId);

    return {
      bidsUpdated: bids.length,
      winnersDeleted,
      amountDeducted: deducted,
      affectedUsers: [...affected],
    };
  });

  await Promise.all(out.affectedUsers.map((uid) => cache.del(`wallet:${uid}`)));

  return {
    ok: true,
    kind,
    slotId: slot.id,
    slotName: slot.name,
    date: resultDate,
    result,
    bidsUpdated: out.bidsUpdated,
    winnersDeleted: out.winnersDeleted,
    amountDeducted: out.amountDeducted,
    affectedUsers: out.affectedUsers.length,
  };
}

module.exports = { reverseSlotResult };
