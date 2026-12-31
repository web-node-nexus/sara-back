const { MERCHANT_UPI_ID } = require('../modules/payments/merchantUpi');

function isUpiDeposit(row) {
  const ref = String(row.refType || row.ref_type || '').toLowerCase();
  const note = String(row.note || '').toLowerCase();
  const merchantId = String(row.merchantId || row.merchant_id || '').toUpperCase();
  if (ref === 'upi' || ref === 'upi_deposit' || ref === 'offline_deposit') {
    return true;
  }
  if (merchantId === MERCHANT_UPI_ID) return true;
  if (note.includes('merchant upi') || note.includes('manual upi')) return true;
  return false;
}

const PAYMENT_ORDER_JOIN = `LEFT JOIN payment_orders po
  ON l.ref_type = 'payment_order'
 AND po.id = CAST(l.ref_id AS UNSIGNED)`;

const UPI_DEPOSIT_SQL = `(
  l.type = 'deposit'
  AND (
    l.ref_type IN ('upi', 'upi_deposit', 'offline_deposit')
    OR po.merchant_id = 'MERCHANT_UPI'
    OR LOWER(COALESCE(l.note, '')) LIKE '%merchant upi%'
    OR LOWER(COALESCE(l.note, '')) LIKE '%manual upi%'
  )
)`;

const GATEWAY_DEPOSIT_SQL = `(
  l.type = 'deposit'
  AND l.ref_type = 'payment_order'
  AND COALESCE(po.merchant_id, '') <> 'MERCHANT_UPI'
  AND LOWER(COALESCE(l.note, '')) NOT LIKE '%merchant upi%'
)`;

module.exports = {
  isUpiDeposit,
  PAYMENT_ORDER_JOIN,
  UPI_DEPOSIT_SQL,
  GATEWAY_DEPOSIT_SQL,
};
