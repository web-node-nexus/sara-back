/**
 * Withdrawal decisions and payout settlement.
 * Every state change is a guarded transition, so webhooks, the reconcile job
 * and admin taps can race without double refunds or duplicate alerts.
 */
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { config } = require('../config/env');
const { createPayout, checkPayoutStatus } = require('../modules/payments/imb');
const { notifyWithdrawEventAsync } = require('./withdrawNotifications');

const RECONCILE_INTERVAL_MS = 60_000;
const RECONCILE_MIN_AGE_SEC = 30;
const RECONCILE_LOOKBACK_DAYS = 7;
const RECONCILE_BATCH = 20;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function lockWithdraw(conn, id) {
  const [rows] = await conn.execute(
    `SELECT * FROM withdraw_requests WHERE id = ? FOR UPDATE`,
    [id]
  );
  return rows[0] || null;
}

function assertPending(wr) {
  if (!wr) throw httpError(404, 'NOT_FOUND', 'Withdrawal request not found');
  if (wr.status === 'processing') {
    throw httpError(409, 'PAYOUT_IN_PROGRESS', 'Payout already in progress');
  }
  if (wr.status !== 'pending') {
    throw httpError(409, 'ALREADY_DECIDED', 'This request was already decided');
  }
}

async function refundInTx(conn, wr, note) {
  const [wallets] = await conn.execute(
    `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
    [wr.user_id]
  );
  if (!wallets[0]) return null;
  const balance = Number(wallets[0].balance) + Number(wr.amount);
  await conn.execute(
    `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
    [balance, wr.user_id]
  );
  await conn.execute(
    `INSERT INTO wallet_ledger
      (user_id, type, amount, balance_after, note, ref_type, ref_id)
     VALUES (?, 'adjust', ?, ?, ?, 'withdraw_request', ?)`,
    [wr.user_id, wr.amount, balance, note, String(wr.id)]
  );
  return balance;
}

/** Admin paid the user from their own bank ("Accept With Bank"). */
async function markManualPaid(id, actorId) {
  await withTransaction(async (conn) => {
    const wr = await lockWithdraw(conn, id);
    assertPending(wr);
    await conn.execute(
      `UPDATE withdraw_requests
       SET status = 'paid', payout_status = 'Manual'
       WHERE id = ?`,
      [id]
    );
  });
  notifyWithdrawEventAsync('paid', id, { mode: 'manual', actorId });
  return { status: 'paid' };
}

async function rejectWithdraw(id, actorId, reason) {
  const remark = String(reason || '').trim().slice(0, 255) || null;
  const out = await withTransaction(async (conn) => {
    const wr = await lockWithdraw(conn, id);
    assertPending(wr);
    const balance = await refundInTx(conn, wr, 'Withdraw rejected — refund');
    await conn.execute(
      `UPDATE withdraw_requests
       SET status = 'rejected', admin_remark = COALESCE(?, admin_remark)
       WHERE id = ?`,
      [remark, id]
    );
    return { balance, userId: wr.user_id };
  });
  await cache.del(`wallet:${out.userId}`);
  notifyWithdrawEventAsync('rejected', id, { mode: 'manual', actorId });
  return { status: 'rejected', balance: out.balance };
}

/** Gateway confirmed the transfer. Returns true only on the first transition. */
async function markPayoutPaid(id, txnId) {
  const result = await query(
    `UPDATE withdraw_requests
     SET status = 'paid',
         payout_status = 'Success',
         payout_txn_id = COALESCE(:txn, payout_txn_id)
     WHERE id = :id AND status IN ('pending', 'processing')`,
    { id, txn: txnId || null }
  );
  const changed = Number(result.affectedRows || 0) > 0;
  if (changed) notifyWithdrawEventAsync('paid', id, { mode: 'auto' });
  return changed;
}

/** Gateway rejected the transfer: refund once and close the request. */
async function failPayout(id, reason) {
  const out = await withTransaction(async (conn) => {
    const wr = await lockWithdraw(conn, id);
    if (!wr || !['pending', 'processing'].includes(wr.status)) return null;
    await refundInTx(conn, wr, 'Withdraw payout failed — refund');
    await conn.execute(
      `UPDATE withdraw_requests
       SET status = 'rejected', payout_status = ?
       WHERE id = ?`,
      [String(reason || 'Fail').slice(0, 40), id]
    );
    return { userId: wr.user_id };
  });
  if (!out) return false;
  await cache.del(`wallet:${out.userId}`);
  notifyWithdrawEventAsync('failed', id, { mode: 'auto' });
  return true;
}

/** One-tap approve: send the money through the IMB payout API. */
async function approveWithGateway(id, actorId) {
  const locked = await withTransaction(async (conn) => {
    const wr = await lockWithdraw(conn, id);
    assertPending(wr);
    const clientRef = `WD${id}_${Date.now()}`;
    await conn.execute(
      `UPDATE withdraw_requests
       SET status = 'processing', client_ref_id = ?, payout_status = 'Initiated'
       WHERE id = ?`,
      [clientRef, id]
    );
    return { ...wr, client_ref_id: clientRef };
  });

  let payout;
  try {
    payout = await createPayout({
      amount: locked.amount,
      clientRef: locked.client_ref_id,
      accountNumber: locked.account_number,
      ifsc: locked.ifsc,
      accountName:
        locked.account_name || locked.upi_id || `user-${locked.user_id}`,
      bankName: locked.bank_name,
      upiId: locked.upi_id,
      tag: `SARA567 WD${id}`,
    });
  } catch (payoutErr) {
    await failPayout(id, payoutErr.message);
    throw httpError(
      502,
      'IMB_PAYOUT_FAILED',
      payoutErr.message || 'Payout failed'
    );
  }

  const settled = config.imb.mock || Number(payout.responseCode) === 112;
  if (settled) {
    await markPayoutPaid(id, payout.txnId);
  } else {
    await query(
      `UPDATE withdraw_requests
       SET payout_txn_id = :txn, payout_status = :pst
       WHERE id = :id AND status = 'processing'`,
      { id, txn: payout.txnId, pst: payout.status || 'Initiated' }
    );
    notifyWithdrawEventAsync('processing', id, { mode: 'auto', actorId });
  }

  return {
    status: settled ? 'paid' : 'processing',
    payoutTxnId: payout.txnId,
    clientRefId: locked.client_ref_id,
  };
}

/** Fallback when the payout webhook never reaches the server. */
async function reconcileProcessingWithdrawals() {
  if (config.imb.mock) return { skipped: true };
  const rows = await query(
    `SELECT id, client_ref_id AS clientRef
     FROM withdraw_requests
     WHERE status = 'processing'
       AND client_ref_id IS NOT NULL
       AND updated_at < DATE_SUB(NOW(), INTERVAL ${RECONCILE_MIN_AGE_SEC} SECOND)
       AND created_at >= DATE_SUB(NOW(), INTERVAL ${RECONCILE_LOOKBACK_DAYS} DAY)
     ORDER BY id ASC
     LIMIT ${RECONCILE_BATCH}`
  );
  let paid = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const checked = await checkPayoutStatus(row.clientRef);
      if (checked.paid && (await markPayoutPaid(row.id, null))) paid += 1;
      else if (checked.failed && (await failPayout(row.id, checked.status))) {
        failed += 1;
      }
    } catch (err) {
      console.error(`[withdraw-reconcile] #${row.id}:`, err.message || err);
    }
  }
  return { checked: rows.length, paid, failed };
}

function startWithdrawReconcileJob() {
  const tick = () => {
    void reconcileProcessingWithdrawals().catch((err) =>
      console.error('[withdraw-reconcile]', err.message || err)
    );
  };
  setTimeout(tick, 20_000).unref?.();
  setInterval(tick, RECONCILE_INTERVAL_MS).unref?.();
}

module.exports = {
  httpError,
  lockWithdraw,
  refundInTx,
  markManualPaid,
  rejectWithdraw,
  approveWithGateway,
  markPayoutPaid,
  failPayout,
  reconcileProcessingWithdrawals,
  startWithdrawReconcileJob,
};
