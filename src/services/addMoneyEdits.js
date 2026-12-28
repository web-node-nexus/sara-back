/**
 * Admin edits of manual Add Money credits.
 *
 * The original ledger row is never rewritten: each edit books its own wallet
 * adjustment (ref_type 'add_money_edit', ref_id = original ledger id) so the
 * passbook shows the change, while reports use the effective amount
 * (original + every delta) for the original credit.
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { memoizeSchema } = require('./schemaUtils');
const { isAdminManualCredit } = require('../utils/addFundHistory');

const EDIT_REF_TYPE = 'add_money_edit';
const MAX_AMOUNT = 500000;

/** Mirrors migration 046 so a deploy without `migrate` cannot break reports. */
const ensureAddMoneyEditSchema = memoizeSchema(async () => {
  await query(
    `CREATE TABLE IF NOT EXISTS add_money_edits (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       ledger_id BIGINT UNSIGNED NOT NULL,
       user_id BIGINT UNSIGNED NOT NULL,
       old_amount DECIMAL(14,2) NOT NULL,
       new_amount DECIMAL(14,2) NOT NULL,
       delta DECIMAL(14,2) NOT NULL,
       correction_ledger_id BIGINT UNSIGNED NULL,
       edited_by BIGINT UNSIGNED NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       KEY idx_add_money_edits_ledger (ledger_id),
       KEY idx_add_money_edits_user (user_id, created_at),
       CONSTRAINT fk_add_money_edit_ledger FOREIGN KEY (ledger_id)
         REFERENCES wallet_ledger(id) ON DELETE CASCADE,
       CONSTRAINT fk_add_money_edit_user FOREIGN KEY (user_id)
         REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
});

/** LEFT JOIN target: per original ledger row, summed edit deltas. Alias `e`. */
const EDIT_TOTALS_JOIN = `LEFT JOIN (
    SELECT ledger_id, SUM(delta) AS delta, COUNT(*) AS editCount,
           MAX(created_at) AS editedAt
    FROM add_money_edits
    GROUP BY ledger_id
  ) e ON e.ledger_id = l.id`;

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function rs(n) {
  return `Rs.${round2(n).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * @param {{ ledgerId: number, newAmount: number, actorId: number }} input
 */
async function editManualAddMoney({ ledgerId, newAmount, actorId }) {
  await ensureAddMoneyEditSchema();
  const target = round2(newAmount);
  if (!(target > 0) || target > MAX_AMOUNT) {
    throw httpError(400, 'BAD_AMOUNT', `Amount must be between Rs.1 and ${rs(MAX_AMOUNT)}`);
  }

  const out = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT l.id, l.user_id AS userId, l.type, l.amount, l.note,
              l.ref_type AS refType, u.name, u.phone
       FROM wallet_ledger l
       JOIN users u ON u.id = l.user_id
       WHERE l.id = ?
       LIMIT 1
       FOR UPDATE`,
      [ledgerId]
    );
    const row = rows[0];
    if (!row) throw httpError(404, 'NOT_FOUND', 'Transaction not found');
    if (!isAdminManualCredit(row)) {
      throw httpError(
        400,
        'NOT_EDITABLE',
        'Only manually added money can be edited. Gateway and UPI deposits are automatic.'
      );
    }

    const [edits] = await conn.execute(
      `SELECT COALESCE(SUM(delta), 0) AS delta FROM add_money_edits WHERE ledger_id = ?`,
      [ledgerId]
    );
    const current = round2(Number(row.amount) + Number(edits[0]?.delta || 0));
    const delta = round2(target - current);
    if (Math.abs(delta) < 0.01) {
      throw httpError(400, 'NO_CHANGE', 'The new amount is the same as the current amount');
    }

    await conn.execute(`INSERT IGNORE INTO wallets (user_id, balance) VALUES (?, 0)`, [row.userId]);
    const [wallets] = await conn.execute(
      `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
      [row.userId]
    );
    const balanceBefore = round2(wallets[0]?.balance);
    if (delta < 0 && balanceBefore < -delta) {
      throw httpError(
        400,
        'INSUFFICIENT_BALANCE',
        `User wallet has only ${rs(balanceBefore)}. Cannot reduce by ${rs(-delta)}.`
      );
    }
    const balance = round2(balanceBefore + delta);

    await conn.execute(
      `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
      [balance, row.userId]
    );
    const [ins] = await conn.execute(
      `INSERT INTO wallet_ledger
         (user_id, type, amount, balance_after, note, ref_type, ref_id)
       VALUES (?, 'adjust', ?, ?, ?, ?, ?)`,
      [
        row.userId,
        delta,
        balance,
        `Add money updated: ${rs(current)} to ${rs(target)}`,
        EDIT_REF_TYPE,
        String(ledgerId),
      ]
    );
    await conn.execute(
      `INSERT INTO add_money_edits
         (ledger_id, user_id, old_amount, new_amount, delta, correction_ledger_id, edited_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ledgerId, row.userId, current, target, delta, Number(ins.insertId), actorId || null]
    );

    return {
      ledgerId: Number(ledgerId),
      userId: Number(row.userId),
      name: row.name || 'User',
      oldAmount: current,
      newAmount: target,
      delta,
      balance,
      correctionLedgerId: Number(ins.insertId),
    };
  });

  await cache.del(`wallet:${out.userId}`);
  return out;
}

module.exports = {
  EDIT_REF_TYPE,
  EDIT_TOTALS_JOIN,
  MAX_AMOUNT,
  ensureAddMoneyEditSchema,
  editManualAddMoney,
};
