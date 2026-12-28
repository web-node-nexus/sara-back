/**
 * Player withdrawal history for the admin profile.
 * Auto = sent through the payment gateway, Manually = paid by admin from bank
 * (requests still waiting for a decision are listed here too).
 */
const { query } = require('../config/db');
const { isStatusEditable, statusView } = require('./withdrawStatus');

const HISTORY_LIMIT = 100;

function money(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function channelOf(row) {
  if (row.status === 'pending') return 'manually';
  return row.clientRefId && String(row.payoutStatus || '').toLowerCase() !== 'manual'
    ? 'auto'
    : 'manually';
}

function outcomeOf(row, channel) {
  if (row.status === 'paid') return 'success';
  if (row.status === 'pending') return 'pending';
  if (row.status === 'processing' || row.status === 'approved') return 'processing';
  if (row.status === 'rejected') return channel === 'auto' ? 'failed' : 'rejected';
  return 'pending';
}

function destinationOf(row) {
  const upi = String(row.upiId || '').trim();
  if (upi) return { method: 'upi', label: upi };
  const acct = String(row.accountNumber || '').replace(/\s+/g, '');
  return {
    method: 'bank',
    label: [row.bankName, acct ? `A/C ${acct}` : null].filter(Boolean).join(' · '),
  };
}

async function loadPlayerWithdrawals(userId) {
  const [totals] = await query(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'paid' AND client_ref_id IS NOT NULL
                         AND COALESCE(payout_status, '') <> 'Manual' THEN amount END), 0) AS auto,
       COALESCE(SUM(CASE WHEN status = 'paid' AND (client_ref_id IS NULL
                         OR payout_status = 'Manual') THEN amount END), 0) AS manually,
       COALESCE(SUM(CASE WHEN status = 'pending' THEN amount END), 0) AS pending
     FROM withdraw_requests
     WHERE user_id = :userId`,
    { userId }
  );

  const rows = await query(
    `SELECT id, amount, status, admin_remark AS adminRemark,
            upi_id AS upiId, account_name AS accountName,
            account_number AS accountNumber, ifsc, bank_name AS bankName,
            client_ref_id AS clientRefId, payout_txn_id AS payoutTxnId,
            payout_status AS payoutStatus, created_at AS createdAt
     FROM withdraw_requests
     WHERE user_id = :userId
     ORDER BY id DESC
     LIMIT ${HISTORY_LIMIT}`,
    { userId }
  );

  const items = rows.map((row) => {
    const channel = channelOf(row);
    const dest = destinationOf(row);
    return {
      id: Number(row.id),
      channel,
      status: outcomeOf(row, channel),
      amount: money(row.amount),
      txnId: row.payoutTxnId || row.clientRefId || null,
      method: dest.method,
      destination: dest.label,
      accountName: row.accountName || null,
      ifsc: row.ifsc || null,
      remark: row.adminRemark || null,
      statusView: statusView(row.status),
      statusEditable: isStatusEditable(row),
      createdAt: row.createdAt,
    };
  });

  const auto = money(totals?.auto);
  const manually = money(totals?.manually);
  return {
    summary: {
      auto,
      manually,
      pending: money(totals?.pending),
      paidTotal: money(auto + manually),
    },
    items,
  };
}

module.exports = { loadPlayerWithdrawals };
