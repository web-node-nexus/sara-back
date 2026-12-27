const { query } = require('../config/db');

let tableReady = false;

async function ensureSupportBlocksTable() {
  if (tableReady) return;
  await query(
    `CREATE TABLE IF NOT EXISTS support_user_blocks (
       user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
       blocked_by BIGINT UNSIGNED NOT NULL,
       reason VARCHAR(255) NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       KEY idx_support_blocks_by (blocked_by)
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  tableReady = true;
}

async function isUserSupportBlocked(userId) {
  if (!userId) return false;
  await ensureSupportBlocksTable();
  const rows = await query(
    `SELECT user_id FROM support_user_blocks WHERE user_id = :userId LIMIT 1`,
    { userId }
  );
  return !!rows[0];
}

async function getSupportBlock(userId) {
  await ensureSupportBlocksTable();
  const rows = await query(
    `SELECT b.user_id AS userId, b.blocked_by AS blockedBy, b.reason,
            b.created_at AS createdAt, u.name AS blockedByName
     FROM support_user_blocks b
     LEFT JOIN users u ON u.id = b.blocked_by
     WHERE b.user_id = :userId
     LIMIT 1`,
    { userId }
  );
  return rows[0] || null;
}

async function blockSupportUser({ userId, blockedBy, reason }) {
  await ensureSupportBlocksTable();
  await query(
    `INSERT INTO support_user_blocks (user_id, blocked_by, reason)
     VALUES (:userId, :blockedBy, :reason)
     ON DUPLICATE KEY UPDATE
       blocked_by = VALUES(blocked_by),
       reason = VALUES(reason),
       created_at = CURRENT_TIMESTAMP`,
    {
      userId,
      blockedBy,
      reason: reason ? String(reason).slice(0, 255) : null,
    }
  );
  return getSupportBlock(userId);
}

async function unblockSupportUser(userId) {
  await ensureSupportBlocksTable();
  await query(`DELETE FROM support_user_blocks WHERE user_id = :userId`, {
    userId,
  });
  return { ok: true };
}

async function blockedUserIdSet(userIds) {
  await ensureSupportBlocksTable();
  const ids = (userIds || []).map(Number).filter((n) => n > 0);
  if (!ids.length) return new Set();
  const placeholders = ids.map((_, i) => `:u${i}`).join(',');
  const params = Object.fromEntries(ids.map((id, i) => [`u${i}`, id]));
  const rows = await query(
    `SELECT user_id AS userId FROM support_user_blocks
     WHERE user_id IN (${placeholders})`,
    params
  );
  return new Set(rows.map((r) => Number(r.userId)));
}

module.exports = {
  ensureSupportBlocksTable,
  isUserSupportBlocked,
  getSupportBlock,
  blockSupportUser,
  unblockSupportUser,
  blockedUserIdSet,
};
