/**
 * Player account statement: every wallet movement with a readable title,
 * badge and detail rows (bid numbers, withdraw destination, who added funds).
 * Shared by the admin Statement report and the provider user profile.
 */
const { query } = require('../config/db');
const { ADD_FUND_SQL } = require('../utils/addFundHistory');
const { toIso } = require('../utils/toIso');
const { EDIT_REF_TYPE, ensureAddMoneyEditSchema } = require('./addMoneyEdits');

const STATEMENT_TYPES = ['all', 'win', 'add', 'withdraw', 'bid'];

function money(n) {
  return Number(n || 0);
}

function rs(n) {
  return `Rs.${money(Math.abs(n)).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function parseBidNote(note) {
  const raw = String(note || '').trim();
  if (!raw.startsWith('#bid|')) return null;
  const parts = raw.split('|');
  if (parts.length < 5) return null;
  return {
    market: parts[1] || '',
    gameType: parts[2] || '',
    session: parts[3] || '',
    numbers: parts[4] || '',
    line: parts[5] || 'main',
  };
}

function sessionLabel(value) {
  const v = String(value || '').toLowerCase();
  if (v === 'open') return 'Open';
  if (v === 'close') return 'Close';
  if (v === 'jodi' || v === 'both') return 'Jodi';
  return value ? String(value) : '—';
}

function withdrawStatusLabel(status) {
  const v = String(status || '').toLowerCase();
  if (v === 'rejected') return 'Rejected';
  if (v === 'paid') return 'Paid';
  if (v === 'approved') return 'Approved';
  if (v === 'processing') return 'Processing';
  if (v === 'pending') return 'Pending';
  return status ? String(status) : 'Pending';
}

function matchWithdraw(row, requests, used) {
  const refId = Number(row.refId);
  if (refId > 0) {
    const hit = requests.find((w) => Number(w.id) === refId);
    if (hit) {
      used.add(Number(hit.id));
      return hit;
    }
  }
  const amt = Math.abs(Number(row.amount) || 0);
  const ts = new Date(row.createdAt).getTime();
  let best = null;
  let bestDiff = Infinity;
  for (const w of requests) {
    if (used.has(Number(w.id))) continue;
    if (Math.abs(Number(w.amount) - amt) > 0.009) continue;
    const diff = Math.abs(new Date(w.createdAt).getTime() - ts);
    if (diff < bestDiff) {
      best = w;
      bestDiff = diff;
    }
  }
  if (best && bestDiff <= 15 * 60 * 1000) {
    used.add(Number(best.id));
    return best;
  }
  return null;
}

function typeFilterSql(type) {
  if (type === 'win') return `AND l.type = 'win'`;
  if (type === 'add') return `AND (${ADD_FUND_SQL} OR l.ref_type = '${EDIT_REF_TYPE}')`;
  if (type === 'withdraw') return `AND l.type = 'withdraw'`;
  if (type === 'bid') return `AND l.type = 'bid'`;
  return '';
}

function namedIn(prefix, ids) {
  const params = {};
  const keys = ids.map((id, i) => {
    params[`${prefix}${i}`] = id;
    return `:${prefix}${i}`;
  });
  return { sql: keys.join(','), params };
}

async function loadBidsById(userId, rows) {
  const ids = [
    ...new Set(
      rows
        .filter(
          (r) =>
            (r.type === 'bid' || r.type === 'win') &&
            r.refId &&
            String(r.refType || '') === 'bids'
        )
        .map((r) => Number(r.refId))
        .filter((n) => n > 0)
    ),
  ];
  if (!ids.length) return {};
  const inList = namedIn('b', ids);
  const bidRows = await query(
    `SELECT id, market_name AS marketName, game_name AS gameName,
            number_value AS number, session, status
     FROM bids
     WHERE user_id = :userId AND id IN (${inList.sql})`,
    { userId, ...inList.params }
  );
  return Object.fromEntries(bidRows.map((b) => [Number(b.id), b]));
}

async function loadStaffNames(rows) {
  const ids = [
    ...new Set(
      rows
        .filter((r) => String(r.refType || '') === 'admin_adjust' && Number(r.refId) > 0)
        .map((r) => Number(r.refId))
    ),
  ];
  if (!ids.length) return {};
  const inList = namedIn('s', ids);
  const staff = await query(
    `SELECT id, name, role FROM users
     WHERE id IN (${inList.sql}) AND role IN ('admin', 'provider')`,
    inList.params
  );
  return Object.fromEntries(
    staff.map((s) => [
      Number(s.id),
      `${s.name || 'Staff'} (${s.role === 'admin' ? 'Admin' : 'Support'})`,
    ])
  );
}

/** Old/new amounts for edit rows, and the latest amount for edited originals. */
async function loadAddMoneyEdits(rows) {
  const correctionIds = rows
    .filter((r) => String(r.refType || '') === EDIT_REF_TYPE)
    .map((r) => Number(r.id));
  const originalIds = rows
    .filter((r) => r.type === 'adjust' && Number(r.amount) > 0 && String(r.refType || '') !== EDIT_REF_TYPE)
    .map((r) => Number(r.id));
  const result = { byCorrection: {}, latestByOriginal: {} };
  if (!correctionIds.length && !originalIds.length) return result;

  await ensureAddMoneyEditSchema();
  const ids = [...new Set([...correctionIds, ...originalIds])];
  const inList = namedIn('e', ids);
  const edits = await query(
    `SELECT x.id, x.ledger_id AS ledgerId, x.correction_ledger_id AS correctionId,
            x.old_amount AS oldAmount, x.new_amount AS newAmount,
            u.name AS editorName, u.role AS editorRole
     FROM add_money_edits x
     LEFT JOIN users u ON u.id = x.edited_by
     WHERE x.correction_ledger_id IN (${inList.sql}) OR x.ledger_id IN (${inList.sql})
     ORDER BY x.id ASC`,
    inList.params
  );
  for (const x of edits) {
    const editor = x.editorName
      ? `${x.editorName} (${x.editorRole === 'admin' ? 'Admin' : 'Support'})`
      : null;
    if (x.correctionId) {
      result.byCorrection[Number(x.correctionId)] = {
        oldAmount: money(x.oldAmount),
        newAmount: money(x.newAmount),
        editor,
      };
    }
    result.latestByOriginal[Number(x.ledgerId)] = money(x.newAmount);
  }
  return result;
}

function describeRow(r, ctx) {
  const ledgerType = r.type;
  let tab = 'All';
  if (ledgerType === 'win') tab = 'Win';
  else if (ledgerType === 'deposit' || ledgerType === 'adjust') tab = 'Add';
  else if (ledgerType === 'withdraw') tab = 'Withdraw';
  else if (ledgerType === 'bid') tab = 'Bid';

  const amt = money(r.amount);
  const signed = ledgerType === 'withdraw' || ledgerType === 'bid' ? -Math.abs(amt) : amt;
  const currentBalance = money(r.balanceAfter);
  const previousBalance = money(currentBalance - signed);
  const parsedBid = parseBidNote(r.note);
  const bid =
    (ledgerType === 'bid' || ledgerType === 'win') && r.refId
      ? ctx.bidsById[Number(r.refId)] || null
      : null;
  const wr =
    ledgerType === 'withdraw' || String(r.refType || '') === 'withdraw_request'
      ? matchWithdraw(r, ctx.withdraws, ctx.usedWithdraw)
      : null;

  const details = [];
  let title = ledgerType;
  let badge = String(ledgerType || '').toUpperCase();
  let badgeTone = 'neutral';

  if (ledgerType === 'bid') {
    title = 'Bid Placed';
    badge = 'BID';
    badgeTone = 'bid';
    const sessionRaw = bid?.session || parsedBid?.session || '';
    details.push(
      { label: 'Market', value: bid?.marketName || parsedBid?.market || '—' },
      { label: 'Session', value: sessionLabel(sessionRaw) },
      { label: 'Game Type', value: bid?.gameName || parsedBid?.gameType || '—' },
      { label: 'Numbers', value: bid?.number || parsedBid?.numbers || '—' },
      { label: 'Status', value: 'debit' }
    );
  } else if (ledgerType === 'withdraw') {
    const rejected = String(wr?.status || '').toLowerCase() === 'rejected';
    const note = String(r.note || '').toLowerCase();
    const reheld = note.includes('reopened') || note.includes('approved again');
    title = reheld
      ? note.includes('approved again')
        ? 'Withdraw Approved Again'
        : 'Withdraw Reopened'
      : rejected
        ? 'Request Reject'
        : 'Withdraw Request';
    badge = 'WITHDRAW';
    badgeTone = 'withdraw';
    const method = wr?.upiId ? 'UPI' : wr?.accountNumber ? 'Bank' : 'UPI';
    details.push({ label: 'Amount', value: rs(amt) });
    details.push({ label: 'Method', value: method });
    if (wr?.upiId) {
      details.push({ label: 'UPI ID', value: wr.upiId });
      details.push({ label: 'UPI Name', value: wr.accountName || ctx.user.name || '—' });
    } else if (wr?.accountNumber) {
      details.push({ label: 'Account', value: wr.accountNumber });
      details.push({ label: 'Holder', value: wr.accountName || '—' });
      if (wr.ifsc) details.push({ label: 'IFSC', value: wr.ifsc });
    }
    details.push({ label: 'Status', value: withdrawStatusLabel(wr?.status) });
    if (rejected && wr?.adminRemark) details.push({ label: 'Reason', value: wr.adminRemark });
    details.push({
      label: 'Type',
      value: wr?.clientRefId && String(wr.payoutStatus || '').toLowerCase() !== 'manual' ? 'Auto' : 'Manual',
    });
  } else if (ledgerType === 'win') {
    title = 'Win Credit';
    badge = 'WIN';
    badgeTone = 'win';
    const sessionRaw = bid?.session || parsedBid?.session || '';
    details.push(
      { label: 'Bid Play', value: bid?.number || parsedBid?.numbers || '—' },
      { label: 'Game', value: bid?.marketName || parsedBid?.market || '—' },
      { label: 'Type', value: bid?.gameName || parsedBid?.gameType || '—' },
      { label: 'Market', value: sessionLabel(sessionRaw) },
      { label: 'Line', value: parsedBid?.line || 'main' },
      { label: 'Status', value: 'credit' }
    );
  } else if (ledgerType === 'adjust' && String(r.refType || '') === EDIT_REF_TYPE) {
    const edit = ctx.edits.byCorrection[Number(r.id)];
    title = 'Add Money Updated';
    badge = 'UPDATED';
    badgeTone = signed >= 0 ? 'add' : 'withdraw';
    tab = 'Add';
    if (edit) {
      details.push({ label: 'Old Amount', value: rs(edit.oldAmount) });
      details.push({ label: 'New Amount', value: rs(edit.newAmount) });
    }
    details.push({ label: signed >= 0 ? 'Extra Added' : 'Deducted', value: rs(amt) });
    if (edit?.editor) details.push({ label: 'Updated by', value: edit.editor });
    details.push({ label: 'Status', value: signed >= 0 ? 'credit' : 'debit' });
    details.push({ label: 'Type', value: 'Manual' });
  } else if (ledgerType === 'adjust' && String(r.refType || '') === 'withdraw_request') {
    title = 'Withdraw Refund';
    badge = 'ADD';
    badgeTone = 'add';
    tab = 'Add';
    details.push({ label: 'Amount', value: rs(amt) });
    if (wr?.adminRemark) details.push({ label: 'Reason', value: wr.adminRemark });
    details.push({ label: 'Status', value: 'Refunded' });
    details.push({ label: 'Type', value: 'Manual' });
  } else {
    const isAdd = ledgerType === 'deposit' || (ledgerType === 'adjust' && signed >= 0);
    const adminCredit =
      String(r.refType || '') === 'admin_adjust' && signed >= 0;
    const manual = ledgerType === 'adjust' || String(r.refType || '') === 'admin_adjust';
    title = adminCredit ? 'Admin Credit' : isAdd ? 'Amount Added' : 'Admin Adjust';
    badge = isAdd ? 'ADD' : 'ADJUST';
    badgeTone = isAdd ? 'add' : 'neutral';
    details.push({ label: 'Amount', value: rs(amt) });
    details.push({
      label: 'Method',
      value: adminCredit
        ? 'Admin Credit'
        : manual
          ? 'Manual'
          : String(r.refType || '') === 'payment_order'
            ? 'Gateway'
            : 'UPI',
    });
    const staff = ctx.staffNames[Number(r.refId)];
    if (String(r.refType || '') === 'admin_adjust' && staff) {
      details.push({ label: isAdd ? 'Added by' : 'Changed by', value: staff });
    }
    if (r.note) details.push({ label: 'Note', value: r.note });
    const updatedTo = ctx.edits.latestByOriginal[Number(r.id)];
    if (updatedTo != null) details.push({ label: 'Updated to', value: rs(updatedTo) });
    details.push({ label: 'Status', value: signed >= 0 ? 'credit' : 'debit' });
    details.push({
      label: 'Type',
      value: adminCredit ? 'Admin Credit' : manual ? 'Manual' : 'Auto',
    });
  }

  return {
    id: r.id,
    type: ledgerType,
    tab,
    amount: amt,
    signedAmount: signed,
    balanceAfter: currentBalance,
    previousBalance,
    currentBalance,
    note: r.note || '',
    refType: r.refType || null,
    refId: r.refId || null,
    createdAt: toIso(r.createdAt),
    title,
    badge,
    badgeTone,
    details,
  };
}

/**
 * @param {{ id: number, name?: string, balance?: number }} user
 * @param {{ type?: string, limit?: number, cursor?: number|null, hideBidUpdates?: boolean }} [opts]
 */
async function loadPlayerStatement(user, opts = {}) {
  const type = STATEMENT_TYPES.includes(opts.type) ? opts.type : 'all';
  const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 500);
  const cursor = Number(opts.cursor) > 0 ? Number(opts.cursor) : null;
  const hideBidUpdatesSql = opts.hideBidUpdates
    ? `AND NOT (l.type = 'adjust' AND (l.ref_type = 'bid_update' OR l.note LIKE 'Bid update #%'))`
    : '';

  const rows = await query(
    `SELECT l.id, l.type, l.amount, l.balance_after AS balanceAfter,
            l.note, l.ref_type AS refType, l.ref_id AS refId,
            l.created_at AS createdAt
     FROM wallet_ledger l
     WHERE l.user_id = :userId
       AND (:cursor IS NULL OR l.id < :cursor)
       ${typeFilterSql(type)}
       ${hideBidUpdatesSql}
     ORDER BY l.id DESC
     LIMIT ${limit}`,
    { userId: user.id, cursor }
  );

  const [bidsById, staffNames, edits, withdraws] = await Promise.all([
    loadBidsById(user.id, rows),
    loadStaffNames(rows),
    loadAddMoneyEdits(rows),
    query(
      `SELECT id, amount, status, note, admin_remark AS adminRemark, upi_id AS upiId,
              account_name AS accountName, account_number AS accountNumber,
              ifsc, bank_name AS bankName, payout_status AS payoutStatus,
              client_ref_id AS clientRefId, created_at AS createdAt
       FROM withdraw_requests
       WHERE user_id = :userId
       ORDER BY id DESC
       LIMIT 400`,
      { userId: user.id }
    ),
  ]);

  const ctx = { user, bidsById, staffNames, edits, withdraws, usedWithdraw: new Set() };
  // Oldest first so auto-matched withdraw requests pair up in order.
  const items = [...rows].reverse().map((r) => describeRow(r, ctx)).reverse();

  const currentBal = money(user.balance);
  const oldest = items[items.length - 1];
  return {
    type,
    openingBal: oldest ? money(oldest.previousBalance) : currentBal,
    currentBal,
    items,
    nextCursor: rows.length === limit ? Number(rows[rows.length - 1].id) : null,
  };
}

module.exports = { STATEMENT_TYPES, loadPlayerStatement };
