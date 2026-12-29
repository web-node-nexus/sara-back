const { query } = require('../config/db');
const { columnExists, memoizeSchema } = require('./schemaUtils');
const { ensureCallSchema } = require('./callSchema');
const { ensureSupportWelcomeSchema } = require('./supportWelcome');

const EMOJI_PATTERN =
  /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3)+$/u;
const EMOJI_GLYPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u;

async function indexExists(table, index) {
  const rows = await query(
    `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND INDEX_NAME = :index`,
    { table, index }
  );
  return Number(rows[0]?.n || 0) > 0;
}

/** Mirrors migrations 042/043/045/048/052 so a deploy without `migrate` cannot break chat. */
async function applyChatFeatureSchema() {
  if (!(await columnExists('chat_messages', 'reply_to_id'))) {
    await query(
      `ALTER TABLE chat_messages
         ADD COLUMN reply_to_id BIGINT UNSIGNED NULL AFTER sender_id,
         ADD KEY idx_messages_reply_to (reply_to_id),
         ADD CONSTRAINT fk_msg_reply_to FOREIGN KEY (reply_to_id)
           REFERENCES chat_messages(id) ON DELETE SET NULL`
    );
  }
  await query(
    `CREATE TABLE IF NOT EXISTS chat_message_reactions (
       message_id BIGINT UNSIGNED NOT NULL,
       user_id BIGINT UNSIGNED NOT NULL,
       emoji VARCHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
       PRIMARY KEY (message_id, user_id),
       KEY idx_reactions_user (user_id),
       CONSTRAINT fk_reaction_message FOREIGN KEY (message_id)
         REFERENCES chat_messages(id) ON DELETE CASCADE,
       CONSTRAINT fk_reaction_user FOREIGN KEY (user_id)
         REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  await ensureCallSchema();
  await ensureSupportWelcomeSchema();
  await applyDeletionSchema();
}

async function applyDeletionSchema() {
  if (!(await columnExists('chat_messages', 'deleted_at'))) {
    await query(
      `ALTER TABLE chat_messages
         ADD COLUMN deleted_at DATETIME NULL,
         ADD COLUMN deleted_by BIGINT UNSIGNED NULL`
    );
  }
  if (!(await indexExists('chat_messages', 'idx_messages_kind_id'))) {
    await query(`ALTER TABLE chat_messages ADD KEY idx_messages_kind_id (kind, id)`);
  }
  await query(
    `CREATE TABLE IF NOT EXISTS chat_thread_clears (
       user_id BIGINT UNSIGNED NOT NULL,
       thread_id BIGINT UNSIGNED NOT NULL,
       cleared_message_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
       cleared_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (user_id, thread_id),
       KEY idx_thread_clears_thread (thread_id),
       CONSTRAINT fk_thread_clear_user FOREIGN KEY (user_id)
         REFERENCES users(id) ON DELETE CASCADE,
       CONSTRAINT fk_thread_clear_thread FOREIGN KEY (thread_id)
         REFERENCES chat_threads(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
  await query(
    `CREATE TABLE IF NOT EXISTS chat_message_hidden (
       user_id BIGINT UNSIGNED NOT NULL,
       message_id BIGINT UNSIGNED NOT NULL,
       created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (user_id, message_id),
       KEY idx_hidden_message (message_id),
       CONSTRAINT fk_hidden_message FOREIGN KEY (message_id)
         REFERENCES chat_messages(id) ON DELETE CASCADE,
       CONSTRAINT fk_hidden_user FOREIGN KEY (user_id)
         REFERENCES users(id) ON DELETE CASCADE
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
  );
}

const ensureChatFeatureSchema = memoizeSchema(applyChatFeatureSchema);

function isValidReactionEmoji(value) {
  const emoji = String(value || '');
  return (
    emoji.length > 0 &&
    emoji.length <= 16 &&
    EMOJI_PATTERN.test(emoji) &&
    EMOJI_GLYPH.test(emoji)
  );
}

/**
 * Aggregate reactions per message: `[{ emoji, count, mine }]`, most used first.
 */
async function reactionsByMessage(messageIds, viewerId) {
  const ids = (messageIds || []).map(Number).filter((n) => n > 0);
  const map = new Map();
  if (!ids.length) return map;

  const placeholders = ids.map((_, i) => `:m${i}`).join(',');
  const params = Object.fromEntries(ids.map((id, i) => [`m${i}`, id]));
  const rows = await query(
    `SELECT message_id AS messageId, user_id AS userId, emoji
     FROM chat_message_reactions
     WHERE message_id IN (${placeholders})
     ORDER BY created_at ASC`,
    params
  );

  for (const row of rows) {
    const messageId = Number(row.messageId);
    const list = map.get(messageId) || [];
    let entry = list.find((r) => r.emoji === row.emoji);
    if (!entry) {
      entry = { emoji: row.emoji, count: 0, mine: false };
      list.push(entry);
    }
    entry.count += 1;
    if (Number(row.userId) === Number(viewerId)) entry.mine = true;
    map.set(messageId, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => b.count - a.count);
  }
  return map;
}

/** Returns the message id when it belongs to the thread, otherwise null. */
async function findReplyTarget(threadId, replyToId) {
  if (!replyToId) return null;
  const rows = await query(
    `SELECT id FROM chat_messages
     WHERE id = :replyToId AND thread_id = :threadId AND deleted_at IS NULL
     LIMIT 1`,
    { replyToId, threadId }
  );
  return rows[0] ? Number(rows[0].id) : null;
}

async function findMessageThread(messageId) {
  const rows = await query(
    `SELECT m.id, m.thread_id AS threadId, t.user_id AS threadUserId,
            m.deleted_at AS deletedAt
     FROM chat_messages m
     JOIN chat_threads t ON t.id = m.thread_id
     WHERE m.id = :messageId
     LIMIT 1`,
    { messageId }
  );
  return rows[0] || null;
}

/**
 * One reaction per user per message. Sending the same emoji again (or null)
 * removes it, matching WhatsApp behaviour.
 */
async function setMessageReaction({ messageId, userId, emoji }) {
  const existing = await query(
    `SELECT emoji FROM chat_message_reactions
     WHERE message_id = :messageId AND user_id = :userId
     LIMIT 1`,
    { messageId, userId }
  );
  const current = existing[0]?.emoji || null;

  if (!emoji || current === emoji) {
    await query(
      `DELETE FROM chat_message_reactions
       WHERE message_id = :messageId AND user_id = :userId`,
      { messageId, userId }
    );
  } else {
    await query(
      `INSERT INTO chat_message_reactions (message_id, user_id, emoji)
       VALUES (:messageId, :userId, :emoji)
       ON DUPLICATE KEY UPDATE emoji = VALUES(emoji)`,
      { messageId, userId, emoji }
    );
  }

  const map = await reactionsByMessage([messageId], userId);
  return map.get(Number(messageId)) || [];
}

module.exports = {
  ensureChatFeatureSchema,
  isValidReactionEmoji,
  reactionsByMessage,
  findReplyTarget,
  findMessageThread,
  setMessageReaction,
};
