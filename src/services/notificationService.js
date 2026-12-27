const { query } = require('../config/db');
const {
  sendToUser,
  sendToTokenList,
} = require('./pushNotifications');
const { isKindEnabled } = require('./notificationSettings');
const { ensureNotificationsEnabledColumn } = require('./userNotificationPrefs');

function mapHistoryRow(r) {
  return {
    id: Number(r.id),
    title: r.title,
    message: r.message,
    targetType: r.targetType,
    targetUserId: r.targetUserId != null ? Number(r.targetUserId) : null,
    targetLabel: r.targetLabel,
    recipientCount: Number(r.recipientCount),
    sentCount: Number(r.sentCount),
    kind: r.kind,
    createdAt: r.createdAt,
  };
}

async function insertUserNotification({
  userId,
  title,
  message,
  kind,
  historyId = null,
}) {
  await query(
    `INSERT INTO user_notifications
      (user_id, history_id, title, message, kind)
     VALUES (:userId, :historyId, :title, :message, :kind)`,
    {
      userId,
      historyId,
      title: String(title || '').slice(0, 255),
      message: String(message || ''),
      kind: kind || 'admin',
    }
  );
}

async function insertHistory({
  title,
  message,
  targetType,
  targetUserId,
  targetLabel,
  recipientCount,
  sentCount,
  kind,
}) {
  const result = await query(
    `INSERT INTO notification_history
      (title, message, target_type, target_user_id, target_label,
       recipient_count, sent_count, kind)
     VALUES
      (:title, :message, :targetType, :targetUserId, :targetLabel,
       :recipientCount, :sentCount, :kind)`,
    {
      title,
      message,
      targetType,
      targetUserId: targetUserId || null,
      targetLabel,
      recipientCount,
      sentCount,
      kind: kind || 'admin',
    }
  );
  return Number(result.insertId);
}

/**
 * System / automated notification to one player (respects kind toggle).
 */
async function notifySystemEvent({
  userId,
  title,
  message,
  kind,
  data = {},
}) {
  if (!userId) return { sent: 0, skipped: 'no_user' };
  if (!(await isKindEnabled(kind))) {
    return { sent: 0, skipped: 'disabled' };
  }

  // In-app bell is admin broadcasts only. System events stay as phone push.
  return sendToUser({
    recipientUserId: userId,
    title,
    body: message,
    channelId: kind === 'call' ? 'calls' : kind === 'message' ? 'chat' : 'account',
    data: { type: kind, kind, ...data },
  });
}

function notifySystemEventAsync(opts) {
  notifySystemEvent(opts).catch((err) =>
    console.error('[notify] system event failed:', err.message)
  );
}

/**
 * Result alerts stay on the phone push only.
 * The in-app notification icon lists admin messages, so results are not stored there.
 */
async function fanoutResultInbox() {
  return { sent: 0, skipped: 'inbox_admin_only' };
}

function fanoutResultInboxAsync(opts) {
  fanoutResultInbox(opts).catch((err) =>
    console.error('[notify] result inbox failed:', err.message)
  );
}

async function getActivePlayerIds(userId = null) {
  if (userId) {
    const rows = await query(
      `SELECT id FROM users
       WHERE id = :id AND role = 'player' AND status = 'active' LIMIT 1`,
      { id: userId }
    );
    return rows[0] ? [Number(rows[0].id)] : [];
  }
  const rows = await query(
    `SELECT id FROM users WHERE role = 'player' AND status = 'active'`
  );
  return rows.map((r) => Number(r.id));
}

async function getTokensForUsers(userIds) {
  if (!userIds.length) return [];
  await ensureNotificationsEnabledColumn();
  const placeholders = userIds.map((_, i) => `:u${i}`).join(',');
  const params = Object.fromEntries(userIds.map((id, i) => [`u${i}`, id]));
  const rows = await query(
    `SELECT DISTINCT dt.token
     FROM device_tokens dt
     INNER JOIN users u ON u.id = dt.user_id
     WHERE dt.is_active = 1
       AND dt.user_id IN (${placeholders})
       AND COALESCE(u.notifications_enabled, 1) = 1`,
    params
  );
  return rows.map((r) => r.token).filter(Boolean);
}

/** Admin manual send — always delivers (kind=admin). */
async function sendAdminBroadcast({ title, message, userId = null }) {
  const cleanTitle = String(title || '').trim().slice(0, 255);
  const cleanMessage = String(message || '').trim();
  if (!cleanTitle || !cleanMessage) {
    const err = new Error('Title and message are required');
    err.status = 400;
    err.code = 'VALIDATION';
    throw err;
  }

  let targetType = 'all';
  let targetLabel = 'All Users';
  let targetUserId = null;
  let userIds = [];

  if (userId) {
    const users = await query(
      `SELECT id, name, phone, login_id AS loginId FROM users
       WHERE id = :id AND role = 'player' LIMIT 1`,
      { id: userId }
    );
    if (!users[0]) {
      const err = new Error('User not found');
      err.status = 404;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }
    targetType = 'user';
    targetUserId = Number(users[0].id);
    targetLabel =
      users[0].name ||
      users[0].phone ||
      users[0].loginId ||
      `User #${users[0].id}`;
    userIds = [targetUserId];
  } else {
    userIds = await getActivePlayerIds();
  }

  const recipientCount = userIds.length;
  const historyId = await insertHistory({
    title: cleanTitle,
    message: cleanMessage,
    targetType,
    targetUserId,
    targetLabel,
    recipientCount,
    sentCount: 0,
    kind: 'admin',
  });

  for (const uid of userIds) {
    await insertUserNotification({
      userId: uid,
      title: cleanTitle,
      message: cleanMessage,
      kind: 'admin',
      historyId,
    });
  }

  const tokens = await getTokensForUsers(userIds);
  let sent = 0;
  if (tokens.length) {
    const out = await sendToTokenList({
      tokens,
      title: cleanTitle,
      body: cleanMessage,
      channelId: 'account',
      data: { type: 'admin_broadcast', kind: 'admin' },
    });
    sent = out.sent || 0;
  }

  await query(
    `UPDATE notification_history SET sent_count = :sent WHERE id = :id`,
    { sent, id: historyId }
  );

  return {
    historyId,
    recipientCount,
    sent,
    targetType,
    targetLabel,
  };
}

async function listHistory(limit = 100) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const rows = await query(
    `SELECT id, title, message,
            target_type AS targetType,
            target_user_id AS targetUserId,
            target_label AS targetLabel,
            recipient_count AS recipientCount,
            sent_count AS sentCount,
            kind,
            DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
     FROM notification_history
     ORDER BY id DESC
     LIMIT ${lim}`
  );
  return rows.map(mapHistoryRow);
}

async function deleteHistoryIds(ids) {
  const list = (ids || []).map(Number).filter((n) => n > 0);
  if (!list.length) return { deleted: 0 };
  const placeholders = list.map((_, i) => `:id${i}`).join(',');
  const params = Object.fromEntries(list.map((id, i) => [`id${i}`, id]));
  const historyRows = await query(
    `SELECT id, title, message FROM notification_history WHERE id IN (${placeholders})`,
    params
  );
  // Remove player inbox copies first so users lose the message with admin history.
  await query(
    `DELETE FROM user_notifications WHERE history_id IN (${placeholders})`,
    params
  );
  // Older sends may have been stored before history_id was linked.
  for (const row of historyRows) {
    await query(
      `DELETE FROM user_notifications
       WHERE kind = 'admin'
         AND history_id IS NULL
         AND title = :title
         AND message = :message`,
      { title: row.title, message: row.message }
    );
  }
  await query(
    `DELETE FROM notification_history WHERE id IN (${placeholders})`,
    params
  );
  return { deleted: list.length };
}

async function listUserNotifications(userId, limit = 50) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const rows = await query(
    `SELECT id, title, message, kind, is_read AS isRead,
            DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
     FROM user_notifications
     WHERE user_id = :userId AND kind = 'admin' AND is_read = 0
     ORDER BY id DESC
     LIMIT ${lim}`,
    { userId }
  );
  return rows.map((r) => ({
    id: Number(r.id),
    title: r.title,
    message: r.message,
    kind: r.kind,
    isRead: false,
    createdAt: r.createdAt,
  }));
}

async function markNotificationRead(userId, notificationId) {
  await query(
    `DELETE FROM user_notifications
     WHERE id = :id AND user_id = :userId AND kind = 'admin'`,
    { id: notificationId, userId }
  );
  return { ok: true };
}

async function markAllNotificationsRead(userId) {
  await query(
    `DELETE FROM user_notifications
     WHERE user_id = :userId AND kind = 'admin'`,
    { userId }
  );
  return { ok: true };
}

async function countUnread(userId) {
  const rows = await query(
    `SELECT COUNT(*) AS c FROM user_notifications
     WHERE user_id = :userId AND kind = 'admin' AND is_read = 0`,
    { userId }
  );
  return Number(rows[0]?.c || 0);
}

module.exports = {
  notifySystemEvent,
  notifySystemEventAsync,
  fanoutResultInbox,
  fanoutResultInboxAsync,
  sendAdminBroadcast,
  listHistory,
  deleteHistoryIds,
  listUserNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  countUnread,
  insertUserNotification,
};
