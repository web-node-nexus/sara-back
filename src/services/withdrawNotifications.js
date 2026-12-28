/**
 * Withdrawal lifecycle alerts: the player and every active admin hear about
 * each transition (requested, approved/processing, paid, rejected, failed).
 */
const { query } = require('../config/db');
const { sendToTokenList } = require('./pushNotifications');
const { notifySystemEvent } = require('./notificationService');

function inr(amount) {
  const n = Number(amount || 0);
  return `₹${n.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function destination(wr) {
  const upi = String(wr.upi_id || '').trim();
  if (upi) return `UPI ${upi}`;
  const acct = String(wr.account_number || '').replace(/\s+/g, '');
  if (acct) return `bank account ending ${acct.slice(-4)}`;
  return 'your account';
}

function methodLabel(wr) {
  return String(wr.upi_id || '').trim() ? 'UPI' : 'Bank';
}

function readableRemark(remark) {
  const text = String(remark || '').trim();
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}

function userMessage(event, wr, name) {
  const amount = inr(wr.amount);
  switch (event) {
    case 'requested':
      return {
        title: 'Withdrawal request received',
        message: `Dear ${name}, your withdrawal request of ${amount} is pending approval.`,
      };
    case 'processing':
      return {
        title: 'Withdrawal approved',
        message: `Dear ${name}, ${amount} is being transferred to your ${destination(wr)}.`,
      };
    case 'paid': {
      const utr = String(wr.payout_txn_id || '').trim();
      const ref = wr.mode === 'auto' && utr ? ` Ref: ${utr}.` : '';
      return {
        title: 'Withdrawal successful',
        message: `Dear ${name}, ${amount} has been sent to your ${destination(wr)}.${ref}`,
      };
    }
    case 'rejected': {
      const reason = readableRemark(wr.admin_remark);
      return {
        title: 'Withdrawal rejected',
        message: `Dear ${name}, your withdrawal request of ${amount} was rejected${
          reason ? ` (${reason})` : ''
        }. The amount has been refunded to your wallet.`,
      };
    }
    case 'failed':
      return {
        title: 'Withdrawal failed',
        message: `Dear ${name}, the transfer of ${amount} could not be completed. The amount has been refunded to your wallet.`,
      };
    default:
      return null;
  }
}

function adminMessage(event, wr, name) {
  const amount = inr(wr.amount);
  const who = wr.phone ? `${name} (${wr.phone})` : name;
  switch (event) {
    case 'requested':
      return {
        title: 'New withdrawal request',
        message: `${who} requested ${amount} via ${methodLabel(wr)}.`,
      };
    case 'processing':
      return {
        title: 'Payout started',
        message: `${amount} to ${who} is being sent through the payment gateway.`,
      };
    case 'paid':
      return {
        title: 'Withdrawal paid',
        message: `${amount} paid to ${who}${wr.mode === 'auto' ? ' via payment gateway' : ' manually'}.`,
      };
    case 'rejected':
      return {
        title: 'Withdrawal rejected',
        message: `${amount} request of ${who} was rejected and refunded.`,
      };
    case 'failed':
      return {
        title: 'Withdrawal payout failed',
        message: `${amount} to ${who} failed at the gateway and was refunded.`,
      };
    default:
      return null;
  }
}

async function activeAdminTokens(excludeUserId) {
  const rows = await query(
    `SELECT DISTINCT dt.token
     FROM device_tokens dt
     INNER JOIN users u ON u.id = dt.user_id
     WHERE dt.is_active = 1
       AND u.role = 'admin'
       AND u.status = 'active'
       AND (:exclude IS NULL OR u.id <> :exclude)`,
    { exclude: excludeUserId ? Number(excludeUserId) : null }
  );
  return rows.map((r) => r.token).filter(Boolean);
}

async function loadContext(withdrawId) {
  const rows = await query(
    `SELECT w.*, u.name AS user_name, u.phone
     FROM withdraw_requests w
     JOIN users u ON u.id = w.user_id
     WHERE w.id = :id LIMIT 1`,
    { id: withdrawId }
  );
  return rows[0] || null;
}

/**
 * @param {'requested'|'processing'|'paid'|'rejected'|'failed'} event
 * @param {number} withdrawId
 * @param {{ mode?: 'auto'|'manual', actorId?: number }} [opts]
 */
async function notifyWithdrawEvent(event, withdrawId, opts = {}) {
  const wr = await loadContext(withdrawId);
  if (!wr) return;
  wr.mode = opts.mode || (wr.client_ref_id ? 'auto' : 'manual');
  const name = wr.user_name || 'User';
  const data = {
    withdrawId: String(wr.id),
    status: event,
    amount: String(wr.amount),
  };

  const forUser = userMessage(event, wr, name);
  const forAdmin = adminMessage(event, wr, name);

  const jobs = [];
  if (forUser) {
    jobs.push(
      notifySystemEvent({
        userId: wr.user_id,
        kind: 'withdraw',
        title: forUser.title,
        message: forUser.message,
        data,
      })
    );
  }
  if (forAdmin) {
    jobs.push(
      activeAdminTokens(opts.actorId).then((tokens) =>
        sendToTokenList({
          tokens,
          title: forAdmin.title,
          body: forAdmin.message,
          channelId: 'account',
          data: { ...data, type: 'withdraw_admin', kind: 'withdraw' },
        })
      )
    );
  }
  await Promise.allSettled(jobs);
}

function notifyWithdrawEventAsync(event, withdrawId, opts) {
  notifyWithdrawEvent(event, withdrawId, opts).catch((err) =>
    console.error(`[withdraw-notify] ${event} #${withdrawId}:`, err.message)
  );
}

module.exports = { notifyWithdrawEvent, notifyWithdrawEventAsync };
