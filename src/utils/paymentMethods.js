/**
 * Saved bank/UPI helpers — one row per real account.
 * User "Save" used to INSERT every time, so the same Bank of Baroda
 * account showed twice on admin User Profile.
 */

const { query } = require('../config/db');
const { memoizeSchema } = require('../services/schemaUtils');

const ensurePaymentHistorySchema = memoizeSchema(async () => {
  await query(`
    CREATE TABLE IF NOT EXISTS user_payment_method_history (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      payment_id BIGINT UNSIGNED NULL,
      action ENUM('added','updated','removed') NOT NULL,
      type ENUM('bank','upi') NOT NULL,
      actor ENUM('user','admin') NOT NULL DEFAULT 'user',
      label VARCHAR(120) NULL,
      bank_name VARCHAR(120) NULL,
      account_name VARCHAR(120) NULL,
      account_number VARCHAR(40) NULL,
      ifsc VARCHAR(20) NULL,
      upi_id VARCHAR(120) NULL,
      prev_label VARCHAR(120) NULL,
      prev_bank_name VARCHAR(120) NULL,
      prev_account_name VARCHAR(120) NULL,
      prev_account_number VARCHAR(40) NULL,
      prev_ifsc VARCHAR(20) NULL,
      prev_upi_id VARCHAR(120) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_upmh_user_created (user_id, created_at DESC),
      CONSTRAINT fk_upmh_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
});

function samePayment(a, b) {
  if (!a || !b) return false;
  return (
    String(a.label || '') === String(b.label || '') &&
    String(a.bankName || a.bank_name || '') === String(b.bankName || b.bank_name || '') &&
    String(a.accountName || a.account_name || '') ===
      String(b.accountName || b.account_name || '') &&
    digitsAccount(a.accountNumber || a.account_number) ===
      digitsAccount(b.accountNumber || b.account_number) &&
    normIfsc(a.ifsc) === normIfsc(b.ifsc) &&
    normUpi(a.upiId || a.upi_id) === normUpi(b.upiId || b.upi_id)
  );
}

async function loadPaymentRow(userId, paymentId) {
  const rows = await query(
    `SELECT id, type, label, bank_name AS bankName, account_name AS accountName,
            account_number AS accountNumber, ifsc, upi_id AS upiId
     FROM user_payment_methods
     WHERE id = :id AND user_id = :userId
     LIMIT 1`,
    { id: paymentId, userId }
  );
  return rows[0] || null;
}

async function logPaymentHistory({
  userId,
  paymentId,
  action,
  type,
  actor,
  next,
  prev,
}) {
  try {
    await ensurePaymentHistorySchema();
    await query(
      `INSERT INTO user_payment_method_history
        (user_id, payment_id, action, type, actor,
         label, bank_name, account_name, account_number, ifsc, upi_id,
         prev_label, prev_bank_name, prev_account_name, prev_account_number, prev_ifsc, prev_upi_id)
       VALUES
        (:userId, :paymentId, :action, :type, :actor,
         :label, :bankName, :accountName, :accountNumber, :ifsc, :upiId,
         :prevLabel, :prevBankName, :prevAccountName, :prevAccountNumber, :prevIfsc, :prevUpiId)`,
      {
        userId,
        paymentId: paymentId || null,
        action,
        type,
        actor: actor === 'admin' ? 'admin' : 'user',
        label: next?.label || null,
        bankName: next?.bankName || null,
        accountName: next?.accountName || null,
        accountNumber: next?.accountNumber || null,
        ifsc: next?.ifsc || null,
        upiId: next?.upiId || null,
        prevLabel: prev?.label || null,
        prevBankName: prev?.bankName || null,
        prevAccountName: prev?.accountName || null,
        prevAccountNumber: prev?.accountNumber || null,
        prevIfsc: prev?.ifsc || null,
        prevUpiId: prev?.upiId || null,
      }
    );
  } catch (err) {
    console.error('[payments] history log failed:', err.message);
  }
}

async function listPaymentHistory(userId, limit = 200) {
  await ensurePaymentHistorySchema();
  return query(
    `SELECT id, payment_id AS paymentId, action, type, actor,
            label, bank_name AS bankName, account_name AS accountName,
            account_number AS accountNumber, ifsc, upi_id AS upiId,
            prev_label AS prevLabel, prev_bank_name AS prevBankName,
            prev_account_name AS prevAccountName,
            prev_account_number AS prevAccountNumber,
            prev_ifsc AS prevIfsc, prev_upi_id AS prevUpiId,
            created_at AS createdAt
     FROM user_payment_method_history
     WHERE user_id = :userId
     ORDER BY id DESC
     LIMIT ${Math.min(Math.max(Number(limit) || 200, 1), 300)}`,
    { userId }
  );
}

function digitsAccount(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

function normIfsc(value) {
  return String(value || '').trim().toUpperCase();
}

function normUpi(value) {
  return String(value || '').trim().toLowerCase();
}

function bankKey(row) {
  const acc = digitsAccount(row.accountNumber || row.account_number);
  const ifsc = normIfsc(row.ifsc);
  if (!acc) return '';
  return `${acc}:${ifsc}`;
}

function upiKey(row) {
  return normUpi(row.upiId || row.upi_id);
}

function dedupePaymentRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const seenBank = new Set();
  const seenUpi = new Set();
  const out = [];
  for (const row of list) {
    const type = String(row.type || '').toLowerCase();
    if (type === 'bank') {
      const key = bankKey(row);
      if (key && seenBank.has(key)) continue;
      if (key) seenBank.add(key);
    } else if (type === 'upi') {
      const key = upiKey(row);
      if (key && seenUpi.has(key)) continue;
      if (key) seenUpi.add(key);
    }
    out.push(row);
  }
  return out;
}

async function pruneDuplicatePayments(userId) {
  const id = Number(userId);
  if (!id) return;
  const rows = await query(
    `SELECT id, type, account_number AS accountNumber, ifsc, upi_id AS upiId
     FROM user_payment_methods
     WHERE user_id = :id
     ORDER BY id DESC`,
    { id }
  );
  const keep = new Set(dedupePaymentRows(rows).map((r) => Number(r.id)));
  const drop = rows
    .map((r) => Number(r.id))
    .filter((pid) => pid && !keep.has(pid));
  if (!drop.length) return;
  for (const pid of drop) {
    await query(
      `DELETE FROM user_payment_methods
       WHERE user_id = :id AND id = :pid`,
      { id, pid }
    );
  }
}

async function findExistingPayment(userId, body) {
  const type = body.type;
  if (type === 'bank') {
    const acc = digitsAccount(body.accountNumber);
    const ifsc = normIfsc(body.ifsc);
    if (!acc) return null;
    const rows = await query(
      `SELECT id FROM user_payment_methods
       WHERE user_id = :userId AND type = 'bank'
         AND REPLACE(IFNULL(account_number, ''), ' ', '') = :acc
         AND UPPER(IFNULL(ifsc, '')) = :ifsc
       ORDER BY id DESC
       LIMIT 1`,
      { userId, acc, ifsc }
    );
    return rows[0] || null;
  }
  const upi = normUpi(body.upiId);
  if (!upi) return null;
  const rows = await query(
    `SELECT id FROM user_payment_methods
     WHERE user_id = :userId AND type = 'upi'
       AND LOWER(TRIM(IFNULL(upi_id, ''))) = :upi
     ORDER BY id DESC
     LIMIT 1`,
    { userId, upi }
  );
  return rows[0] || null;
}

async function upsertPaymentMethod(userId, body, opts = {}) {
  const actor = opts.actor === 'admin' ? 'admin' : 'user';
  const existing = await findExistingPayment(userId, body);
  const payload = {
    userId,
    type: body.type,
    label: body.label || body.bankName || body.upiId || null,
    bankName: body.bankName || null,
    accountName: body.accountName || null,
    accountNumber: body.accountNumber
      ? digitsAccount(body.accountNumber)
      : null,
    ifsc: body.ifsc ? normIfsc(body.ifsc) : null,
    upiId: body.upiId ? String(body.upiId).trim() : null,
  };

  if (existing) {
    const prev = await loadPaymentRow(userId, existing.id);
    await query(
      `UPDATE user_payment_methods
       SET label = :label,
           bank_name = :bankName,
           account_name = :accountName,
           account_number = :accountNumber,
           ifsc = :ifsc,
           upi_id = :upiId
       WHERE id = :id AND user_id = :userId`,
      { ...payload, id: existing.id }
    );
    if (!samePayment(prev, payload)) {
      await logPaymentHistory({
        userId,
        paymentId: existing.id,
        action: 'updated',
        type: body.type,
        actor,
        next: payload,
        prev,
      });
    }
    return { id: existing.id, updated: true, ...payload };
  }

  const result = await query(
    `INSERT INTO user_payment_methods
      (user_id, type, label, bank_name, account_name, account_number, ifsc, upi_id)
     VALUES
      (:userId, :type, :label, :bankName, :accountName, :accountNumber, :ifsc, :upiId)`,
    payload
  );
  await logPaymentHistory({
    userId,
    paymentId: result.insertId,
    action: 'added',
    type: body.type,
    actor,
    next: payload,
    prev: null,
  });
  return { id: result.insertId, updated: false, ...payload };
}

async function removePaymentMethod(userId, paymentId, opts = {}) {
  const prev = await loadPaymentRow(userId, paymentId);
  if (!prev) return null;
  await query(
    `DELETE FROM user_payment_methods
     WHERE id = :pid AND user_id = :uid`,
    { pid: Number(paymentId), uid: Number(userId) }
  );
  await logPaymentHistory({
    userId,
    paymentId: prev.id,
    action: 'removed',
    type: prev.type,
    actor: opts.actor === 'admin' ? 'admin' : 'user',
    next: prev,
    prev,
  });
  return prev;
}

module.exports = {
  digitsAccount,
  dedupePaymentRows,
  pruneDuplicatePayments,
  upsertPaymentMethod,
  removePaymentMethod,
  listPaymentHistory,
  ensurePaymentHistorySchema,
};
