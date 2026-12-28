/**
 * Admin "Withdrawal Request" list.
 *
 * `open` = pending + processing. When an open filter is combined with a date,
 * requests that are still open from earlier days are appended as `carried`
 * rows so nothing the admin forgot to settle silently drops off the list.
 */
const { query } = require('../config/db');
const { statusView, isStatusEditable } = require('./withdrawStatus');

const ALLOWED = ['pending', 'processing', 'approved', 'paid', 'rejected'];
const OPEN = ['pending', 'processing'];
const DAY_LIMIT = 200;
const CARRY_LIMIT = 100;

function resolveStatuses(status) {
  if (status === 'all') return ALLOWED;
  if (status === 'open') return OPEN;
  return ALLOWED.includes(status) ? [status] : [];
}

function istDayRange(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const from = new Date(`${date}T00:00:00+05:30`);
  if (Number.isNaN(from.getTime())) return null;
  return { from, to: new Date(from.getTime() + 24 * 60 * 60 * 1000) };
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (c) => `\\${c}`);
}

const SELECT = `SELECT w.id, w.user_id AS userId, w.amount, w.status, w.note,
       w.admin_remark AS adminRemark,
       w.upi_id AS upiId, w.account_name AS accountName,
       w.account_number AS accountNumber, w.ifsc, w.bank_name AS bankName,
       w.client_ref_id AS clientRefId, w.payout_txn_id AS payoutTxnId,
       w.payout_status AS payoutStatus,
       w.created_at AS createdAt, u.name AS userName, u.phone,
       wal.balance AS walletBalance
  FROM withdraw_requests w
  JOIN users u ON u.id = w.user_id
  LEFT JOIN wallets wal ON wal.user_id = w.user_id`;

function shape(row, carried) {
  const upiId = row.upiId || null;
  return {
    ...row,
    amount: Number(row.amount),
    walletBalance: Number(row.walletBalance || 0),
    payoutType: upiId ? 'upi' : 'bank',
    upiApp: upiId ? row.bankName || 'UPI' : null,
    mode: row.clientRefId ? 'auto' : row.payoutStatus === 'Manual' ? 'manual' : null,
    statusView: statusView(row.status),
    statusEditable: isStatusEditable(row),
    carried,
  };
}

function sum(rows) {
  return Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
}

/**
 * @param {{ status?: string, date?: string, q?: string }} input
 */
async function listAdminWithdraws({ status = 'pending', date = '', q = '' }) {
  const statuses = resolveStatuses(String(status));
  if (!statuses.length) {
    const err = new Error('Unknown status filter');
    err.status = 400;
    err.code = 'BAD_STATUS';
    throw err;
  }

  const named = {};
  const keys = statuses.map((s, i) => {
    named[`s${i}`] = s;
    return `:s${i}`;
  });
  let base = `w.status IN (${keys.join(',')})`;
  const search = String(q || '').trim().slice(0, 60);
  if (search) {
    named.q = `%${escapeLike(search)}%`;
    base += ` AND (u.name LIKE :q OR u.phone LIKE :q)`;
  }

  const range = istDayRange(String(date || '').trim());
  let dayWhere = base;
  if (range) {
    named.from = range.from;
    named.to = range.to;
    dayWhere += ` AND w.created_at >= :from AND w.created_at < :to`;
  }

  const dayRows = await query(
    `${SELECT} WHERE ${dayWhere} ORDER BY w.id DESC LIMIT ${DAY_LIMIT}`,
    named
  );
  const items = dayRows.map((r) => shape(r, false));

  const openOnly = statuses.filter((s) => OPEN.includes(s));
  let carried = [];
  if (range && openOnly.length) {
    const carryNamed = { ...named };
    const carryKeys = openOnly.map((s, i) => {
      carryNamed[`c${i}`] = s;
      return `:c${i}`;
    });
    let carryWhere = `w.status IN (${carryKeys.join(',')}) AND w.created_at < :from`;
    if (search) carryWhere += ` AND (u.name LIKE :q OR u.phone LIKE :q)`;
    const rows = await query(
      `${SELECT} WHERE ${carryWhere} ORDER BY w.id DESC LIMIT ${CARRY_LIMIT}`,
      carryNamed
    );
    carried = rows.map((r) => shape(r, true));
  }

  return {
    items: [...items, ...carried],
    totalAmount: sum(items),
    carriedCount: carried.length,
    carriedAmount: sum(carried),
  };
}

module.exports = { listAdminWithdraws, resolveStatuses };
