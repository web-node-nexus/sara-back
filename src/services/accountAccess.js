/**
 * Player account access.
 * Pending signup stays ACCOUNT_PENDING. An admin deactivate is ACCOUNT_SUSPENDED.
 */
const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');

const SUSPENDED_MESSAGE = 'Your account suspended';
const PENDING_MESSAGE = 'Account pending admin approval';
const DELETED_MESSAGE = 'Your account has been deleted';

const ensureAccountAccessSchema = memoizeSchema(async () => {
  if (!(await columnExists('users', 'block_kind'))) {
    await query(
      `ALTER TABLE users
         ADD COLUMN block_kind VARCHAR(16) NULL DEFAULT NULL`
    );
  }
});

function accessDenial(user) {
  if (!user || user.status === 'active') return null;
  if (user.role && user.role !== 'player') {
    return {
      status: 401,
      body: { ok: false, error: 'INVALID_CREDENTIALS' },
    };
  }
  if (String(user.block_kind || user.blockKind || '') === 'pending') {
    return {
      status: 403,
      body: { ok: false, error: 'ACCOUNT_PENDING', message: PENDING_MESSAGE },
    };
  }
  return {
    status: 403,
    body: {
      ok: false,
      error: 'ACCOUNT_SUSPENDED',
      message: SUSPENDED_MESSAGE,
    },
  };
}

/**
 * A validly signed player token whose user row is gone: the admin deleted the
 * account. 403 keeps clients from treating it as an expired session.
 */
function deletedDenial() {
  return {
    status: 403,
    body: { ok: false, error: 'ACCOUNT_DELETED', message: DELETED_MESSAGE },
  };
}

async function loadUserAccess(userId) {
  await ensureAccountAccessSchema();
  const rows = await query(
    `SELECT id, role, status, block_kind AS blockKind
     FROM users WHERE id = :id LIMIT 1`,
    { id: userId }
  );
  return rows[0] || null;
}

async function markSuspended(userId) {
  await ensureAccountAccessSchema();
  await query(
    `UPDATE users
     SET status = 'blocked', block_kind = 'suspended'
     WHERE id = :id AND role = 'player'`,
    { id: userId }
  );
}

async function markPending(userId) {
  await ensureAccountAccessSchema();
  await query(
    `UPDATE users SET block_kind = 'pending' WHERE id = :id AND role = 'player'`,
    { id: userId }
  );
}

async function clearBlock(userId) {
  await ensureAccountAccessSchema();
  await query(
    `UPDATE users SET status = 'active', block_kind = NULL WHERE id = :id`,
    { id: userId }
  );
}

module.exports = {
  SUSPENDED_MESSAGE,
  PENDING_MESSAGE,
  ensureAccountAccessSchema,
  accessDenial,
  deletedDenial,
  loadUserAccess,
  markSuspended,
  markPending,
  clearBlock,
};
