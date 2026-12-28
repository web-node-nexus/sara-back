/**
 * Chat message deletion.
 * - "everyone": only the account that sent the message; the row stays for audit
 *   and the API returns it as a "This message was deleted" placeholder.
 * - "me": hides the message for the caller only.
 */
const { query, withTransaction } = require('../config/db');
const { ensureChatFeatureSchema } = require('./chatMessages');

const DELETED_TEXT = 'This message was deleted';
const DELETED_PREVIEW = `🚫 ${DELETED_TEXT}`;

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

async function loadMessage(messageId) {
  const rows = await query(
    `SELECT m.id, m.thread_id AS threadId, m.sender_id AS senderId,
            m.sender_role AS senderRole, m.kind, m.status,
            m.deleted_at AS deletedAt, t.user_id AS threadUserId
     FROM chat_messages m
     JOIN chat_threads t ON t.id = m.thread_id
     WHERE m.id = :messageId
     LIMIT 1`,
    { messageId }
  );
  return rows[0] || null;
}

function canAccess(message, user) {
  if (user.role === 'admin' || user.role === 'provider') return true;
  return Number(message.threadUserId) === Number(user.id);
}

function canDeleteForEveryone(message, viewerId) {
  return (
    !message.deletedAt &&
    message.kind !== 'call' &&
    Number(message.senderId) === Number(viewerId)
  );
}

async function hideForMe(message, userId) {
  await query(
    `INSERT IGNORE INTO chat_message_hidden (user_id, message_id)
     VALUES (:userId, :messageId)`,
    { userId, messageId: message.id }
  );
}

async function deleteForEveryone(message, userId) {
  if (message.deletedAt) return;
  if (message.kind === 'call') {
    throw httpError(400, 'CANNOT_DELETE_CALL', 'Call history cannot be deleted for everyone.');
  }
  if (Number(message.senderId) !== Number(userId)) {
    throw httpError(
      403,
      'NOT_YOUR_MESSAGE',
      'You can only delete your own messages for everyone.'
    );
  }

  await withTransaction(async (conn) => {
    const [res] = await conn.execute(
      `UPDATE chat_messages
       SET deleted_at = NOW(), deleted_by = :userId
       WHERE id = :messageId AND deleted_at IS NULL`,
      { userId, messageId: message.id }
    );
    if (!res.affectedRows) return;

    await conn.execute(`DELETE FROM chat_message_reactions WHERE message_id = :messageId`, {
      messageId: message.id,
    });

    const [latest] = await conn.execute(
      `SELECT MAX(id) AS id FROM chat_messages WHERE thread_id = :threadId`,
      { threadId: message.threadId }
    );
    const isLatest = Number(latest[0]?.id) === Number(message.id);
    const unread = message.status !== 'read';
    const fromPlayer = message.senderRole === 'user';

    await conn.execute(
      `UPDATE chat_threads
       SET last_message_preview = IF(:isLatest, :preview, last_message_preview),
           unread_for_user = IF(:dropUser AND unread_for_user > 0, unread_for_user - 1, unread_for_user),
           unread_for_provider = IF(:dropProvider AND unread_for_provider > 0, unread_for_provider - 1, unread_for_provider),
           updated_at = updated_at
       WHERE id = :threadId`,
      {
        isLatest: isLatest ? 1 : 0,
        preview: DELETED_PREVIEW,
        dropUser: unread && !fromPlayer ? 1 : 0,
        dropProvider: unread && fromPlayer ? 1 : 0,
        threadId: message.threadId,
      }
    );
  });
}

async function deleteChatMessage({ messageId, scope, user }) {
  await ensureChatFeatureSchema();
  const message = await loadMessage(messageId);
  if (!message || !canAccess(message, user)) {
    throw httpError(404, 'NOT_FOUND', 'Message not found.');
  }
  if (scope === 'everyone') {
    await deleteForEveryone(message, user.id);
  } else {
    await hideForMe(message, user.id);
  }
  return { messageId: Number(message.id), scope };
}

module.exports = {
  DELETED_TEXT,
  DELETED_PREVIEW,
  canDeleteForEveryone,
  deleteChatMessage,
};
