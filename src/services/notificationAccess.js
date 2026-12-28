/**
 * Who may receive a push / ring right now.
 *
 * Players follow the admin notification toggles (Result, Call, Message, …) plus
 * their own in-app switch (calls ignore the player's own switch so support can
 * still reach them). Staff (provider / admin) follow only their own switch,
 * which covers calls too.
 */
const { query } = require('../config/db');
const { isKindEnabled } = require('./notificationSettings');
const { ensureNotificationsEnabledColumn } = require('./userNotificationPrefs');
const { ensureDeviceSchema } = require('./deviceSchema');

async function loadRecipient(userId) {
  if (!userId) return null;
  await Promise.all([ensureNotificationsEnabledColumn(), ensureDeviceSchema()]);
  const rows = await query(
    `SELECT id, role, COALESCE(notifications_enabled, 1) AS enabled,
            primary_device_id AS primaryDeviceId
     FROM users WHERE id = :id LIMIT 1`,
    { id: userId }
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: Number(r.id),
    role: r.role,
    enabled: Number(r.enabled) !== 0,
    primaryDeviceId: r.primaryDeviceId || null,
  };
}

async function recipientAllows(recipient, kind = 'admin') {
  if (!recipient) return false;
  if (recipient.role !== 'player') return recipient.enabled;
  if (!(await isKindEnabled(kind))) return false;
  return kind === 'call' || recipient.enabled;
}

async function canNotify(userId, kind = 'admin') {
  return recipientAllows(await loadRecipient(userId), kind);
}

async function canRing(userId) {
  return canNotify(userId, 'call');
}

/**
 * The device that logged in last owns pushes and in-app ringing. Accounts that
 * never registered a device id (older builds) keep ringing everywhere.
 */
function isPrimaryDevice(recipient, deviceId) {
  if (!recipient?.primaryDeviceId) return true;
  return !!deviceId && String(deviceId) === recipient.primaryDeviceId;
}

/** What the app itself should surface (local chat banners, in-app ringing). */
async function alertStateFor(userId, deviceId) {
  const recipient = await loadRecipient(userId);
  const [message, call] = await Promise.all([
    recipientAllows(recipient, 'message'),
    recipientAllows(recipient, 'call'),
  ]);
  return {
    enabled: recipient ? recipient.enabled : true,
    message,
    call,
    primaryDevice: isPrimaryDevice(recipient, deviceId),
  };
}

module.exports = {
  loadRecipient,
  recipientAllows,
  canNotify,
  canRing,
  isPrimaryDevice,
  alertStateFor,
};
