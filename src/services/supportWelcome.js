const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');

const MAX_LENGTH = 1000;
const DEFAULT_MESSAGE =
  'Hello! Welcome to SARA 555 support. Please share your query and our team will reply shortly.';

/** Mirrors migration 045 so a deploy without `migrate` cannot break chat. */
async function applySupportWelcomeSchema() {
  if (!(await columnExists('app_settings', 'support_welcome_message'))) {
    try {
      await query(
        `ALTER TABLE app_settings
           ADD COLUMN support_welcome_enabled TINYINT(1) NOT NULL DEFAULT 1,
           ADD COLUMN support_welcome_message VARCHAR(1000) NULL,
           ADD COLUMN support_welcome_updated_by BIGINT UNSIGNED NULL,
           ADD COLUMN support_welcome_updated_at DATETIME NULL`
      );
    } catch (err) {
      if (err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
  if (!(await columnExists('chat_messages', 'is_auto'))) {
    try {
      await query(
        `ALTER TABLE chat_messages ADD COLUMN is_auto TINYINT(1) NOT NULL DEFAULT 0`
      );
    } catch (err) {
      if (err.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
}

const ensureSupportWelcomeSchema = memoizeSchema(applySupportWelcomeSchema);

function mapWelcome(row) {
  const stored = row?.message == null ? null : String(row.message);
  return {
    enabled: row?.enabled == null ? true : !!row.enabled,
    message: stored ?? DEFAULT_MESSAGE,
    isDefault: stored == null,
    updatedAt: row?.updatedAt || null,
    updatedBy: row?.updatedById
      ? { id: Number(row.updatedById), name: row.updatedByName || null }
      : null,
  };
}

async function readWelcome(runner) {
  const sql = `SELECT s.support_welcome_enabled AS enabled,
                      s.support_welcome_message AS message,
                      s.support_welcome_updated_at AS updatedAt,
                      s.support_welcome_updated_by AS updatedById,
                      u.name AS updatedByName
               FROM app_settings s
               LEFT JOIN users u ON u.id = s.support_welcome_updated_by
               WHERE s.id = 1
               LIMIT 1`;
  if (runner) {
    const [rows] = await runner.execute(sql);
    return mapWelcome(rows[0]);
  }
  return mapWelcome((await query(sql))[0]);
}

async function getSupportWelcome() {
  await ensureSupportWelcomeSchema();
  return readWelcome();
}

async function updateSupportWelcome({ enabled, message }, userId) {
  await ensureSupportWelcomeSchema();
  const current = await readWelcome();
  const nextEnabled = enabled === undefined ? current.enabled : !!enabled;
  const nextMessage =
    message === undefined ? current.message : String(message).trim();

  if (nextEnabled && !nextMessage) {
    const err = new Error('Write a welcome message or turn the auto reply off.');
    err.status = 400;
    err.code = 'WELCOME_MESSAGE_REQUIRED';
    throw err;
  }

  await query(
    `UPDATE app_settings SET
       support_welcome_enabled = :enabled,
       support_welcome_message = :message,
       support_welcome_updated_by = :userId,
       support_welcome_updated_at = UTC_TIMESTAMP()
     WHERE id = 1`,
    {
      enabled: nextEnabled ? 1 : 0,
      message: nextMessage || null,
      userId,
    }
  );
  return readWelcome();
}

/**
 * Inside the send transaction (thread row already locked): when this is the
 * player's first chat message, append the shared greeting as a support reply.
 * Returns the inserted greeting or null.
 */
async function insertWelcomeIfFirstMessage(conn, { threadId, firstMessageId }) {
  const [prior] = await conn.execute(
    `SELECT COUNT(*) AS n FROM chat_messages
     WHERE thread_id = :threadId AND id <> :firstMessageId AND kind = 'message'`,
    { threadId, firstMessageId }
  );
  if (Number(prior[0]?.n || 0) > 0) return null;

  const welcome = await readWelcome(conn);
  const text = welcome.message.trim().slice(0, MAX_LENGTH);
  if (!welcome.enabled || !text) return null;

  const [ins] = await conn.execute(
    `INSERT INTO chat_messages
       (thread_id, sender_role, sender_id, text, status, is_auto)
     VALUES (:threadId, 'provider', :senderId, :text, 'sent', 1)`,
    { threadId, senderId: welcome.updatedBy?.id || 0, text }
  );
  return { id: Number(ins.insertId), text };
}

module.exports = {
  MAX_LENGTH,
  DEFAULT_MESSAGE,
  ensureSupportWelcomeSchema,
  getSupportWelcome,
  updateSupportWelcome,
  insertWelcomeIfFirstMessage,
};
