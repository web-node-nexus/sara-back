/**
 * Saved bank/UPI helpers — one row per real account.
 * User "Save" used to INSERT every time, so the same Bank of Baroda
 * account showed twice on admin User Profile.
 */

const { query } = require('../config/db');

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

async function upsertPaymentMethod(userId, body) {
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
    return { id: existing.id, updated: true, ...payload };
  }

  const result = await query(
    `INSERT INTO user_payment_methods
      (user_id, type, label, bank_name, account_name, account_number, ifsc, upi_id)
     VALUES
      (:userId, :type, :label, :bankName, :accountName, :accountNumber, :ifsc, :upiId)`,
    payload
  );
  return { id: result.insertId, updated: false, ...payload };
}

module.exports = {
  digitsAccount,
  dedupePaymentRows,
  pruneDuplicatePayments,
  upsertPaymentMethod,
};
