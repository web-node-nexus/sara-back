/**
 * Push alerts for staff: every active admin device (optionally minus the actor).
 */
const { query } = require('../config/db');
const { sendToTokenList } = require('./pushNotifications');
const { ensureNotificationsEnabledColumn } = require('./userNotificationPrefs');

async function activeAdminTokens(excludeUserId) {
  await ensureNotificationsEnabledColumn();
  const rows = await query(
    `SELECT DISTINCT dt.token
     FROM device_tokens dt
     INNER JOIN users u ON u.id = dt.user_id
     WHERE dt.is_active = 1
       AND u.role = 'admin'
       AND u.status = 'active'
       AND COALESCE(u.notifications_enabled, 1) = 1
       AND (:exclude IS NULL OR u.id <> :exclude)`,
    { exclude: excludeUserId ? Number(excludeUserId) : null }
  );
  return rows.map((r) => r.token).filter(Boolean);
}

async function alertAdmins({ title, body, data = {}, excludeUserId = null }) {
  const tokens = await activeAdminTokens(excludeUserId);
  return sendToTokenList({ tokens, title, body, channelId: 'account', data });
}

module.exports = { activeAdminTokens, alertAdmins };
