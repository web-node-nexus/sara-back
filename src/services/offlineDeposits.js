/**
 * Manual / offline UPI deposit requests with payment screenshot.
 * Schema is created here as well so a deploy without migrate still works.
 */
const path = require('path');
const fs = require('fs');
const { query, withTransaction } = require('../config/db');
const cache = require('../config/redis');
const { memoizeSchema } = require('./schemaUtils');
const { notifySystemEventAsync } = require('./notificationService');
const { toIso } = require('../utils/toIso');

const uploadDir = path.join(__dirname, '../../uploads/offline-deposits');
fs.mkdirSync(uploadDir, { recursive: true });

const ensureOfflineDepositSchema = memoizeSchema(async () => {
  await query(
    `CREATE TABLE IF NOT EXISTS offline_deposit_requests (
       id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
       user_id BIGINT UNSIGNED NOT NULL,
       amount DECIMAL(14,2) NOT NULL,
       upi_id VARCHAR(120) NOT NULL,
       screenshot_url TEXT NOT NULL,
       screenshot_path TEXT NULL,
       status ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
       admin_remark VARCHAR(255) NULL,
       reviewed_by BIGINT UNSIGNED NULL,
       reviewed_at TIMESTAMP NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       KEY idx_odr_user_created (user_id, created_at DESC),
       KEY idx_odr_status_created (status, created_at DESC),
       CONSTRAINT fk_odr_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
});

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function publicBase(req) {
  const { config } = require('../config/env');
  const host = req.get('x-forwarded-host') || req.get('host') || '127.0.0.1:4000';
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .toString()
    .split(',')[0]
    .trim();
  const forwardedPrefix = String(req.headers['x-forwarded-prefix'] || '')
    .split(',')[0]
    .trim()
    .replace(/\/$/, '');
  if (config.publicBaseUrl && !/127\.0\.0\.1|localhost/i.test(config.publicBaseUrl)) {
    return config.publicBaseUrl.replace(/\/$/, '');
  }
  return `${proto}://${host}${forwardedPrefix}`;
}

function mapRow(row) {
  return {
    id: Number(row.id),
    userId: Number(row.userId),
    name: row.name || 'User',
    phone: row.phone || '',
    amount: Number(row.amount),
    upiId: row.upiId || '',
    screenshotUrl: row.screenshotUrl || '',
    status: row.status,
    adminRemark: row.adminRemark || '',
    reviewedBy: row.reviewedBy != null ? Number(row.reviewedBy) : null,
    reviewedAt: toIso(row.reviewedAt),
    createdAt: toIso(row.createdAt),
    walletBalance: row.walletBalance != null ? Number(row.walletBalance) : null,
  };
}

const SELECT_SQL = `
  SELECT r.id,
         r.user_id AS userId,
         u.name,
         u.phone,
         r.amount,
         r.upi_id AS upiId,
         r.screenshot_url AS screenshotUrl,
         r.status,
         r.admin_remark AS adminRemark,
         r.reviewed_by AS reviewedBy,
         r.reviewed_at AS reviewedAt,
         r.created_at AS createdAt,
         w.balance AS walletBalance
    FROM offline_deposit_requests r
    INNER JOIN users u ON u.id = r.user_id
    LEFT JOIN wallets w ON w.user_id = r.user_id
`;

async function createOfflineDepositRequest({
  userId,
  amount,
  upiId,
  file,
  req,
}) {
  await ensureOfflineDepositSchema();
  const pending = await query(
    `SELECT id FROM offline_deposit_requests
      WHERE user_id = :userId AND status = 'pending'
      LIMIT 1`,
    { userId }
  );
  if (pending[0]) {
    throw httpError(
      409,
      'PENDING_EXISTS',
      'A Manual UPI request is already pending. Wait for admin verification.'
    );
  }

  const publicUrl = `${publicBase(req)}/uploads/offline-deposits/${file.filename}`;
  const result = await query(
    `INSERT INTO offline_deposit_requests
      (user_id, amount, upi_id, screenshot_url, screenshot_path, status)
     VALUES
      (:userId, :amount, :upiId, :url, :path, 'pending')`,
    {
      userId,
      amount,
      upiId,
      url: publicUrl,
      path: file.path,
    }
  );

  const rows = await query(`${SELECT_SQL} WHERE r.id = :id LIMIT 1`, {
    id: result.insertId,
  });
  return mapRow(rows[0]);
}

async function listUserOfflineDeposits(userId) {
  await ensureOfflineDepositSchema();
  const rows = await query(
    `${SELECT_SQL}
      WHERE r.user_id = :userId
      ORDER BY r.id DESC
      LIMIT 20`,
    { userId }
  );
  return rows.map(mapRow);
}

async function listAdminOfflineDeposits({ status = 'pending', q = '' } = {}) {
  await ensureOfflineDepositSchema();
  const where = [];
  const params = {};
  if (status && status !== 'all') {
    where.push('r.status = :status');
    params.status = status;
  }
  const search = String(q || '').trim();
  if (search) {
    where.push('(u.name LIKE :q OR u.phone LIKE :q OR CAST(r.id AS CHAR) = :exact)');
    params.q = `%${search}%`;
    params.exact = search;
  }
  const rows = await query(
    `${SELECT_SQL}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY r.id DESC
      LIMIT 200`,
    params
  );
  return rows.map(mapRow);
}

async function countPendingOfflineDeposits() {
  await ensureOfflineDepositSchema();
  const rows = await query(
    `SELECT COUNT(*) AS n FROM offline_deposit_requests WHERE status = 'pending'`
  );
  return Number(rows[0]?.n || 0);
}

async function approveOfflineDeposit({ id, adminId, remark }) {
  await ensureOfflineDepositSchema();
  const out = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, user_id, amount, status
         FROM offline_deposit_requests
        WHERE id = ?
        LIMIT 1
        FOR UPDATE`,
      [id]
    );
    const request = rows[0];
    if (!request) throw httpError(404, 'NOT_FOUND', 'Request not found');
    if (request.status !== 'pending') {
      throw httpError(409, 'ALREADY_REVIEWED', 'This request is already reviewed');
    }

    await conn.execute(
      `INSERT IGNORE INTO wallets (user_id, balance) VALUES (?, 0)`,
      [request.user_id]
    );
    const [wallets] = await conn.execute(
      `SELECT balance FROM wallets WHERE user_id = ? FOR UPDATE`,
      [request.user_id]
    );
    const amount = Number(request.amount);
    const balance = Number(wallets[0]?.balance || 0) + amount;
    await conn.execute(
      `UPDATE wallets SET balance = ?, version = version + 1 WHERE user_id = ?`,
      [balance, request.user_id]
    );
    await conn.execute(
      `INSERT INTO wallet_ledger
        (user_id, type, amount, balance_after, note, ref_type, ref_id)
       VALUES (?, 'deposit', ?, ?, ?, 'offline_deposit', ?)`,
      [
        request.user_id,
        amount,
        balance,
        'Manual UPI deposit',
        String(request.id),
      ]
    );
    await conn.execute(
      `UPDATE offline_deposit_requests
          SET status = 'approved',
              admin_remark = ?,
              reviewed_by = ?,
              reviewed_at = UTC_TIMESTAMP()
        WHERE id = ? AND status = 'pending'`,
      [remark || null, adminId, id]
    );
    return {
      userId: Number(request.user_id),
      amount,
      balance,
    };
  });

  await cache.del(`wallet:${out.userId}`);
  notifySystemEventAsync({
    userId: out.userId,
    kind: 'deposit',
    title: 'Deposit Successful',
    message: `Rs.${out.amount.toLocaleString('en-IN')} credited to your wallet.`,
  });
  return out;
}

async function rejectOfflineDeposit({ id, adminId, remark }) {
  await ensureOfflineDepositSchema();
  const rows = await query(
    `SELECT id, user_id AS userId, amount, status
       FROM offline_deposit_requests
      WHERE id = :id
      LIMIT 1`,
    { id }
  );
  const request = rows[0];
  if (!request) throw httpError(404, 'NOT_FOUND', 'Request not found');
  if (request.status !== 'pending') {
    throw httpError(409, 'ALREADY_REVIEWED', 'This request is already reviewed');
  }
  await query(
    `UPDATE offline_deposit_requests
        SET status = 'rejected',
            admin_remark = :remark,
            reviewed_by = :adminId,
            reviewed_at = UTC_TIMESTAMP()
      WHERE id = :id AND status = 'pending'`,
    { id, adminId, remark: remark || null }
  );
  notifySystemEventAsync({
    userId: Number(request.userId),
    kind: 'deposit',
    title: 'Deposit Rejected',
    message:
      remark ||
      'Your Manual UPI deposit request was rejected. Contact support if you already paid.',
  });
  return { userId: Number(request.userId), amount: Number(request.amount) };
}

module.exports = {
  uploadDir,
  ensureOfflineDepositSchema,
  createOfflineDepositRequest,
  listUserOfflineDeposits,
  listAdminOfflineDeposits,
  countPendingOfflineDeposits,
  approveOfflineDeposit,
  rejectOfflineDeposit,
};
