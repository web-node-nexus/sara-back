/**
 * Staff wallet adjustments (admin credit/debit, provider add-fund).
 * Ledger rows use ref_type 'admin_adjust' so they count as manual Add Fund
 * everywhere; ref_id records the staff member who made the change.
 */
const { withTransaction } = require('../config/db');
const cache = require('../config/redis');

const DUPLICATE_WINDOW_SEC = 30;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/**
 * @param {{
 *   userId: number,
 *   amount: number,
 *   direction: 'credit'|'debit',
 *   note: string,
 *   actorId: number,
 *   guardDuplicate?: boolean,
 * }} input
 */
async function adjustPlayerWallet({ userId, amount, direction, note, actorId, guardDuplicate = false }) {
  const amt = round2(amount);
  if (!(amt > 0)) throw httpError(400, 'BAD_AMOUNT', 'Amount must be greater than zero');

  const out = await withTransaction(async (conn) => {
    const [users] = await conn.execute(
      `SELECT id FROM users WHERE id = ? AND role = 'player' LIMIT 1`,
      [userId]
    );
    if (!users[0]) throw httpError(404, 'NOT_FOUND', 'User not found');

    await conn.execute(
      `INSERT IGNORE INTO wallets (user_id, balance) VALUES (?, 0)`,
      [userId]
    );
    const [wallets] = await conn.execute(
      `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
      [userId]
    );

    if (guardDuplicate) {
      // Locking read: a plain SELECT would use this transaction's REPEATABLE READ
      // snapshot (taken before the wallet lock) and miss a credit committed by a
      // concurrent double-tap.
      const [recent] = await conn.execute(
        `SELECT id FROM wallet_ledger
         WHERE user_id = ? AND ref_type = 'admin_adjust' AND ref_id = ?
           AND amount = ?
           AND created_at >= NOW() - INTERVAL ${DUPLICATE_WINDOW_SEC} SECOND
         LIMIT 1
         LOCK IN SHARE MODE`,
        [userId, String(actorId), direction === 'credit' ? amt : -amt]
      );
      if (recent[0]) {
        if (direction === 'debit') {
          throw httpError(
            409,
            'DUPLICATE_DEBIT',
            'The same amount was deducted from this user a moment ago'
          );
        }
        throw httpError(
          409,
          'DUPLICATE_CREDIT',
          'The same amount was added to this user a moment ago'
        );
      }
    }

    let balance = Number(wallets[0].balance);
    if (direction === 'credit') {
      balance = round2(balance + amt);
    } else {
      if (balance < amt) throw httpError(400, 'INSUFFICIENT_BALANCE', 'Insufficient balance');
      balance = round2(balance - amt);
    }

    await conn.execute(
      `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
      [balance, userId]
    );
    const [ins] = await conn.execute(
      `INSERT INTO wallet_ledger
        (user_id, type, amount, balance_after, note, ref_type, ref_id)
       VALUES (?, 'adjust', ?, ?, ?, 'admin_adjust', ?)`,
      [
        userId,
        direction === 'credit' ? amt : -amt,
        balance,
        String(note || '').slice(0, 255),
        actorId ? String(actorId) : null,
      ]
    );
    return { balance, ledgerId: Number(ins.insertId) };
  });

  await cache.del(`wallet:${userId}`);
  return { ...out, amount: amt };
}

module.exports = { adjustPlayerWallet };
