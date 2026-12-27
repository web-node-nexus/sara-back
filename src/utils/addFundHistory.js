/**
 * Add Fund history = Auto deposit (gateway) + Admin manual credit only.
 * Withdraw refunds, game-cancel refunds, bid reverse, welcome bonus stay out.
 */

const ADD_FUND_SQL = `(
  (
    l.type = 'deposit'
    AND (l.ref_type IS NULL OR l.ref_type <> 'welcome_bonus')
    AND LOWER(COALESCE(l.note, '')) NOT LIKE '%welcome%'
  )
  OR (
    l.type = 'adjust'
    AND l.amount > 0
    AND (
      l.ref_type = 'admin_adjust'
      OR (
        (l.ref_type IS NULL OR l.ref_type = '')
        AND LOWER(COALESCE(l.note, '')) LIKE '%admin%'
        AND LOWER(COALESCE(l.note, '')) NOT LIKE '%refund%'
        AND LOWER(COALESCE(l.note, '')) NOT LIKE '%withdraw%'
        AND LOWER(COALESCE(l.note, '')) NOT LIKE '%cancel%'
        AND LOWER(COALESCE(l.note, '')) NOT LIKE '%reverse%'
      )
    )
  )
)`;

function isWelcomeDeposit(row) {
  const ref = String(row.refType || row.ref_type || '').toLowerCase();
  const note = String(row.note || '').toLowerCase();
  return ref === 'welcome_bonus' || note.includes('welcome');
}

function isAdminManualCredit(row) {
  const type = String(row.type || '').toLowerCase();
  const amount = Number(row.amount);
  if (type !== 'adjust' || !(amount > 0)) return false;
  const ref = String(row.refType || row.ref_type || '').toLowerCase();
  const note = String(row.note || '').toLowerCase();
  if (ref === 'admin_adjust') return true;
  if (ref) return false;
  if (
    note.includes('refund') ||
    note.includes('withdraw') ||
    note.includes('cancel') ||
    note.includes('reverse')
  ) {
    return false;
  }
  return note.includes('admin');
}

function isAutoDeposit(row) {
  const type = String(row.type || '').toLowerCase();
  if (type !== 'deposit') return false;
  return !isWelcomeDeposit(row);
}

function isAddFundRow(row) {
  return isAutoDeposit(row) || isAdminManualCredit(row);
}

function addFundChannel(row) {
  if (isAdminManualCredit(row)) return 'manually';
  if (isAutoDeposit(row)) return 'auto';
  return null;
}

module.exports = {
  ADD_FUND_SQL,
  isAddFundRow,
  isAutoDeposit,
  isAdminManualCredit,
  addFundChannel,
};
