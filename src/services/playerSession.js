/**
 * One active player session: a new login invalidates every earlier phone.
 * session_version is stamped into JWTs; a mismatch means this phone was replaced.
 */
const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');

const SESSION_REPLACED = 'SESSION_REPLACED';
const SESSION_REPLACED_MESSAGE =
  'This ID logged in on another phone. Please log in again.';

const ensurePlayerSessionSchema = memoizeSchema(async () => {
  if (!(await columnExists('users', 'session_version'))) {
    await query(
      `ALTER TABLE users
         ADD COLUMN session_version INT UNSIGNED NOT NULL DEFAULT 0`
    );
  }
  if (!(await columnExists('users', 'session_device_id'))) {
    await query(
      `ALTER TABLE users
         ADD COLUMN session_device_id VARCHAR(64) NULL`
    );
  }
});

function sessionReplacedDenial() {
  return {
    status: 401,
    body: {
      ok: false,
      error: SESSION_REPLACED,
      message: SESSION_REPLACED_MESSAGE,
    },
  };
}

function deviceIdFromReq(req) {
  const raw = String(req?.get?.('x-device-id') || req?.headers?.['x-device-id'] || '')
    .trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}

async function loadPlayerSession(userId) {
  await ensurePlayerSessionSchema();
  const rows = await query(
    `SELECT session_version AS sessionVersion,
            session_device_id AS sessionDeviceId
     FROM users WHERE id = :id LIMIT 1`,
    { id: userId }
  );
  return rows[0] || null;
}

function sessionMismatch(session, decoded, deviceId) {
  if (!session) return false;
  const current = Number(session.sessionVersion || 0);
  const tokenSv = decoded?.sv == null ? 0 : Number(decoded.sv);
  if (tokenSv !== current) return true;
  if (
    session.sessionDeviceId &&
    deviceId &&
    String(deviceId) !== String(session.sessionDeviceId)
  ) {
    return true;
  }
  return false;
}

/**
 * Start a fresh player session: bump version, bind this phone, drop old refresh tokens.
 * Returns the new session version for the JWT.
 */
async function beginPlayerSession(userId, deviceId) {
  await ensurePlayerSessionSchema();
  await query(
    `UPDATE users
     SET session_version = session_version + 1,
         session_device_id = :deviceId
     WHERE id = :id AND role = 'player'`,
    { id: userId, deviceId: deviceId || null }
  );
  await query(`DELETE FROM refresh_tokens WHERE user_id = :id`, { id: userId });
  const session = await loadPlayerSession(userId);
  return Number(session?.sessionVersion || 1);
}

module.exports = {
  SESSION_REPLACED,
  SESSION_REPLACED_MESSAGE,
  ensurePlayerSessionSchema,
  sessionReplacedDenial,
  deviceIdFromReq,
  loadPlayerSession,
  sessionMismatch,
  beginPlayerSession,
};
