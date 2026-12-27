const { query } = require('../config/db');

let columnReady = false;

async function ensureNotificationsEnabledColumn() {
  if (columnReady) return;
  try {
    await query(`SELECT notifications_enabled FROM users LIMIT 1`);
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    try {
      await query(
        `ALTER TABLE users
           ADD COLUMN notifications_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER status`
      );
    } catch (alterErr) {
      if (alterErr.code !== 'ER_DUP_FIELDNAME') throw alterErr;
    }
  }
  columnReady = true;
}

async function userNotificationsEnabled(userId) {
  if (!userId) return true;
  await ensureNotificationsEnabledColumn();
  const rows = await query(
    `SELECT notifications_enabled AS enabled
     FROM users WHERE id = :userId LIMIT 1`,
    { userId }
  );
  if (!rows[0]) return true;
  return Number(rows[0].enabled) !== 0;
}

async function setUserNotificationsEnabled(userId, enabled) {
  await ensureNotificationsEnabledColumn();
  const on = enabled ? 1 : 0;
  await query(
    `UPDATE users SET notifications_enabled = :on WHERE id = :userId`,
    { on, userId }
  );
  return on === 1;
}

module.exports = {
  ensureNotificationsEnabledColumn,
  userNotificationsEnabled,
  setUserNotificationsEnabled,
};
