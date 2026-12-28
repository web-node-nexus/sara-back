/**
 * Player deposit history for the admin profile.
 * Auto = gateway deposits, Manually = admin manual credits (same rules as Add Money).
 */
const { query } = require('../config/db');
const { ADD_FUND_SQL, addFundChannel } = require('../utils/addFundHistory');
const { EDIT_TOTALS_JOIN, ensureAddMoneyEditSchema } = require('./addMoneyEdits');

const HISTORY_LIMIT = 100;

function money(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function txnIdFor(row, channel) {
  if (channel !== 'auto') return null;
  const gatewayRef = String(row.gatewayRef || '').trim();
  if (gatewayRef) return gatewayRef;
  return row.refId ? `#${row.refId}` : null;
}

async function loadPlayerDeposits(userId) {
  await ensureAddMoneyEditSchema();
  const [totals] = await query(
    `SELECT
       COALESCE(SUM(CASE WHEN l.type = 'deposit' THEN l.amount ELSE 0 END), 0) AS auto,
       COALESCE(SUM(CASE WHEN l.type = 'adjust' THEN l.amount + COALESCE(e.delta, 0) ELSE 0 END), 0) AS manually,
       SUM(l.type = 'deposit') AS autoCount,
       SUM(l.type = 'adjust') AS manualCount
     FROM wallet_ledger l
     ${EDIT_TOTALS_JOIN}
     WHERE l.user_id = :userId
       AND ${ADD_FUND_SQL}`,
    { userId }
  );

  const rows = await query(
    `SELECT l.id, l.type, l.amount, l.note,
            l.ref_type AS refType, l.ref_id AS refId,
            l.created_at AS createdAt,
            po.imb_ref AS gatewayRef,
            COALESCE(e.delta, 0) AS editDelta,
            COALESCE(e.editCount, 0) AS editCount
     FROM wallet_ledger l
     LEFT JOIN payment_orders po
       ON l.ref_type = 'payment_order'
      AND po.id = CAST(l.ref_id AS UNSIGNED)
     ${EDIT_TOTALS_JOIN}
     WHERE l.user_id = :userId
       AND ${ADD_FUND_SQL}
     ORDER BY l.id DESC
     LIMIT ${HISTORY_LIMIT}`,
    { userId }
  );

  const items = rows.map((row) => {
    const channel = addFundChannel(row) || 'auto';
    return {
      id: Number(row.id),
      channel,
      amount: money(Number(row.amount) + Number(row.editDelta || 0)),
      originalAmount: money(row.amount),
      edited: Number(row.editCount) > 0,
      txnId: txnIdFor(row, channel),
      note: row.note || '',
      status: 'success',
      createdAt: row.createdAt,
    };
  });

  const auto = money(totals?.auto);
  const manually = money(totals?.manually);
  return {
    summary: {
      auto,
      manually,
      total: money(auto + manually),
      autoCount: Number(totals?.autoCount || 0),
      manualCount: Number(totals?.manualCount || 0),
    },
    items,
  };
}

module.exports = { loadPlayerDeposits };
