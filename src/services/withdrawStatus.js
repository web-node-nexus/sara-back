/**
 * Admin status changes on withdrawals after the first decision.
 *
 * Wallet rules (the request already debited the wallet when it was placed):
 *   Approved -> Pending   no money moves, the request is open again
 *   Approved -> Rejected  amount refunded to the wallet
 *   Pending  -> Approved  marked paid manually (admin paid from bank)
 *   Pending  -> Rejected  amount refunded to the wallet
 *   Rejected -> Pending   amount held from the wallet again
 *   Rejected -> Approved  amount held again and marked paid manually
 *   Processing -> Approved  stuck gateway payout settled by hand (marked paid)
 *   Processing -> Rejected  stuck gateway payout refunded to the wallet
 * Gateway payouts that already succeeded cannot be changed. A processing payout
 * is re-checked with the gateway first so a paid transfer is never refunded.
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { config } = require('../config/env');
const { checkPayoutStatus } = require('../modules/payments/imb');
const { memoizeSchema } = require('./schemaUtils');
const {
  httpError,
  lockWithdraw,
  refundInTx,
  markPayoutPaid,
  failPayout,
} = require('./withdrawals');
const { notifyWithdrawEventAsync } = require('./withdrawNotifications');

const STATUS_VIEWS = ['pending', 'approved', 'rejected'];

/** Mirrors migration 047 so a deploy without `migrate` cannot break edits. */
const ensureWithdrawStatusSchema = memoizeSchema(async () => {
  await query(
    `CREATE TABLE IF NOT EXISTS withdraw_status_changes (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       withdraw_id BIGINT UNSIGNED NOT NULL,
       user_id BIGINT UNSIGNED NOT NULL,
       from_status VARCHAR(20) NOT NULL,
       to_status VARCHAR(20) NOT NULL,
       reason VARCHAR(255) NULL,
       ledger_id BIGINT UNSIGNED NULL,
       changed_by BIGINT UNSIGNED NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       KEY idx_withdraw_status_changes_wr (withdraw_id, id),
       KEY idx_withdraw_status_changes_user (user_id, created_at),
       CONSTRAINT fk_withdraw_status_change_wr FOREIGN KEY (withdraw_id)
         REFERENCES withdraw_requests(id) ON DELETE CASCADE,
       CONSTRAINT fk_withdraw_status_change_user FOREIGN KEY (user_id)
         REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
});

/** Status as the admin sees it: paid/approved collapse into "approved". */
function statusView(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'paid' || s === 'approved') return 'approved';
  if (s === 'rejected') return 'rejected';
  if (s === 'processing') return 'processing';
  return 'pending';
}

function isGatewayPayout(wr) {
  const payout = String(wr.payout_status ?? wr.payoutStatus ?? '').toLowerCase();
  const clientRef = wr.client_ref_id ?? wr.clientRefId;
  return Boolean(clientRef) && payout !== 'manual';
}

/** Whether the admin may still change this request's status. */
function isStatusEditable(wr) {
  const view = statusView(wr.status);
  if (view === 'approved' && isGatewayPayout(wr)) return false;
  return true;
}

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

async function holdAgainInTx(conn, wr, note) {
  await conn.execute(`INSERT IGNORE INTO wallets (user_id, balance) VALUES (?, 0)`, [wr.user_id]);
  const [wallets] = await conn.execute(
    `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
    [wr.user_id]
  );
  const before = round2(wallets[0]?.balance);
  const amount = round2(wr.amount);
  if (before < amount) {
    throw httpError(
      400,
      'INSUFFICIENT_BALANCE',
      `User wallet has only Rs.${before.toFixed(2)}. Rs.${amount.toFixed(2)} is needed to reopen this withdrawal.`
    );
  }
  const balance = round2(before - amount);
  await conn.execute(
    `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
    [balance, wr.user_id]
  );
  const [ins] = await conn.execute(
    `INSERT INTO wallet_ledger
      (user_id, type, amount, balance_after, note, ref_type, ref_id)
     VALUES (?, 'withdraw', ?, ?, ?, 'withdraw_request', ?)`,
    [wr.user_id, amount, balance, note, String(wr.id)]
  );
  return Number(ins.insertId);
}

async function lastLedgerId(conn, userId) {
  const [rows] = await conn.execute(
    `SELECT id FROM wallet_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
    [userId]
  );
  return rows[0] ? Number(rows[0].id) : null;
}

/**
 * Ask the gateway about a processing payout before the admin overrides it.
 * Returns 'paid' | 'failed' | null (unknown / still in flight / check failed).
 */
async function settleFromGateway(id) {
  const rows = await query(
    `SELECT status, client_ref_id AS clientRef FROM withdraw_requests WHERE id = :id LIMIT 1`,
    { id }
  );
  const wr = rows[0];
  if (!wr || wr.status !== 'processing' || !wr.clientRef || config.imb.mock) return null;
  let checked = null;
  try {
    checked = await checkPayoutStatus(wr.clientRef);
  } catch (err) {
    console.warn(`[withdraw-status] #${id} gateway check failed:`, err.message || err);
    return null;
  }
  if (checked?.paid) {
    await markPayoutPaid(id, null);
    return 'paid';
  }
  if (checked?.failed) {
    await failPayout(id, checked.status);
    return 'failed';
  }
  return null;
}

/**
 * @param {{ id: number, status: 'pending'|'approved'|'rejected', reason?: string, actorId: number }} input
 */
async function changeWithdrawStatus({ id, status, reason, actorId }) {
  if (!STATUS_VIEWS.includes(status)) {
    throw httpError(400, 'BAD_STATUS', 'Choose Pending, Approved or Rejected');
  }
  await ensureWithdrawStatusSchema();
  const remark = String(reason || '').trim().slice(0, 255) || null;

  const gateway = await settleFromGateway(id);
  if (gateway === 'paid') {
    if (status === 'rejected') {
      throw httpError(
        409,
        'GATEWAY_PAID',
        'The gateway has already sent this payout, so it was marked as paid and cannot be rejected.'
      );
    }
    if (status === 'approved') {
      const rows = await query(`SELECT user_id AS userId FROM withdraw_requests WHERE id = :id`, { id });
      return { id: Number(id), userId: Number(rows[0]?.userId), from: 'processing', status, viaGateway: true };
    }
  }
  if (gateway === 'failed' && status === 'rejected') {
    const rows = await query(`SELECT user_id AS userId FROM withdraw_requests WHERE id = :id`, { id });
    return { id: Number(id), userId: Number(rows[0]?.userId), from: 'processing', status, viaGateway: true };
  }

  const out = await withTransaction(async (conn) => {
    const wr = await lockWithdraw(conn, id);
    if (!wr) throw httpError(404, 'NOT_FOUND', 'Withdrawal request not found');
    const from = statusView(wr.status);
    if (from === 'processing' && status === 'pending') {
      throw httpError(
        400,
        'PAYOUT_IN_PROGRESS',
        'A gateway payout is in progress. Mark it Approved (paid) or Rejected (refund).'
      );
    }
    if (from === 'approved' && isGatewayPayout(wr)) {
      throw httpError(
        400,
        'GATEWAY_PAID',
        'This withdrawal was paid through the payment gateway and cannot be changed'
      );
    }
    if (from === status) {
      throw httpError(400, 'NO_CHANGE', `This withdrawal is already ${status}`);
    }

    let ledgerId = null;
    if (status === 'rejected') {
      const note =
        from === 'approved' ? 'Withdraw rejected after approval — refund' : 'Withdraw rejected — refund';
      await refundInTx(conn, wr, note);
      ledgerId = await lastLedgerId(conn, wr.user_id);
      await conn.execute(
        `UPDATE withdraw_requests
         SET status = 'rejected', admin_remark = COALESCE(?, admin_remark)
         WHERE id = ?`,
        [remark, id]
      );
    } else {
      if (from === 'rejected') {
        ledgerId = await holdAgainInTx(
          conn,
          wr,
          status === 'approved' ? 'Withdraw approved again' : 'Withdraw request reopened'
        );
      }
      await conn.execute(
        status === 'approved' && from === 'processing'
          ? `UPDATE withdraw_requests
             SET status = 'paid', payout_status = 'Manual',
                 admin_remark = COALESCE(?, admin_remark)
             WHERE id = ?`
          : status === 'approved'
          ? `UPDATE withdraw_requests
             SET status = 'paid', payout_status = 'Manual', client_ref_id = NULL,
                 payout_txn_id = NULL, admin_remark = COALESCE(?, admin_remark)
             WHERE id = ?`
          : `UPDATE withdraw_requests
             SET status = 'pending', payout_status = NULL, client_ref_id = NULL,
                 payout_txn_id = NULL, admin_remark = COALESCE(?, admin_remark)
             WHERE id = ?`,
        [remark, id]
      );
    }

    await conn.execute(
      `INSERT INTO withdraw_status_changes
         (withdraw_id, user_id, from_status, to_status, reason, ledger_id, changed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, wr.user_id, from, status, remark, ledgerId, actorId || null]
    );
    const [wallets] = await conn.execute(`SELECT balance FROM wallets WHERE user_id = ?`, [
      wr.user_id,
    ]);
    return {
      id: Number(id),
      userId: Number(wr.user_id),
      from,
      status,
      balance: round2(wallets[0]?.balance),
    };
  });

  await cache.del(`wallet:${out.userId}`);
  const event = status === 'approved' ? 'paid' : status === 'rejected' ? 'rejected' : 'reopened';
  notifyWithdrawEventAsync(event, id, { mode: 'manual', actorId, from: out.from });
  return out;
}

module.exports = {
  STATUS_VIEWS,
  ensureWithdrawStatusSchema,
  statusView,
  isGatewayPayout,
  isStatusEditable,
  changeWithdrawStatus,
};
